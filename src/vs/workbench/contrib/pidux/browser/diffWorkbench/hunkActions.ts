/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The changes pane's decisions, reachable on the hunk itself.
 *
 * The pane has had Accept / Reject / Request changes all along and `View` opens the
 * diff, so you read a change in the editor and decided it by scrolling back to the
 * pane. The diff editor already renders a button strip in the gutter of every hunk
 * (`MenuId.DiffEditorHunkToolbar`, where upstream puts "Revert Block"), so the
 * decisions go there — same commands, same `{serverId, sessionId, changeId,
 * hunkIds}` bag. A decision made in the editor and a decision made in the pane are
 * one code path, which is the only reason they can still mean the same thing next
 * month.
 *
 * What the gutter hands a command is a *diff* fact (`{mapping, originalUri,
 * modifiedUri}`), not a pidux one, so the interesting work is translation: which
 * change is this document, and which hunk is this mapping. Both rules live here,
 * vscode-free, because both are the sort of thing that is silently wrong — a
 * decision applied to the neighbouring hunk looks exactly like it worked.
 */

import { pendingChanges } from '../missionControl/reducer.js';
import { buildReviewModel, type HunkReviewModel } from './hunks.js';
import type { OpenReview } from './openReview.js';
import type { ProposedChange } from '../protocol.js';

export type HunkActionKind = 'accept' | 'reject' | 'iterate';

/** What the pane's commands take, and what the gutter's buttons must produce. */
export interface HunkActionArgs {
	readonly serverId: string;
	readonly sessionId: string;
	readonly changeId: string;
	hunkIds: number[];
}

/**
 * The three buttons. `commandId` is the changes pane's own command
 * (`PIDUX_APPLY_COMMAND` / `PIDUX_REJECT_COMMAND` / `PIDUX_STEER_COMMAND`), spelled
 * here so the two front doors cannot drift apart on what a decision sends.
 */
	/**
	 * The button's words live in the workbench contribution, not here: vscode's
	 * localisation lint requires a string literal as the message, and a table can only
	 * carry a variable. The e2e asserts the labels the user actually sees.
	 */
export const HUNK_TOOLBAR_ITEMS: ReadonlyArray<{
	readonly kind: HunkActionKind;
	readonly commandId: string;
	readonly icon: string;
	readonly order: number;
}> = [
		{ kind: 'accept', commandId: 'pidux.change.apply', icon: 'check', order: 1 },
		// Reject says "change", not "hunk": the daemon's reject endpoint takes a change
		// id and nothing else, so a button that promised one hunk of a five-hunk
		// proposal would quietly discard the other four.
		{ kind: 'reject', commandId: 'pidux.change.reject', icon: 'close', order: 2 },
		{ kind: 'iterate', commandId: 'pidux.change.steer', icon: 'comment-discussion', order: 3 },
	];

/** The part of the diff editor's toolbar context this file can reason about. */
export interface HunkToolbarContextLike {
	readonly modifiedUri?: { readonly path: string } | undefined;
	readonly mapping?: {
		readonly modified: {
			readonly startLineNumber: number;
			/**
			 * vscode's LineRange publishes its exclusive end as
			 * `endLineNumberExclusive`; both names are accepted because reading the
			 * wrong one yields `undefined`, and `undefined` arithmetic matches no hunk
			 * — a gutter button that quietly does nothing is a worse bug than one that
			 * is obviously missing.
			 */
			readonly endLineNumberExclusive?: number;
			readonly endLineNumber?: number;
		};
	} | undefined;
}

export function isHunkToolbarContext(value: unknown): value is HunkToolbarContextLike {
	const v = value as HunkToolbarContextLike | undefined;
	return !!v?.modifiedUri?.path && !!v.mapping?.modified;
}

/**
 * The arguments for the button on this hunk, or nothing when this hunk is not one
 * of ours to decide.
 *
 * Two lookups, and both can fail honestly. The proposed side of a review is a
 * document the extension invents, so its URI names the change only through the
 * registry `openReview.ts` keeps; and the mapping is a line range, matched to the
 * hunk whose new side it covers. Anything unclear returns `undefined` rather than
 * guessing: a decision applied to the neighbouring hunk would be indistinguishable
 * from one that worked.
 *
 * A hunk that deletes without adding covers no line on the new side, so the
 * mapping is empty there. It is matched by position rather than overlap — and a
 * deletion is still a decision someone has to make.
 */
