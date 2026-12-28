/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Multiplayer presence: the actor map, per-file grouping, remote-cursor
 * decorations and stable colour assignment.
 *
 * Pure: every function takes its clock (`now`) and returns new state. The
 * only frames understood are §3's `presence_update` and `presence_state`;
 * anything else is returned untouched (identity), so forward-compatible
 * frames cannot break the overlay.
 */

import type {
	PresenceActor,
	PresenceStateActor,
	PresenceStateData,
	PresenceUpdateData,
	TextPos,
	TextSelection,
} from '../protocol.js';
import {
	type Viewport,
	type WireViewport,
	clampViewportToLines,
	mergeViewport,
	normalizeViewport,
	toWireViewport,
} from './presenceViewport.js';

/** §3: an actor is evicted after 60s of silence… */
export const PRESENCE_TTL_MS = 60_000;
/** …and synthetic agent actors are published for 90s. */
export const AGENT_TTL_MS = 90_000;

export interface ActorState {
	actor: PresenceActor;
	file: string | null;
	cursor: TextPos | null;
	selection: TextSelection | null;
	following: string | null;
	/** what the actor can see, not where the caret is; null = never reported. */
	viewport: Viewport | null;
	/** ms, from the injected clock — never Date.now() inside this module. */
	lastSeenAt: number;
}

export interface PresenceBook {
	/** by actor id */
	actors: Record<string, ActorState>;
	/** sticky actor id → colour, never revoked while the book lives, so a
	 *  reconnecting peer keeps the colour the user already learned. */
	colorOf: Record<string, string>;
	/** set once the first `presence_state` snapshot has been applied: until
	 *  then we only ever have deltas and must not invent absences. */
	sawSnapshot: boolean;
	lastSnapshotAt: number | null;
}

export function emptyPresence(): PresenceBook {
	return { actors: {}, colorOf: {}, sawSnapshot: false, lastSnapshotAt: null };
}

/** Palette used when a peer arrives with no `actor.color`. */
export const PRESENCE_PALETTE: readonly string[] = [
	'#7aa2f7', '#9ece6a', '#e0af68', '#f7768e',
	'#bb9af7', '#2ac3de', '#ff9e64', '#73daca',
];

export function ttlFor(actor: PresenceActor): number {
	return actor.kind === 'agent' ? AGENT_TTL_MS : PRESENCE_TTL_MS;
}

/**
 * Assign the colour for `actorId`.
 *
 * Order: sticky → the peer's own advertised colour (first sight only, so a
 * peer that re-randomises its palette on reconnect does not confuse the
 * user) → lowest palette slot not held by a *live* actor → hash of the id
 * (only reachable when the palette is saturated, i.e. >8 people in one file).
 */
export function assignColor(book: PresenceBook, actorId: string, advertised?: string): string {
	const sticky = book.colorOf[actorId];
	if (sticky) {
		return sticky;
	}
	if (advertised) {
		return advertised;
	}
	const taken = new Set<string>();
	for (const a of Object.values(book.actors)) {
		const c = book.colorOf[a.actor.id];
		if (c) {
			taken.add(c);
		}
	}
	for (const c of PRESENCE_PALETTE) {
		if (!taken.has(c)) {
			return c;
		}
	}
	return PRESENCE_PALETTE[hash32(actorId) % PRESENCE_PALETTE.length];
}

