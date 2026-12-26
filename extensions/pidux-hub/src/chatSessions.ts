/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Which agent a Chat conversation is talking to, and how it survives a window reload.
 *
 * vscode owns the Chat widget and hands a participant only `request` and `context.history`
 * — there is no session identifier an extension can hang its own state on, and this build
 * declares the proposed session-provider API without ever wiring it into the extension host.
 * So a conversation is identified by the one thing that is stable and unique about it across
 * a reload: the first sentence the person typed. That is the key; the value is a daemon
 * session. Written down in workspace state, it means closing the window and coming back
 * returns you to the same agent, with its memory intact, instead of a fresh conversation
 * that quietly asks somebody else.
 *
 * The panel's aim (the row clicked in the rail) is used once, for a conversation that has not
 * spoken yet. After that the binding wins: silently moving a half-finished conversation to a
 * different agent because the rail's selection drifted would be worse than no binding at all.
 */

/**
 * The two history entries a participant is given, as `vscode.d.ts` actually declares them:
 * `ChatRequestTurn` carries a `prompt` and `ChatResponseTurn` carries a `response` array.
 * Neither has a `role` — that is a workbench-side field — so "is this something the person
 * said" can only be answered by the presence of the text itself. Asking for a `role` here
 * would have made every key empty and the whole binding quietly inert.
 */
export interface ChatTurnLike {
	readonly prompt?: unknown;
}

export interface Binding {
	readonly serverId: string;
	readonly sessionId: string;
}

export interface FleetSessionRow {
  readonly id?: string;
  readonly mode?: string;
  readonly cwd?: string;
  readonly serverId?: string;
  /** The names the daemon actually marshals (`db.Session`): `created_at`, `last_active_at`. */
  readonly created_at?: string;
  readonly last_active_at?: string;
}


/** Storage keys stay short enough to be readable in a profile dump. */
const KEY_MAX = 160;

/**
 * The conversation's name: its first human sentence, collapsed and truncated, with the full
 * length in front so two chats sharing a 160-character prefix cannot collide.
 */
/** How long a "not this agent" survives without being spent. Long enough to type a sentence, short
 * enough that a half-finished intention cannot ambush a conversation an hour later. */
export const FRESH_ASK_MS = 60_000;

/** Somebody said "not this agent". `key` is the conversation it was said in. */
export type FreshAsk = { readonly key: string; readonly at: number; readonly anyKey?: boolean };

/**
 * Whether the one-shot still applies to the conversation now being answered.
 *
 * Exact keys are the rule: `/new` inside a conversation knows exactly which conversation asked, and
 * honouring it for another tab's next message would move a conversation nobody told it to leave.
 *
 * `anyKey` is for the command palette, which is given no chat context at all — the participant is
 * the only thing that ever sees one. There, the conversation has to be guessed from the last message
 * this window sent, and after a crash the pane's own history is blank, so the guess is routinely the
 * *previous* turn's key rather than the one being answered next. A guess that refuses to apply is
 * how "talk to somebody else" looked ignored twice; a guess that applies too widely is the bug the
 * exact key exists to prevent. So: window-local, expires, and consumed by the first real prompt
 * (`/history` does not consume it), which is what keeps `anyKey` honest.
 */
export function freshApplies(ask: FreshAsk | undefined, key: string, now: number): boolean {
	if (!ask || now - ask.at > FRESH_ASK_MS) {
		return false;
	}
	return ask.anyKey === true || ask.key === key;
}

export function conversationKey(history: readonly ChatTurnLike[]): string {
	for (const turn of history) {
		if (typeof turn.prompt !== 'string') {
			// An agent turn has no prompt; a turn whose prompt is not text cannot name a
			// conversation, and must not become one's permanent identity.
			continue;
		}
		const key = keyFromText(turn.prompt);
		if (key) {
			return key;
		}
	}
	return '';
}

/**
 * The name a conversation will be remembered by, from its first sentence. Also what the very
 * first turn has to use: `context.history` is empty while it is being asked, so the request
 * text is the only copy of the name available. Both paths must produce byte-identical keys.
 */
export function keyFromText(text: unknown): string {
	if (typeof text !== 'string') {
		return '';
	}
	const collapsed = text.replace(/\s+/g, ' ').trim();
	if (!collapsed) {
		return '';
	}
	return `${collapsed.length}\u0000${collapsed.slice(0, KEY_MAX)}`;
}

export type Resolution =
	| { readonly kind: 'bound'; readonly binding: Binding; readonly why: string }
	| { readonly kind: 'aim'; readonly binding: Binding; readonly why: string }
	| { readonly kind: 'create'; readonly why: string };

