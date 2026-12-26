/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Mission Control: fold the hub event stream of every connected piduxd into
 * the view model the strip renders (server badges, session rows, subagent
 * cards) plus the per-session bits the workbench needs (transcript ordering,
 * proposed changes, blocked ctx.ui dialog).
 *
 * Shape follows `extension/subagent.ts` (the repo's precedent for a UI-shaped
 * state machine folded out of an event stream): a total `reduce(state, event)`
 * over the contract's JSON, never mutating its arguments, plus pure
 * selectors. Transport concerns (sockets, latency probes, fetch) stay in the
 * contribution; they enter here as explicit actions with an injected clock.
 *
 * Contract notes honoured here:
 *  - `hub.Event` is `{type, session_id?, data?}`; unknown types are ignored by
 *    identity (forward compatibility is a documented promise of the schema).
 *  - there is no dedicated "compacting" frame — `/compact` reaches clients as a
 *    `user_prompt{command:"builtin"}` plus `status:"running"`, so compaction is
 *    inferred from those and cleared by `agent_settled`/idle.
 *  - the hub carries no sequence number, so idempotence is keyed on the ids the
 *    frames themselves carry (message entry id, change id, actor id) and, for
 *    `user_prompt`, on the daemon's own 1500 ms duplicate window.
 */
import type {
	Component,
	ComponentNode,
	HubEvent,
	MessageEntry,
	ProposedChange,
	SessionRow,
	SessionUiData,
	UserPromptData,
} from '../protocol.js';
import { emptyPresence, evictStale, reducePresence, type ActorState, type PresenceBook } from '../presenceOverlay/actorMap.js';

export type ServerId = string;
export type SessionKey = string;
export type ServerLink = 'connected' | 'reconnecting' | 'down';

/**
 * Whether a link transition means the window has to ask the daemon for its records
 * again.
 *
 * A reconnect is not a continuation of the socket it replaces. The hub no longer
 * drops frames on the floor — it disconnects a client it cannot write to, so the
 * loss is loud rather than silent — but anything in flight when the socket died is
 * still gone, and the pane cannot tell "nothing happened while you were away" from
 * "you were not there when it happened". The daemon's rows are the only complete
 * picture, so arriving at `connected` from anywhere else re-hydrates. Staying
 * connected does not: that would poll the daemon every time the hub re-asserts a
 * state that has not changed.
 */
export function needsRehydrateOnLink(prev: ServerLink | undefined, next: ServerLink): boolean {
	return next === 'connected' && prev !== 'connected';
}
export type SessionLife =
	| 'idle'
	| 'running'
	| 'settled'
	| 'compacting'
	| 'exited'
	| 'detached'
	| 'closed'
	| 'unknown';

/** The daemon's duplicatePrompt window — mirrored so a replayed frame cannot
 *  duplicate a prompt the way the daemon already refuses to. */
export const USER_PROMPT_DEDUPE_MS = 1500;
export const MAX_NOTIFICATIONS = 20;

export interface ServerState {
	id: ServerId;
	name: string;
	link: ServerLink;
	/** Round-trip probe in ms, measured by the contribution and injected. */
	latencyMs: number | null;
	lastEventAt: number | null;
	lastError: string | null;
}

export interface TranscriptRow {
	/** entry id for `message` frames, fingerprint for `user_prompt`. */
	key: string;
	kind: 'user' | 'agent' | 'tool' | 'system';
	text: string;
	ts: string;
	origin: 'message' | 'user_prompt';
	source?: string;
}

export interface PendingDialog {
	id: string;
	method: string;
	title?: string;
	prompt?: string;
	/** The agent's suggested answer for an input/editor dialog — kept, not guessed. */
	prefill?: string;
	options?: string[];
	placeholder?: string;
	multi?: boolean;
	requestedAt: number;
}

export interface SessionNotification {
	id: number;
	text: string;
	urgency: string;
	at: number;
}

