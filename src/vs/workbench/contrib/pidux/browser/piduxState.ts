/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The state the pidux panels read: the server list from `pidux.servers`, and a
 * {@link MissionState} folded from the hub frames the extension host forwards.
 *
 * There is no socket here, and that is not an oversight. The workbench renderer
 * runs under `default-src 'none'` with no `connect-src`, so a WebSocket or a
 * fetch from this process is blocked by the CSP — which is the whole reason
 * extensions own network access in this product. The extension host
 * (extensions/pidux-hub) owns the one hub connection per window and forwards
 * every frame across the command bridge; this file folds them and says when to
 * repaint. What used to live here — a second hub client with its own reconnect
 * and watchdog — duplicated logic the extension already had *and* could not
 * have worked, which the daemon's access log proved (no /ws, ever).
 *
 * Everything in here is vscode-free for the same reason the read-models are:
 * the frame-in → rows-out path is testable with `node --test`.
 */
import type { HubEvent, SessionRow } from './protocol.js';
import { type ServerLink, applyServerLink, evictPresence, initialState, reduce, removeServer, upsertServer, type MissionState } from './missionControl/reducer.js';

/** One daemon, as `pidux.servers` describes it (see extensions/pidux-hub). */
export interface ServerRef {
	readonly id: string;
	readonly baseUrl: string;
	readonly token: string;
	readonly name?: string;
}

/**
 * Validate the raw `pidux.servers` value.
 *
 * It is user JSON from settings.json: a missing id would key two servers on
 * `undefined` and merge their sessions, and a baseUrl without a scheme would
 * fail inside the extension with a message naming neither setting nor key.
 * Junk entries are dropped rather than thrown over — one typo must not blank
 * every panel — and the reason is reported for the panel's status line.
 */

/** What a `pidux.servers` id has to look like to survive being a URI authority (the
 * extension host folds and checks the same way in `normalizeServerEntries`). */
const URI_AUTHORITY = /^[a-z0-9][a-z0-9._-]*$/;

export function parseServers(raw: unknown, onProblem?: (msg: string) => void): ServerRef[] {
	const out: ServerRef[] = [];
	if (!Array.isArray(raw)) {
		if (raw !== undefined && onProblem) {
			onProblem('pidux.servers must be an array of { id, baseUrl, token }');
		}
		return out;
	}
	const seen = new Set<string>();
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') {
			onProblem?.(`pidux.servers: ignored a non-object entry ${JSON.stringify(entry)}`);
			continue;
		}
		const e = entry as Record<string, unknown>;
		// Lower-cased because the id travels as a URI authority (`pidux://<id>/…`)
		// and vscode lowercases every authority it parses — an id with a capital in
		// it would be looked up under a name it does not have. The extension host
		// folds the same setting the same way (`normalizeServerEntries` in
		// extensions/pidux-hub/src/types.ts): both layers key one fleet by one string.
		const id = typeof e.id === 'string' ? e.id.trim().toLowerCase() : '';
		const baseUrl = typeof e.baseUrl === 'string' ? e.baseUrl.trim().replace(/\/+$/, '') : '';
		const token = typeof e.token === 'string' ? e.token : '';
		if (!id || !baseUrl || !/^https?:\/\//.test(baseUrl)) {
			onProblem?.(`pidux.servers: ignored an entry needing id, an http(s) baseUrl and a token (${JSON.stringify(entry).slice(0, 80)})`);
			continue;
		}
		if (!URI_AUTHORITY.test(id)) {
			// The id becomes a URI authority (`pidux://<id>/…`), so a space or a slash
			// cannot survive the round trip. Saying so beats an empty folder three
			// screens away. The extension host applies the same rule.
			onProblem?.(`pidux.servers: ignored "${e.id}" — an id may use letters, digits, . _ and - only (${JSON.stringify(entry).slice(0, 80)})`);
			continue;
		}
		if (seen.has(id)) {
			onProblem?.(`pidux.servers: ignored a second server with the id "${id}"`);
			continue;
		}
		seen.add(id);
		out.push({ id, baseUrl, token, name: typeof e.name === 'string' && e.name ? e.name : undefined });
	}
	return out;
}

export interface PiduxStateDeps {
	now: () => number;
	setTimeout: (fn: () => void, ms: number) => unknown;
	clearTimeout: (handle: unknown) => void;
	/** Default 3000: how often local peer TTLs are swept. */
	presenceIntervalMs?: number;
}

const PRESENCE_INTERVAL_MS = 3_000;

/**
 * Folds hub frames into one {@link MissionState} and announces changes.
 *
 * A hub client would have had reconnect/backoff/liveness logic here; the
 * extension host's hubManager has had that since the beginning and tests it.
 * What is genuinely this process's business — the fold, the eviction of peers
 * nobody heard from, and "repaint only when the picture moved" — stays.
 */
