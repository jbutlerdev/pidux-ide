/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
	hunkActionArgs,
	hunkArgsFrom,
	isHunkToolbarContext,
	isHunkDecline,
	reviewChange,
	HUNK_TOOLBAR_ITEMS,
	type HunkActionArgs,
	type HunkArgsResult,
	type HunkDecline,
	type HunkToolbarContextLike,
} from '../../../src/vs/workbench/contrib/pidux/browser/diffWorkbench/hunkActions.js';
import { buildReviewModel } from '../../../src/vs/workbench/contrib/pidux/browser/diffWorkbench/hunks.js';
import { sessionKey } from '../../../src/vs/workbench/contrib/pidux/browser/missionControl/reducer.js';
import type { OpenReview } from '../../../src/vs/workbench/contrib/pidux/browser/diffWorkbench/openReview.js';
import type { Hunk, ProposedChange } from '../../../src/vs/workbench/contrib/pidux/browser/protocol.js';

const hunk = (over: Partial<Hunk> & { id: number }): Hunk => ({
	old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, lines: ['-a', '+A'], ...over,
});

const change = (hunks: readonly Hunk[], over: Partial<ProposedChange> = {}): ProposedChange => ({
	id: 'c1', session_id: 's1', path: 'cmd/router.go', op: 'modify', status: 'pending',
	content: 'a\n', base_sha256: 'ff'.repeat(32), hunks: [...hunks],
	created_at: '2026-12-22T10:00:00Z', ...over,
} as ProposedChange);

const review: OpenReview = { serverId: 'gpu', sessionId: 's1', cwd: '/repo', changeId: 'c1' };

const ctx = (path: string, start: number, end: number): HunkToolbarContextLike => ({
	modifiedUri: { path },
	mapping: { modified: { startLineNumber: start, endLineNumber: end } },
});

const resolver = (model: ReturnType<typeof buildReviewModel> | undefined) =>
	(uriPath: string) => (uriPath === '/pidux/c1' && model ? { review, model } : undefined);

/** What the caller would tell the user: the hunk ids, or which door closed. */
function outcome(result: HunkArgsResult | undefined): readonly number[] | string | undefined {
	if (result === undefined) {
		return undefined;
	}
	return isHunkDecline(result) ? `declined:${result.decline}` : (result as HunkActionArgs).hunkIds;
}

