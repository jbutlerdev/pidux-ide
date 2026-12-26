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
  // The slash commands that session's agent offers (`pi`'s discovered ones plus the
  // built-ins the daemon maps). Read-only, and the palette needs it: without the route the
  // relay refuses the read in silence and the person can only reach commands they already
  // knew to type.
  { method: 'GET', path: /^\/api\/sessions\/[^/]+\/commands$/ },
  // What a session is blocked on. Without this the hydrate cannot ask, and a question
  // that arrives as a `session_ui` frame while nobody is connected stays invisible — the
  // agent waits for an answer no window can offer. A refusal here is silent: the fold
  // reads "no dialogs" and the pane agrees.
  { method: 'GET', path: /^\/api\/sessions\/[^/]+\/dialogs$/ },
  // The fleet-wide versions of the three hydrate reads. They exist because the pane needs
  // all of it before it can paint, and asking per session costs three requests for every
  // session the daemon knows — hundreds on a box whose sweep adopted the person's terminal
  // pi history. Read-only, and no wider than the per-session routes they replace: whoever
  // can ask for one session's changes can already ask for all of them by enumerating ids.
  { method: 'GET', path: /^\/api\/changes$/ },
  { method: 'GET', path: /^\/api\/components$/ },
  { method: 'GET', path: /^\/api\/dialogs$/ },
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

/** What a `pidux.servers` id has to look like to survive being a URI authority. */
export const URI_AUTHORITY = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * A configured `pidux.servers` entry, before it is checked.
 */
export interface ServerEntryInput {
	id?: string;
	name?: string;
	baseUrl?: string;
	token?: string;
	cfAccessClientId?: string;
	cfAccessClientSecret?: string;
}

/** A checked entry — the shape the extension keys every request by. */
export interface NormalizedServer {
	id: string;
	name: string;
	baseUrl: string;
	token: string;
	cfAccessClientId?: string;
	cfAccessClientSecret?: string;
}

/**
 * Check and canonicalise the configured servers.
 *
 * The id is lower-cased because it travels as a URI authority (`pidux://<id>/…`)
 * and vscode lowercases every authority it parses: an id configured with a
 * capital letter would be looked up under a name it does not have, so the tree
 * stays empty and search answers "nothing here" while the setting that caused it
 * reads perfectly. `name` keeps the case the human typed — only the identifier is
 * case-insensitive. Two entries folding onto one id are one server, since they
 * would answer to the same authority and the second could only shadow the first.
 *
 * The workbench parses the same setting in `piduxState.parseServers` and must
 * fold it the same way; the two layers key the same fleet by the same string.
 */
export function normalizeServerEntries(raw: readonly ServerEntryInput[] | undefined): NormalizedServer[] {
	const out: NormalizedServer[] = [];
	const seen = new Set<string>();
	for (const s of raw ?? []) {
		const id = typeof s?.id === 'string' ? s.id.trim().toLowerCase() : '';
		const baseUrl = typeof s?.baseUrl === 'string' ? s.baseUrl.trim() : '';
		// A half-configured server is worse than none: every request would fail
		// with a confusing network error instead of "check your settings". An id
		// that cannot be an authority (a space, a slash) is the same class of
		// mistake, and is dropped here rather than turning into a tree that is
		// quietly empty.
		if (!id || !URI_AUTHORITY.test(id) || !/^https?:\/\//i.test(baseUrl)) {
			continue;
		}
		if (seen.has(id)) {
			continue;
		}
		seen.add(id);
		const typed = typeof s.id === 'string' ? s.id.trim() : '';
		out.push({
			id,
			name: typeof s?.name === 'string' && s.name ? s.name : typed,
			baseUrl: baseUrl.replace(/\/+$/, ''),
			token: typeof s?.token === 'string' ? s.token : '',
			cfAccessClientId: s?.cfAccessClientId,
			cfAccessClientSecret: s?.cfAccessClientSecret,
		});
	}
	return out;
}

/**
 * The pending-dialog records from one `GET /api/sessions/{id}/dialogs` reply — or
 * `undefined`, which is not the same answer and must never be folded as if it were.
 *
 * `[]` means the daemon was asked and holds nothing, so a question the window still shows
 * is stale and has to come off. `undefined` means nobody answered: a refused route, a
 * dead socket, or a daemon older than the route. Treating that as "nothing pending" wipes
 * every question on screen at the next hydrate, which turns a version skew (an app newer
 * than its daemon, the normal state of a beta) into an agent blocked on a question no
 * window will show.
 */
export function dialogsFromReply(status: number, body: unknown): Array<Record<string, unknown>> | undefined {
	if (status < 200 || status >= 300) {
		return undefined;
	}
	if (Array.isArray(body)) {
		return body as Array<Record<string, unknown>>;
	}
	const listed = (body as { dialogs?: unknown } | undefined)?.dialogs;
	return Array.isArray(listed) ? (listed as Array<Record<string, unknown>>) : undefined;
}

/**
 * What one fleet-wide read (`GET /api/changes`, `/api/components`, `/api/dialogs`) means.
 *
 * Three answers, not two. A list is what the daemon holds — including the empty one, which
 * is a positive statement that closes whatever the pane was showing. `unknown` is nobody
 * answering: a refused route, a dead socket, a body that is not the envelope. `fallback` is
 * the one the beta channel actually produces, an app newer than its daemon: the route did
 * not exist yet, and the person's review queue must not simply vanish because of it.
 */
export type BulkRead =
	| { kind: 'list'; items: unknown[] }
	| { kind: 'fallback' }
	| { kind: 'unknown'; status: number };

export function readBulkReply(key: string, status: number, body: unknown): BulkRead {
	if (status === 404) {
		return { kind: 'fallback' };
	}
	if (status < 200 || status >= 300) {
		return { kind: 'unknown', status };
	}
	if (Array.isArray(body)) {
		return { kind: 'list', items: body };
	}
	const listed = (body as { [k: string]: unknown } | undefined)?.[key];
	return Array.isArray(listed) ? { kind: 'list', items: listed as unknown[] } : { kind: 'unknown', status };
}
