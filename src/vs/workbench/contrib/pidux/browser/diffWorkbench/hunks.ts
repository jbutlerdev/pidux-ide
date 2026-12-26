/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Involved-mode diff review.
 *
 * The daemon owns diffing (protocol-v2 §4: hunks come from `git diff --no-index
 * --unified=3`, are stored with the row and are "the same numbers the UI shows
 * and apply consumes"). This module never diffs — it turns those hunks into a
 * per-hunk accept/reject UI model and computes the *preview* buffer the
 * review editor shows, which must agree byte-for-byte with what the daemon's
 * `POST /changes/apply` will write.
 *
 * Hunk semantics implemented (§4, unified diff):
 *  - `old_start` / `new_start` are 1-based.
 *  - body lines are prefixed `+` (added), `-` (removed) or ` ` (context);
 *    `old_lines` base lines are consumed per hunk, `new_lines` produced.
 *  - `old_lines: 0` is a pure insertion *after* `old_start` (`-N,0`), and
 *    `old_start: 0` inserts before the first line (`-0,K`).
 *  - the `\ No newline at end of file` directive applies to the line it
 *    follows, which is what makes the preview's trailing bytes exact.
 *  - hunks are applied in ascending `old_start`; base lines between them are
 *    copied verbatim from the base, never from the proposal.
 */

import type { ChangeOp, Hunk, ProposedChange } from '../protocol.js';

export type HunkLineKind = 'add' | 'del' | 'ctx';

export interface HunkLine {
	kind: HunkLineKind;
	/** body text without the diff marker. */
	text: string;
	/** false when git said this line has no trailing newline. */
	newlineAfter: boolean;
}

/** Parse a hunk body. Throws on a body line that is not a diff line — a
 *  corrupt proposal must not silently render as a plausible-looking diff. */
export function classifyHunkLines(lines: string[]): HunkLine[] {
	const out: HunkLine[] = [];
	for (const raw of lines ?? []) {
		if (typeof raw !== 'string') {
			throw new Error(`hunk body must be strings, got ${typeof raw}`);
		}
		if (raw === '') {
			// A context line whose single leading space was stripped in transit
			// (proxies do this to trailing whitespace). Nothing was added or
			// removed here, so treat it as empty context.
			out.push({ kind: 'ctx', text: '', newlineAfter: true });
			continue;
		}
		const marker = raw[0];
		if (marker === '\\') {
			if (!out.length) {
				throw new Error('no-newline directive before any diff line');
			}
			out[out.length - 1] = { ...out[out.length - 1], newlineAfter: false };
			continue;
		}
		const text = raw.slice(1);
		switch (marker) {
			case '+':
				out.push({ kind: 'add', text, newlineAfter: true });
				break;
			case '-':
				out.push({ kind: 'del', text, newlineAfter: true });
				break;
			case ' ':
				out.push({ kind: 'ctx', text, newlineAfter: true });
				break;
			default:
				throw new Error(`unrecognised hunk line ${JSON.stringify(raw)}`);
		}
	}
	return out;
}

export interface HunkViewModel {
	id: number;
	/** default accept: the daemon's "no hunks" means the whole buffer. */
	selected: boolean;
	/** false once the change is resolved — a stale card must not be tappable. */
	enabled: boolean;
	op: ChangeOp;
	oldStart: number;
	oldLines: number;
	newStart: number;
	newLines: number;
	added: number;
	removed: number;
	context: number;
	/** 1-based first line the hunk touches on each side, null when it touches none. */
	oldPreviewLine: number | null;
	newPreviewLine: number | null;
	/** One-line summary for the review strip. */
	label: string;
	lines: HunkLine[];
}

export interface HunkReviewModel {
	changeId: string;
	sessionId: string;
	path: string;
	op: ChangeOp;
	status: ProposedChange['status'];
	baseSha256: string | null;
	hunks: HunkViewModel[];
	selectedIds: number[];
	allSelected: boolean;
	noneSelected: boolean;
	/** a resolved change cannot be reviewed any more. */
	resolved: boolean;
}

/**
 * The accept/reject UI model for one proposed change. `selectedIds` defaults
 * to every hunk (which is what the daemon does when `apply` omits the field);
 * pass the user's subset to re-render after a toggle.
 */
export function buildReviewModel(change: ProposedChange, selectedIds?: number[]): HunkReviewModel {
	if (!change?.id) {
		throw new Error('review model requires a change id');
	}
	const want = selectedIds === undefined
		? change.hunks.map(h => h.id)
		: dedupeSortedIds(selectedIds, change);
	const enabled = change.status === 'pending';
	const hunks: HunkViewModel[] = change.hunks.map(h => {
		const lines = classifyHunkLines(h.lines);
		const added = count(lines, 'add');
		const removed = count(lines, 'del');
		const context = count(lines, 'ctx');
		return {
			id: h.id,
			selected: want.includes(h.id),
			enabled,
			op: change.op,
			oldStart: h.old_start,
			oldLines: h.old_lines,
			newStart: h.new_start,
			newLines: h.new_lines,
			added,
			removed,
			context,
			oldPreviewLine: h.old_lines > 0 ? h.old_start : null,
			newPreviewLine: h.new_lines > 0 ? h.new_start : null,
			label: h.old_lines > 0
				? `L${h.old_start}-${h.old_start + h.old_lines - 1} +${added}/-${removed}`
				: `after L${h.old_start} +${added}/-${removed}`,
			lines,
		};
	});
	return {
		changeId: change.id,
		sessionId: change.session_id,
		path: change.path,
		op: change.op,
		status: change.status,
		baseSha256: change.base_sha256,
		hunks,
		selectedIds: want,
		allSelected: hunks.length > 0 && want.length === hunks.length,
		noneSelected: hunks.length > 0 && want.length === 0,
		resolved: change.status !== 'pending',
	};
}

function count(lines: HunkLine[], kind: HunkLineKind): number {
	let n = 0;
	for (const l of lines) {
		if (l.kind === kind) {
			n++;
		}
	}
	return n;
}

function dedupeSortedIds(ids: number[], change: ProposedChange): number[] {
	const known = new Set(change.hunks.map(h => h.id));
	const out: number[] = [];
	for (const id of ids) {
		if (typeof id !== 'number' || !Number.isInteger(id)) {
			throw new Error(`hunk id must be an integer, got ${String(id)}`);
		}
		if (!known.has(id)) {
			throw new Error(`unknown hunk id ${id} for change ${change.id}`);
		}
		if (!out.includes(id)) {
			out.push(id);
		}
	}
	return out.sort((a, b) => a - b);
}

// ─── preview application ─────────────────────────────────────────────────────

export type ApplyFailureReason =
	| 'stale-base'
	| 'context-mismatch'
	| 'unknown-hunk'
	| 'overlapping'
	| 'bad-hunk'
	| 'bad-selection';

export interface ApplyFailure {
	ok: false;
	reason: ApplyFailureReason;
	message: string;
	/** base line (1-based) where the fold stopped matching, when known. */
	atLine?: number;
}

export interface ApplySuccess {
	ok: true;
	/** The exact bytes `apply` will write ("" when `deletes`). */
	text: string;
	deletes: boolean;
	appliedHunkIds: number[];
	changed: boolean;
	/**
	 * Where each requested hunk landed *in the preview*, in 1-based inclusive
	 * lines — `new_start`/`new_lines` are the daemon's numbers for the whole
	 * proposal, so a subset shifts them and the review editor needs the shifted
	 * ones to decorate. `startLine > endLine` marks an insertion at `startLine`;
	 * a hunk that produced nothing maps to `null`.
	 *
	 * An empty object means "use the row's own `new_start`/`new_lines`" — which
	 * is right exactly when the whole proposal was applied (`applyWholeBuffer`).
	 */
	lineRanges: Record<number, { startLine: number; endLine: number } | null>;
}

export type ApplyResult = ApplySuccess | ApplyFailure;

export interface ApplyOptions {
	/** sha256 hex of a string, injected (the workbench has node's crypto, the
	 *  daemon has its own; the pure module must not import either). */
	sha256?: (text: string) => string;
	/** Overrides the change's own `base_sha256` (e.g. the sha256 the client got
	 *  from `GET /api/fs/read`). */
	baseSha256?: string | null;
}

interface BaseLine {
	text: string;
	newlineAfter: boolean;
}

/** Split with the trailing newline kept as a flag, so re-joining is exact. */
function splitBase(text: string): BaseLine[] {
	if (text === '') {
		return [];
	}
	const ends = text.endsWith('\n');
	const parts = text.split('\n');
	if (ends) {
		parts.pop();
	}
	return parts.map((t, i) => ({ text: t, newlineAfter: ends || i < parts.length - 1 }));
}

function render(lines: BaseLine[]): string {
	let out = '';
	for (const l of lines) {
		out += l.text + (l.newlineAfter ? '\n' : '');
	}
	return out;
}

/**
 * Produce the preview buffer for a selected hunk subset.
 *
 * Staleness is checked two ways, because the file can move under the review
 * in two different ways: with `sha256` injected we compare against
 * `base_sha256` up front (`stale-base`, exactly the daemon's 409 path); without
 * it, the context and deleted lines must still match the base or we report
 * `context-mismatch` rather than emit a buffer the daemon would reject.
 */
export function applyHunks(
	change: ProposedChange,
	baseText: string,
	selectedIds: number[],
	opts: ApplyOptions = {}
): ApplyResult {
	if (!change?.op) {
		return fail('bad-hunk', 'change has no op');
	}
	const ids = dedupeSortedIds(selectedIds, change);

	if (change.op === 'delete') {
		return { ok: true, text: '', deletes: true, appliedHunkIds: ids, changed: true, lineRanges: {} };
	}

	if (change.op === 'create') {
		if (baseText !== '') {
			return fail('stale-base', `create proposed against an absent file, but the base is not empty (${baseText.length} bytes)`);
		}
		const wanted = select(change, ids);
		if (!wanted.length) {
			return { ok: true, text: '', deletes: false, appliedHunkIds: [], changed: false, lineRanges: {} };
		}
		const out: BaseLine[] = [];
		const lineRanges: Record<number, { startLine: number; endLine: number } | null> = {};
		for (const h of wanted) {
			const start = out.length + 1;
			for (const l of classifyHunkLines(h.lines)) {
				if (l.kind === 'add') {
					out.push({ text: l.text, newlineAfter: l.newlineAfter });
				} else if (l.kind === 'del') {
					return fail('bad-hunk', `create hunk #${h.id} removes lines from an empty file`);
				} else {
					return fail('bad-hunk', `create hunk #${h.id} carries context lines`);
				}
			}
			lineRanges[h.id] = out.length >= start ? { startLine: start, endLine: out.length } : { startLine: start, endLine: start - 1 };
		}
		return { ok: true, text: render(out), deletes: false, appliedHunkIds: ids, changed: out.length > 0, lineRanges };
	}

	// edit
	const expected = opts.baseSha256 !== undefined ? opts.baseSha256 : change.base_sha256;
	if (opts.sha256 && expected !== null && expected !== undefined) {
		const actual = opts.sha256(baseText);
		if (actual !== expected) {
			return fail('stale-base', `base changed under the review: sha256 ${actual}, proposal was built on ${expected}`);
		}
	}

	const base = splitBase(baseText);
	const wanted = select(change, ids);
	if (!wanted.length) {
		return { ok: true, text: baseText, deletes: false, appliedHunkIds: [], changed: false, lineRanges: {} };
	}

	const out: BaseLine[] = [];
	const lineRanges: Record<number, { startLine: number; endLine: number } | null> = {};
	/** number of base lines consumed so far (0-based index of the next one). */
	let cursor = 0;
	for (const h of wanted) {
		if (h.old_start < 0 || h.old_lines < 0) {
			return fail('bad-hunk', `hunk #${h.id} has negative offsets`);
		}
		if (h.old_start > base.length) {
			return fail('context-mismatch', `hunk #${h.id} starts at line ${h.old_start}, past the end of a ${base.length}-line base`, h.old_start);
		}
		// Lines to copy verbatim before the hunk body. A pure insertion
		// (`-N,0`) lands *after* line N, so it copies N lines; a hunk that
		// consumes base lines copies up to N-1 and its body reads from N.
		const copyUpTo = h.old_lines === 0 ? h.old_start : h.old_start - 1;
		// Hunks are non-overlapping by construction (one diff of one buffer), so a
		// hunk starting before the previous one finished consuming the base is a
		// contract violation — refuse instead of emitting a mangled buffer. An
		// insertion (`old_lines: 0`) claims only the gap after `old_start`, so an
		// insertion at N plus a hunk consuming N+1 is legal, consuming N is not.
		if (copyUpTo < cursor) {
			return fail('overlapping', `hunk #${h.id} starts before the previous hunk finished (base line ${copyUpTo + 1} < ${cursor + 1})`, copyUpTo + 1);
		}
		while (cursor < copyUpTo) {
			out.push(base[cursor++]);
		}
		const lines = classifyHunkLines(h.lines);
		let consumed = 0;
		let produced = 0;
		const outStart = out.length + 1;
		for (const l of lines) {
			if (l.kind === 'add') {
				out.push({ text: l.text, newlineAfter: l.newlineAfter });
				produced++;
				continue;
			}
			const at = h.old_start - 1 + consumed;
			if (at >= base.length) {
				return fail('context-mismatch', `hunk #${h.id} reads past the end of the base`, at + 1);
			}
			if (base[at].text !== l.text) {
				return fail(
					'context-mismatch',
					`hunk #${h.id} no longer matches the base at line ${at + 1}: expected ${JSON.stringify(base[at].text)}`,
					at + 1
				);
			}
			consumed++;
			if (l.kind === 'ctx') {
				// Keep the base's own line object (and its newline state): the
				// proposal did not touch it.
				out.push(l.newlineAfter ? base[at] : { text: base[at].text, newlineAfter: false });
				produced++;
			}
		}
		if (consumed !== h.old_lines) {
			return fail('bad-hunk', `hunk #${h.id} declares ${h.old_lines} old lines but its body consumes ${consumed}`);
		}
		if (produced !== h.new_lines) {
			return fail('bad-hunk', `hunk #${h.id} declares ${h.new_lines} new lines but its body produces ${produced}`);
		}
		lineRanges[h.id] = out.length >= outStart ? { startLine: outStart, endLine: out.length } : { startLine: outStart, endLine: outStart - 1 };
		cursor = copyUpTo + h.old_lines;
	}
	// copy whatever trails the last applied hunk
	while (cursor < base.length) {
		out.push(base[cursor++]);
	}
	const text = render(out);
	return { ok: true, text, deletes: false, appliedHunkIds: ids, changed: text !== baseText, lineRanges };
}

/**
 * The daemon's no-`hunks` path: it writes `content` verbatim. No arithmetic,
 * so no way to disagree.
 */
export function applyWholeBuffer(change: ProposedChange): ApplyResult {
	switch (change.op) {
		case 'delete':
			return { ok: true, text: '', deletes: true, appliedHunkIds: change.hunks.map(h => h.id), changed: true, lineRanges: {} };
		case 'create':
		case 'edit':
			if (typeof change.content !== 'string') {
				return fail('bad-hunk', `change ${change.id} has no content buffer to apply`);
			}
			return { ok: true, text: change.content, deletes: false, appliedHunkIds: change.hunks.map(h => h.id), changed: true, lineRanges: {} };
		default:
			return fail('bad-hunk', `unknown op ${String(change.op)}`);
	}
}

function select(change: ProposedChange, ids: number[]): Hunk[] {
	const byId = new Map(change.hunks.map(h => [h.id, h]));
	return ids.map(id => byId.get(id)!).filter(Boolean);
}

function fail(reason: ApplyFailureReason, message: string, atLine?: number): ApplyFailure {
	return { ok: false, reason, message, atLine };
}

/**
 * Hunks touching a line range — used to decide which hunks an inline comment
 * on a selection is about.
 */
export function hunksOverlappingRange(
	change: ProposedChange,
	range: { startLine: number; endLine: number },
	side: 'old' | 'new' = 'old'
): Hunk[] {
	const start = Math.min(range.startLine, range.endLine);
	const end = Math.max(range.startLine, range.endLine);
	return change.hunks.filter(h => {
		const first = side === 'old' ? h.old_start : h.new_start;
		const lines = side === 'old' ? h.old_lines : h.new_lines;
		// an insertion (0 lines) belongs to the range when its anchor is inside it
		if (lines === 0) {
			return first >= start && first <= end;
		}
		const last = first + lines - 1;
		return last >= start && first <= end;
	});
}