export interface SessionState {
	key: SessionKey;
	serverId: ServerId;
	id: string;
	name: string;
	cwd: string;
	mode: string;
	executionMode: string;
	involvedStrategy: string;
	life: SessionLife;
	/** clock ms of the frame that set `life`; older frames may not overwrite it. */
	lifeAt: number;
	compacting: boolean;
	/** true while the fold is working from a pre-disconnect picture. */
	stale: boolean;
	transcript: TranscriptRow[];
	seenMessageIds: Record<string, true>;
	/**
	 * Sentences already shown as a user row, by text, with the channel that showed
	 * them. A user message reaches the panel twice by construction — once as the
	 * `user_prompt` broadcast for the send and once as the row the tailer reads out
	 * of pi's jsonl — carrying different ids, so neither id-based dedupe can see
	 * they are one sentence. Only the *cross-channel* pair collapses: someone who
	 * sends the same words twice over is two messages, and the panel must show two.
	 */
	seenUserTexts: Record<string, TranscriptRow['origin']>;
	lastUserPrompt: { text: string; source: string; at: number } | null;
	changes: Record<string, ProposedChange>;
	changeOrder: string[];
	components: Record<string, Component>;
	dialog: PendingDialog | null;
	notifications: SessionNotification[];
	presence: PresenceBook;
	lastActiveAt: string | null;
	/**
	 * From the hydrate row: what it runs on and how far along it is. Live frames
	 * do not carry them, so they only ever improve, never regress to null/0.
	 * Without them a row can say nothing about a session except its path, which is
	 * what made the strip read as an unreadable file listing.
	 */
	model: string | null;
	messageCount: number;
	/**
	 * Absolute path of pi's jsonl on the daemon host, null until the daemon finds
	 * it. Null is a diagnosis, not an absence: a session whose file was never
	 * located reports zero messages while still answering prompts, and a panel
	 * that said "no messages yet" there would be lying.
	 */
	sessionFile: string | null;
	/** bumped on every change to this session so views can diff cheaply. */
	revision: number;
}

export interface MissionState {
	servers: Record<ServerId, ServerState>;
	sessions: Record<SessionKey, SessionState>;
	/** monotonic clamp of the injected clock. */
	clock: number;
	notificationSeq: number;
}

export interface ReduceContext {
	serverId: ServerId;
	/** client clock, ms. Required: no wall clock is read inside this module. */
	now: number;
	/** the frame's own timestamp when the caller knows it (replayed backlog,
	 *  server ts). Used only to reject out-of-order status frames. */
	at?: number;
}

export function initialState(): MissionState {
	return { servers: {}, sessions: {}, clock: 0, notificationSeq: 0 };
}

export function sessionKey(serverId: ServerId, sessionId: string): SessionKey {
	return `${serverId}\u0000${sessionId}`;
}

export function touchSession(state: MissionState, serverId: ServerId, sessionId: string): MissionState {
	const key = sessionKey(serverId, sessionId);
	if (state.sessions[key]) {
		return state;
	}
	return {
		...state,
		sessions: {
			...state.sessions,
			[key]: {
				key,
				serverId,
				id: sessionId,
				name: sessionId,
				cwd: '',
				mode: '',
				executionMode: 'auto',
				involvedStrategy: 'virtual',
				life: 'unknown',
				lifeAt: 0,
				compacting: false,
				stale: false,
				transcript: [],
				seenMessageIds: {},
				seenUserTexts: {},
				lastUserPrompt: null,
				changes: {},
				changeOrder: [],
				components: {},
				dialog: null,
				notifications: [],
				presence: emptyPresence(),
				lastActiveAt: null,
				model: null,
				messageCount: 0,
				sessionFile: null,
				revision: 0,
			},
		},
	};
}

function bump(s: SessionState): SessionState {
	return { ...s, revision: s.revision + 1 };
}

// ─── reducer ─────────────────────────────────────────────────────────────────

/**
 * Fold one hub frame. Returns the same object when the frame changes nothing
 * (unknown types, duplicates, out-of-order status) so callers can cheaply
 * decide whether to re-render.
 */
