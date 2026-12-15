/**
 * remoteFsProvider — URI translation + REST helpers for pidux://<server-id>/<path>.
 * Pure, vscode-free. Tests import this directly.
 */

// Re-exported rather than re-declared. These are CLASSES, and until now this
// file and types.ts each had their own copy with the same name — a caller that
// imported ConflictError from types.ts would never catch what this file throws.
// Structural typing forgives duplicated interfaces; it does not forgive `instanceof`.
export { ConflictError, PermissionError } from "./types.js";
import { ConflictError, PermissionError } from "./types.js";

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
  if (err instanceof ConflictError || err instanceof PermissionError) return false;
  // The status is the only part of an error that is not somebody's prose. Go's
  // mux answers an unknown route with a body reading "404 page not found", and
  // so does any proxy in front of the daemon: matched on wording alone it looks
  // exactly like ENOENT, and a save that believes it is sent with no base sha —
  // a blind create, which against a daemon too old to have the CAS routes means
  // the file someone else wrote is simply gone. So: 404 only, and only the
  // phrasing this daemon actually produces (os.Lstat's, or fsx's own), never the
  // bare "not found" a router emits.
  const status = (err as { status?: unknown } | null | undefined)?.status;
  if (typeof status === "number" && status !== 404) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return /no such file|does not exist|enoent|not a directory|enotdir/i.test(msg);
}

export interface ParsedUri {
  serverId: string;
  root: string;
  relpath: string;
}

// ─── URI <-> (serverId, root, relpath) translation ───────────────────────────

/**
 * Parse a pidux:// URI into components.
 * Format: pidux://<serverId>/<root...>
 * The entire path segment after the authority is the "root" (which doubles as
 * the relpath for single-root servers). Query and fragment are stripped.
 */
export function parsePiduxUri(uri: string): ParsedUri {
  // Manual parse to avoid URL's normalization of .. and other surprises
  const prefix = "pidux://";
  if (!uri.startsWith(prefix)) {
    throw new Error(`not a pidux:// URI: ${uri}`);
  }
  const rest = uri.slice(prefix.length);

  // Strip query and fragment
  const qIdx = rest.indexOf("?");
  const hIdx = rest.indexOf("#");
  let pathPart = rest;
  if (qIdx >= 0) pathPart = pathPart.slice(0, qIdx);
  if (hIdx >= 0) pathPart = pathPart.slice(0, hIdx);

  // Split authority from path on first '/'
  const slashIdx = pathPart.indexOf("/");
  let serverId: string;
  let rawPath: string;
  if (slashIdx < 0) {
    serverId = pathPart;
    rawPath = "";
  } else {
    serverId = pathPart.slice(0, slashIdx);
    rawPath = pathPart.slice(slashIdx + 1);
  }

  // Normalize: a lone "/" (from double-slash like pidux://srv1//) means root
  if (rawPath === "/") rawPath = "";

  // Percent-decode for the logical path (root)
  let root: string;
  try {
    root = decodeURIComponent(rawPath);
  } catch {
    root = rawPath;
  }

  return { serverId, root, relpath: root };
}

/**
 * Build a pidux:// URI from components. Percent-encodes only characters
 * that are illegal in a URI path segment (space, %, #, ?, control chars).
 * Unicode and most punctuation pass through raw.
 */
export function buildPiduxUri(serverId: string, root: string): string {
  if (!serverId) throw new Error("serverId required");
  const encoded = root
    .split("/")
    .map(encodeSegment)
    .join("/");
  return `pidux://${serverId}/${encoded}`;
}

/** Encode a single path segment with minimal percent-encoding. */
function encodeSegment(seg: string): string {
  // Encode only characters that must be percent-encoded in a URI path segment:
  // RFC 3986 pchar = unreserved / pct-encoded / sub-delims / ":" / "@"
  // We additionally must encode "/" (our separator) and "?" "#" (delimiters).
  // Everything else (including UTF-8 multi-byte) passes through.
  let out = "";
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    const code = seg.charCodeAt(i);
    if (c === "%") { out += "%25"; }
    else if (c === "?" || c === "#") { out += encodeURIComponent(c); }
    else if (code < 0x20 || code === 0x7f) { out += encodeURIComponent(c); }
    else if (c === " ") { out += "%20"; }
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
  const clean = path.replace(/\\+/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (clean.split("/").includes("..")) {
    throw new Error(`path walks outside the root it claims: ${path}`);
  }
  let best: RootedPath | undefined;
  for (const raw of roots) {
    const trimmed = ("/" + raw.replace(/\\+/g, "/").replace(/^\/+/, "").replace(/\/+$/, "")).slice(1);
    // A configured "/" would export the whole disk; the daemon refuses that,
    // and a client that honoured it would render everything.
    if (!trimmed) continue;
    if (clean === trimmed) return { root: "/" + trimmed, relpath: "." };
    if (clean.startsWith(trimmed + "/")) {
      if (!best || trimmed.length > best.root.length - 1) {
        best = { root: "/" + trimmed, relpath: clean.slice(trimmed.length + 1) };
      }
    }
  }
  if (!best) {
    throw new Error(`no configured root contains ${path} (the daemon exports: ${roots.join(", ") || "nothing"})`);
  }
  return best;
}

// ─── REST helpers ────────────────────────────────────────────────────────────

type FetchFn = (url: string, opts?: any) => Promise<Response>;

function authHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  const h: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  if (extra) Object.assign(h, extra);
  return h;
}

