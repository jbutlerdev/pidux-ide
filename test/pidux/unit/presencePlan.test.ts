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
import { initialFollow, notePointerMove, startFollowing } from '../../../src/vs/workbench/contrib/pidux/browser/presenceOverlay/follow.js';
import {
	PRESENCE_CARET_CLASS,
	PRESENCE_RECT_CLASS,
	PRESENCE_SELECTION_CLASS,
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
	// The fold must not have widened this either: same folder, same case, different file.
	const nearMiss = withPeer(emptyPresence(), 'amy', 'src/a.ts.bak', { start_line: 1, end_line: 200 });
	assert.deepEqual(planPresenceOverlay({ ...input, book: nearMiss }).decorations, [], 'a prefix of the file name is not the file');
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
		// The Windows half. These are the rows this function never had, which is how
		// the overlay stayed green while a remote window on Windows could not draw a
		// single peer: the daemon reports the session cwd as `C:\Users\amy\code` and the
		// editor reports its document as `model.uri.path`, which is `/`-separated with a
		// drive letter. Compared as text, those two are unrelated strings.
		{ cwd: 'C:\\Users\\amy\\code', path: '/C:/Users/amy/code/src/a.ts', want: 'src/a.ts', because: 'a Windows cwd with backslashes and a URI path with slashes name one file' },
		{ cwd: 'c:\\users\\amy\\code\\', path: '/C:/Users/amy/Code/SRC/A.TS', want: 'src/a.ts', because: 'mixed case and mixed separators at once — a Windows filesystem cannot tell those two spellings apart' },
		{ cwd: 'C:\\Users\\amy\\code', path: '/C:/users/AMY/code/src/../src/a.ts', want: 'src/a.ts', because: 'the .. rule survives the fold' },
		{ cwd: 'C:\\Users\\amy\\code', path: '/C:/Users/amy/other/src/a.ts', want: '', because: 'a file of another folder is not this session\'s file on Windows either' },
		{ cwd: '\\\\server\\share\\code', path: '/share/code/src/a.ts', want: '', because: 'a UNC cwd cannot be compared to a URI whose share lives in the authority — guessing would put rects in a file nobody opened' },
	];
	for (const c of cases) {
		assert.equal(wireFileForPath(c.cwd, c.path), c.want, c.because);
	}
});

test('the key is folded, which is the documented price of matching a Windows path', () => {
	// Not an accident to discover later: a presence key is case-folded on every
	// platform, because a Windows peer cannot be matched any other way and a Windows
	// filesystem cannot hold the two names that would collide. On a case-sensitive
	// filesystem that means `README.md` and `readme.md` share a key — and each other's
	// peers. If a POSIX collision is ever reported, the fold becomes keyed on the
	// cwd's shape instead (see the shortcut in `presenceFileSegments`); until then
	// this assertion says so out loud rather than letting a test discover it.
	assert.equal(wireFileForPath('/repo', '/repo/README.md'), 'readme.md');
	assert.equal(
		wireFileForPath('C:\\repo', '/C:/repo/README.md'),
		wireFileForPath('C:\\repo', '/C:/repo/readme.md'),
		'the two spellings of one Windows file agree',
	);
});

test('a Windows session and a Windows peer still draw — the case the old shortcut gave up on', () => {
	// Everything above is the key; this is the symptom. The peer's frame carries the
	// path as a Windows client (or an agent echoing a model-typed path) writes it,
	// and the document key comes from a backslash cwd. Folded at both edges they are
	// one file, so the rect and the caret exist; unfolded, `isStillInFile` missed and
	// the editor stayed empty beside a perfectly folded book.
	const cwd = 'C:\\Users\\amy\\code';
	const file = wireFileForPath(cwd, '/C:/Users/amy/code/src/a.ts');
	const book = withPeer(emptyPresence(), 'amy', 'src\\a.TS', { start_line: 40, end_line: 45 }, { line: 41, character: 3 });
	const plan = planPresenceOverlay({ ...editorSnapshot({ maxLine: 200, lineCount: 200 }), book, file });

	assert.equal(plan.file, 'src/a.ts');
	const rect = plan.decorations.find(d => d.className.startsWith(`${PRESENCE_RECT_CLASS}-`));
	assert.ok(rect, `a backslash peer was not drawn in a slash document (got ${JSON.stringify(plan.decorations)})`);
	assert.equal(rect!.startLineNumber, 40);
	const caret = plan.decorations.find(d => d.className.startsWith(`${PRESENCE_CARET_CLASS}-`));
	assert.ok(caret, 'the caret half survives the fold too');
	assert.equal(caret!.startColumn, 4);
});

