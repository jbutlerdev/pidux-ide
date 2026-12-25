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

/** Storage keys stay short enough to be readable in a profile dump. */
const KEY_MAX = 160;

/**
 * The conversation's name: its first human sentence, collapsed and truncated, with the full
 * length in front so two chats sharing a 160-character prefix cannot collide.
 */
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
}

export function resolveBinding(input: BindingInput): Resolution {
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