describe('hunkActionArgs — turning a diff fact into a pidux decision', () => {
	it('names the change from the document and the hunk from the mapping', () => {
		const model = buildReviewModel(change([hunk({ id: 3, new_start: 4, new_lines: 2 })]));
		const args = hunkActionArgs(ctx('/pidux/c1', 4, 6), resolver(model));
		assert.deepEqual(args, { serverId: 'gpu', sessionId: 's1', changeId: 'c1', hunkIds: [3] });
	});

	it('reads the mapping’s end as exclusive', () => {
		// The hunk at line 5 starts where this mapping *ends*. Read inclusively, the
		// button on the first hunk would decide the second one, which looks exactly
		// like it worked — the file changes and nobody questions it.
		const model = buildReviewModel(change([
			hunk({ id: 0, new_start: 4, new_lines: 1 }),
			hunk({ id: 1, new_start: 5, new_lines: 1 }),
		]));
		const args = hunkActionArgs(ctx('/pidux/c1', 4, 5), resolver(model));
		assert.deepEqual(args?.hunkIds, [0], 'the button belongs to the hunk it is drawn next to');
	});

	it('refuses when the document is not one of ours', () => {
		const model = buildReviewModel(change([hunk({ id: 0, new_start: 4 })]));
		assert.deepEqual(outcome(hunkActionArgs(ctx('/pidux/other', 4, 5), resolver(model))), 'declined:not-a-proposal',
			'a button on a stranger’s diff must not decide anything, and it has to say so');
		assert.deepEqual(outcome(hunkActionArgs(ctx('/pidux/c1', 4, 5), resolver(undefined))), 'declined:not-a-proposal');
	});

	it('refuses when there is no diff to read a hunk from', () => {
		const model = buildReviewModel(change([hunk({ id: 0, new_start: 4 })]));
		assert.deepEqual(outcome(hunkActionArgs(undefined, resolver(model))), 'declined:no-diff-context',
			'the palette is a front door too, and running the command with no diff open is a question, not a no-op');
		const noLines = { modifiedUri: { path: '/pidux/c1' }, mapping: {} } as unknown as HunkToolbarContextLike;
		assert.deepEqual(outcome(hunkActionArgs(noLines, resolver(model))), 'declined:no-diff-context');
	});

	it('tells "the proposal is gone" apart from "this was never a proposal"', () => {
		const args = hunkArgsFrom([ctx('/pidux/c1', 4, 5)], () => ({ decline: 'no-pending-change' }) satisfies HunkDecline);
		assert.ok(isHunkDecline(args), 'the resolver\'s own refusal reaches the caller untouched');
		assert.deepEqual(args, { decline: 'no-pending-change' });
	});

	it('a bag handed over by the changes pane is never a refusal', () => {
		// The pane's row carries change+server+cwd with the click, so the resolver is not
		// even consulted: only the diff editor's front door can decline.
		const bag = { serverId: 'gpu', sessionId: 's1', changeId: 'c1' };
		assert.deepEqual(hunkArgsFrom([bag], () => undefined), bag);
	});

	it('refuses once the change is resolved', () => {
		const model = buildReviewModel(change([hunk({ id: 0, new_start: 4 })], { status: 'applied' }));
		assert.equal(model.resolved, true, 'the fixture really is resolved');
		assert.deepEqual(outcome(hunkActionArgs(ctx('/pidux/c1', 4, 5), resolver(model))), 'declined:already-decided',
			'a resolved proposal is history; its buttons must not stay tappable');
	});

	it('still decides a hunk that only deletes', () => {
		// No added lines means the mapping is empty on the new side, so overlap finds
		// nothing — and a deleted region is the decision most likely to need refusing.
		const model = buildReviewModel(change([
			hunk({ id: 7, old_start: 9, old_lines: 2, new_start: 9, new_lines: 0, lines: ['-b', '-c'] }),
		]));
		const args = hunkActionArgs(ctx('/pidux/c1', 9, 9), resolver(model));
		assert.deepEqual(args?.hunkIds, [7]);
	});

	it('refuses when no hunk covers the mapping', () => {
		const model = buildReviewModel(change([hunk({ id: 0, new_start: 40, new_lines: 1 })]));
		assert.deepEqual(outcome(hunkActionArgs(ctx('/pidux/c1', 4, 6), resolver(model))), 'declined:no-matching-hunk',
			'guessing a hunk would apply the decision to the wrong patch');
	});

	it('recognises only the diff editor’s own context', () => {
		assert.equal(isHunkToolbarContext(undefined), false);
		assert.equal(isHunkToolbarContext({ modifiedUri: { path: '/pidux/c1' } }), false, 'a mapping is required');
		assert.equal(isHunkToolbarContext({ mapping: { modified: { startLineNumber: 1, endLineNumber: 2 } } }), false);
		assert.equal(isHunkToolbarContext(ctx('/pidux/c1', 1, 2)), true);
	});
});

describe('the gutter’s three buttons', () => {
	it('are the pane’s three decisions, wired to the pane’s commands', () => {
		// Two front doors to the same action. If they ever name different commands,
		// the same gesture means different things depending on where you looked.
		assert.deepEqual(HUNK_TOOLBAR_ITEMS.map(i => i.commandId), ['pidux.change.apply', 'pidux.change.reject', 'pidux.change.steer']);
		assert.deepEqual(HUNK_TOOLBAR_ITEMS.map(i => i.order), [1, 2, 3], 'a stable order, so muscle memory transfers');
		for (const item of HUNK_TOOLBAR_ITEMS) {
			assert.ok(item.icon.length > 0, `${item.kind} needs an icon — the gutter is 34px wide`);
		}
	});
});

