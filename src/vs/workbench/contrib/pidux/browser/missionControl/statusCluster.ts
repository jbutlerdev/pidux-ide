/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The status-bar cluster, decided away from the DOM.
 *
 * The mockup puts a small strip of state at the bottom of the window — is the
 * fleet up, what mode is the session I am looking at in, who else is in this
 * file. All three are already folded in the reducer (`link`/`latencyMs`/
 * `lastError` per server, `executionMode` and `presence` per session); what was
 * missing was anywhere to read them, which meant the only way to find out was to
 * open a pane and infer. Like the rest of this folder it is a pure function over
 * the folded state so the wording can be tested without a window.
 */

import { type ServerLink } from './reducer.js';

/** One configured daemon as the bar sees it. */
export interface ClusterServer {
	readonly name: string;
	readonly link: ServerLink;
	/** Round trip in ms, or null when it has never been measured. */
	readonly latencyMs: number | null;
	readonly lastError: string | null;
}

/** One other actor with a cursor in the aimed session. */
export interface ClusterPeer {
	readonly name?: string;
	readonly file?: string | null;
	/** Whom the daemon says this actor is following, when it says. */
	readonly following?: string | null;
}

/** The session the panels are aimed at. */
export interface ClusterAimed {
	readonly sessionName: string;
	readonly executionMode: 'auto' | 'involved';
	readonly peers: readonly ClusterPeer[];
}

export interface ClusterItem {
	/** The entry's short name, for the accessibility tree and the status-bar
	 * overflow menu, where the text alone is cut off. */
	readonly name: string;
	/** Codicon plus text, as the status bar wants it. */
	readonly text: string;
	readonly tooltip: string;
	readonly ariaLabel: string;
}

/**
 * The fleet's health, in the one place a user looks before deciding the tool is
 * broken. The count is `up/configured` rather than a single dot because a fleet
 * with one dead daemon must not read as healthy — and the error that explains the
 * dead one goes on the tooltip, where the person who just noticed can read it
 * without hunting for a log.
 */
export function connectionItem(servers: readonly ClusterServer[]): ClusterItem {
	if (servers.length === 0) {
		// No icon that could be mistaken for "working": a green-looking dot with
		// nothing behind it sends the user to the wrong window to debug.
		return {
			name: 'pidux',
			text: '$(circle-slash) pidux',
			tooltip: 'No daemon is configured. Add entries to the pidux.servers setting, or run “pidux: Connect a daemon”.',
			ariaLabel: 'pidux: no daemon configured',
		};
	}
	const up = servers.filter(s => s.link === 'connected').length;
	const lines = servers.map(s => {
		const latency = s.latencyMs === null ? '—' : `${Math.round(s.latencyMs)} ms`;
		const error = s.lastError ? ` — ${s.lastError}` : '';
		return `${s.name} · ${s.link} · ${latency}${error}`;
	});
	return {
		name: 'pidux daemons',
		text: `$(broadcast) pidux ${up}/${servers.length}`,
		tooltip: lines.join('\n'),
		ariaLabel: `pidux: ${up} of ${servers.length} daemons connected`,
	};
}

/**
 * The aimed session's execution mode, which decides whether an agent's writes
 * land in the tree or come to you first — so it belongs where it can be seen
 * without opening the pane, and clicking it goes through the same command the
 * rail's button uses. Nothing is shown with no session aimed: a mode of nothing
 * would be a guess dressed as a fact.
 */
export function modeItem(aimed: ClusterAimed | undefined): ClusterItem | undefined {
	if (!aimed) {
		return undefined;
	}
	const next = aimed.executionMode === 'auto' ? 'involved' : 'auto';
	return {
		name: 'pidux execution mode',
		text: aimed.executionMode === 'involved' ? `$(tools) involved` : `$(gear) auto`,
		tooltip: `“${aimed.sessionName}” runs in ${aimed.executionMode} mode. Click to switch it to ${next}.`,
		ariaLabel: `pidux execution mode: ${aimed.executionMode}`,
	};
}

/**
 * Who else has a cursor in the aimed session. `following` is the daemon's, not an
 * inference: it is the actor the daemon says this one is watching. An actor with
 * no name still counts — the count is how many people are in the file, and
 * dropping the anonymous one understates it.
 */
export function peersItem(aimed: ClusterAimed | undefined): ClusterItem | undefined {
	const peers = aimed?.peers ?? [];
	if (peers.length === 0) {
		return undefined;
	}
	const lines = peers.map(p => {
		const who = p.name && p.name.trim() ? p.name : 'someone';
		const where = p.file ? ` in ${p.file}` : '';
		const follow = p.following ? ` → following ${p.following}` : '';
		return `${who}${where}${follow}`;
	});
	return {
		name: 'pidux collaborators',
		text: `$(eye) ${peers.length}`,
		tooltip: lines.join('\n'),
		ariaLabel: `${peers.length} other ${peers.length === 1 ? 'person' : 'people'} in this session`,
	};
}
