/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * remoteFsProvider — URI translation + REST helpers for pidux://<server-id>/<path>.
 * Pure, vscode-free. Tests import this directly.
 */

// Re-exported rather than re-declared. These are CLASSES, and until now this
// file and types.ts each had their own copy with the same name — a caller that
// imported ConflictError from types.ts would never catch what this file throws.
// Structural typing forgives duplicated interfaces; it does not forgive `instanceof`.
export { ConflictError, PermissionError } from './types.js';
import { ConflictError, PermissionError, type FetchFn } from './types.js';

/**
 * isMissingError separates "this path is not there" from "the daemon refused me
 * or is unreachable" — the difference between creating a file and aborting a
 * save. os.Lstat and filepath.EvalSymlinks report ENOENT as "lstat <path>: no
 * such file or directory", which matches neither "not found" nor "does not
 * exist", so callers that pattern-match the wording must know Go's phrasing.
 *
 * A conflict is never missing: its text can mention anything, and reading "the
 * base sha is stale" as "nothing here yet" would let a stale save create the
 * file it was supposed to be refused against.
 */
export function isMissingError(err: unknown): boolean {
  if (err instanceof ConflictError || err instanceof PermissionError) {
  	return false;
  }
  // The status is the only part of an error that is not somebody's prose. Go's
  // mux answers an unknown route with a body reading "404 page not found", and
  // so does any proxy in front of the daemon: matched on wording alone it looks
  // exactly like ENOENT, and a save that believes it is sent with no base sha —
  // a blind create, which against a daemon too old to have the CAS routes means
  // the file someone else wrote is simply gone. So: 404 only, and only the
  // phrasing this daemon actually produces (os.Lstat's, or fsx's own), never the
  // bare "not found" a router emits.
  const status = (err as { status?: unknown } | null | undefined)?.status;
  if (typeof status === 'number' && status !== 404) {
  	return false;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /no such file|does not exist|enoent|not a directory|enotdir/i.test(msg);
}

export interface ParsedUri {
  serverId: string;
  /** The path after the authority, percent-decoded: an ABSOLUTE path on the
   * server (§1). There is deliberately no second "relpath" field — the one that
   * used to sit here held exactly this same string under a name that promised
   * "relative to the root", and a reader that believed the name prefixed the
   * root a second time and handed every language server a file that does not
   * exist. The path relative to a root comes from splitUnderRoot. */
  root: string;
}

// ─── URI <-> (serverId, absolute server-side path) translation ───────────────

/**
 * Parse a pidux:// URI into components.
 * Format: pidux://<serverId>/<absolute server-side path>. Query and fragment
 * are stripped; nothing else is interpreted (no `..` resolution — §1 makes the
 * daemon the arbiter of a path, and a client that normalizes first is a client
 * that can be talked out of its root).
 */
export function parsePiduxUri(uri: string): ParsedUri {
  // Manual parse to avoid URL's normalization of .. and other surprises
  const prefix = 'pidux://';
  if (!uri.startsWith(prefix)) {
    throw new Error(`not a pidux:// URI: ${uri}`);
  }
  const rest = uri.slice(prefix.length);

  // Strip query and fragment
  const qIdx = rest.indexOf('?');
  const hIdx = rest.indexOf('#');
  let pathPart = rest;
  if (qIdx >= 0) {
  	pathPart = pathPart.slice(0, qIdx);
  }
  if (hIdx >= 0) {
  	pathPart = pathPart.slice(0, hIdx);
  }

  // Split authority from path on first '/'
  const slashIdx = pathPart.indexOf('/');
  let serverId: string;
  let rawPath: string;
  if (slashIdx < 0) {
    serverId = pathPart;
    rawPath = '';
  } else {
    serverId = pathPart.slice(0, slashIdx);
    rawPath = pathPart.slice(slashIdx + 1);
  }

  // Normalize: a lone "/" (from double-slash like pidux://srv1//) means root
  if (rawPath === '/') {
  	rawPath = '';
  }

  // Percent-decode for the logical path (root)
  let root: string;
  try {
    root = decodeURIComponent(rawPath);
  } catch {
    root = rawPath;
  }

  return { serverId, root };
}

/**
 * Build a pidux:// URI from components. Percent-encodes only characters
 * that are illegal in a URI path segment (space, %, #, ?, control chars).
 * Unicode and most punctuation pass through raw.
 */
export function buildPiduxUri(serverId: string, root: string): string {
  if (!serverId) {
  	throw new Error('serverId required');
  }
  // One slash, not two. Composing "pidux://srv/" + an absolute path produced
  // pidux://srv//abs, so the same file had two spellings in one process — the
  // workbench's own uri and the one a language server's definition came back
  // with — and vscode opened the second as a separate (empty) document. Both
  // parse to the same server-side path; this is the one users see in a tab.
  const encoded = root
    .replace(/^\/+/, '')
    .split('/')
    .map(encodeSegment)
    .join('/');
  return `pidux://${serverId}/${encoded}`;
}

/** Encode a single path segment with minimal percent-encoding. */
function encodeSegment(seg: string): string {
  // Encode only characters that must be percent-encoded in a URI path segment:
  // RFC 3986 pchar = unreserved / pct-encoded / sub-delims / ":" / "@"
  // We additionally must encode "/" (our separator) and "?" "#" (delimiters).
  // Everything else (including UTF-8 multi-byte) passes through.
  let out = '';
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    const code = seg.charCodeAt(i);
    if (c === '%') { out += '%25'; }
    else if (c === '?' || c === '#') { out += encodeURIComponent(c); }
    else if (code < 0x20 || code === 0x7f) { out += encodeURIComponent(c); }
    else if (c === ' ') { out += '%20'; }
    else { out += c; }
  }
  return out;
}

