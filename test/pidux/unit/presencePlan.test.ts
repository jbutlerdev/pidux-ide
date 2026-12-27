/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * The presence overlay's drawing chain, end to end and with no editor: raw
 * presence frames → `reducePresence` → `paintPresence` → decoration descriptors.
 *
 * This is the test that the overlay never had. Its absence is the whole story
 * of that feature: the paint logic was complete and green while nothing called
 * it, so every peer's viewport was invisible and every suite still passed. The
 * load-bearing case is the first one — delete the `paintPresence` call in
 * `planPresenceOverlay` (or the viewport half of its result) and it goes red.
 *
 * Run: node --experimental-strip-types --import ./test/pidux/registerTsHooks.mjs \
 *        --test 'test/pidux/unit/*.test.ts'
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
	emptyPresence,
	PRESENCE_PALETTE,
	reducePresence,
	buildPresenceFrame,
	type PresenceBook,
} from '../../../src/vs/workbench/contrib/pidux/browser/presenceOverlay/actorMap.js';
import { initialFollow } from '../../../src/vs/workbench/contrib/pidux/browser/presenceOverlay/follow.js';
import {
	PRESENCE_CARET_CLASS,
	PRESENCE_RECT_CLASS,
	planPresenceOverlay,
	presenceColorSlot,
	wireFileForPath,
	type PresencePlanInput,
} from '../../../src/vs/workbench/contrib/pidux/browser/presenceOverlay/presencePlan.js';
import { localCursorFields } from '../../../src/vs/workbench/contrib/pidux/browser/presenceOverlay/presenceOverlayView.js';
import { viewportFromVisibleLines } from '../../../src/vs/workbench/contrib/pidux/browser/presenceOverlay/presenceViewport.js';

const T0 = 1_000_000;

/** The editor being painted: 40 visible lines starting at line 10, as the
 *  controller fills it from `getVisibleRanges()` / `getLineCount()`. `maxLine` is
 *  what the paint is told and `lineCount` what the planner is told — the same
 *  `model.getLineCount()` in the controller, split here to test the two edges. */
function editorSnapshot(opts?: { maxLine?: number; lineCount?: number }): PresencePlanInput {
	return {
		book: emptyPresence(),
		follow: initialFollow(),
		followedCursor: null,
		file: 'src/a.ts',
		editor: {
			editorId: 'editor-1',
			firstVisibleLine: 10,
			lastVisibleLine: 50,
			maxLine: opts?.maxLine,
			topLine: 10,
			now: T0,
		},
		lineCount: opts?.lineCount,
	};
}

function withPeer(book: PresenceBook, id: string, file: string | null, viewport: { start_line: number; end_line: number } | null, cursor?: { line: number; character: number }): PresenceBook {
	return reducePresence(book, {
		type: 'presence_update',
		data: { actor: { id, name: id.charAt(0).toUpperCase() + id.slice(1), kind: 'human' }, file, cursor, viewport },
	}, T0);
}

test('a peer who is reading a file lands in the decorations — the whole point of the overlay', () => {
	const input = editorSnapshot({ maxLine: 200, lineCount: 200 });
	const book = withPeer(emptyPresence(), 'amy', 'src/a.ts', { start_line: 40, end_line: 45 });
	const plan = planPresenceOverlay({ ...input, book });

	assert.equal(plan.file, 'src/a.ts', 'the plan says which file it is for, so the controller can refuse a stale one');
	const rect = plan.decorations.find(d => d.className.startsWith(`${PRESENCE_RECT_CLASS}-`));
	assert.ok(rect, `the peer's viewport rect reached the decorations (got ${JSON.stringify(plan.decorations)})`);
	assert.equal(rect!.startLineNumber, 40);
	assert.equal(rect!.endLineNumber, 45);
	assert.equal(rect!.isWholeLine, true, 'a reading rect covers whole lines, not a column range');
	assert.match(rect!.className, /^pidux-presence-rect-\d+$/, 'a class the theme participant registers');
	assert.match(rect!.hoverText, /amy/i, 'and the hover says who');
});

test('a peer who is reading a different file is never drawn in this one', () => {
	const input = editorSnapshot({ maxLine: 200, lineCount: 200 });
	const book = withPeer(emptyPresence(), 'amy', 'src/b.ts', { start_line: 1, end_line: 200 });
	const plan = planPresenceOverlay({ ...input, book });

	assert.deepEqual(plan.decorations, [], "someone's reading position in another document must not be painted here");
});

test('an editor with no file draws nothing, rather than painting peers into whatever is open', () => {
	const book = withPeer(emptyPresence(), 'amy', 'src/a.ts', { start_line: 3, end_line: 9 });
	const plan = planPresenceOverlay({ ...editorSnapshot({ maxLine: 200, lineCount: 200 }), book, file: '' });

	assert.equal(plan.file, '');
	assert.deepEqual(plan.decorations, []);
});

test('an empty book draws nothing — a disconnect leaves no ghost rect behind', () => {
	const plan = planPresenceOverlay({ ...editorSnapshot({ maxLine: 200, lineCount: 200 }), book: emptyPresence() });
	assert.deepEqual(plan.decorations, []);
});

test('a rect is clamped to the document actually open here, not the one the peer measured', () => {
	const book = withPeer(emptyPresence(), 'amy', 'src/a.ts', { start_line: 8, end_line: 400 });
	const clamped = planPresenceOverlay({ ...editorSnapshot({ maxLine: 10, lineCount: 10 }), book });
	const rect = clamped.decorations.find(d => d.className.startsWith(`${PRESENCE_RECT_CLASS}-`));
	assert.ok(rect, 'the peer really is reading something, so the rect survives rather than being refused');
	assert.equal(rect!.endLineNumber, 10, 'clamped to model.getLineCount()');

	// The second edge: the paint was told nothing about this model, so the planner
	// is the only thing that knows the document ends at line 5.
	const stale = planPresenceOverlay({ ...editorSnapshot({ lineCount: 5 }), book });
	assert.deepEqual(stale.decorations, [], 'a rect entirely below a document that shrank has nothing to draw');
});

