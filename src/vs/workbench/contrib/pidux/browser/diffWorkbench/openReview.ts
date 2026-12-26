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
		// The id leads so two proposals touching one path never share a document; the file's
		// name rides along because this string becomes the virtual document's basename, and
		// that basename is what the chat input's chip shows — an id alone made a review of
		// notes/from-the-agent.md announce itself to the user as a uuid.
		key: `${change.path.split('/').pop() || 'file'}-${change.id}`,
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
	// Recorded *before* the editor is shown, not after. The gutter's Accept/Reject
	// arrive with the editor and `executeCommand` resolves once it is on screen, so the
	// old order left a moment — a fast hand on the laptop, a loaded CI suite — where the
	// buttons were clickable and the document still resolved to nothing, which made the
	// decision decline in silence. A record whose editor then failed to open is inert:
	// nothing can be clicked on a document that was never shown, and the registry is
	// bounded, so it costs nothing.
	recordOpenReview(request.key, { serverId, sessionId: change.session_id, cwd, changeId: change.id });
	try {
		await deps.commandService.executeCommand(PROPOSAL_DIFF_COMMAND, request);
	} catch (err) {
		deps.notificationService.error(`pidux: could not open ${change.path} in the diff editor — ${err instanceof Error ? err.message : String(err)}`);
		return false;
	}
	return true;
}

// ─── Which proposal an open editor is showing ───────────────────────────────

/**
 * What a hunk lens needs in order to turn a proposal document back into a
 * decision: the daemon to act on, the session that proposed it, and the change.
 */
export interface OpenReview {
	readonly serverId: string;
	readonly sessionId: string;
	readonly cwd: string;
	readonly changeId: string;
}

/**
 * Reviews this window has opened, by proposal key.
 *
 * The proposed side of a review is a document the extension makes up
 * (`pidux-proposal:/pidux/<key>`), so nothing on the URI says which daemon or
 * session it came from — and the lens provider is asked about that document with
 * only the model in hand. Recording the review at open time is what lets a lens
 * carry real arguments instead of a shrug.
 *
 * shortcut: bounded by insertion order at 200 entries, which is far more reviews
 * than a window holds open at once; upgrade if a long-lived window ever leaks
 * enough to matter.
 */
const openReviews = new Map<string, OpenReview>();
const MAX_OPEN_REVIEWS = 200;

export function recordOpenReview(key: string, review: OpenReview): void {
	if (openReviews.size >= MAX_OPEN_REVIEWS && !openReviews.has(key)) {
		const oldest = openReviews.keys().next();
		if (!oldest.done) {
			openReviews.delete(oldest.value);
		}
	}
	openReviews.set(key, review);
}

/**
 * The review a document belongs to, from its path — or nothing.
 *
 * The shape mirrors the extension's `proposalUriText` (`pidux-proposal:/pidux/
 * <encodeURIComponent(key)>`), which is also why the left side is refused here
 * rather than in the caller: its key ends in `-base`, and a decision rendered on
 * the base side sits at base coordinates while acting on proposed ones.
 */
export function openReviewForPath(uriPath: string): OpenReview | undefined {
	const prefix = '/pidux/';
	if (!uriPath.startsWith(prefix)) {
		return undefined;
	}
	let key: string;
	try {
		key = decodeURIComponent(uriPath.slice(prefix.length));
	} catch {
		return undefined; // a mangled escape is not one of ours
	}
	if (key === '' || key.endsWith('-base')) {
		return undefined;
	}
	return openReviews.get(key);
}
