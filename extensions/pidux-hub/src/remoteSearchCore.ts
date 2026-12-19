/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The thinking behind Find in Files and Quick Open on a daemon's tree.
 *
 * vscode asks a search provider for things a file server does not offer:
 * case-insensitive word matching, fuzzy filename lookup, exclude globs. The
 * daemon's two routes (`/api/fs/search`, `/api/fs/find`) are thin `rg` wrappers
 * with a `regex` flag and one `include`. So the flags get compiled into the one
 * language rg speaks — regex — and the things rg cannot do (fuzzy names,
 * excludes) are done here. Keeping that arithmetic here means it is testable
 * without an extension host, and it is the part that decides what a user sees
 * when a search comes back: which characters get highlighted, which file sorts
 * first, and whether "no results" is true or a bug.
 */

export interface SearchQueryLike {
  pattern: string;
  isRegExp?: boolean;
  isCaseSensitive?: boolean;
  isWordMatch?: boolean;
}

export interface SearchOptionsLike {
  /** The configured root, exactly as the daemon listed it. */
  root: string;
  maxResults?: number;
  includes?: string[];
}

export interface HitLike {
  /** Path relative to the searched root. */
  path: string;
  /** 1-based line. */
  line: number;
  /** 0-based UTF-16 column, already converted from rg's byte column by the daemon. */
  column: number;
  text: string;
}

