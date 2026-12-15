/**
 * remoteFsProvider — URI translation + REST helpers for pidux://<server-id>/<path>.
 * Pure, vscode-free. Tests import this directly.
 */

// Re-exported rather than re-declared. These are CLASSES, and until now this
// file and types.ts each had their own copy with the same name — a caller that
// imported ConflictError from types.ts would never catch what this file throws.
// Structural typing forgives duplicated interfaces; it does not forgive `instanceof`.
export { ConflictError, PermissionError } from "./types.ts";
import { ConflictError, PermissionError } from "./types.ts";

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
