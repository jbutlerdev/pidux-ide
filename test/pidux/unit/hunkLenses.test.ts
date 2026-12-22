/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hunkLenses } from '../../../src/vs/workbench/contrib/pidux/browser/diffWorkbench/hunkLenses.js';
import { buildReviewModel } from '../../../src/vs/workbench/contrib/pidux/browser/diffWorkbench/hunks.js';
import type { Hunk, ProposedChange } from '../../../src/vs/workbench/contrib/pidux/browser/protocol.js';

const hunk = (over: Partial<Hunk> & { id: number }): Hunk => ({
	old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, lines: ['-a', '+A'], ...over,
});

const change = (hunks: readonly Hunk[], over: Partial<ProposedChange> = {}): ProposedChange => ({
	id: 'c1',
	session_id: 's1',
	path: 'cmd/router.go',
	op: 'modify',
	status: 'pending',
	content: 'a\n',
	base_sha256: 'ff'.repeat(32),
	hunks: [...hunks],
	created_at: '2026-12-22T10:00:00Z',
	...over,
} as ProposedChange);

const target = { serverId: 'gpu', sessionId: 's1', changeId: 'c1' };

describe('hunkLenses — the changes pane’s decisions, where the reading happens', () => {
	it('puts one triple on every hunk, on the hunk’s own line', () => {
		const model = buildReviewModel(change([hunk({ id: 0, new_start: 3 })]));
		assert.equal(model.hunks.length, 1, 'the fixture is one hunk');
		const lenses = hunkLenses(target, model, { isBaseSide: false });
		assert.equal(lenses.length, 3);
		assert.deepEqual(lenses.map(l => l.label), ['Accept hunk', 'Reject hunk', 'Request changes']);
		for (const lens of lenses) {
			assert.equal(lens.line, model.hunks[0].newPreviewLine, 'the buttons sit next to the hunk they decide');
			assert.equal(lens.args.serverId, 'gpu');
			assert.equal(lens.args.sessionId, 's1');
			assert.equal(lens.args.changeId, 'c1');
			assert.deepEqual(lens.args.hunkIds, [model.hunks[0].id], 'a hunk button decides that hunk, not the whole change');
		}
	});

	it('draws nothing on the base side', () => {
		// The left side shows the file as it is. A decision rendered there would sit
		// at base coordinates while meaning proposed ones — off by however many lines
		// the hunk adds, which is how "accept" lands on the wrong hunk.
		const lenses = hunkLenses(target, buildReviewModel(change([hunk({ id: 0 })])), { isBaseSide: true });
		assert.deepEqual(lenses, []);
	});

	it('draws nothing once the change is resolved', () => {
		// A resolved proposal is history. Its buttons must not stay tappable in the
		// editor after the pane has stopped offering them — the same rule the pane's
		// own `enabled` flag encodes.
		const model = buildReviewModel(change([hunk({ id: 0 })], { status: 'applied' }));
		assert.equal(model.resolved, true, 'the fixture really is resolved');
		assert.deepEqual(hunkLenses(target, model, { isBaseSide: false }), []);
	});

	it('keeps every hunk of a multi-hunk change separate', () => {
		const model = buildReviewModel(change([
			hunk({ id: 0, old_start: 1, new_start: 1 }),
			hunk({ id: 1, old_start: 4, new_start: 4, lines: ['-d', '+D'] }),
		]));
		assert.equal(model.hunks.length, 2, 'the fixture is two hunks');
		const lenses = hunkLenses(target, model, { isBaseSide: false });
		assert.equal(lenses.length, 6);
		const byHunk = new Map<number, number>();
		for (const lens of lenses) {
			byHunk.set(lens.args.hunkIds[0], (byHunk.get(lens.args.hunkIds[0]) ?? 0) + 1);
		}
		assert.deepEqual([...byHunk.values()], [3, 3], 'each hunk gets its own three, and none borrows another’s id');
		assert.notEqual(lenses[0].line, lenses[3].line, 'the two triples sit at different lines');
	});

	it('never aims a lens at line zero', () => {
		// A pure deletion hunk touches no line on the new side. Line 0 is not a
		// position the editor can put anything at, so the pair anchors at the top of
		// the file rather than vanishing — a deleted region is still a decision.
		const model = buildReviewModel(change([
			hunk({ id: 0, old_start: 2, old_lines: 2, new_start: 1, new_lines: 0, lines: ['-b', '-c'] }),
		]));
		const lenses = hunkLenses(target, model, { isBaseSide: false });
		assert.ok(lenses.length >= 3, 'the deletion still gets its buttons');
		for (const lens of lenses) {
			assert.ok(lens.line >= 1, `line ${lens.line} cannot hold a lens`);
		}
	});
});

describe('codeLensesFor + reviewChange — the thin mapping the editor is handed', () => {
	it('renders a lens as a whole-line affordance with the pane’s args bag', async () => {
		const { codeLensesFor } = await import('../../../src/vs/workbench/contrib/pidux/browser/diffWorkbench/hunkLensContribution.js');
		const model = buildReviewModel(change([hunk({ id: 0, new_start: 4 })]));
		const [lens] = hunkLenses(target, model, { isBaseSide: false });
		const [codeLens] = codeLensesFor([lens]);
		assert.deepEqual(codeLens.range, { startLineNumber: 4, startColumn: 1, endLineNumber: 4, endColumn: 1 },
			'a lens selects nothing — it is a clickable run at the head of the hunk, not a selection');
		assert.equal(codeLens.command?.id, 'pidux.change.apply', 'the pane’s own Accept command');
		assert.equal(codeLens.command?.title, 'Accept hunk');
		assert.deepEqual(codeLens.command?.arguments, [lens.args], 'the same args bag the pane passes');
	});

	it('stops answering for a change that is no longer pending', async () => {
		const { reviewChange } = await import('../../../src/vs/workbench/contrib/pidux/browser/diffWorkbench/hunkLensContribution.js');
		const { sessionKey } = await import('../../../src/vs/workbench/contrib/pidux/browser/missionControl/reducer.js');
		// The store is faked at the shape the reducer's own accessors read, because
		// `reviewChange` goes through `pendingChanges` — keying a session by hand is
		// the reducer's job, and this test would go red rather than quiet if it changed.
		const store = (c: unknown) => ({ getState: () => ({ sessions: { [sessionKey('gpu', 's1')]: { changeOrder: ['c1'], changes: { c1: c } } } }) }) as never;
		const pending = change([hunk({ id: 0 })]);
		assert.equal(reviewChange(store(pending), 'gpu', 's1', 'c1'), pending);
		assert.equal(reviewChange(store(change([hunk({ id: 0 })], { status: 'applied' })), 'gpu', 's1', 'c1'), undefined,
			'a resolved change is history; its buttons must not stay tappable in the editor');
		assert.equal(reviewChange(store(pending), 'gpu', 'other-session', 'c1'), undefined,
			'a lens for a change in another session would decide the wrong thing');
		assert.equal(reviewChange(undefined as never, 'gpu', 's1', 'c1'), undefined);
	});
});
