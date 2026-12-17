/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Involved-mode review card: read model → render rows.
 *
 * The fork's `ViewPane` renders these rows and forwards taps; the accept
 * subset, the preview bytes and the refusal reasons all come from ./hunks.ts,
 * so the card cannot show a state the daemon would not produce.
 */
import type { ProposedChange } from '../protocol.js';
import { applyHunks, buildReviewModel, type ApplyResult, type HunkReviewModel } from './hunks.js';
import type { HunkPaint } from './diffWorkbenchContribution.js';

export interface ReviewCard {
	changeId: string;
	path: string;
	op: string;
	status: string;
	/** e.g. "edit · 3 hunks · +4/−1 · pending". */
	summary: string;
	rows: readonly ReviewRow[];
	/** Present when the preview could not be built; the accept button is off. */
	failure?: { reason: string; message: string };
}

export interface ReviewRow {
	hunkId: number;
	label: string;
	accepted: boolean;
	enabled: boolean;
	/** "+2 −1" for the card's right column. */
	counts: string;
	paint: HunkPaint;
}

export interface BuildReviewInput {
	change: ProposedChange;
	/** the base buffer as the client last read it (via the pidux fs provider) */
	baseText: string;
	/** the user's current subset; defaults to every hunk */
	selectedIds?: number[];
	/** injected sha256 — without it only the context check can catch a moved file */
	sha256?: (text: string) => string;
}

export interface BuiltReview {
	card: ReviewCard;
	model: HunkReviewModel;
	result: ApplyResult;
}

/**
 * One call per render: fold the change + the current base into the card, the
 * review model and the preview result (the caller shows `result.text` in the
 * diff editor's modified side, or `card.failure` in a notification).
 */
export function buildReview(input: BuildReviewInput): BuiltReview {
	const model = buildReviewModel(input.change, input.selectedIds);
	const result = applyHunks(input.change, input.baseText, model.selectedIds, { sha256: input.sha256 });
	const ranges = result.ok ? result.lineRanges : {};
	const rows: ReviewRow[] = model.hunks.map(h => {
		const range = ranges[h.id];
		// Whole-buffer semantics: fall back to the daemon's own numbers.
		const startLine = range?.startLine ?? h.newStart;
		const endLine = range?.endLine ?? (h.newStart + h.newLines - 1);
		return {
			hunkId: h.id,
			label: h.label,
			accepted: h.selected,
			enabled: h.enabled,
			counts: `+${h.added} −${h.removed}`,
			paint: { hunkId: h.id, accepted: h.selected, startLine, endLine, added: h.added, removed: h.removed },
		};
	});
	const added = model.hunks.reduce((n, h) => n + h.added, 0);
	const removed = model.hunks.reduce((n, h) => n + h.removed, 0);
	return {
		card: {
			changeId: model.changeId,
			path: model.path,
			op: model.op,
			status: model.status,
			summary: `${model.op} · ${model.hunks.length} hunk${model.hunks.length === 1 ? '' : 's'} · +${added}/−${removed} · ${model.status}`,
			rows,
			failure: result.ok ? undefined : { reason: result.reason, message: result.message },
		},
		model,
		result,
	};
}

export interface DiffLine {
	readonly text: string;
	readonly kind: 'add' | 'del' | 'ctx';
}

/**
 * The lines of one hunk, as the pane should print them. The daemon already
 * worked them out (protocol-v2 §4 owns the diff), so this only classifies and
 * caps: a regeneration that rewrites 4,000 lines must not be poured into a
 * sidebar. `hidden` is what was left out and must be said out loud — a truncated
 * diff presented as the whole thing is worse than no diff at all.
 */
export function diffLinesFor(lines: readonly string[] | undefined, cap: number): { lines: DiffLine[]; hidden: number } {
	const src = lines ?? [];
	const out: DiffLine[] = [];
	for (let i = 0; i < src.length; i++) {
		if (out.length >= cap) {
			return { lines: out, hidden: src.length - i };
		}
		const text = src[i];
		const marker = text.charAt(0);
		out.push({ text, kind: marker === '+' ? 'add' : marker === '-' ? 'del' : 'ctx' });
	}
	return { lines: out, hidden: 0 };
}