export class PiduxState {
	private state: MissionState = initialState();
	private servers: readonly ServerRef[];
	private readonly deps: PiduxStateDeps;
	private readonly onDidChange: () => void;
	private presenceTimer: unknown = undefined;
	private disposed = false;
	// > 0 while a snapshot is landing: the panes are told once at the end, not once per
	// frame. See batch() for why this exists.
	private batchDepth = 0;
	private batchDirty = false;

	constructor(servers: readonly ServerRef[], deps: PiduxStateDeps, onDidChange: () => void) {
		this.servers = [...servers];
		this.deps = deps;
		this.onDidChange = onDidChange;
	}

	/** Register every server as "reconnecting" so the panels are never blank-white. */
	start(): void {
		const now = this.deps.now();
		for (const srv of this.servers) {
			this.state = upsertServer(this.state, srv.id, srv.name ?? srv.id, now);
		}
		// Peer cursors expire locally too: the daemon's snapshot is the truth, but
		// a presence_state can arrive a second late and a cursor from someone who
		// left should not stay on screen until it does.
		this.scheduleEviction();
		this.notify();
	}

	dispose(): void {
		this.disposed = true;
		if (this.presenceTimer !== undefined) {
			this.deps.clearTimeout(this.presenceTimer);
			this.presenceTimer = undefined;
		}
	}

	getState(): MissionState {
		return this.state;
	}

	/** The server list as accepted by parseServers (junk already dropped). */
	getServers(): readonly ServerRef[] {
		return this.servers;
	}

	/**
	 * Adopt a re-read `pidux.servers`. Without this a daemon the user deleted
	 * from settings keeps its sessions on screen forever, and its id stays
	 * foldable by anything that names it.
	 */
	applyServers(servers: readonly ServerRef[]): void {
		const kept = new Set(servers.map(s => s.id));
		const now = this.deps.now();
		for (const gone of this.servers) {
			if (!kept.has(gone.id)) {
				this.state = removeServer(this.state, gone.id);
			}
		}
		this.servers = [...servers];
		for (const srv of this.servers) {
			this.state = upsertServer(this.state, srv.id, srv.name ?? srv.id, now);
		}
		this.notify();
	}

	/** One hub frame from one server, straight from the extension's socket. */
	ingest(serverId: string, frame: HubEvent): void {
		if (!frame || typeof frame.type !== 'string') {
			return; // a bridge payload that is not a frame is a bug upstream, not here
		}
		this.state = reduce(this.state, frame, { serverId, now: this.deps.now() });
		this.notify();
	}

	/**
	 * Hydration: `/api/sessions` rows, folded as the `session` frames the hub
	 * itself would have sent. A window that opens after the fact would otherwise
	 * see nothing until someone starts a turn, and routing rows through the same
	 * reducer keeps one definition of what "running" or "settled" means.
	 */
	ingestRows(serverId: string, rows: readonly SessionRow[]): number {
		let accepted = 0;
		for (const row of rows) {
			const id = (row as { id?: unknown } | undefined)?.id;
			if (typeof id !== 'string' || !id) {
				continue;
			}
			this.ingest(serverId, { type: 'session', session_id: id, data: row });
			accepted++;
		}
		return accepted;
	}

	/** What the extension's socket reports about a server. */
	link(serverId: string, link: ServerLink, opts?: { latencyMs?: number | null; error?: string | null }): void {
		this.state = applyServerLink(this.state, serverId, link, this.deps.now(), opts);
		this.notify();
	}

	/**
	 * Fold a whole snapshot without repainting per frame.
	 *
	 * Hydrate is not a stream of arrivals, it is everything the daemon already holds landing
	 * together: on a real box, where the sweep has adopted the person's whole pi history, that
	 * is hundreds of sessions plus their changes, cards and blocked questions. One repaint per
	 * fold meant hundreds of full repaints of a strip that itself holds hundreds of rows —
	 * minutes of a blank pane, measured on real hardware. Batches nest, and only the outermost
	 * one decides; a batch in which nothing moved says nothing at all.
	 */
	batch<T>(work: () => T): T {
		this.batchDepth++;
		try {
			return work();
		} finally {
			this.batchDepth--;
			if (this.batchDepth === 0 && this.batchDirty) {
				this.batchDirty = false;
				this.onDidChange();
			}
		}
	}

	private notify(): void {
		if (this.batchDepth > 0) {
			this.batchDirty = true;
			return;
		}
		this.onDidChange();
	}

	private scheduleEviction(): void {
		if (this.disposed) {
			return;
		}
		this.presenceTimer = this.deps.setTimeout(() => {
			this.state = evictPresence(this.state, this.deps.now());
			this.notify();
			this.scheduleEviction();
		}, this.deps.presenceIntervalMs ?? PRESENCE_INTERVAL_MS);
	}
}