describe('reviewChange — the change behind a review document', () => {
	const store = (c: unknown) => ({ getState: () => ({ sessions: { [sessionKey('gpu', 's1')]: { changeOrder: ['c1'], changes: { c1: c } } } }) });

	it('finds a pending change through the reducer', () => {
		const pending = change([hunk({ id: 0 })]);
		assert.equal(reviewChange(store(pending), 'gpu', 's1', 'c1'), pending);
	});

	it('refuses a resolved change and a stranger session', () => {
		assert.equal(reviewChange(store(change([hunk({ id: 0 })], { status: 'applied' })), 'gpu', 's1', 'c1'), undefined);
		assert.equal(reviewChange(store(change([hunk({ id: 0 })])), 'gpu', 'other', 'c1'), undefined);
		assert.equal(reviewChange(undefined, 'gpu', 's1', 'c1'), undefined);
	});
});

describe('hunkArgsFrom — one command, two front doors', () => {
	const model = buildReviewModel(change([hunk({ id: 0, new_start: 1, new_lines: 2 })]));
	const resolve = resolver(model);
	const bag = { serverId: 'gpu', sessionId: 's1', changeId: 'c1', hunkIds: [0] };

	it('passes the pane’s own bag straight through', () => {
		assert.deepEqual(hunkArgsFrom([bag], resolve), bag);
	});

	it('translates the gutter’s diff context wherever it sits in the arguments', () => {
		// The diff editor appends its context after the command's own arguments, so
		// reading position 1 made a gutter click do nothing at all — silently.
		const c = ctx('/pidux/c1', 1, 3);
		assert.deepEqual(hunkArgsFrom([undefined, c], resolve), { serverId: 'gpu', sessionId: 's1', changeId: 'c1', hunkIds: [0] });
		assert.deepEqual(hunkArgsFrom([c], resolve)?.hunkIds, [0]);
	});

	it('prefers the diff context when both arrive', () => {
		// The gutter knows which hunk the button was drawn on; a stale bag from the
		// pane would decide a different one.
		const c = ctx('/pidux/c1', 1, 3);
		assert.deepEqual(hunkArgsFrom([bag, c], resolve)?.hunkIds, [0]);
	});

	it('gives nothing when the document is not a review, rather than falling back', () => {
		// A button on someone else's diff must not decide the pane's currently selected
		// change, which is what a naive fallback would have done.
		const foreign = ctx('/pidux/not-mine', 1, 3);
		// The decline is the proof the guard held: the diff context was consulted and
		// refused, rather than the pane's bag being used as a fallback target.
		assert.deepEqual(hunkArgsFrom([foreign, bag], resolve), { decline: 'not-a-proposal' });
	});

	it('returns undefined when there is no subject at all', () => {
		assert.equal(hunkArgsFrom([], resolve), undefined);
		assert.equal(hunkArgsFrom([undefined, null, 'x'], resolve), undefined);
	});
});

describe('the diff editor’s real mapping shape', () => {
	it('understands vscode’s own LineRange field names', () => {
		// vscode publishes the exclusive end as `endLineNumberExclusive`. Reading
		// `endLineNumber` instead produced `undefined`, matched no hunk, and the
		// gutter button did nothing at all — no error, no verdict, no clue.
		const model = buildReviewModel(change([hunk({ id: 0, new_start: 1, new_lines: 2 })]));
		const real = {
			modifiedUri: { path: '/pidux/c1' },
			mapping: { modified: { startLineNumber: 1, endLineNumberExclusive: 3 } },
		};
		assert.deepEqual(hunkActionArgs(real as HunkToolbarContextLike, resolver(model))?.hunkIds, [0]);
	});
});