export interface MatchRange {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

/** rg's --max-count is per file, so this only bounds the work, not the answer. */
const PER_FILE_CAP = 500;
/**
 * How many names to pull for Quick Open. Over-fetching is the point: the cap
 * the user asked for applies AFTER the fuzzy filter, and rg cannot fuzzy.
 */
/** What we ask `/api/fs/find` for; the daemon clamps at the same number. */
export const FIND_ASK = 5000;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compile vscode's four search flags into what the daemon can be asked for.
 *
 * The search route has `regex` and nothing else: no `-i`, no `-w`. rg's engine
 * has both, so case and word go through regex mode — and a literal going through
 * regex mode has to be escaped first, or "a.b" also matches "axb".
 */
export function rgPatternFor(query: SearchQueryLike): { query: string; regex: 'true' | 'false' } {
  const pattern = query.pattern ?? '';
  if (!pattern) {
    return { query: '', regex: 'false' };
  }
  const literal = !query.isRegExp;
  // Omitted means the Search view's "Aa" is off, which is case-insensitive.
  const caseSensitive = query.isCaseSensitive === true;
  if (literal && !query.isWordMatch && caseSensitive) {
    return { query: pattern, regex: 'false' };
  }
  let src = literal ? escapeRegExp(pattern) : pattern;
  if (query.isWordMatch) {
    src = `\\b(?:${src})\\b`;
  }
  if (!caseSensitive) {
    src = `(?i:${src})`;
  }
  return { query: src, regex: 'true' };
}

/**
 * The query string for `/api/fs/search`, or `{}` when there is nothing to ask.
 * An empty pattern is refused rather than sent: rg would match every line of
 * every file, which reads as a broken Search view rather than an honest answer.
 */
export function searchParams(query: SearchQueryLike, options: SearchOptionsLike): Record<string, string> {
  if (!(query.pattern ?? '')) {
    return {};
  }
  const params: Record<string, string> = {
    root: options.root,
    ...rgPatternFor(query),
    max: String(Math.max(1, Math.min(PER_FILE_CAP, options.maxResults ?? PER_FILE_CAP))),
  };
  const includes = (options.includes ?? []).filter(Boolean);
  if (includes.length > 1) {
    // One --glob per pattern in rg, one include on the route: an alternation is
    // the only way to ask for both without losing one.
    params.include = `{${includes.join(',')}}`;
  }
  else if (includes.length === 1) {
    params.include = includes[0];
  }
  return params;
}

/**
 * Escape a literal path for rg's `--glob`, per segment.
 *
 * The workspace folder's path is joined onto the user's include patterns and
 * handed to rg as a glob, where `[`, `{` and `,` are syntax. A folder called
 * `a[1]` would then match nothing — a silently empty search with no error
 * anywhere — and a comma would split the `{a,b}` alternation we build for
 * several patterns. Only the literal path goes through this; the user's own
 * patterns stay globs, because that is what they typed them as.
 */
export function escapeGlobLiteral(text: string): string {
  return text.replace(/[\\*?[\]{}!,]/g, '\\$&');
}

/**
 * Re-anchor the user's include patterns onto the folder vscode asked about.
 *
 * The daemon searches whole exported roots, so "search this workspace folder"
 * becomes "search everything under this path inside the root".
 */
export function anchorIncludes(relpath: string, includes: string[] | undefined): string[] {
  const patterns = (includes ?? []).filter(Boolean);
  const base = patterns.length ? patterns : ['**/*'];
  if (relpath === '.' || relpath === '') {
    return base;
  }
  const prefix = relpath.split('/').map(escapeGlobLiteral).join('/');
  return base.map((pattern) => `${prefix}/${pattern}`);
}

/**
 * A hit's path in the frame the user's exclude patterns are written in.
 *
 * vscode hands a provider excludes (and includes) **relative to the folder it
 * asked about** — that is what the Search view's "files to exclude" box means, and
 * what the built-in rg engine passes to `--glob`. The daemon answers in paths
 * relative to the exported root. Comparing the two without converting is the
 * wrong direction that matters: folder `sub`, exclude `sub/**`, and every hit
 * matches its own exclude, so the Search view reports no results for files that
 * are sitting right there.
 */
export function folderRelative(rootRelative: string, relpath: string): string {
  if (relpath === '.' || relpath === '') {
    return rootRelative;
  }
  const prefix = `${relpath}/`;
  return rootRelative.startsWith(prefix) ? rootRelative.slice(prefix.length) : rootRelative;
}

/**
 * The `query` for `/api/fs/find`: what rg should filter the LISTING by, or nothing.
 *
 * Quick Open is fuzzy — typing `myctrl` must find `myController.ts` — and rg has no
 * fuzzy mode, so a substring glob (`*myctrl*`) would answer "no such file" to the
 * single most common way of using it. The pre-filter has to be a superset of what
 * our own matcher accepts, which is the characters *in order*: `*m*y*c*t*r*l*` is
 * every path that could match, so rg does the work of narrowing 200k files to a
 * few hundred and the ranking here still decides. Without that pre-filter the
 * listing is capped at the daemon's 5000 files in parallel-walk order, the fuzzy
 * match runs on whichever 5000 came out first, and Quick Open loses files that
 * plainly exist — silently, and differently on every run.
 *
 * Nothing is returned when the pre-filter cannot be trusted: real glob syntax goes
 * to rg as the user typed it, and a query with a space or a `/` in it may match
 * across path components, which `*` cannot express — that one lists and matches
 * here.
 */
export function findGlobFor(pattern: string): string {
  const trimmed = (pattern ?? '').trim();
  if (!trimmed) {
    return '';
  }
  if (/[*?{[]/.test(trimmed)) {
    return trimmed;
  }
  if (/\s/.test(trimmed) || trimmed.includes('/') || !/^[A-Za-z0-9._\-+]+$/.test(trimmed)) {
    return '';
  }
  // rg's --glob is case-sensitive and Quick Open is not: `myctrl` has to find
  // `myController.ts`, where the only `c` is a capital. Each letter becomes a
  // two-case class, `*` between them keeps the match an in-order subsequence.
  const folded = trimmed
    .split('')
    .map((c) => (/[A-Za-z]/.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c))
    .join('*');
  return `**/*${folded}*`;
}

/**
 * Whether a `/api/fs/find` answer is complete. The route has no limit flag, so a
 * list that arrived exactly full is the only signal there is that files were
 * dropped — and "the workspace has no other files" is a lie worth detecting.
 */
export function findListingLooksFull(paths: string[], askedFor: number): boolean {
  return paths.length >= askedFor;
}

/**
 * The query params for `/api/fs/find`. `query` is what {@link findGlobFor} decided
 * rg should filter by — empty means "list the tree, we'll match it here".
 */
export function findParams(options: { root: string; query?: string; maxResults?: number }): Record<string, string> {
  const params: Record<string, string> = { root: options.root, max: String(FIND_ASK) };
  const query = (options.query ?? '').trim();
  if (query) {
    params.query = query;
  }
  return params;
}

function locate(text: string, query: SearchQueryLike): { start: number; end: number } | undefined {
  const pattern = query.pattern ?? '';
  if (!pattern) {
    return undefined;
  }
  if (!query.isRegExp) {
    const haystack = query.isCaseSensitive === true ? text : text.toLowerCase();
    const needle = query.isCaseSensitive === true ? pattern : pattern.toLowerCase();
    const at = haystack.indexOf(needle);
    // A lowercased string can change length ("İ"), which would put the
    // highlight in the wrong place; no highlight is better than a wrong one.
    if (at < 0 || needle.length !== pattern.length) {
      return undefined;
    }
    return { start: at, end: at + pattern.length };
  }
  try {
    const re = new RegExp(pattern, query.isCaseSensitive === true ? '' : 'i');
    const m = re.exec(text);
    if (!m || m.index < 0) {
      return undefined;
    }
    const width = Math.max(1, m[0].length);
    return { start: m.index, end: Math.min(text.length, m.index + width) };
  }
  catch {
    // Half-typed patterns are normal; the caller falls back to the reported column.
    return undefined;
  }
}

/**
 * Where the match is in the FILE, in the coordinates vscode's search model wants.
 *
 * Both of them are 0-based, which is not what the API's own doc comments suggest:
 * `searchTreeModel/match.ts` builds the document range with `+1` on all four
 * numbers and reads the preview with `previewLines[previewRange.startLineNumber]`.
 * Feeding it the 1-based convention we compute from rg does not shift a highlight
 * — it moves the selection one line down and one column right for EVERY hit, so
 * Enter on a result puts the cursor in the wrong place and, past the last line of
 * the file, throws and takes the whole search with it. rg reports lines and
 * columns from 1, so the conversion happens here, once, and the e2e reads the
 * status bar ("Ln n, Col m") to prove it landed where the daemon said.
 */
export function matchRangeFor(hit: HitLike, query: SearchQueryLike): MatchRange {
  const text = hit.text ?? '';
  const line = Math.max(1, hit.line ?? 1) - 1;
  const span = locate(text, query);
  if (span) {
    return { startLineNumber: line, startColumn: span.start, endLineNumber: line, endColumn: span.end };
  }
  // The reported column is rg's 1-based one; clamp it inside the line so a
  // truncated preview can never put the range outside the text.
  const column = Math.max(0, Math.min((hit.column ?? 1) - 1, text.length));
  return { startLineNumber: line, startColumn: column, endLineNumber: line, endColumn: column };
}

/**
 * The same place in the preview's coordinates: one line of preview text, so one
 * line of preview range, counted from zero. The columns are already 0-based
 * because {@link matchRangeFor} put them that way.
 */
export function previewRangeFor(hit: HitLike, query: SearchQueryLike): MatchRange {
  const source = matchRangeFor(hit, query);
  return {
    startLineNumber: 0,
    startColumn: source.startColumn,
    endLineNumber: 0,
    endColumn: source.endColumn,
  };
}

/**
 * Whether results were dropped — by us or by rg. A Search view that says "no
 * more" when there is more is a search that quietly lies.
 */
export function limitHitFor(
  res: { result?: HitLike[]; limitReached?: boolean },
  requested: number,
): boolean {
  if (res.limitReached) {
    return true;
  }
  return (res.result?.length ?? 0) > Math.max(0, requested);
}

function scorePath(path: string, needle: string): number {
  if (!needle) {
    return 0;
  }
  const haystack = path.toLowerCase();
  if (haystack.includes(needle)) {
    // A file actually named after what was typed beats one that merely contains
    // the letters somewhere in its directories.
    const base = haystack.slice(haystack.lastIndexOf('/') + 1);
    return base.includes(needle) ? haystack.length : 1000 + haystack.length;
  }
  let at = -1;
  let spanStart = -1;
  for (const ch of needle) {
    at = haystack.indexOf(ch, at + 1);
    if (at < 0) {
      return -1;
    }
    if (spanStart < 0) {
      spanStart = at;
    }
  }
  return 2000 + (at - spanStart) + haystack.length / 100;
}

/** Quick Open's candidate list: case-insensitive, out-of-order allowed, best first. */
export function fuzzyFilterPaths(paths: string[], query: string, cap: number): string[] {
  const needle = (query ?? '').trim().toLowerCase();
  const scored: { path: string; score: number }[] = [];
  for (const path of paths) {
    const score = scorePath(path, needle);
    if (score >= 0) {
      scored.push({ path, score });
    }
  }
  scored.sort((a, b) => a.score - b.score || a.path.localeCompare(b.path));
  return scored.slice(0, Math.max(0, cap)).map((entry) => entry.path);
}

function globToRegExp(glob: string): RegExp | undefined {
  try {
    let re = '';
    for (let i = 0; i < glob.length; i++) {
      const c = glob[i];
      if (c === '*') {
        if (glob[i + 1] === '*') {
          if (glob[i + 2] === '/') {
            re += '(?:.*/)?';
            i += 2;
          }
          else {
            re += '.*';
            i += 1;
          }
        }
        else {
          re += '[^/]*';
        }
      }
      else if (c === '?') {
        re += '[^/]';
      }
      else if ('.+^${}()|[]\\'.includes(c)) {
        re += `\\${c}`;
      }
      else {
        re += c;
      }
    }
    // A pattern without a separator is a basename pattern in the Search view,
    // so "*.min.js" has to reach into directories too.
    return new RegExp(glob.includes('/') ? `^${re}$` : `(?:^|/)${re}$`);
  }
  catch {
    // A broken exclude must not take a search down; it excludes nothing.
    return undefined;
  }
}

/** Is this path one the user excluded? (The daemon has no exclude flag, so this runs here.) */
export function matchGlobs(path: string, globs: string[]): boolean {
  return (globs ?? []).some((glob) => {
    const re = globToRegExp(glob);
    return re ? re.test(path) : false;
  });
}