function hash32(s: string): number {
	let h = 2166136261;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

function normalizePos(p: TextPos | null | undefined): TextPos | null {
	if (!p || typeof p.line !== 'number' || typeof p.character !== 'number') {
		return null;
	}
	return { line: Math.max(1, Math.trunc(p.line)), character: Math.max(0, Math.trunc(p.character)) };
}

function normalizeSel(s: TextSelection | null | undefined): TextSelection | null {
	const start = normalizePos(s?.start);
	const end = normalizePos(s?.end);
	if (!start || !end) {
		return null;
	}
	// A cursor "selection" the sender wrote backwards is still a range; do not
	// let a peer's off-by-one flip the decoration's start.
	const back = end.line < start.line || (end.line === start.line && end.character < start.character);
	return back ? { start: end, end: start } : { start, end };
}

/**
 * The segments of a presence file key, in the one spelling every comparison uses.
 *
 * That key is what presence is grouped and scoped by: the daemon groups actors by
 * it, `groupByFile` groups the pane by it, and the overlay only draws a peer whose
 * key equals the document being painted. Two honest spellings of one file can
 * disagree in the separator (a Windows session cwd and an agent-published path
 * arrive with `\`, while `model.uri.path` and this client's own beats use `/`) and
 * in case (the drive letter alone is `C:` on one side and `c:` on the other, and a
 * path a model typed keeps whatever case its author used). Canonicalizing on only
 * one edge is the bug that reads as "the overlay never shows anything": the book
 * holds `src\a.ts`, the editor asks for `src/a.ts`, and every peer silently misses.
 * So the fold happens once, at the edge where the text arrives — here for what
 * comes off the wire, in `wireFileForPath` for the local document.
 *
 * shortcut: the case fold is unconditional and `\` always splits, so on a
 * case-sensitive filesystem two files whose names differ only by case share one
 * key (and each other's peers), and a filename containing a literal `\` splits into
 * two segments. A Windows filesystem cannot hold the first pair at all, and the
 * second name is rare on any platform. Upgrade to a fold keyed on the session cwd's
 * shape (`X:\…` or contains `\`) if a POSIX collision is ever reported.
 */
export function presenceFileSegments(raw: string | null | undefined): string[] {
	const out: string[] = [];
	for (const part of (raw ?? '').split(/[\\/]/)) {
		const segment = part.toLowerCase();
		if (!segment.length || segment === '.') {
			continue;
		}
		if (segment === '..') {
			out.pop(); // text off the wire; a stray .. must not escape the session cwd
			continue;
		}
		out.push(segment);
	}
	return out;
}

/** A presence file key: `/`-joined, as the wire and `groupByFile` spell it. '' = no claim. */
export function presenceFileKey(raw: string | null | undefined): string {
	return presenceFileSegments(raw).join('/');
}

interface PresenceFrameLike {
	type: string;
	data?: unknown;
}

/**
 * The optional `viewport` the daemon adds to both presence frames. protocol.ts
 * describes the whole wire and is not this module's to widen, so the field is
 * spelled out where it is parsed and converted by `presenceViewport` — the
 * snake_case wire names exist nowhere else on the client.
 */
type WithViewport<T> = T & { readonly viewport?: WireViewport | null };

/**
 * Fold one presence frame. `now` is the client's clock in ms.
 *
 * Duplicates are idempotent by construction: both frames are keyed by actor
 * id, so a replayed `presence_update` only refreshes `lastSeenAt` and a
 * replayed snapshot describes the same set.
 */
export function reducePresence(book: PresenceBook, frame: PresenceFrameLike, now: number): PresenceBook {
	switch (frame.type) {
		case 'presence_update':
			return applyUpdate(book, frame.data as WithViewport<PresenceUpdateData> | undefined, now);
		case 'presence_state':
			return applySnapshot(book, frame.data as WithViewport<PresenceStateData> | undefined, now);
		default:
			return book;
	}
}

function applyUpdate(book: PresenceBook, data: WithViewport<PresenceUpdateData> | undefined, now: number): PresenceBook {
	const id = data?.actor?.id;
	if (!id) {
		return book; // malformed frame — nothing to key on, drop it
	}
	const prev = book.actors[id];
	const actor: PresenceActor = {
		id,
		name: data?.actor?.name ?? prev?.actor.name ?? id,
		kind: data?.actor?.kind ?? prev?.actor.kind ?? 'human',
		color: data?.actor?.color ?? prev?.actor.color,
	};
	const color = assignColor(book, id, actor.color);
	// Canonical at the door, once for the whole book: every later comparison
	// (`cursorDecorations`, `viewportRects`, the viewport's file-scoped inheritance
	// below, the planner's re-check) is a plain `===` against the key the editor
	// computes for its own document.
	const file = data?.file !== undefined ? (presenceFileKey(data.file) || null) : prev?.file ?? null;
	const next: ActorState = {
		actor,
		file,
		cursor: data?.cursor !== undefined ? normalizePos(data.cursor) : prev?.cursor ?? null,
		selection: data?.selection !== undefined ? normalizeSel(data.selection) : prev?.selection ?? null,
		following: data?.following !== undefined ? data.following : prev?.following ?? null,
		// A viewport belongs to the file it was measured in. Inheriting one across a file change
		// draws someone's reading position inside a document they never opened — the same rule the
		// daemon applies in `upsert`, enforced on both edges because either can be the only one
		// carrying the fact.
		viewport: mergeViewport(prev && prev.file === file ? prev.viewport : undefined, data?.viewport),
		lastSeenAt: now,
	};
	return {
		...book,
		actors: { ...book.actors, [id]: next },
		colorOf: { ...book.colorOf, [id]: color },
	};
}

function applySnapshot(book: PresenceBook, data: WithViewport<PresenceStateData> | undefined, now: number): PresenceBook {
	if (!data || !Array.isArray(data.actors)) {
		return book; // malformed snapshot must not empty the overlay
	}
	const list: readonly WithViewport<PresenceStateActor>[] = data.actors;
	const actors: Record<string, ActorState> = {};
	const colorOf = { ...book.colorOf };
	for (const entry of list) {
		const id = entry?.actor?.id;
		if (!id) {
			continue;
		}
		const prev = book.actors[id];
		const actor: PresenceActor = {
			id,
			name: entry?.actor?.name ?? prev?.actor.name ?? id,
			kind: entry?.actor?.kind ?? prev?.actor.kind ?? 'human',
			color: entry?.actor?.color ?? prev?.actor.color,
		};
		colorOf[id] = assignColor(book, id, actor.color);
		actors[id] = {
			actor,
			// A snapshot is the daemon's statement of what is alive *now*, so what it
			// omits it denies. `presence_state` marshals these with omitempty, and
			// inheriting the previous value here kept a peer on the file they had just
			// closed (and on a cursor they had cleared) until the TTL sweep.
			file: presenceFileKey(entry?.file) || null,
			cursor: normalizePos(entry?.cursor),
			selection: normalizeSel(entry?.selection),
			following: entry?.following ?? null,
			// Denied when absent, like file and cursor: a snapshot is the daemon's
			// statement of what is alive now, so a stale rect would outlive the scroll.
			viewport: normalizeViewport(entry?.viewport),
			// The snapshot is the daemon's statement of what is alive *now*.
			lastSeenAt: now,
		};
	}
	return { actors, colorOf, sawSnapshot: true, lastSnapshotAt: now };
}

/**
 * Evict actors whose TTL expired. The daemon does this too (§3) and follows
 * each eviction with a `presence_state` snapshot; the client runs it locally
 * as well so the overlay does not keep a ghost cursor for the whole round trip.
 */
export function evictStale(book: PresenceBook, now: number, ttlOverride?: number): PresenceBook {
	let changed = false;
	const actors: Record<string, ActorState> = {};
	for (const [id, a] of Object.entries(book.actors)) {
		if (now - a.lastSeenAt > (ttlOverride ?? ttlFor(a.actor))) {
			changed = true;
		} else {
			actors[id] = a;
		}
	}
	// colorOf is deliberately NOT pruned — that is what makes colours stable
	// across reconnects. shortcut: unbounded in distinct actor ids per session;
	// upgrade to an LRU if a session ever sees thousands of peers.
	return changed ? { ...book, actors } : book;
}

export interface FileGroup {
	file: string;
	actors: ActorState[];
}

/** Explorer / tab badges group by file, most recently active actor first. */
export function groupByFile(book: PresenceBook, excludeActorId?: string): FileGroup[] {
	const byFile = new Map<string, ActorState[]>();
	for (const a of Object.values(book.actors)) {
		if (!a.file || a.actor.id === excludeActorId) {
			continue;
		}
		const list = byFile.get(a.file);
		if (list) {
			list.push(a);
		} else {
			byFile.set(a.file, [a]);
		}
	}
	return [...byFile.entries()]
		.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))
		.map(([file, actors]) => ({
			file,
			actors: actors.sort((p, q) => q.lastSeenAt - p.lastSeenAt || cmpId(p.actor.id, q.actor.id)),
		}));
}

