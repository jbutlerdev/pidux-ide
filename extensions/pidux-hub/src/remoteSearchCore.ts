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
const FIND_FETCH = 2000;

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
 * The query string for `/api/fs/find`. A typed word is NOT a glob — rg's
 * `--glob` must match the whole path — so plain words fetch a listing and
 * {@link fuzzyFilterPaths} does the matching here. Only real glob syntax is
 * handed to rg.
 */
export function findParams(options: { root: string; query?: string; maxResults?: number }): Record<string, string> {
  const params: Record<string, string> = { root: options.root, max: String(FIND_FETCH) };
  const query = (options.query ?? '').trim();
  if (/[*?{[]/.test(query)) {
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
 * Where to put the highlight, in the 1-based UTF-16 offsets vscode wants.
 *
 * The words are located in the line text the daemon sent rather than trusted
 * from a column: it is the same answer rg computed, but it cannot be skewed by
 * a byte/character disagreement or by a preview line that was trimmed. When the
 * words are not there at all, the reported column is used, clamped so the range
 * can never fall outside the line.
 */
export function matchRangeFor(hit: HitLike, query: SearchQueryLike): MatchRange {
  const text = hit.text ?? '';
  const line = Math.max(1, hit.line ?? 1);
  const span = locate(text, query);
  if (span) {
    return { startLineNumber: line, startColumn: span.start + 1, endLineNumber: line, endColumn: span.end + 1 };
  }
  const column = Math.max(0, Math.min(hit.column ?? 0, text.length));
  return { startLineNumber: line, startColumn: column + 1, endLineNumber: line, endColumn: column + 1 };
}

/**
 * The same place, in the coordinates the preview is asked for.
 *
 * vscode's search model reads `previewLines[previewRange.startLineNumber]` and
 * adds one to the columns it is handed (searchTreeModel/match.ts), so a preview
 * range written in the 1-based API convention asks for a line the preview does not
 * have. That does not show a missing highlight — it kills the whole search with
 * "Cannot read properties of undefined (reading 'substring')". One line of preview
 * text, so one line of preview range, counted from zero.
 */
export function previewRangeFor(hit: HitLike, query: SearchQueryLike): MatchRange {
  const source = matchRangeFor(hit, query);
  return {
    startLineNumber: 0,
    startColumn: Math.max(0, source.startColumn - 1),
    endLineNumber: 0,
    endColumn: Math.max(0, source.endColumn - 1),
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
