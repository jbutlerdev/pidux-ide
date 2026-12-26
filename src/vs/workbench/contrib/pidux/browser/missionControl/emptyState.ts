/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Why is this panel empty?
 *
 * This decision used to live inline in the pane and it only ever knew two of
 * its inputs — configured servers and named problems — so every other empty
 * panel printed "Connecting to <server>…". A socket that was up against a
 * daemon with no sessions (which is every first run, and every window opened
 * before anyone types anything) therefore told the user the connection was
 * still being made, forever. The link state was already in the store; it was
 * simply never read here.
 *
 * vscode-free on purpose: the pane supplies the localized strings, so the
 * whole decision is unit-testable without a workbench.
 */

import type { ServerLink } from './reducer.js';

export type EmptyCause =
	| 'rows'
	| 'noServers'
	| 'problems'
	| 'connectedIdle'
	| 'down'
	| 'reconnecting'
	| 'connecting';

export interface EmptyInput {
	/** the ids from `pidux.servers`, in settings order */
	readonly serverIds: readonly string[];
	/** named failures (hydration refused, server unreachable…), already worded */
	readonly problems: readonly string[];
	/** link per server as the reducer knows it; a server never reported is absent */
	readonly links: Readonly<Record<string, ServerLink>>;
	/** what this pane would draw if it had anything */
	readonly count: number;
}

/**
 * Rank the causes. Order carries the meaning:
 *
 * - `connected` wins over everything below it, because a panel with a live
 *   socket and nothing to show is *idle*, not *pending*, and saying otherwise
 *   sends the user off to debug a connection that is fine.
 * - then the worst health we have seen, so one dead server is not hidden by a
 *   second server that is merely retrying.
 * - `connecting` is the genuine last resort: a configured server the state
 *   layer has never heard anything about.
 */
export function emptyCauseFor(input: EmptyInput): EmptyCause {
	if (input.count > 0) {
		return 'rows';
	}
	if (!input.serverIds.length) {
		return 'noServers';
	}
	if (input.problems.length) {
		return 'problems';
	}
	const seen = input.serverIds.map(id => input.links[id]);
	if (seen.includes('connected')) {
		return 'connectedIdle';
	}
	if (seen.includes('down')) {
		return 'down';
	}
	// A configured server that has never answered is registered as
	// 'reconnecting' (see PiduxState.applyServers), so this also covers the
	// server that answered nothing yet — honest, something is being attempted.
	if (seen.includes('reconnecting')) {
		return 'reconnecting';
	}
	return 'connecting';
}
