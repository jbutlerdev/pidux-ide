/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * A terminal in a pidux window is a shell on THIS computer, in a window whose files
 * are on another one. That is not a bug in the terminal — there is simply no
 * transport to the daemon's shell yet — but it is the most expensive kind of
 * surprise: a person types `git status`, sees a clean tree, and concludes the agent
 * lied about what it changed. Saying so once, when they open the first one, costs a
 * notification and buys back the afternoon.
 */
export const PIDUX_SCHEME = 'pidux';

/**
 * Whether the terminal that just opened needs the "this shell is local" word.
 *
 * A window with a local folder AND a pidux folder still warns: the shell is local
 * either way, and the whole hazard is not knowing which side you are standing on.
 */
export function terminalNeedsLocalWarning(folderSchemes: readonly string[]): boolean {
	return folderSchemes.includes(PIDUX_SCHEME);
}

/**
 * Whether the terminal that just opened is a shell *this machine started* — something with a
 * program to run. A pty-backed terminal has none, and pidux's own remote shell is exactly that
 * shape: the bytes go to the daemon, so the sentence above would be a lie about the one terminal in
 * the window that really is the remote one, and it would spend the window's single warning before
 * the local shell ever opened, leaving the actual hazard quiet.
 */
export function isMachineLocalShell(launch: {
	executable?: string;
	attachPersistentProcess?: unknown;
}): boolean {
	// pidux's own remote shell is pty-backed: no executable was ever named, and nothing is
	// reattached to it. Everything else in this window is a shell on the machine.
	//
	// The `attachPersistentProcess` half is not decoration. Window restore rebuilds a shell from
	// `{ attachPersistentProcess }` alone — no executable — and when the rule was "warn iff an
	// executable was named", every restored shell was classified as remote and went unwarned.
	// That is the worst possible case for the notice to miss: a reloaded window shows a prompt
	// that looks exactly like the one the person was using, on whichever box the daemon is on.
	//
	// Deliberately NOT keyed on `isExtensionOwnedTerminal`: another extension's shell is usually
	// launched from the local profile (so it does name an executable and is warned about), and
	// trusting that flag would let any extension opt its local shells out of the truth.
	if (launch.attachPersistentProcess !== undefined && launch.attachPersistentProcess !== null) {
		return true;
	}
	return typeof launch.executable === 'string' && launch.executable.length > 0;
}
