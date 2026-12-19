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