export function reduce(state: MissionState, ev: HubEvent, ctx: ReduceContext): MissionState {
	if (!ctx || !ctx.serverId) {
		throw new Error('reduce requires a serverId in the context');
	}
	const now = Math.max(ctx.now, state.clock);
	const at = ctx.at !== undefined ? ctx.at : now;
	let next: MissionState = state.clock === now ? state : { ...state, clock: now };

	// Every frame is evidence the socket is alive (and a no-op frame must stay a
	// no-op, so only write when the stamp actually moves).
	if (ev.type !== 'ping' && next.servers[ctx.serverId]?.link === 'connected' && next.servers[ctx.serverId].lastEventAt !== now) {
		next = { ...next, servers: { ...next.servers, [ctx.serverId]: { ...next.servers[ctx.serverId], lastEventAt: now } } };
	}

	switch (ev.type) {
		case 'ping':
		case 'cron_changed':
			return next; // heartbeat / irrelevant to this view model

		case 'status': {
			const data = (ev.data ?? {}) as { status?: string };
			return setLife(next, ctx, ev.session_id, mapStatus(data.status), at, now, { compacting: false });
		}

		case 'agent_settled':
			return setLife(next, ctx, ev.session_id, 'settled', at, now, { compacting: false });

		case 'session': {
			const row = ev.data as SessionRow;
			if (!row?.id) {
				return next;
			}
			const key = sessionKey(ctx.serverId, row.id);
			next = touchSession(next, ctx.serverId, row.id);
			const prev = next.sessions[key];
			const patched: SessionState = {
				...prev,
				name: row.name ?? prev.name,
				cwd: row.cwd || prev.cwd,
				mode: row.mode || prev.mode,
				executionMode: row.execution_mode || prev.executionMode,
				involvedStrategy: row.involved_strategy || prev.involvedStrategy,
				lastActiveAt: row.last_active_at || prev.lastActiveAt,
				model: row.model ?? prev.model,
				messageCount: row.message_count ?? prev.messageCount,
				sessionFile: row.session_file ?? prev.sessionFile,
				stale: false,
			};
			// A row only speaks for `status` before any live frame has (late
			// joiner hydration) — except terminal states, which are the
			// authoritative "the process is gone" signal.
			if (prev.lifeAt === 0 || isTerminal(mapStatus(row.status))) {
				patched.life = mapStatus(row.status);
				patched.lifeAt = at;
			}
			if (patched.life === 'compacting' || patched.life === 'running') {
				patched.compacting = rowCompacting(row, prev);
			}
			next = { ...next, sessions: { ...next.sessions, [key]: bump(patched) } };
			return next;
		}

		case 'message': {
			const entry = ev.data as MessageEntry;
			const sessionId = ev.session_id;
			if (!sessionId || !entry?.id) {
				return next;
			}
			const key = sessionKey(ctx.serverId, sessionId);
			next = touchSession(next, ctx.serverId, sessionId);
			const prev = next.sessions[key];
			if (prev.seenMessageIds[entry.id]) {
				return next; // duplicate delivery — idempotent
			}
			const row: TranscriptRow = {
				key: entry.id,
				kind: kindOf(entry),
				text: entryText(entry),
				ts: entry.timestamp ?? '',
				origin: 'message',
			};
			const textKey = row.kind === 'user' ? `utext:${row.text}` : undefined;
			if (textKey && prev.seenUserTexts[textKey] === 'user_prompt') {
				return next; // the send's own broadcast already showed this sentence
			}
			const patched: SessionState = {
				...prev,
				seenMessageIds: { ...prev.seenMessageIds, [entry.id]: true },
				seenUserTexts: textKey ? { ...prev.seenUserTexts, [textKey]: 'message' } : prev.seenUserTexts,
				// Out-of-order entries (tailer races, replay after reconnect) land
				// in the right place because the transcript is ordered by ts, id —
				// never by arrival.
				transcript: insertOrdered(prev.transcript, row),
				stale: false,
			};
			next = { ...next, sessions: { ...next.sessions, [key]: bump(patched) } };
			return next;
		}

		case 'user_prompt': {
			const sessionId = ev.session_id;
			const data = ev.data as UserPromptData | undefined;
			if (!sessionId || !data || typeof data.text !== 'string') {
				return next;
			}
			const key = sessionKey(ctx.serverId, sessionId);
			next = touchSession(next, ctx.serverId, sessionId);
			const prev = next.sessions[key];
			const source = data.source ?? 'remote';
			if (prev.lastUserPrompt && prev.lastUserPrompt.text === data.text
				&& prev.lastUserPrompt.source === source
				&& now - prev.lastUserPrompt.at < USER_PROMPT_DEDUPE_MS) {
				return next; // duplicate echo of the same send
			}
			const textKey = `utext:${data.text}`;
			if (prev.seenUserTexts[textKey] === 'message') {
				return next; // the tailed jsonl already showed this sentence
			}
			const row: TranscriptRow = {
				key: `up:${data.text}:${source}:${prev.lastUserPrompt ? prev.lastUserPrompt.at + 1 : 0}`,
				kind: 'user',
				text: data.text,
				ts: '',
				origin: 'user_prompt',
				source,
			};
			const compact = isCompactCommand(data);
			const patched: SessionState = {
				...prev,
				transcript: [...prev.transcript, row],
				seenUserTexts: { ...prev.seenUserTexts, [textKey]: 'user_prompt' },
				lastUserPrompt: { text: data.text, source, at: now },
				stale: false,
			};
			if (compact) {
				patched.compacting = true;
				patched.life = 'compacting';
				patched.lifeAt = at;
			}
			next = { ...next, sessions: { ...next.sessions, [key]: bump(patched) } };
			return next;
		}

		case 'proposed_change': {
			const change = ev.data as ProposedChange;
			const sessionId = ev.session_id ?? change?.session_id;
			if (!sessionId || !change?.id) {
				return next;
			}
			const key = sessionKey(ctx.serverId, sessionId);
			next = touchSession(next, ctx.serverId, sessionId);
			const prev = next.sessions[key];
			const known = prev.changes[change.id];
			const changes = { ...prev.changes, [change.id]: change };
			// Same id, new state (pending → applied): replace in place so the
			// review list does not reshuffle; a genuinely new change appends.
			const changeOrder = known ? prev.changeOrder : [...prev.changeOrder, change.id];
			next = { ...next, sessions: { ...next.sessions, [key]: bump({ ...prev, changes, changeOrder, stale: false }) } };
			return next;
		}

		case 'component': {
			const c = ev.data as Component;
			const sessionId = ev.session_id;
			if (!sessionId || !c?.id) {
				return next;
			}
			const key = sessionKey(ctx.serverId, sessionId);
			next = touchSession(next, ctx.serverId, sessionId);
			const prev = next.sessions[key];
			next = {
				...next,
				sessions: { ...next.sessions, [key]: bump({ ...prev, components: { ...prev.components, [c.id]: c }, stale: false }) },
			};
			return next;
		}

		case 'component_remove': {
			const data = (ev.data ?? {}) as { id?: string };
			const sessionId = ev.session_id;
			if (!sessionId || !data.id) {
				return next;
			}
			const key = sessionKey(ctx.serverId, sessionId);
			const prev = next.sessions[key];
			if (!prev?.components[data.id]) {
				return next;
			}
			const components = { ...prev.components };
			delete components[data.id];
			next = { ...next, sessions: { ...next.sessions, [key]: bump({ ...prev, components }) } };
			return next;
		}

		case 'session_ui': {
			const sessionId = ev.session_id;
			const data = ev.data as SessionUiData | undefined;
			if (!sessionId || !data?.method) {
				return next;
			}
			const key = sessionKey(ctx.serverId, sessionId);
			next = touchSession(next, ctx.serverId, sessionId);
			const prev = next.sessions[key];
			if (data.method === 'ui_resolved') {
				if (!prev.dialog) {
					return next;
				}
				next = { ...next, sessions: { ...next.sessions, [key]: bump({ ...prev, dialog: null }) } };
				return next;
			}
			if (data.method === 'notify') {
				const text = data.message ?? data.text ?? '';
				if (!text) {
					return next;
				}
				const n: SessionNotification = {
					id: next.notificationSeq + 1,
					text,
					urgency: data.urgency ?? 'normal',
					at: now,
				};
				next = {
					...next,
					notificationSeq: n.id,
					sessions: {
						...next.sessions,
						[key]: bump({ ...prev, notifications: [n, ...prev.notifications].slice(0, MAX_NOTIFICATIONS), stale: false }),
					},
				};
				return next;
			}
			// extension_ui_request relay: the whole record is forwarded, so the
			// dialog's own `id` is the correlation token for the answer.
			if (!data.id) {
				return next;
			}
			const dialog: PendingDialog = {
				id: data.id,
				method: data.method,
				title: data.title,
				// `message` because that is what pi writes for a confirm; a confirm
				// rendered without its question is worse than one that never appeared.
				prompt: data.prompt ?? data.text ?? data.message,
				prefill: data.prefill,
				options: data.options,
				placeholder: data.placeholder,
				multi: data.multi,
				requestedAt: now,
			};
			next = { ...next, sessions: { ...next.sessions, [key]: bump({ ...prev, dialog, stale: false }) } };
			return next;
		}

		case 'presence_update':
		case 'presence_state': {
			const sessionId = ev.session_id;
			if (!sessionId) {
				return next;
			}
			const key = sessionKey(ctx.serverId, sessionId);
			next = touchSession(next, ctx.serverId, sessionId);
			const prev = next.sessions[key];
			// The payload is the event itself (§3's top-level shape). Accepting a
			// data-wrapped frame as well would keep a silent second spelling of the
			// same protocol alive, which is how this fold stopped working in the
			// first place, so the daemon's shape is the only one.
			const presence = reducePresence(prev.presence, { type: ev.type, data: ev }, now);
			next = { ...next, sessions: { ...next.sessions, [key]: bump({ ...prev, presence, stale: false }) } };
			return next;
		}

		default:
			return next; // unknown frame type: ignore, never throw
	}
}