/**
 * The arguments a change command should act on, from whatever it was called with.
 *
 * Two front doors, two shapes, and the gutter adds its own argument on top of the
 * command's — so the commands match on shape rather than position. Betting on
 * position made a gutter click silently do nothing: the pane's bag arrived second
 * (or not at all), validation failed, and the button simply refused to have an
 * effect. The diff context wins when it is present because it is the more specific
 * claim about what is being decided.
 */
/**
 * Why a decision could not be made here, in the five ways it can fail.
 *
 * Each of these used to be `return undefined`, which meant a click on a button the
 * user could see did nothing at all and said nothing either — found on the packaged
 * build, where the pane showed the change as decided while the daemon still had it
 * pending. A refusal the user cannot read is the same bug as a button that is missing.
 */
export type HunkDeclineReason =
	| 'no-diff-context'
	| 'not-a-proposal'
	| 'already-decided'
	| 'no-pending-change'
	| 'no-matching-hunk';

export interface HunkDecline {
	readonly decline: HunkDeclineReason;
}

/** What a document resolves to: the review it belongs to, or the reason it cannot be decided. */
export type HunkResolution = { readonly review: OpenReview; readonly model: HunkReviewModel } | HunkDecline;

export type HunkArgsResult = HunkActionArgs | HunkDecline;

function declined(reason: HunkDeclineReason): HunkDecline {
	return { decline: reason };
}

export function isHunkDecline(result: HunkResolution | HunkArgsResult | undefined): result is HunkDecline {
	return typeof (result as HunkDecline | undefined)?.decline === 'string';
}

export function hunkArgsFrom(
	candidates: readonly unknown[],
	resolve: (uriPath: string) => HunkResolution | undefined,
): HunkArgsResult | undefined {
	const ctx = candidates.find(isHunkToolbarContext);
	if (ctx) {
		return hunkActionArgs(ctx, resolve);
	}
	// Read the property rather than testing `'serverId' in …`: the house lint bans
	// `in`, and a bag whose serverId is not a string is as unusable as one without it.
	return candidates.find(c => typeof (c as HunkActionArgs | undefined)?.serverId === 'string') as HunkActionArgs | undefined;
}

export function hunkActionArgs(
	ctx: HunkToolbarContextLike | undefined | null,
	resolve: (uriPath: string) => HunkResolution | undefined,
): HunkArgsResult | undefined {
	const uriPath = ctx?.modifiedUri?.path;
	const modified = ctx?.mapping?.modified;
	if (!isHunkToolbarContext(ctx) || !uriPath || !modified) {
		return declined('no-diff-context');
	}
	const resolved = resolve(uriPath);
	if (!resolved) {
		return declined('not-a-proposal');
	}
	if (isHunkDecline(resolved)) {
		return resolved;
	}
	if (resolved.model.resolved) {
		return declined('already-decided');
	}
	const start = modified.startLineNumber;
	// LineRange's end is exclusive; the hunk model's newLines is a count.
	const exclusive = modified.endLineNumberExclusive ?? modified.endLineNumber ?? modified.startLineNumber + 1;
	const end = Math.max(start, exclusive - 1);
	const hunk = resolved.model.hunks.find(h => h.newLines > 0
		? h.newStart <= end && start <= h.newStart + h.newLines - 1
		: h.newStart === start || h.newStart === end);
	if (!hunk) {
		return declined('no-matching-hunk');
	}
	return {
		serverId: resolved.review.serverId,
		sessionId: resolved.review.sessionId,
		changeId: resolved.review.changeId,
		hunkIds: [hunk.id],
	};
}

/**
 * The change a review document is showing, while it is still pending.
 *
 * Read through the reducer's own `pendingChanges` rather than by indexing the
 * session by hand: the session key is the reducer's business, and a lookup that
 * guessed at it would stop answering silently — silently, that is, with the buttons
 * simply not there and nothing to read.
 */
export function reviewChange(
	store: { getState(): unknown } | undefined,
	serverId: string,
	sessionId: string,
	changeId: string,
): ProposedChange | undefined {
	const state = store?.getState();
	if (!state) {
		return undefined;
	}
	const change = pendingChanges(state as never, serverId, sessionId).find(c => c.id === changeId);
	return change && change.status === 'pending' ? change : undefined;
}

export { buildReviewModel };