// ─── Root resolution ─────────────────────────────────────────────────────────

export interface RootedPath {
  /** The configured absolute root, as the daemon listed it. */
  root: string;
  /** Path under that root; "." means the root itself. */
  relpath: string;
}

/**
 * Split a pidux:// path into (configured root, path under it).
 *
 * The URI carries one path; every fs route needs two (§1). Only the daemon
 * knows which roots exist, so the caller passes what `listRoots` returned and
 * this picks the LONGEST match — nested exports must resolve to the narrower
 * one, or a subtree exported separately would be read through the wider root
 * and its edits would land outside the policy that governs it.
 *
 * Matching is per path segment: a bare string prefix would let /repo claim
 * /repo-evil, which is how "exported my project" turns into "exported my
 * project and its neighbour".
 */
export function splitUnderRoot(path: string, roots: string[]): RootedPath {
  const clean = path.replace(/\\+/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (clean.split('/').includes('..')) {
    throw new Error(`path walks outside the root it claims: ${path}`);
  }
  let best: RootedPath | undefined;
  for (const raw of roots) {
    const trimmed = ('/' + raw.replace(/\\+/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')).slice(1);
    // A configured "/" would export the whole disk; the daemon refuses that,
    // and a client that honoured it would render everything.
    if (!trimmed) {
    	continue;
    }
    if (clean === trimmed) {
    	return { root: '/' + trimmed, relpath: '.' };
    }
    if (clean.startsWith(trimmed + '/')) {
      if (!best || trimmed.length > best.root.length - 1) {
        best = { root: '/' + trimmed, relpath: clean.slice(trimmed.length + 1) };
      }
    }
  }
  if (!best) {
    throw new Error(`no configured root contains ${path} (the daemon exports: ${roots.join(', ') || 'nothing'})`);
  }
  return best;
}

// ─── REST helpers ─────────────────────────────────────────────────────ypes.js';

export type { FetchFn };

function authHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  const h: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  if (extra) {
  	Object.assign(h, extra);
  }
  return h;
}

function makeUrl(baseUrl: string, path: string, params?: Record<string, string>): string {
  const base = baseUrl.replace(/\/+$/, '');
  let url = base + path;
  if (params && Object.keys(params).length) {
    const qs = Object.entries(params)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    url += (url.includes('?') ? '&' : '?') + qs;
  }
  return url;
}

interface FsErrorBody {
  readonly sha256?: unknown;
  readonly mtime?: unknown;
  readonly error?: unknown;
}

async function handleResponse(res: Response): Promise<unknown> {
  const body = (await res.json().catch(() => ({}))) as FsErrorBody;
  if (res.ok) {
  	return body;
  }
  if (res.status === 409) {
    // The conflict body is {error, sha256, mtime} — writeConflict is the only
    // thing that produces it. A `hash` alias used to be accepted here for a
    // field no daemon has ever sent, which is how a renamed field would end up
    // silently saving with an empty base instead of failing loudly.
    throw new ConflictError(
      typeof body.sha256 === 'string' ? body.sha256 : '',
      typeof body.mtime === 'string' ? body.mtime : '',
    );
  }
  if (res.status === 403 || res.status === 401) {
    throw new PermissionError(
      typeof body.error === 'string' ? body.error : `HTTP ${res.status}`,
      res.status,
    );
  }
  throw new Error(typeof body.error === 'string' ? body.error : `HTTP ${res.status}: ${res.statusText}`);
}

/** The absolute directories this server will serve (§1). */
export async function listRoots(
  fetch: FetchFn, baseUrl: string, token: string,
): Promise<string[]> {
  const url = makeUrl(baseUrl, '/api/fs/roots');
  const res = await fetch(url, { headers: authHeaders(token) });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new PermissionError(`roots: http ${res.status} ${detail.slice(0, 200)}`, res.status);
  }
  const body = (await res.json().catch(() => ({}))) as { roots?: unknown };
  if (!Array.isArray(body.roots)) {
    throw new Error('roots: unexpected response from the daemon');
  }
  return body.roots.map((r: any) => String(r?.path ?? '')).filter((p: string) => p.length > 0);
}

export async function stat(
  fetch: FetchFn, baseUrl: string, token: string, root: string, path: string,
): Promise<import('./types.ts').Entry> {
  const url = makeUrl(baseUrl, '/api/fs/stat', { root, path });
  const res = await fetch(url, { headers: authHeaders(token) });
  return await handleResponse(res) as import('./types.ts').Entry;
}

export async function readdir(
  fetch: FetchFn, baseUrl: string, token: string, root: string, path: string,
  includeHidden?: boolean,
): Promise<import('./types.ts').Entry[]> {
  const params: Record<string, string> = { root, path };
  if (includeHidden) {
  	params.includeHidden = 'true';
  }
  const url = makeUrl(baseUrl, '/api/fs/readdir', params);
  const res = await fetch(url, { headers: authHeaders(token) });
  const body = await handleResponse(res) as { entries?: import('./types.ts').Entry[] };
  return body.entries ?? [];
}

// ─── Read revalidation: the one record of what a path currently holds ────────

interface FsReadEntry {
  /** The daemon's own hash of the bytes in `body` — the value /api/fs/read puts
   * in its ETag and the value §1's write CAS compares against. */
  readonly sha: string;
  readonly body: import('./types.ts').FileBody;
}

/**
 * Bounded so this cannot become a leak in the extension host: 32 entries at the
 * daemon's 1 MiB read cap is a 32 MiB worst case, but a window's hot files are
 * tens of KB, so in practice ~1 MB. Too small if one window keeps hundreds of
 * large files open and re-reads them round-robin (every read then misses and
 * pays a round trip anyway) — raise the number then, never remove the bound.
 */
const FS_READ_CACHE_MAX = 32;

// A Map is the LRU: insertion order is recency order, and every hit re-inserts.
const fsReadCache = new Map<string, FsReadEntry>();

/**
 * server + root + path, never path alone. One window can hold folders from
 * several daemons, and two servers happily serve the same path string; sharing
 * an entry across them would answer a read of one machine's file with another's
 * bytes. NUL-separated because ":" and "/" both appear inside these values.
 */
function fsReadKey(baseUrl: string, root: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}\u0000${root}\u0000${path}`;
}

function fsReadStore(key: string, entry: FsReadEntry): void {
  fsReadCache.delete(key);
  fsReadCache.set(key, entry);
  if (fsReadCache.size > FS_READ_CACHE_MAX) {
    const oldest = fsReadCache.keys().next().value;
    if (typeof oldest === 'string') {
      fsReadCache.delete(oldest);
    }
  }
}

function fsReadDrop(baseUrl: string, root: string, path: string): void {
  fsReadCache.delete(fsReadKey(baseUrl, root, path));
}

/**
 * Forget every cached read. Only the tests call it today, and that is the honest state rather than
 * a promise: the cache is self-verifying, because an ETag is the body's own sha256 — the same value
 * the write path re-hashes — so a stale entry can only cost a round trip, never lose a write. If a
 * rotation or a reconnect ever needs an invalidation the ETag cannot express, this is the hook, and
 * it should be called from there at that point.
 */
export function clearFsReadCache(): void {
  fsReadCache.clear();
}

/** Normalise an ETag to a bare sha the way the daemon's matchETag does, or '' . */
function etagOf(res: Response): string {
  const raw = res.headers && typeof res.headers.get === 'function' ? res.headers.get('ETag') : null;
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
}

export async function readFile(
  fetch: FetchFn, baseUrl: string, token: string, root: string, path: string,
): Promise<import('./types.ts').FileBody> {
  const url = makeUrl(baseUrl, '/api/fs/read', { root, path });
  const key = fsReadKey(baseUrl, root, path);
  const known = fsReadCache.get(key);
  let res = await fetch(url, {
    headers: authHeaders(token, known ? { 'If-None-Match': `"${known.sha}"` } : undefined),
  });
  if (res.status === 304) {
    // Look the key up again instead of reusing `known`: a delete, a move or an
    // eviction that landed during the round trip means those bytes are no longer
    // ours to hand out.
    const hit = fsReadCache.get(key);
    if (hit) {
      fsReadStore(key, hit); // LRU touch
      // The 304 proves the server still holds the bytes this body came from —
      // the ETag is the hash of them, and fsx.Write CASes on that same hash, so
      // a body that is equal but not identical cannot exist. `mtime` may be
      // older than the server's; nothing here (or in the CAS) reads it.
      return { ...hit.body };
    }
    // A 304 proves nothing we can serve. Never return an empty or stale body:
    // ask again with no validator at all, or the daemon would 304 us forever.
    res = await fetch(url, { headers: authHeaders(token) });
  }
  const body = await handleResponse(res) as import('./types.ts').FileBody;
  const etag = etagOf(res);
  if (etag && etag !== body.sha256) {
    // The caller receives the body, so the body's own hash is the only value it
    // is honest to revalidate against. A disagreement means a proxy or a daemon
    // bug; revalidating against the header would get us a 304 for bytes nobody
    // has, which is the one failure this cache must not have.
    console.error(`pidux read: ETag "${etag}" disagrees with body sha256 ${body.sha256} for ${path}; trusting the body`);
  }
  if (typeof body.sha256 === 'string' && body.sha256.length > 0) {
    fsReadStore(key, { sha: body.sha256, body: { ...body } });
  }
  return body;
}

/**
 * `rg --json` behind the daemon. `params` comes from remoteSearchCore's
 * searchParams — building it here would put the flag arithmetic where no test
 * can reach it.
 */
export async function search(
  fetch: FetchFn, baseUrl: string, token: string, params: Record<string, string>,
): Promise<import('./types.ts').SearchRes> {
  const url = makeUrl(baseUrl, '/api/fs/search', params);
  const res = await fetch(url, { headers: authHeaders(token) });
  const body = await handleResponse(res) as Partial<import('./types.ts').SearchRes>;
  return { result: body.result ?? [], limitReached: body.limitReached === true };
}

/** File names under a root. With no `query` param this lists the tree. */
export async function find(
  fetch: FetchFn, baseUrl: string, token: string, params: Record<string, string>,
): Promise<string[]> {
  const url = makeUrl(baseUrl, '/api/fs/find', params);
  const res = await fetch(url, { headers: authHeaders(token) });
  const body = await handleResponse(res) as Partial<import('./types.ts').FindRes>;
  return body.paths ?? [];
}

export async function writeFile(
  fetch: FetchFn, baseUrl: string, token: string,
  req: import('./types.ts').WriteReq,
): Promise<import('./types.ts').WriteRes> {
  const url = makeUrl(baseUrl, '/api/fs/write');
  const res = await fetch(url, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify(req),
  });
  let out: import('./types.ts').WriteRes;
  try {
    out = await handleResponse(res) as import('./types.ts').WriteRes;
  } catch (err) {
    if (err instanceof ConflictError) {
      // The base we just sent is provably not what the server holds, so whatever
      // we recorded for this path is not current either. Drop it: the next read
      // re-fetches instead of revalidating against bytes the winner replaced.
      fsReadDrop(baseUrl, req.root, req.path);
    }
    throw err;
  }
  // fsx.Write stores `text` verbatim and returns hashBytes(text), so this entry
  // is byte-for-byte what the next read would have transferred — and it is the
  // POST-write sha. Leaving the pre-write sha here is the dangerous version:
  // the next read would take a 304 and hand back bytes the user just overwrote.
  if (typeof out.sha256 === 'string' && out.sha256.length > 0) {
    fsReadStore(fsReadKey(baseUrl, req.root, req.path), {
      sha: out.sha256,
      body: { path: req.path, text: req.text, sha256: out.sha256, mtime: out.mtime },
    });
  } else {
    fsReadDrop(baseUrl, req.root, req.path);
  }
  return out;
}

export async function rm(
  fetch: FetchFn, baseUrl: string, token: string,
  root: string, path: string, recursive?: boolean,
): Promise<void> {
  const url = makeUrl(baseUrl, '/api/fs/rm');
  const res = await fetch(url, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ root, path, recursive }),
  });
  await handleResponse(res);
  // Only on success: a refused delete leaves the file (and our bytes for it)
  // exactly where they were.
  fsReadDrop(baseUrl, root, path);
}

/**
 * Delete a path if it is there. `rm` on a path that is already gone is an error
 * for the caller of rm() — a delete that quietly succeeds would hide a wrong
 * path — but not for "make sure the destination is not there" before a move:
 * vscode's own fileService deletes the target of an overwrite rename before it
 * ever calls the provider, so the provider's own sweep usually races its own
 * work, and treating that as a failure made every overwrite rename error out on
 * a healthy daemon.
 */
export async function ensureGone(
  fetch: FetchFn, baseUrl: string, token: string,
  root: string, path: string,
): Promise<void> {
  try {
    await rm(fetch, baseUrl, token, root, path, false);
  } catch (err) {
    if (!isMissingError(err)) {
    	throw err;
    }
  }
}

export async function rename(
  fetch: FetchFn, baseUrl: string, token: string,
  root: string, from: string, to: string, sha256?: string,
  isDirectory = false,
): Promise<void> {
  // §1 makes rename a CAS on the source, and the daemon reads an absent/empty
  // sha as "no check needed" for a regular file. Directories legitimately have
  // no buffer to hash, hence the explicit flag — without it, an adapter
  // holding a dot-prefixed FILE entry (which §1 lists unhashed) would make the
  // same call a directory does and move a file nobody conflict-checked.
  if (!isDirectory && !sha256) {
    throw new PermissionError(`refusing to move ${from} without its sha256: the server would skip the conflict check`, 428);
  }
  const url = makeUrl(baseUrl, '/api/fs/rename');
  const res = await fetch(url, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ root, from, to, ...(sha256 ? { sha256 } : {}) }),
  });
  await handleResponse(res);
  // Both ends: the source is gone, and whatever sits at the destination now is
  // not the bytes cached there before the move.
  fsReadDrop(baseUrl, root, from);
  fsReadDrop(baseUrl, root, to);
}

export async function mkdir(
  fetch: FetchFn, baseUrl: string, token: string,
  root: string, path: string,
): Promise<void> {
  const url = makeUrl(baseUrl, '/api/fs/mkdir');
  const res = await fetch(url, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ root, path }),
  });
  await handleResponse(res);
}

/**
 * The pidux:// <-> file:// translation a language server's URIs go through.
 *
 * It lives here rather than beside its only caller because the caller is
 * vscode-bound and this is not: the whole contract is string arithmetic, and a
 * version of it that prefixed `cwd` to the path (and stripped it on the way
 * back) round-tripped against itself perfectly — every fixture stayed green
 * while tsserver was handed /repo/repo/home/me/repo/x.ts forever.
 *
 * `cwd` is one of the daemon's exported roots (§1), the same value passed to
 * /api/lsp/ensure. A pidux:// path is already absolute on that machine, so this
 * is a scheme swap plus a containment test — the containment test is what stops
 * /repo claiming /repo-evil.
 */
export function makeLspUriMap(
  serverId: string,
  cwd: string,
): { toFile(piduxUri: string): string | undefined; toPidux(fileUri: string): string | undefined } {
  const root = cwd.replace(/\/+$/, '');
  const inRoot = (abs: string) => abs === root || abs.startsWith(root + '/');
  // parsePiduxUri hands back whatever followed the authority's slash, so
  // pidux://srv1/home/me/x gives "home/me/x" while buildPiduxUri's own output
  // (pidux://srv1//home/me/x) gives "/home/me/x". Both name the same file on the
  // server; a server only understands the absolute spelling.
  const toAbs = (r: string) => (r.startsWith('/') ? r : `/${r}`);
  return {
    toFile(piduxUri: string): string | undefined {
      const p = parsePiduxUri(piduxUri);
      if (p.serverId !== serverId) {
      	return undefined;
      }
      const abs = toAbs(p.root);
      if (!inRoot(abs)) {
      	return undefined;
      }
      return 'file://' + abs.split('/').map(encodeURIComponent).join('/');
    },
    toPidux(fileUri: string): string | undefined {
      if (!fileUri.startsWith('file://')) {
      	return undefined;
      }
      const abs = decodeURIComponent(fileUri.slice('file://'.length));
      if (!inRoot(abs)) {
      	return undefined;
      }
      return buildPiduxUri(serverId, abs);
    },
  };
}
