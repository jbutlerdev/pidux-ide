/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Shared types for the pidux-hub extension. No vscode imports here.
 */

// ─── Server descriptor ───────────────────────────────────────────────────────

export interface Server {
  id: string;
  name: string;
  baseUrl: string;
  token: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
}

// ─── Hub event (wire frame) ─────────────────────────────────────────────────

export interface HubEvent {
  type: string;
  session_id?: string;
  data?: unknown;
}

// ─── Filesystem types (protocol-v2 §1) ───────────────────────────────────────

export interface Entry {
  path: string;
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
  mtime: string;
  sha256?: string;
}

export interface FileBody {
  path: string;
  text: string;
  sha256: string;
  mtime: string;
}

export interface WriteReq {
  root: string;
  path: string;
  text: string;
  sha256?: string;
  mkdir?: boolean;
}

export interface WriteRes {
  ok: true;
  sha256: string;
  mtime: string;
}

export interface Hit {
  path: string;
  line: number;
  column: number;
  text: string;
  // No `preview`: the daemon sends the matched line as `text` and nothing
  // else, so a second, never-populated preview field was speculative surface.
}

export interface SearchRes {
  result: Hit[];
  limitReached: boolean;
}

export interface FindRes {
  paths: string[];
}

// ─── LSP types (protocol-v2 §2) ──────────────────────────────────────────────

export interface LspEnsureReq {
  cmd: string;
  args?: string[];
  cwd: string;
  languages: string[];
}

export interface LspEnsureRes {
  lsp_id: string;
  reused: boolean;
  languages: string[];
}

// ─── Errors ──────────────────────────────────────────────────────────────────

export class ConflictError extends Error {
  readonly serverSha256: string;
  readonly serverMtime: string;
  constructor(sha256: string, mtime: string) {
    super('conflict: file changed on server');
    this.name = 'ConflictError';
    this.serverSha256 = sha256;
    this.serverMtime = mtime;
  }
}

export class PermissionError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'PermissionError';
    this.status = status;
  }
}

// ─── FIM types ───────────────────────────────────────────────────────────────

export interface FimContext {
  prefix: string;
  suffix: string;
  workspace: string[];
}

export interface FimOptions {
  /** Neighbouring files to include (default 5) */
  maxNeighbours?: number;
  /** Total byte budget for workspace context (default 32768) */
  byteBudget?: number;
  /** Debounce in ms (default 90) */
  debounceMs?: number;
  /** Model name for the completion request */
  model?: string;
  /** Max tokens to generate */
  maxTokens?: number;
  /** Stop sequences */
  stop?: string[];
}

/**
 * The bridge's privileged surface, as a closed set.
 *
 * `pidux._bridge.request` performs a request with the user's bearer token, and
 * `executeCommand` is callable by *any* extension in the host — so an
 * open-ended "any `/api/` path" relay is a prompt-injection primitive against
 * running agents and a way to apply proposed changes nobody approved. The
 * panels need exactly these routes, so these are the only ones accepted.
 *
 * Session ids cannot contain `/` (encodeURIComponent escapes it) and the
 * patterns are anchored, so neither traversal nor a query-string smuggle can
 * widen them.
 */
const BRIDGE_ROUTES: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: 'GET', path: /^\/api\/sessions$/ },
  { method: 'GET', path: /^\/api\/sessions\/[^/]+\/changes$/ },
  // The transcript the daemon parsed out of pi's jsonl. Read-only, and no wider a
  // door than /changes: an extension that can already drive the agent with
  // /prompt can read what it said. The panels need it because hub frames only
  // carry what happened while the window was open.
  { method: 'GET', path: /^\/api\/sessions\/[^/]+\/messages$/ },
  // Declarative UI: the panels must be able to redraw an agent's cards from the
  // daemon (the hub replays nothing) and to answer a button on one. Refusing
  // these is what left a component a picture — and the click fell through to the
  // dialog route, where the daemon could never match the id.
  { method: 'GET', path: /^\/api\/sessions\/[^/]+\/components$/ },
  { method: 'POST', path: /^\/api\/sessions\/[^/]+\/component_action$/ },
  // "Is there a newer pidux-ide?" The daemon answers it — it already phones
  // GitHub for its own self-update — so the client gains no destination nobody
  // configured. Read-only and version-shaped: nothing user data travels.
  { method: 'GET', path: /^\/api\/update\/ide$/ },
  { method: 'GET', path: /^\/api\/fs\/roots$/ },
  {
    method: 'POST',
    path: /^\/api\/sessions\/[^/]+\/(?:prompt|abort|ui|changes\/(?:apply|reject|steer))$/,
  },
  // PUT, not POST: the daemon registers `PUT /api/sessions/{id}/mode`. Listing it
  // as POST (as this did) means the mode switch is refused by the relay and no
  // caller — panel or palette — can ever change a session's execution mode.
  { method: 'PUT', path: /^\/api\/sessions\/[^/]+\/mode$/ },
  // Starting a session is the one POST not scoped to an existing id, so it is
  // worth stating why it is no wider a door than `prompt`: an extension that
  // could already drive a running agent can already make the agent act, and the
  // daemon owns what `cwd` means (it validates the path against its own roots).
  // The panels only offer it for a folder the window already has open.
  { method: 'POST', path: /^\/api\/sessions$/ },
];

/** Why this request is not something the panels are allowed to ask for — undefined if it is. */
export function bridgeRequestError(request: {
  method?: unknown;
  path?: unknown;
}): string | undefined {
  const method = request?.method;
  const path = request?.path;
  if (typeof method !== 'string' || typeof path !== 'string') {
    return 'a bridge request needs a string method and path';
  }
  if (!path.startsWith('/api/')) {
    // A relative or absolute URL here means a builder was bypassed, and
    // fetching it with the bearer token would send the token somewhere the
    // settings never named.
    return `refusing to fetch ${path}`;
  }
  return BRIDGE_ROUTES.some((route) => route.method === method && route.path.test(path))
    ? undefined
    : `${method} ${path} is not a route the panels may request`;
}

/**
 * The query string for a bridge request, built in one place: `path` stays the
 * bare route so {@link bridgeRequestError} can keep refusing anything carrying a
 * `?`, and the values are encoded here rather than by whoever built the request.
 */
export function querySuffix(query: Record<string, string | number> | undefined): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query ?? {})) {
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

/**
 * The injectable fetch the modules call. `opts` is opaque because nothing here
 * reads it — the tests hand in a fake and assert on what came out.
 */
export type FetchFn = (url: string, opts?: unknown) => Promise<Response>;