function setLife(
	state: MissionState,
	ctx: ReduceContext,
	sessionId: string | undefined,
	life: SessionLife,
	at: number,
	now: number,
	extra: Partial<SessionState>
): MissionState {
	if (!sessionId) {
		return state;
	}
	const key = sessionKey(ctx.serverId, sessionId);
	let next = touchSession(state, ctx.serverId, sessionId);
	const prev = next.sessions[key];
	// Out-of-order status: a frame carrying an older timestamp than the one we
	// already applied must not resurrect "running" after "settled".
	if (prev.lifeAt > at) {
		return state.clock === now ? state : { ...state, clock: now };
	}
	next = {
		...next,
		sessions: { ...next.sessions, [key]: bump({ ...prev, ...extra, life, lifeAt: at, stale: false }) },
	};
	return next;
}

function mapStatus(status: string | undefined | null): SessionLife {
	switch (status) {
		case 'idle':
		case 'running':
		case 'exited':
		case 'detached':
		case 'closed':
			return status;
		default:
			return 'unknown';
	}
}

function isTerminal(life: SessionLife): boolean {
	return life === 'exited' || life === 'detached' || life === 'closed';
}

function rowCompacting(row: SessionRow, prev: SessionState): boolean {
	// Only a live compact keeps the flag set; the row itself never says so, so
	// default to the previous value (see the header note about /compact).
	return prev.compacting;
}

