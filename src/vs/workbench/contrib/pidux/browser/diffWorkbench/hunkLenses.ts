/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Where the review's per-hunk decisions sit inside the diff editor.
 *
 * The changes pane already has Accept / Reject / Request changes for the selected
 * hunks, and `View` opens the diff — so the reading and the deciding lived in two
 * windows. A hunk you are reading is a hunk you should be able to decide without
 * hunting back to the pane, and the pane's row already proves the shape: the same
 * `{serverId, sessionId, changeId, hunkIds}` arguments against the same
 * `pidux.change.*` commands, so a lens and a button cannot disagree about what
 * "accept" sends to the daemon.
 *
 * vscode-free on purpose: the placement rules are decided here and tested without a
 * window; the provider in `hunkLensContribution.ts` only turns them into ranges.
 */

import type { HunkReviewModel } from './hunks.js';

export type HunkLensKind = 'accept' | 'reject' | 'iterate';

/** The one command a hunk's lens fires; it asks which of the three decisions. */
export const HUNK_DECIDE_COMMAND = 'pidux.hunk.decide';

/** What the lens needs to hand back to the commands when a decision is made. */
export interface HunkLensTarget {
	readonly serverId: string;
	readonly sessionId: string;
	readonly changeId: string;
}

/**
 * The changes pane's own commands (`PIDUX_APPLY_COMMAND`, `PIDUX_REJECT_COMMAND`,
 * `PIDUX_STEER_COMMAND` in `pidux.contribution.ts`), spelled here so the pick and
 * the button cannot drift apart on what a decision means.
 */
export const HUNK_LENS_COMMANDS: Record<HunkLensKind, string> = {
	accept: 'pidux.change.apply',
	reject: 'pidux.change.reject',
	iterate: 'pidux.change.steer',
};

export interface HunkLens {
	readonly label: string;
	/** 1-based line the lens anchors to — the hunk's own first line on the new side. */
	readonly line: number;
	readonly commandId: string;
	readonly args: {
		readonly serverId: string;
		readonly sessionId: string;
		readonly changeId: string;
		readonly hunkIds: readonly number[];
	};
}

/**
 * The three decisions, as a pick.
 *
 * One lens per hunk rather than three: the code lens widget caps a line at about
 * 130px, and three labels overflow it into `Accept hunk | Re…` — a decision the
 * user can neither read nor click, because the clipped half of the decoration
 * swallows the click (which is exactly what the first version of this did, quietly).
 * One short label fits, and the pick costs one extra click on a decision that was
 * two clicks away anyway.
 */
export interface HunkDecision {
	readonly id: HunkLensKind;
	readonly label: string;
	readonly commandId: string;
	readonly description: string;
}

export function hunkDecisions(): HunkDecision[] {
	return [
		{ id: 'accept', label: 'Accept hunk', commandId: HUNK_LENS_COMMANDS.accept, description: 'apply it to the file on the daemon' },
		{ id: 'reject', label: 'Reject hunk', commandId: HUNK_LENS_COMMANDS.reject, description: 'throw the proposal away' },
		{ id: 'iterate', label: 'Request changes', commandId: HUNK_LENS_COMMANDS.iterate, description: 'tell the agent what to do differently' },
	];
}

export const HUNK_LENS_LABEL = 'decide hunk';

/**
 * One lens per hunk, at the hunk's line, deciding only its own hunk.
 *
 * Nothing on the base side: those line numbers describe the file as it is, while
 * the decision is about the proposed one, so a lens there would sit `+n -m` lines
 * off from what it acts on. Nothing once the change is resolved either — a
 * resolved proposal is history, and the pane stops offering its buttons for the
 * same reason (`HunkViewModel.enabled`).
 *
 * A pure deletion touches no line on the new side; its lens anchors at line 1
 * rather than disappearing, because a deleted region is still a decision someone
 * has to make.
 */
export function hunkLenses(
	target: HunkLensTarget,
	model: HunkReviewModel,
	opts: { readonly isBaseSide: boolean },
): HunkLens[] {
	if (opts.isBaseSide || model.resolved) {
		return [];
	}
	const out: HunkLens[] = [];
	for (const hunk of model.hunks) {
		out.push({
			label: HUNK_LENS_LABEL,
			line: Math.max(1, hunk.newPreviewLine ?? 1),
			commandId: HUNK_DECIDE_COMMAND,
			args: {
				serverId: target.serverId,
				sessionId: target.sessionId,
				changeId: target.changeId,
				hunkIds: [hunk.id],
			},
		});
	}
	return out;
}
