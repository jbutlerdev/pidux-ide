/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Where the review's per-hunk decisions sit inside the diff editor.
 *
 * The changes pane already has Accept / Reject / Request changes for the selected
 * hunks, and `View` opens the diff — so the reading and the deciding were in two
 * windows. A hunk you are reading is a hunk you should be able to decide without
 * scrolling back to the pane, and the pane's row already proves the shape: the
 * same three commands, with the same `{serverId, sessionId, changeId, hunkIds}`
 * arguments, so a lens and a button cannot disagree about what "accept" means.
 *
 * The command ids are injected rather than imported: the constants live in the
 * workbench contribution (which imports vscode), and this file must stay
 * vscode-free so the placement rules can be tested without a window. The provider
 * passes the real ids; the defaults here are the same strings, kept honest by the
 * provider's own call.
 */

import type { HunkReviewModel } from './hunks.js';

export type HunkLensKind = 'accept' | 'reject' | 'iterate';

export interface HunkLensTarget {
	readonly serverId: string;
	readonly sessionId: string;
	readonly changeId: string;
}

export interface HunkLensCommandIds {
	readonly accept: string;
	readonly reject: string;
	readonly iterate: string;
}

export interface HunkLens {
	readonly kind: HunkLensKind;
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

const LABELS: Record<HunkLensKind, string> = {
	accept: 'Accept hunk',
	reject: 'Reject hunk',
	iterate: 'Request changes',
};

const ORDER: readonly HunkLensKind[] = ['accept', 'reject', 'iterate'];

/**
 * Three lenses per hunk, at the hunk's line, each deciding only its own hunk.
 *
 * Nothing on the base side: those line numbers describe the file as it is, while
 * the decision is about the proposed one, so a lens there would sit `+n -m` lines
 * off from what it acts on. Nothing once the change is resolved either — a
 * resolved proposal is history, and the pane stops offering its buttons for the
 * same reason (`HunkViewModel.enabled`).
 *
 * A pure deletion touches no line on the new side; its pair anchors at line 1
 * rather than disappearing, because a deleted region is still a decision someone
 * has to make.
 */
export function hunkLenses(
	target: HunkLensTarget,
	model: HunkReviewModel,
	opts: { readonly isBaseSide: boolean; readonly commands?: HunkLensCommandIds },
): HunkLens[] {
	if (opts.isBaseSide || model.resolved) {
		return [];
	}
	const commands = opts.commands ?? HUNK_LENS_COMMANDS;
	const out: HunkLens[] = [];
	for (const hunk of model.hunks) {
		const line = Math.max(1, hunk.newPreviewLine ?? 1);
		for (const kind of ORDER) {
			out.push({
				kind,
				label: LABELS[kind],
				line,
				commandId: commands[kind],
				args: {
					serverId: target.serverId,
					sessionId: target.sessionId,
					changeId: target.changeId,
					hunkIds: [hunk.id],
				},
			});
		}
	}
	return out;
}

/**
 * The same commands the changes pane's buttons fire (`pidux.contribution.ts`'s
 * `PIDUX_APPLY_COMMAND` / `PIDUX_REJECT_COMMAND` / `PIDUX_STEER_COMMAND`). They are
 * spelled here, and handed in by the provider, so the lens and the button cannot
 * drift apart on what "accept this hunk" actually sends.
 */
export const HUNK_LENS_COMMANDS: HunkLensCommandIds = {
	accept: 'pidux.change.apply',
	reject: 'pidux.change.reject',
	iterate: 'pidux.change.steer',
};