function isCompactCommand(data: UserPromptData): boolean {
	if (data.command !== 'builtin') {
		return false;
	}
	const first = data.text.trim().split(/\s+/)[0] ?? '';
	return first.toLowerCase() === '/compact';
}

function kindOf(entry: MessageEntry): TranscriptRow['kind'] {
	const role = entry.message?.role;
	switch (role) {
		case 'user':
			return 'user';
		case 'assistant':
			return 'agent';
		case 'tool':
		case 'toolResult':
			return 'tool';
		default:
			return 'system';
	}
}

/** Mirrors ingest's RoleText so the workbench transcript previews match the
 *  app's (text blocks joined, tools/images as chips, thinking hidden). */
function entryText(entry: MessageEntry): string {
	const content = entry.message?.content;
	if (content === undefined || content === null) {
		return '';
	}
	if (typeof content === 'string') {
		return content;
	}
	const parts: string[] = [];
	for (const block of content) {
		switch (block?.type) {
			case 'text':
				if (block.text) {
					parts.push(block.text);
				}
				break;
			case 'thinking':
				break;
			case 'toolCall':
			case 'toolUse':
				parts.push(`⟨tool:${block.name ?? '?'}⟩`);
				break;
			case 'image':
				parts.push('⟨image⟩');
				break;
			default:
				if (block?.text) {
					parts.push(block.text);
				}
		}
	}
	return parts.join('\n');
}