function makeUrl(baseUrl: string, path: string, params?: Record<string, string>): string {
  const base = baseUrl.replace(/\/+$/, "");
  let url = base + path;
  if (params && Object.keys(params).length) {
    const qs = Object.entries(params)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");
    url += (url.includes("?") ? "&" : "?") + qs;
  }
  return url;
}

async function handleResponse(res: Response): Promise<any> {
  const body = await res.json().catch(() => ({} as any));
  if (res.ok) return body;
  if (res.status === 409) {
    throw new ConflictError(
      (body as any).sha256 ?? (body as any).hash ?? "",
      (body as any).mtime ?? "",
    );
  }
  if (res.status === 403 || res.status === 401) {
    throw new PermissionError(
      (body as any).error ?? `HTTP ${res.status}`,
      res.status,
    );
  }
  throw new Error((body as any).error ?? `HTTP ${res.status}: ${res.statusText}`);
}

/** The absolute directories this server will serve (§1). */
export async function listRoots(
  fetch: FetchFn, baseUrl: string, token: string,
): Promise<string[]> {
  const url = makeUrl(baseUrl, "/api/fs/roots");
  const res = await fetch(url, { headers: authHeaders(token) });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new PermissionError(`roots: http ${res.status} ${detail.slice(0, 200)}`, res.status);
  }
  const body = (await res.json().catch(() => ({}))) as { roots?: unknown };
  if (!Array.isArray(body.roots)) {
    throw new Error("roots: unexpected response from the daemon");
  }
  return body.roots.map((r: any) => String(r?.path ?? "")).filter((p: string) => p.length > 0);
}

export async function stat(
  fetch: FetchFn, baseUrl: string, token: string, root: string, path: string,
): Promise<import("./types.ts").Entry> {
  const url = makeUrl(baseUrl, "/api/fs/stat", { root, path });
  const res = await fetch(url, { headers: authHeaders(token) });
  return handleResponse(res);
}

export async function readdir(
  fetch: FetchFn, baseUrl: string, token: string, root: string, path: string,
  includeHidden?: boolean,
): Promise<import("./types.ts").Entry[]> {
  const params: Record<string, string> = { root, path };
  if (includeHidden) params.includeHidden = "true";
  const url = makeUrl(baseUrl, "/api/fs/readdir", params);
  const res = await fetch(url, { headers: authHeaders(token) });
  const body = await handleResponse(res);
  return body.entries ?? [];
}

export async function readFile(
  fetch: FetchFn, baseUrl: string, token: string, root: string, path: string,
): Promise<import("./types.ts").FileBody> {
  const url = makeUrl(baseUrl, "/api/fs/read", { root, path });
  const res = await fetch(url, { headers: authHeaders(token) });
  return handleResponse(res);
}

export async function writeFile(
  fetch: FetchFn, baseUrl: string, token: string,
  req: import("./types.ts").WriteReq,
): Promise<import("./types.ts").WriteRes> {
  const url = makeUrl(baseUrl, "/api/fs/write");
  const res = await fetch(url, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify(req),
  });
  return handleResponse(res);
}

export async function rm(
  fetch: FetchFn, baseUrl: string, token: string,
  root: string, path: string, recursive?: boolean,
): Promise<void> {
  const url = makeUrl(baseUrl, "/api/fs/rm");
  const res = await fetch(url, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ root, path, recursive }),
  });
  await handleResponse(res);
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
  const url = makeUrl(baseUrl, "/api/fs/rename");
  const res = await fetch(url, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ root, from, to, ...(sha256 ? { sha256 } : {}) }),
  });
  await handleResponse(res);
}

export async function mkdir(
  fetch: FetchFn, baseUrl: string, token: string,
  root: string, path: string,
): Promise<void> {
  const url = makeUrl(baseUrl, "/api/fs/mkdir");
  const res = await fetch(url, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ root, path }),
  });
  await handleResponse(res);
}

export async function find(
  fetch: FetchFn, baseUrl: string, token: string,
  root: string, query: string, max?: number,
): Promise<string[]> {
  const params: Record<string, string> = { root, query };
  if (max != null) params.max = String(max);
  const url = makeUrl(baseUrl, "/api/fs/find", params);
  const res = await fetch(url, { headers: authHeaders(token) });
  const body = await handleResponse(res);
  return body.paths ?? [];
}

export async function search(
  fetch: FetchFn, baseUrl: string, token: string,
  root: string, query: string, opts?: {
    regex?: boolean; case?: boolean; include?: string; max?: number;
  },
): Promise<import("./types.ts").SearchRes> {
  const params: Record<string, string> = { root, query };
  if (opts?.regex) params.regex = "true";
  if (opts?.case) params.case = "true";
  if (opts?.include) params.include = opts.include;
  if (opts?.max != null) params.max = String(opts.max);
  const url = makeUrl(baseUrl, "/api/fs/search", params);
  const res = await fetch(url, { headers: authHeaders(token) });
  return handleResponse(res);
}