export interface BindingInput {
	/** What is written down for this conversation, if anything. */
	readonly binding?: Binding;
	/** Whether the daemon still knows that session. `undefined` = nobody asked, so trust it. */
	readonly bindingAlive?: boolean;
	/**
	 * What this window's Chat pane was having before — the fallback when a conversation cannot
	 * name itself. vscode keeps no transcript of a participant's conversation across a window
	 * reload: the pane comes back blank, `context.history` comes back empty, and a conversation
	 * identified by its own history is therefore unfindable at the exact moment it needs to be
	 * found. The slot is what survives that, and it is why reopening the window and typing
	 * reaches the agent that was answering you rather than a new one with no memory.
	 */
	readonly slot?: Binding;
	/** Same question as `bindingAlive`, asked of the slot. */
	readonly slotAlive?: boolean;
	/** The session the pidux panel is aimed at, if the person clicked one. */
	readonly aim: Binding | null;
	/**
	 * Whether this is the conversation's first turn. Joining the session the person aimed at is
	 * right the first time and wrong every time after, where a drifted rail selection must not
	 * move an ongoing chat to another agent.
	 */
	readonly started: boolean;

	/** `/new`: the person asked not to be handed the remembered agent. */
	readonly fresh?: boolean;}

export function resolveBinding(input: BindingInput): Resolution {
	// `/new` is a person saying "not this agent", and it has to outrank every remembered answer —
	// the conversation's own binding included. A new Chat tab and a continued conversation look the
	// same from where the participant sits, so the remembered key is the only clue, and an escape
	// hatch that a remembered binding silently beats is not an escape hatch: the message after
	// `/new` went back to the very agent it had just been told to leave.
	if (input.fresh) {
		return { kind: 'create', why: 'the person asked for a fresh agent' };
	}
	// A conversation's own binding is more specific than the workspace slot, so it wins where
	// both are known. Either one that the daemon no longer recognises is treated as gone: an
	// input box that swallows messages is worse than a new agent, and neither recovers by
	// quietly inheriting the rail's selection, which is how a half-finished chat ends up asking
	// an unrelated agent about its own problem.
	const remembered = input.binding ?? input.slot;
	const alive = input.binding ? input.bindingAlive : input.slotAlive;
	if (remembered) {
		if (alive === false) {
			return { kind: 'create', why: 'the session this conversation was having is no longer known to its daemon' };
		}
		return {
			kind: 'bound',
			binding: remembered,
			why: input.binding ? 'this conversation is already having that session' : 'the conversation this window had before is still having it',
		};
	}
	if (input.started && input.aim) {
		return { kind: 'aim', binding: input.aim, why: 'a chat that has not spoken yet joins the session the panel is aimed at' };
	}
	return input.started
		? { kind: 'create', why: 'nothing has been said in this conversation yet, and nothing is aimed at' }
		: { kind: 'create', why: 'this conversation has no session on record, and a chat half way through does not switch agents' };
}

/** How many conversations one workspace remembers a session for. See {@link pruneBindings}. */
export const MAX_BINDINGS = 200;

/**
 * The remembered bindings, capped. Every conversation a person starts adds an entry keyed by
 * the sentence they opened it with, and nothing ever removes one — so a workspace used daily
 * for a year would carry every chat it ever had in profile storage. Past the cap the oldest
 * go: the person comes back to one of those and gets a fresh agent with the old text still on
 * screen, which is a worse experience than a small file, but only at conversation number 201.
 */
export function pruneBindings(store: Record<string, Binding>, max: number = MAX_BINDINGS): Record<string, Binding> {
	const keys = Object.keys(store);
	if (keys.length <= max) {
		return store;
	}
	const kept: Record<string, Binding> = {};
	for (const key of keys.slice(keys.length - max)) {
		kept[key] = store[key];
	}
	return kept;
}

/**
 * Where a chat with no session of its own should go: the folder the window has open.
 *
 * A pidux workspace folder is a `pidux://<server>/<path>` URI, and asking vscode for its
 * `fsPath` returns `/beta/repo` — a path on nobody's machine. Handing that to the daemon as the
 * `cwd` for a new session produces a refusal, and the person who pressed "Ask the pidux agent
 * about this workspace" is told nothing useful. For that scheme the server is the authority and
 * the directory is the path, which is what the daemon on the other end means by `cwd`.
 */
export function chatFallbackTarget(folder: {
	readonly scheme: string;
	readonly authority: string;
	readonly path: string;
}, serverKeys: readonly string[]): { readonly serverId: string; readonly cwd: string } | null {
	if (folder.scheme === 'pidux') {
		return folder.authority && folder.path
			? { serverId: folder.authority, cwd: folder.path }
			: null;
	}
	const cwd = folder.scheme === 'file' ? folder.path : '';
	const serverId = serverKeys[0] ?? '';
	return cwd && serverId ? { serverId, cwd } : null;
}

