/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * "View" — open a proposed change in the workbench's own diff editor.
 *
 * A sidebar row can tell you a change exists; it cannot show you 40 lines of
 * it. The review has to happen where code is read: Monaco's diff editor, with
 * its own side-by-side toggle, inline view, word wrap and scrolling. On the
 * left, the file as the daemon serves it (through the hub's pidux:// provider);
 * on the right, the buffer the daemon would write if you accepted.
 *
 * The preview text comes from ./diffWorkbenchView — the same buffer the daemon
 * compare-and-swaps against on accept — so what you read is what lands. It is
 * handed to the hub extension, which owns the virtual document on the right:
 * the extension host has a documented way to show text that exists only in
 * memory (a content provider), and doing it in the workbench means
 * hand-rolling a file system provider that the text file service then refuses
 * to resolve — which is exactly what happened here first.
 */
import type { INotificationService } from '../../../../../platform/notification/common/notification.js';
import type { ICommandService } from '../../../../../platform/commands/common/commands.js';
import type { ProposedChange } from '../protocol.js';
import { buildReview } from './diffWorkbenchView.js';

export const PIDUX_OPEN_REVIEW_COMMAND = 'pidux.change.view';

/** Implemented in extensions/pidux-hub, which can register a content provider. */
export const PROPOSAL_DIFF_COMMAND = 'pidux._review.open';

/** The scheme the hub extension's file system provider is registered for. */
const PIDUX_SCHEME = 'pidux';

/** The extension serves the proposed buffer — and a base that does not exist. */
const PROPOSAL_SCHEME = 'pidux-proposal';

/**
 * Join the session's working directory and the change's daemon-relative path
 * into a pidux:// URI. Hand-joined because the session cwd arrives as daemon
 * text and may or may not carry a leading slash.
 */
export function proposedFileUriText(serverId: string, cwd: string, path: string): string {
	const segments: string[] = [];
	for (const part of [...(cwd ?? '').split('/'), ...(path ?? '').split('/')]) {
		if (!part.length || part === '.') {
			continue;
		}
		if (part === '..') {
			segments.pop(); // the daemon hands us text; a stray .. must not escape the session cwd
			continue;
		}
		segments.push(part);
	}
	return `${PIDUX_SCHEME}://${serverId}/${segments.join('/')}`;
}

/**
 * An empty side for a file the daemon does not have yet.
 *
 * `vscode.diff` refuses to open when the original resource cannot be read —
 * "the editor could not be opened because the file was not found" — which
 * would make every op=create proposal unreviewable, the common case for an
 * agent writing a new file. The extension's own scheme answers for any key,
 * with nothing stored under it, so the left side is honestly empty.
 */
export function virtualBaseUriText(key: string): string {
	const safe = key.replace(/[^A-Za-z0-9._-]/g, '_');
	return `${PROPOSAL_SCHEME}:/pidux/${safe}-base`;
}

/**
 * What the extension needs in order to show the review, and nothing more: the
 * workbench decides what the proposal says, the extension only displays it.
 */
export interface ProposalDiffRequest {
	readonly ok: true;
	readonly original: string;
	readonly text: string;
	readonly label: string;
	/** Keys the virtual document, so two reviews of the same path do not share one. */
	readonly key: string;
}

/** Pure: the arguments handed to the extension for one change. */
export function proposalDiffRequest(serverId: string, cwd: string, change: ProposedChange, baseText: string, baseExists: boolean): ProposalDiffRequest | { readonly ok: false; readonly failure: string } {
	// A missing base is only innocent for a file the agent is creating. If the
	// agent read the file (it stamped a base_sha256) and the file is gone, the
	// hunks have nothing to apply to — and saying "past the end of a 0-line
	// base" blamed the hunk for something the disk did. The daemon would refuse
	// this apply too, so refusing the preview tells the truth rather than
	// deferring the same answer to a click on Accept.
	if (!baseExists && change.op !== 'create' && change.base_sha256) {
		return {
			ok: false,
			failure: `${change.path} is not on the daemon's disk any more, though the agent read it `
				+ `(sha ${change.base_sha256.slice(0, 12)}…). Nothing can be applied to a file that has gone.`,
		};
	}

	const review = buildReview({ change, baseText });
	if (!review.result.ok) {
		return { ok: false, failure: review.result.message };
	}
	return {
		ok: true,
		original: baseExists ? proposedFileUriText(serverId, cwd, change.path) : virtualBaseUriText(`${change.id}`),
		text: review.result.text,
		label: `${change.path} (proposed ${change.op})`,
		key: `${change.id}`,
	};
}

export async function openProposedChange(
	deps: {
		/** Reads a remote file by its uri text; injected so this stays node-testable. */
		readFileText: (uriText: string) => Promise<string>;
		notificationService: INotificationService;
		commandService: ICommandService;
	},
	serverId: string,
	cwd: string,
	change: ProposedChange,
): Promise<boolean> {
	const original = proposedFileUriText(serverId, cwd, change.path);
	let baseText = '';
	let baseExists = true;
	try {
		baseText = await deps.readFileText(original);
	} catch {
		baseText = '';
		baseExists = false; // op=create has no base yet — see virtualBaseUriText
	}

	const request = proposalDiffRequest(serverId, cwd, change, baseText, baseExists);
	if (!request.ok) {
		// Say why rather than opening an editor that lies: the file moved under the
		// proposal, and the daemon would refuse this apply too.
		deps.notificationService.warn(`pidux: cannot preview ${change.path} — ${request.failure}`);
		return false;
	}
	try {
		await deps.commandService.executeCommand(PROPOSAL_DIFF_COMMAND, request);
	} catch (err) {
		deps.notificationService.error(`pidux: could not open ${change.path} in the diff editor — ${err instanceof Error ? err.message : String(err)}`);
		return false;
	}
	return true;
}