test('the file-scoped rule holds across separators: a Windows peer on another file draws nothing here', () => {
	// The other half of the fix, and the half that must not regress: folding must not
	// turn the file check into a shrug. Same directory with a different name, and a
	// name that only differs by an extension — both have to draw nothing.
	const file = wireFileForPath('C:\\Users\\amy\\code', '/C:/Users/amy/code/src/a.ts');
	for (const other of ['src\\other.ts', 'src/OTHER.TS', 'src/a.tsx', 'src.ts']) {
		const book = withPeer(emptyPresence(), 'amy', other, { start_line: 1, end_line: 200 }, { line: 3, character: 0 });
		const plan = planPresenceOverlay({ ...editorSnapshot({ maxLine: 200, lineCount: 200 }), book, file });
		assert.deepEqual(plan.decorations, [], `a peer on ${other} was painted into src/a.ts`);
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

// ─── the selection band (H2) ─────────────────────────────────────────────────
//
// `planPresenceOverlay` used to read a peer's `selection` for nothing but the
// hover string, so a peer who dragged a range painted a caret and no band —
// and `RemoteCursor.isEmptySelection` was computed by the fold and never read
// on the drawing path. Delete the band block in `presencePlan.ts` and the first
// two tests here go red; flip `isEmptySelection` into a constant `false` and
// the second one does.

function withSelection(id: string, cursor: { line: number; character: number }, start: { line: number; character: number }, end: { line: number; character: number }, color?: string): PresenceBook {
	return reducePresence(emptyPresence(), {
		type: 'presence_update',
		data: {
			actor: { id, name: id.charAt(0).toUpperCase() + id.slice(1), kind: 'human', color },
			file: 'src/a.ts',
			cursor,
			selection: { start, end },
		},
	}, T0);
}

test('a peer who dragged a selection gets a band in the selection class, not only a caret', () => {
	const book = withSelection('amy', { line: 12, character: 4 }, { line: 12, character: 4 }, { line: 12, character: 18 }, '#9ece6a');
	const plan = planPresenceOverlay({ ...editorSnapshot({ maxLine: 200, lineCount: 200 }), book });

	const band = plan.decorations.find(d => d.className.startsWith(`${PRESENCE_SELECTION_CLASS}-`));
	assert.ok(band, `the peer's selection never became a band (got ${JSON.stringify(plan.decorations)})`);
	assert.equal(band!.startLineNumber, 12);
	assert.equal(band!.startColumn, 5, 'the wire is 0-based, Monaco is 1-based');
	assert.equal(band!.endColumn, 19, 'the band ends where the selection ends, not one short');
	assert.equal(band!.isWholeLine, false, 'a band is the dragged columns, not the whole line');
	assert.match(band!.className, /^pidux-presence-selection-\d+$/, 'a class the theme participant registers');
	assert.equal(band!.className, `${PRESENCE_SELECTION_CLASS}-${PRESENCE_PALETTE.indexOf('#9ece6a')}`, 'the same palette slot as the peer caret');
	assert.match(band!.hoverText, /amy is selecting here/i);

	const caret = plan.decorations.find(d => d.className.startsWith(`${PRESENCE_CARET_CLASS}-`));
	assert.ok(caret, 'the caret stays — the band adds, it does not replace');
	assert.match(caret!.hoverText, / is selecting here$/, 'and it knows the peer is selecting');
});

test('an empty selection paints no band — this is where isEmptySelection finally gets read', () => {
	const book = withSelection('amy', { line: 12, character: 4 }, { line: 12, character: 4 }, { line: 12, character: 4 });
	const plan = planPresenceOverlay({ ...editorSnapshot({ maxLine: 200, lineCount: 200 }), book });

	assert.ok(
		!plan.decorations.some(d => d.className.startsWith(`${PRESENCE_SELECTION_CLASS}-`)),
		'a peer who put a caret down without dragging must not blur the line under it',
	);
	const caret = plan.decorations.find(d => d.className.startsWith(`${PRESENCE_CARET_CLASS}-`));
	assert.ok(caret);
	assert.match(caret!.hoverText, / is here$/, 'and the hover stops claiming a selection that is not there');
});

test('a multi-line band spans the lines and clamps to the document actually open', () => {
	const book = withSelection('amy', { line: 9, character: 6 }, { line: 4, character: 10 }, { line: 9, character: 6 });
	const plan = planPresenceOverlay({ ...editorSnapshot({ maxLine: 200, lineCount: 200 }), book });
	const band = plan.decorations.find(d => d.className.startsWith(`${PRESENCE_SELECTION_CLASS}-`));
	assert.ok(band);
	assert.equal(band!.startLineNumber, 4);
	assert.equal(band!.startColumn, 11);
	assert.equal(band!.endLineNumber, 9);
	assert.equal(band!.endColumn, 7);

	// A document that has since shrunk: the band is clamped, not refused…
	const clipped = planPresenceOverlay({ ...editorSnapshot({ maxLine: 200, lineCount: 6 }), book });
	const clamped = clipped.decorations.find(d => d.className.startsWith(`${PRESENCE_SELECTION_CLASS}-`));
	assert.ok(clamped, 'some of the selection is still on screen');
	assert.equal(clamped!.endLineNumber, 6, 'clamped to model.getLineCount()');

	// …and a selection entirely below the end paints nothing.
	const below = withSelection('amy', { line: 400, character: 0 }, { line: 400, character: 2 }, { line: 405, character: 4 });
	const stale = planPresenceOverlay({ ...editorSnapshot({ maxLine: 200, lineCount: 200 }), book: below });
	assert.ok(
		!stale.decorations.some(d => d.className.startsWith(`${PRESENCE_SELECTION_CLASS}-`)),
		'a band for lines this document no longer has is the leak that reads as a ghost peer',
	);
});

test('a band follows the file-scoped rule: a peer who left the file is not banded here', () => {
	const inB = reducePresence(withSelection('amy', { line: 12, character: 2 }, { line: 12, character: 2 }, { line: 12, character: 9 }), {
		type: 'presence_update',
		data: { actor: { id: 'amy', name: 'Amy', kind: 'human' }, file: 'src/b.ts' },
	}, T0);
	const plan = planPresenceOverlay({ ...editorSnapshot({ maxLine: 200, lineCount: 200 }), book: inB });
	assert.deepEqual(plan.decorations, [], 'the fold moved them; the planner must not paint them anyway');
});

// ─── the follow camera (H5) ──────────────────────────────────────────────────
//
// `follow.ts` was green for months with no caller because the controller handed
// the paint `initialFollow()` and `followedCursor: null`. These cases drive the
// whole decision through the planner the controller actually calls: delete the
// `scroll: paint.scroll` pass-through (or hardcode it to null, the original
// bug) and the 'follow' case here goes red.

test('following a peer hands the controller follow.ts scroll decision, untouched', () => {
	const book = withPeer(emptyPresence(), 'amy', 'src/a.ts', null, { line: 50, character: 0 });
	const plan = planPresenceOverlay({
		...editorSnapshot({ maxLine: 200, lineCount: 200 }),
		book,
		follow: startFollowing(initialFollow(), 'amy', T0),
		followedCursor: { line: 50, character: 0 },
	});

	assert.ok(plan.scroll, 'the peer is far outside the comfort band, so there is a scroll to apply');
	assert.equal(plan.scroll!.reason, 'follow');
	assert.equal(plan.scroll!.topLine, 34, '50 - round(41 * 0.4): the arithmetic is follow.ts DEFAULT_TARGET_FRACTION on the 10..50 viewport, not the planner re-deciding');
});

test('an unfollowed editor gets no scroll — the camera does not move on its own', () => {
	const book = withPeer(emptyPresence(), 'amy', 'src/a.ts', null, { line: 50, character: 0 });
	const plan = planPresenceOverlay({ ...editorSnapshot({ maxLine: 200, lineCount: 200 }), book });

	assert.equal(plan.scroll, null, 'nobody is followed');
});

test('a followed peer comfortably on screen keeps the camera where it is', () => {
	const plan = planPresenceOverlay({
		...editorSnapshot({ maxLine: 200, lineCount: 200 }),
		follow: startFollowing(initialFollow(), 'amy', T0),
		followedCursor: { line: 25, character: 0 },
	});

	assert.equal(plan.scroll!.reason, 'keep', 'inside the comfort band, follow.ts holds and the controller must not scroll');
	assert.equal(plan.scroll!.topLine, 10, 'the current top, not a target');
});

test('the person moving the mouse suspends the follow camera', () => {
	const plan = planPresenceOverlay({
		...editorSnapshot({ maxLine: 200, lineCount: 200 }),
		follow: notePointerMove(startFollowing(initialFollow(), 'amy', T0), T0),
		followedCursor: { line: 50, character: 0 },
	});

	assert.equal(plan.scroll!.reason, 'mouse-break', 'any explicit move by the person wins over the peer until breakMs passes');
	assert.equal(plan.scroll!.topLine, 10, 'hands off means the top does not move');
});

test('follow without a cursor has nothing to chase', () => {
	const plan = planPresenceOverlay({
		...editorSnapshot({ maxLine: 200, lineCount: 200 }),
		follow: startFollowing(initialFollow(), 'amy', T0),
		followedCursor: null,
	});

	assert.equal(plan.scroll!.reason, 'no-cursor', 'the followed peer is in another file or has no caret; the camera holds');
});