/**
 * Which of the daemon's sessions a chat could actually speak to — or `undefined`, meaning nobody
 * answered, which is not the same answer and must not be treated as one.
 *
 * Three things this has to get right, each of which was got wrong once:
 *
 * `GET /api/sessions` answers with a **bare array** (each row is a `db.Session`, not an
 * envelope). Reading `body.sessions` off it yields `undefined`, which read as "no sessions" made
 * every binding look dead, so every message opened a fresh agent and the whole durability feature
 * was inert while its tests still passed — they were testing the rules, not the wire.
 *
 * A non-2xx (a rotated token, Cloudflare Access, a tunnel blip, `status: 0` for unreachable) is
 * not an empty list either. The difference between "nobody is chatting" and "nobody answered" is
 * the difference between keeping a conversation's agent and destroying it — and with two daemons
 * configured, destroying it migrates the conversation to the other machine.
 *
 * And `mode` matters: the sweep adopts every transcript in the sessions dir as a `history` row,
 * the daemon holds its record, and a prompt to one is a 409 forever. Listing it as answerable is
 * how a chat binds itself to a dead transcript and spends every later message getting refused.
 */
export function fleetRows(body: unknown, status: number): FleetSessionRow[] | undefined {
	if (status < 200 || status >= 300) {
		return undefined; // unreachable, timed out, refused: nobody answered
	}
	const rows = Array.isArray(body)
		? body
		: Array.isArray((body as { sessions?: unknown } | undefined)?.sessions)
			? (body as { sessions: unknown[] }).sessions
			: undefined;
	if (!rows) {
		return undefined; // a shape nobody understands is not an answer either
	}
	return rows as FleetSessionRow[];
}

export function promptableIds(body: unknown, status: number): Set<string> | undefined {
	const rows = fleetRows(body, status);
	if (!rows) {
		return undefined;
	}
	const ids = new Set<string>();
	for (const r of rows) {
		if (typeof r?.id === 'string' && r.mode === 'hosted') {
			ids.add(r.id);
		}
	}
	return ids;
}

/**
 * The newest agent the chat started in this folder, from the fleet list.
 *
 * The workspace-level slot is the precise answer to "which agent was this window's Chat pane
 * having", and it is kept in workspace storage — which is written lazily and lost when the window
 * dies instead of closing. A reopened window that cannot find it would start a *fresh* agent that
 * never heard the earlier turns, and the person would watch the conversation they were in forget
 * them, with nothing on screen to say so. The daemon already knows which agents exist and where
 * they were started, so it is the durable copy of that fact: ask it for the most recent one in
 * this folder rather than trusting a local note that may never have landed.
 *
 * Only `hosted` rows qualify (a `history` row is a transcript with nobody behind it, and a prompt
 * to it 409s forever), and only ones on the server the folder lives on.
 */

export function newestChatSessionIn(
  rows: readonly FleetSessionRow[],
  cwd: string,
  serverId: string,
): Binding | null {
  let best: { id: string; at: number } | null = null;
  for (const row of rows) {
    if (typeof row?.id !== 'string' || row.mode !== 'hosted') { continue; }
    if (row.serverId !== serverId) { continue; }
    if (row.cwd !== cwd) { continue; }
    // The names come from the wire, not from a name this file would prefer: reading a reply
    // wrongly is how every one of these dates became 0 and "newest" silently meant "whichever row
    // the daemon happened to send first".
    const at = Date.parse(String(row.last_active_at ?? row.created_at ?? '')) || 0;
    if (!best || at > best.at) { best = { id: row.id, at }; }
  }
  return best ? { serverId, sessionId: best.id } : null;
}

/**
 * Should the window ask the box which agent this folder was having?
 *
 * The durable slot is a guess — "the newest agent started in this directory" — and a guess must
 * not outrank something better. A row the person clicked and that can answer is what they are
 * looking at: letting the guess win sent a follow-up question to an unrelated agent, which is the
 * exact failure this file exists to prevent, and a mid-conversation message could be dragged off
 * its own agent when the rail drifted. `/new` asked for a new agent, so it does not get the old
 * one back. And with no folder open there is no directory to ask about.
 */
export function shouldAskTheBox(input: {
  kind: Resolution['kind'];
  fresh: boolean;
  hasSlot: boolean;
  hasFolder: boolean;
}): boolean {
  if (input.kind !== 'create') { return false; } // bound or aimed: something better is already decided
  if (input.fresh) { return false; }             // `/new` asked for somebody else
  if (input.hasSlot) { return false; }            // the window's own note is the more specific record
  return input.hasFolder;                         // no folder, no directory to ask about
}