test('a peer caret is drawn one column right of the wire character', () => {
	const input = editorSnapshot({ maxLine: 200, lineCount: 200 });
	const book = withPeer(emptyPresence(), 'amy', 'src/a.ts', null, { line: 12, character: 7 });
	const plan = planPresenceOverlay({ ...input, book });

	const caret = plan.decorations.find(d => d.className.startsWith(`${PRESENCE_CARET_CLASS}-`));
	assert.ok(caret, `the peer's caret reached the decorations (got ${JSON.stringify(plan.decorations)})`);
	assert.equal(caret!.startLineNumber, 12);
	assert.equal(caret!.startColumn, 8, 'the wire is 0-based, Monaco is 1-based');
	assert.equal(caret!.isWholeLine, false);
});

test('the local actor never decorates itself', () => {
	const input = editorSnapshot({ maxLine: 200, lineCount: 200 });
	const book = withPeer(emptyPresence(), 'me', 'src/a.ts', { start_line: 4, end_line: 6 }, { line: 4, character: 0 });
	const plan = planPresenceOverlay({ ...input, book, selfActorId: 'me' });

	assert.deepEqual(plan.decorations, [], 'my own viewport and caret are what I am already looking at');
});

test('a beat the local actor publishes carries the viewport as the wire spells it', () => {
	// The other half of the wiring: what this window sends. The socket itself is
	// the extension host's business (the renderer's CSP forbids it), so what can
	// be proven here is that the beat the controller builds says "lines 10..50".
	const fields = localCursorFields({
		sessionId: 's1',
		file: 'src/a.ts',
		cursor: { line: 10, character: 0 },
		following: null,
		viewport: viewportFromVisibleLines(10, 50),
	});
	const frame = buildPresenceFrame({
		sessionId: fields.sessionId,
		actor: { id: 'me', name: 'me', kind: 'human' },
		file: fields.file,
		cursor: fields.cursor,
		selection: fields.selection,
		following: fields.following,
		viewport: fields.viewport,
	});

	assert.deepEqual(frame.viewport, { start_line: 10, end_line: 50 }, 'snake_case on the wire, camelCase in here');

	// A window with nothing to measure must send an absent viewport, not a zeroed
	// one — the daemon inherits an absent rect and would paint 0..0 for a clear.
	const blind = localCursorFields({ sessionId: 's1', file: 'src/a.ts', cursor: null, following: null, viewport: null });
	const blindFrame = buildPresenceFrame({
		sessionId: blind.sessionId,
		actor: { id: 'me', name: 'me', kind: 'human' },
		file: blind.file,
		cursor: blind.cursor,
		selection: blind.selection,
		following: blind.following,
		viewport: blind.viewport,
	});
	// Present-and-null, not absent: `hasOwn` rather than `in`, which the fork's lint
	// refuses, and an absent key would mean "keep the previous rect" instead.
	assert.ok(Object.hasOwn(blindFrame, 'viewport'), 'the beat carries the viewport key at all');
	assert.equal(blindFrame.viewport, null, 'an explicit null clears, and only an explicit null clears');
});

test('the wire file is the path under the session cwd, and nothing when it is not', () => {
	const cases: Array<{ cwd: string | undefined; path: string | undefined; want: string; because: string }> = [
		{ cwd: '/home/amy/code', path: '/home/amy/code/src/a.ts', want: 'src/a.ts', because: 'the shape the daemon groups presence by' },
		{ cwd: '/home/amy/code/', path: '/home/amy/code/src/a.ts', want: 'src/a.ts', because: 'a trailing slash on the cwd is not a new directory' },
		{ cwd: '/home/amy/code', path: '/home/amy/other/src/a.ts', want: '', because: 'a file of another folder is not this session\'s file' },
		{ cwd: '/home/amy/code', path: '/home/amy/code', want: '', because: 'a folder is not a file' },
		{ cwd: '', path: '/home/amy/code/src/a.ts', want: '', because: 'with no cwd there is nothing to be relative to, and guessing puts rects in a file nobody opened' },
		{ cwd: '/home/amy/code', path: '/home/amy/code/src/../src/a.ts', want: 'src/a.ts', because: 'a .. must not escape the session cwd' },
	];
	for (const c of cases) {
		assert.equal(wireFileForPath(c.cwd, c.path), c.want, c.because);
	}
});

test('a drawn colour is always one of the palette slots the theme registers', () => {
	const slots = [
		presenceColorSlot('#9ece6a', 'amy'),
		presenceColorSlot('#ff0000', 'amy'),
		presenceColorSlot('#fff', 'amy'),
		presenceColorSlot('not-a-colour', 'amy'),
		presenceColorSlot(undefined, 'amy'),
	];
	for (const slot of slots) {
		assert.ok(Number.isInteger(slot) && slot >= 0 && slot < PRESENCE_PALETTE.length, `${slot} must index PRESENCE_PALETTE`);
	}
	assert.equal(presenceColorSlot('#9ece6a', 'amy'), PRESENCE_PALETTE.indexOf('#9ece6a'), 'an advertised palette colour keeps its own slot');
	assert.equal(presenceColorSlot('#ff0000', 'amy'), presenceColorSlot('#ff0000', 'amy'), 'stable: the same peer keeps the colour it was assigned');
	assert.equal(presenceColorSlot('nonsense', 'amy'), presenceColorSlot('nonsense', 'amy'), 'a junk colour still gets a stable slot from the id');
});