function insertOrdered(rows: TranscriptRow[], row: TranscriptRow): TranscriptRow[] {
	// shortcut: linear scan; the transcript is paged by the caller (GET
	// /messages before/after), so a session's live window stays small. Upgrade
	// to a balanced structure if the strip ever keeps a whole history.
	let i = rows.length;
	while (i > 0) {
		const prev = rows[i - 1];
		if (cmpRow(prev, row) <= 0) {
			break;
		}
		i--;
	}
	const out = rows.slice();
	out.splice(i, 0, row);
	return out;
}

function cmpRow(a: TranscriptRow, b: TranscriptRow): number {
	if (a.ts !== b.ts) {
		return a.ts < b.ts ? -1 : 1;
	}
	return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

// ─── transport actions (contribution-side, injected clock) ──────────────────

export function upsertServer(
	state: MissionState,
	id: ServerId,
	name: string,
	now: number
): MissionState {
	const prev = state.servers[id];
	return {
		...state,
		clock: Math.max(now, state.clock),
		servers: {
			...state.servers,
			[id]: prev
				? { ...prev, name: name || prev.name }
				: { id, name: name || id, link: 'reconnecting', latencyMs: null, lastEventAt: null, lastError: null },
		},
	};
}

export function applyServerLink(
	state: MissionState,
	id: ServerId,
	link: ServerLink,
	now: number,
	opts?: { latencyMs?: number | null; error?: string | null }
): MissionState {
	const prev = state.servers[id] ?? { id, name: id, link, latencyMs: null, lastEventAt: null, lastError: null };
	const servers = {
		...state.servers,
		[id]: {
			...prev,
			link,
			latencyMs: opts?.latencyMs !== undefined ? opts.latencyMs : prev.latencyMs,
			lastError: opts?.error !== undefined ? opts.error : prev.lastError,
		},
	};
	let sessions = state.sessions;
	if (link !== 'connected') {
		// Disconnect mid-turn: the turn's outcome is now unknown. Keep the last
		// known life (the badge shows it greyed) and flag it; `reduce` clears the
		// flag as soon as any frame for that session arrives after the reconnect.
		sessions = {};
		for (const [key, s] of Object.entries(state.sessions)) {
			sessions[key] = s.serverId === id && (s.life === 'running' || s.life === 'compacting')
				? { ...s, stale: true }
				: s;
		}
	}
	return { ...state, clock: Math.max(now, state.clock), servers, sessions };
}

/** Drop every trace of a server (config removed). */
export function removeServer(state: MissionState, id: ServerId): MissionState {
	const servers = { ...state.servers };
	delete servers[id];
	const sessions: Record<SessionKey, SessionState> = {};
	for (const [key, s] of Object.entries(state.sessions)) {
		if (s.serverId !== id) {
			sessions[key] = s;
		}
	}
	return { ...state, servers, sessions };
}

/** Run every presence book's TTL. Call on a timer with the same injected clock. */
export function evictPresence(state: MissionState, now: number): MissionState {
	let changed = false;
	const sessions: Record<SessionKey, SessionState> = {};
	for (const [key, s] of Object.entries(state.sessions)) {
		const presence = evictStale(s.presence, now);
		if (presence !== s.presence) {
			changed = true;
			sessions[key] = { ...s, presence };
		} else {
			sessions[key] = s;
		}
	}
	return changed ? { ...state, sessions } : state;
}

// ─── dialog correlation ─────────────────────────────────────────────────────

export function getSession(state: MissionState, serverId: ServerId, sessionId: string): SessionState | undefined {
	return state.sessions[sessionKey(serverId, sessionId)];
}

/**
 * A client answer only matches the dialog that is currently blocked. A late
 * response for an already-resolved dialog (or for a different `id`) must not
 * clear the badge for the next one — `POST /api/sessions/{id}/ui` would just
 * forward it into the child's stdin and confuse the extension.
 */
export function isStaleDialogResponse(state: MissionState, serverId: ServerId, sessionId: string, dialogId: string): boolean {
	const s = getSession(state, serverId, sessionId);
	return !s || !s.dialog || s.dialog.id !== dialogId;
}

export function resolveDialog(
	state: MissionState,
	serverId: ServerId,
	sessionId: string,
	dialogId: string
): { state: MissionState; matched: boolean } {
	const key = sessionKey(serverId, sessionId);
	const s = state.sessions[key];
	if (!s?.dialog || s.dialog.id !== dialogId) {
		return { state, matched: false };
	}
	return {
		state: { ...state, sessions: { ...state.sessions, [key]: bump({ ...s, dialog: null }) } },
		matched: true,
	};
}

// ─── selectors (the read model) ─────────────────────────────────────────────

export interface ServerBadge {
	serverId: ServerId;
	name: string;
	link: ServerLink;
	tone: 'ok' | 'warn' | 'error';
	label: string;
	latencyMs: number | null;
	sessionCount: number;
	/** at least one session is doing something. */
	attention: boolean;
	/** any session whose state may be pre-disconnect. */
	stale: boolean;
}

export function serverBadge(state: MissionState, id: ServerId): ServerBadge | undefined {
	const srv = state.servers[id];
	if (!srv) {
		return undefined;
	}
	let sessionCount = 0;
	let attention = false;
	let stale = false;
	for (const s of Object.values(state.sessions)) {
		if (s.serverId !== id) {
			continue;
		}
		sessionCount++;
		if (s.life === 'running' || s.life === 'compacting') {
			attention = true;
		}
		stale = stale || s.stale;
	}
	const tone: ServerBadge['tone'] = srv.link === 'connected' ? 'ok' : srv.link === 'reconnecting' ? 'warn' : 'error';
	const label = srv.link === 'connected' && srv.latencyMs !== null
		? `${srv.name} · ${Math.round(srv.latencyMs)}ms`
		: srv.name;
	return { serverId: id, name: srv.name, link: srv.link, tone, label, latencyMs: srv.latencyMs, sessionCount, attention, stale };
}

const SERVER_ATTENTION_RANK = 0;
const LINK_RANK: Record<ServerLink, number> = { connected: 1, reconnecting: 2, down: 3 };

/** Strip order: anything still working first, then by link health, then
 *  alphabetically so badges never shuffle between renders. */
export function orderServers(state: MissionState): ServerId[] {
	return Object.keys(state.servers).sort((a, b) => {
		const A = serverBadge(state, a)!;
		const B = serverBadge(state, b)!;
		const ra = A.attention ? SERVER_ATTENTION_RANK : LINK_RANK[A.link];
		const rb = B.attention ? SERVER_ATTENTION_RANK : LINK_RANK[B.link];
		if (ra !== rb) {
			return ra - rb;
		}
		const na = A.name.toLowerCase();
		const nb = B.name.toLowerCase();
		if (na !== nb) {
			return na < nb ? -1 : 1;
		}
		return a < b ? -1 : a > b ? 1 : 0;
	});
}

const LIFE_RANK: Record<SessionLife, number> = {
	compacting: 0,
	running: 1,
	settled: 2,
	idle: 3,
	unknown: 4,
	exited: 5,
	detached: 6,
	closed: 7,
};

/** Session strip order inside one server: busy first, then most recently
 *  active, then id — stable so a row never jumps under the pointer. */
export function orderSessions(state: MissionState, serverId: ServerId): SessionState[] {
	const rows = Object.values(state.sessions).filter(s => s.serverId === serverId);
	return rows.sort((a, b) => {
		if (LIFE_RANK[a.life] !== LIFE_RANK[b.life]) {
			return LIFE_RANK[a.life] - LIFE_RANK[b.life];
		}
		const la = a.lastActiveAt ?? '';
		const lb = b.lastActiveAt ?? '';
		if (la !== lb) {
			return la < lb ? 1 : -1;
		}
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
	});
}

export interface SubagentCard {
	id: string;
	serverId: ServerId;
	sessionId: string;
	name: string;
	source: 'presence' | 'thread';
	status: 'running' | 'idle' | 'done';
	file: string | null;
	color: string;
	lastSeenAt: number;
	collapsed: boolean;
	progress?: { done: number; total: number };
}

/**
 * Subagent cards.
 *
 * Two contract-visible sources, merged by id:
 *  - `presence` — §3's synthetic `kind:"agent"` actor (`agent:<session_id>`),
 *    published while the session's agent is touching files. This is the card's
 *    life signal: it appears on activity and vanishes with the actor (the
 *    daemon evicts at 90s and republishes `presence_state`).
 *  - `thread` — the COMPONENTS.md primitive for "nested chat / subagents". A
 *    publisher (the subagent extension, the daemon) states what *is*, so a
 *    `thread` with a done `status-chip` is done and `collapsed:true` is idle.
 */
export function foldSubagents(state: MissionState, serverId?: ServerId): SubagentCard[] {
	const cards: SubagentCard[] = [];
	for (const s of Object.values(state.sessions)) {
		if (serverId && s.serverId !== serverId) {
			continue;
		}
		const busy = s.life === 'running' || s.life === 'compacting';
		for (const a of Object.values(s.presence.actors)) {
			if (a.actor.kind !== 'agent') {
				continue;
			}
			cards.push({
				id: `${s.key}\u0000p:${a.actor.id}`,
				serverId: s.serverId,
				sessionId: s.id,
				name: a.actor.name,
				source: 'presence',
				status: busy ? 'running' : 'idle',
				file: a.file,
				color: s.presence.colorOf[a.actor.id] ?? '#7aa2f7',
				lastSeenAt: a.lastSeenAt,
				collapsed: false,
			});
		}
		for (const comp of Object.values(s.components)) {
			for (const thread of threadsOf(comp.tree)) {
				const chip = findDescendant(thread, n => n.type === 'status-chip'
					&& (n.text ?? '').toLowerCase() === 'done');
				const progress = findDescendant(thread, n => n.type === 'progress');
				cards.push({
					id: `${s.key}\u0000t:${comp.id}:${thread.title ?? thread.text ?? ''}`,
					serverId: s.serverId,
					sessionId: s.id,
					name: thread.title ?? thread.text ?? 'subagent',
					source: 'thread',
					status: chip ? 'done' : busy && !thread.collapsed ? 'running' : 'idle',
					file: null,
					color: '#bb9af7',
					lastSeenAt: Date.parse(comp.updated_at) || 0,
					collapsed: !!thread.collapsed,
					progress: progress && typeof progress.value === 'number'
						? { done: progress.value, total: progress.max ?? 1 }
						: undefined,
				});
			}
		}
	}
	return cards.sort((a, b) => {
		const ra = STATUS_RANK[a.status];
		const rb = STATUS_RANK[b.status];
		if (ra !== rb) {
			return ra - rb;
		}
		if (a.lastSeenAt !== b.lastSeenAt) {
			return b.lastSeenAt - a.lastSeenAt;
		}
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
	});
}

const STATUS_RANK: Record<SubagentCard['status'], number> = { running: 0, idle: 1, done: 2 };

function threadsOf(node: ComponentNode | undefined): ComponentNode[] {
	if (!node) {
		return [];
	}
	const out: ComponentNode[] = node.type === 'thread' ? [node] : [];
	for (const child of node.children ?? []) {
		out.push(...threadsOf(child));
	}
	for (const tab of node.tabs ?? []) {
		for (const child of tab.children ?? []) {
			out.push(...threadsOf(child));
		}
	}
	return out;
}

function findDescendant(node: ComponentNode, pred: (n: ComponentNode) => boolean): ComponentNode | undefined {
	if (pred(node)) {
		return node;
	}
	for (const child of node.children ?? []) {
		const hit = findDescendant(child, pred);
		if (hit) {
			return hit;
		}
	}
	return undefined;
}

export function pendingChanges(state: MissionState, serverId: ServerId, sessionId: string): ProposedChange[] {
	const s = getSession(state, serverId, sessionId);
	if (!s) {
		return [];
	}
	return s.changeOrder.map(id => s.changes[id]).filter((c): c is ProposedChange => !!c);
}

export function actorFor(state: MissionState, serverId: ServerId, sessionId: string, actorId: string): ActorState | undefined {
	return getSession(state, serverId, sessionId)?.presence.actors[actorId];
}