export interface RemoteCursor {
	actorId: string;
	name: string;
	kind: ActorKindLite;
	color: string;
	line: number;
	character: number;
	selection: TextSelection | null;
	/** true when the peer's own selection is empty — render a caret, not a range. */
	isEmptySelection: boolean;
}

type ActorKindLite = 'human' | 'agent';

/**
 * Monaco decoration input for one file: the glue maps these onto
 * `IModelDecorations` (line/character are already in Monaco's convention).
 */
export function cursorDecorations(book: PresenceBook, file: string, excludeActorId?: string): RemoteCursor[] {
	const out: RemoteCursor[] = [];
	for (const a of Object.values(book.actors)) {
		if (a.file !== file || !a.cursor || a.actor.id === excludeActorId) {
			continue;
		}
		const sel = a.selection;
		out.push({
			actorId: a.actor.id,
			name: a.actor.name,
			kind: a.actor.kind,
			color: book.colorOf[a.actor.id] ?? PRESENCE_PALETTE[0],
			line: a.cursor.line,
			character: a.cursor.character,
			selection: sel,
			isEmptySelection: !sel || (sel.start.line === sel.end.line && sel.start.character === sel.end.character),
		});
	}
	return out.sort((p, q) => p.line - q.line || p.character - q.character || cmpId(p.actorId, q.actorId));
}

