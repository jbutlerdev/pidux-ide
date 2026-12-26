/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The slash commands an agent offers, read from its daemon and planned for the palette.
 *
 * `GET /api/sessions/{id}/commands` is the daemon's own answer for one session: pi's
 * discovered commands plus the built-ins the daemon maps (`/compact`, `/model`, …), in the
 * order the daemon wants them shadowing each other. Nothing in the IDE asked it before, so
 * a person could only reach those commands by typing them into the Chat pane, and had to
 * know they existed first.
 *
 * The reading rules are the house rules (see `fleetRows`, `readBulkReply`): three answers,
 * not two. A list — the empty one included — is what the agent offers; a non-2xx (a daemon
 * older than the route 404s it, a rotated token 403s, a dead socket says nothing) and a
 * body that is not the list are *nobody answered*, which is not "this agent has no
 * commands". Folding the two is how a version skew silently empties a feature that was
 * working a moment ago.
 *
 * vscode-free on purpose: the rules below (which entries count, which names are safe to
 * turn into a command id, what changed since the last refresh) are the whole feature, and
 * they are all asserted in daemonCommands.test.ts without a workbench.
 */

/** One entry of the daemon's list, as far as the trust in it goes. */
export interface DaemonCommand {
	readonly name: string;
	readonly description: string;
}

/** What the palette gets: a command id that can be registered, plus what to call it. */
export interface AgentCommand {
	readonly name: string;
	readonly id: string;
	readonly title: string;
	readonly description: string;
}

/**
 * The request that asks. The id is encoded here rather than at the call site so a session
 * id containing a slash can never widen the path the bridge whitelist matches.
 */
export function commandsRequest(sessionId: string): { method: 'GET'; path: string } {
	return { method: 'GET', path: `/api/sessions/${encodeURIComponent(sessionId)}/commands` };
}

/**
 * The daemon's list, or `undefined` for nobody answered.
 *
 * Tolerates both shapes the daemon's list routes have ever used (a bare array, and the
 * `{ commands: [...] }` envelope), because the route predates the envelope and an app newer
 * than its daemon meets whichever one that build writes. A name arrives with or without its
 * leading slash depending on where it came from (a discovered pi command carries none, a
 * built-in mapping carries the one the user types), so it is normalised off here and the
 * palette is the only thing that puts it back.
 */
export function parseDaemonCommands(body: unknown, status: number): DaemonCommand[] | undefined {
	if (status < 200 || status >= 300) {
		return undefined;
	}
	const rows = Array.isArray(body)
		? body
		: Array.isArray((body as { commands?: unknown } | undefined)?.commands)
			? (body as { commands: unknown[] }).commands
			: undefined;
	if (!rows) {
		return undefined;
	}
	const out: DaemonCommand[] = [];
	for (const row of rows) {
		if (!row || typeof row !== 'object') {
			continue; // a null or a bare string in the list is nothing to invoke
		}
		const r = row as { name?: unknown; description?: unknown; information?: unknown };
		const name = typeof r.name === 'string' ? r.name.trim().replace(/^\/+/, '') : '';
		if (!name) {
			continue;
		}
		// `information` is the field pi's own command records carry; the daemon marshals
		// whichever one the source had, and reading only `description` loses the text that
		// tells a person what the command does.
		const description = typeof r.description === 'string'
			? r.description
			: typeof r.information === 'string' ? r.information : '';
		out.push({ name, description });
	}
	return out;
}

/**
 * A name has to survive being a command id (`pidux.slash.<name>`) in the user's profile:
 * keybindings and recent-commands entries are keyed by that string, and a name carrying a
 * space, a slash or an emoji is an id nothing can bind to and the palette cannot render.
 * Forty characters is pi's own ceiling for a command name, and it stops a hostile or
 * broken manifest from contributing a wall of text as a palette label.
 */
const SAFE_NAME = /^[A-Za-z0-9_-]{1,40}$/;

/**
 * The list as commands: unsafe names refused, one entry per name, in a stable order.
 *
 * Dedupe is case-insensitive because the daemon matches commands case-folded, and the first
 * occurrence wins — the daemon already decided that a discovered command shadows a built-in
 * of the same name and put the winner first, so re-ordering here would resurrect the loser.
 * Sorting after that makes the palette the same list on every refresh rather than whatever
 * order the daemon's map happened to iterate.
 */
export function planAgentCommands(list: readonly DaemonCommand[]): AgentCommand[] {
	const byKey = new Map<string, AgentCommand>();
	for (const cmd of list ?? []) {
		const name = typeof cmd?.name === 'string' ? cmd.name : '';
		if (!SAFE_NAME.test(name)) {
			continue;
		}
		const key = name.toLowerCase();
		if (byKey.has(key)) {
			continue;
		}
		byKey.set(key, {
			name,
			id: `pidux.slash.${key}`,
			title: `/${name}`,
			description: typeof cmd.description === 'string' ? cmd.description : '',
		});
	}
	return [...byKey.values()].sort((a, b) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1));
}

/** What one refresh changed, so the caller only touches the commands that differ. */
/** One row of the picker that makes these commands findable. */
export interface AgentCommandPick {
	readonly label: string;
	readonly description: string;
	readonly name: string;
}

/**
 * What F1 shows when a person asks "what can this agent do".
 *
 * The commands are registered by id, and the extension host's `registerCommand` drops the options
 * argument, so a runtime-discovered command never grows a palette row of its own — this picker is
 * how they become findable, the way "Run Task…" lists tasks nobody contributed a keybinding for.
 * The `/` is put on the label here because that is what typing in the Chat pane looks like, and a
 * description of `undefined` would render as the word, which reads as a bug in the agent's own
 * metadata.
 */
export function commandPickItems(list: readonly AgentCommand[]): AgentCommandPick[] {
	const seen = new Set<string>();
	const rows: AgentCommandPick[] = [];
	for (const cmd of [...list].sort((a, b) => a.name.localeCompare(b.name))) {
		if (seen.has(cmd.name)) {
			continue;
		}
		seen.add(cmd.name);
		rows.push({ label: `/${cmd.name}`, description: cmd.description, name: cmd.name });
	}
	return rows;
}

export interface AgentCommandDelta {
	readonly added: readonly AgentCommand[];
	readonly removed: readonly AgentCommand[];
}

/**
 * The difference between what is registered and what should be.
 *
 * Re-registering the whole set on every refresh would dispose a command while its handler is
 * running (the palette entry vanishes under the person who just picked it) and re-fire the
 * workbench's command-availability refresh for a list that did not change.
 */
export function diffAgentCommands(
	prev: readonly AgentCommand[],
	next: readonly AgentCommand[],
): AgentCommandDelta {
	const prevIds = new Set(prev.map((c) => c.id));
	const nextIds = new Set(next.map((c) => c.id));
	return {
		added: next.filter((c) => !prevIds.has(c.id)),
		removed: prev.filter((c) => !nextIds.has(c.id)),
	};
}