export interface PeerViewport {
	actorId: string;
	name: string;
	kind: ActorKindLite;
	color: string;
	startLine: number;
	endLine: number;
}

/**
 * The peer "they are reading this part" rects for one file, ordered for painting.
 * `lineCount` is the viewer's `model.getLineCount()`: pass it to fit a peer's
 * rect to the document actually open here, or omit it and an `endLine` past the
 * end is tolerated (the rect simply runs to the bottom).
 */
export function viewportRects(book: PresenceBook, file: string, excludeActorId?: string, lineCount?: number): PeerViewport[] {
	const out: PeerViewport[] = [];
	for (const a of Object.values(book.actors)) {
		if (a.file !== file || !a.viewport || a.actor.id === excludeActorId) {
			continue;
		}
		const rect = clampViewportToLines(a.viewport, lineCount);
		if (!rect) {
			continue;
		}
		out.push({
			actorId: a.actor.id,
			name: a.actor.name,
			kind: a.actor.kind,
			color: book.colorOf[a.actor.id] ?? PRESENCE_PALETTE[0],
			startLine: rect.startLine,
			endLine: rect.endLine,
		});
	}
	return out.sort((p, q) => p.startLine - q.startLine || p.endLine - q.endLine || cmpId(p.actorId, q.actorId));
}

/** Follow-mode affordance: is anyone following this actor (echoed `following`)? */
export function followersOf(book: PresenceBook, actorId: string): string[] {
	const out: string[] = [];
	for (const a of Object.values(book.actors)) {
		if (a.following === actorId) {
			out.push(a.actor.id);
		}
	}
	return out.sort();
}

function cmpId(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The client→server `presence` frame (hub.readPump accepts it, §3). Built here
 * so the shape lives next to its parser; `type:"presence"` + session_id are
 * the fields the daemon routes on.
 */
export function buildPresenceFrame(input: {
	sessionId: string;
	actor: PresenceActor;
	file: string | null;
	cursor?: TextPos | null;
	selection?: TextSelection | null;
	following?: string | null;
	viewport?: Viewport | null;
}): { type: 'presence'; session_id: string; actor: PresenceActor; file: string | null; cursor: TextPos | null; selection: TextSelection | null; following: string | null; viewport?: WireViewport | null } {
	if (!input.sessionId) {
		throw new Error('presence frame: session id is required');
	}
	if (!input.actor?.id) {
		throw new Error('presence frame: actor id is required');
	}
	const frame = {
		type: 'presence' as const,
		session_id: input.sessionId,
		actor: input.actor,
		file: input.file,
		cursor: input.cursor ?? null,
		selection: input.selection ?? null,
		following: input.following ?? null,
	};
	// Absent, not null, when the caller has nothing to say: the daemon only
	// inherits the actor's previous rect while the key is missing, and a zeroed
	// rect would read to peers as "reading the whole file".
	return input.viewport === undefined ? frame : { ...frame, viewport: toWireViewport(input.viewport) };
}
