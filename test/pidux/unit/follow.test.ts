/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Follow mode: viewport locking, hysteresis, mouse-break.
 * Run: node --experimental-strip-types --test \
 *   pidux-ide/src/vs/workbench/contrib/pidux/browser/presenceOverlay/follow.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	DEFAULT_BREAK_MS,
	computeFollowScroll,
	initialFollow,
	isBroken,
	notePointerMove,
	startFollowing,
	stopFollowing,
	type FollowViewport,
} from "../../../src/vs/workbench/contrib/pidux/browser/presenceOverlay/follow.js";
import type { TextPos } from "../../../src/vs/workbench/contrib/pidux/browser/protocol.js";

const T0 = 1_000_000;
const following = startFollowing(initialFollow(), "c2", T0);

function vp(first: number, last: number, maxLine?: number): FollowViewport {
	return maxLine === undefined ? { firstVisibleLine: first, lastVisibleLine: last } : { firstVisibleLine: first, lastVisibleLine: last, maxLine };
}

function at(line: number, character = 0): TextPos {
	return { line, character };
}

function scroll(cursor: TextPos | null, viewport: FollowViewport, top: number, state = following, now = T0, opts: object = {}) {
	return computeFollowScroll(state, cursor, viewport, top, { now, ...opts });
}

describe("follow — comfort band (no jitter on keystrokes)", () => {
	// height 21 → margin floor(21*0.25) = 5 → comfort band lines 6..16
	it("does not move while the followed cursor is comfortably visible", () => {
		for (let line = 6; line <= 16; line++) {
			assert.deepEqual(scroll(at(line), vp(1, 21), 1), { topLine: 1, reason: "keep" }, `line ${line}`);
		}
	});

	it("survives a peer typing along the same line", () => {
		let top = 1;
		for (let character = 0; character < 80; character += 4) {
			const r = scroll(at(9, character), vp(1, 21), top);
			top = r.topLine;
		}
		assert.equal(top, 1);
	});

	it("moves when the cursor leaves the band", () => {
		// target = 17 - round(21*0.4) = 9
		assert.deepEqual(scroll(at(17), vp(1, 21), 1), { topLine: 9, reason: "follow" });
		assert.deepEqual(scroll(at(2), vp(9, 29), 9), { topLine: 1, reason: "follow" });
	});

	it("a viewport too short for a band only moves when the line is off-screen", () => {
		assert.deepEqual(scroll(at(4), vp(1, 4), 1), { topLine: 1, reason: "keep" });
		assert.deepEqual(scroll(at(5), vp(1, 4), 1), { topLine: 3, reason: "follow" });
	});
});

describe("follow — hysteresis", () => {
	it("ignores a target within the hysteresis threshold", () => {
		// height 21 → target = 13 - 8 = 5, current top 6 → 1 line away → not worth it
		assert.deepEqual(scroll(at(13), vp(20, 40), 6), { topLine: 6, reason: "keep" });
		// two lines away crosses the threshold
		assert.deepEqual(scroll(at(13), vp(20, 40), 3), { topLine: 5, reason: "follow" });
	});

	it("hysteresisLines is tunable", () => {
		assert.deepEqual(scroll(at(17), vp(1, 21), 8, following, T0, { hysteresisLines: 2 }), { topLine: 8, reason: "keep" });
		assert.deepEqual(scroll(at(17), vp(1, 21), 8, following, T0, { hysteresisLines: 0 }), { topLine: 9, reason: "follow" });
	});

	it("marginLines reshapes the dead band", () => {
		// default margin (5) puts line 17 outside the band; a narrower band lets it sit still
		assert.deepEqual(scroll(at(17), vp(1, 21), 1, following, T0, { marginLines: 1 }), { topLine: 1, reason: "keep" });
		// a wider band starts moving for line 7
		assert.deepEqual(scroll(at(7), vp(1, 21), 12, following, T0, { marginLines: 8 }), { topLine: 1, reason: "follow" });
	});

	it("targetFraction decides where the followed line lands", () => {
		assert.deepEqual(scroll(at(17), vp(1, 21), 1, following, T0, { targetFraction: 0 }), { topLine: 17, reason: "follow" });
		assert.deepEqual(scroll(at(17), vp(1, 21), 1, following, T0, { targetFraction: 1 }), { topLine: 1, reason: "keep" });
		assert.deepEqual(scroll(at(17), vp(1, 21), 1, following, T0, { targetFraction: 0.5 }), { topLine: 6, reason: "follow" });
	});
});

describe("follow — clamps", () => {
	it("never scrolls above the first line", () => {
		assert.deepEqual(scroll(at(2), vp(30, 50), 30), { topLine: 1, reason: "follow" });
	});

	it("never scrolls past EOF when maxLine is known", () => {
		// height 21, maxLine 30 → last legal top is 10
		assert.deepEqual(scroll(at(30), vp(1, 21, 30), 1), { topLine: 10, reason: "follow" });
	});

	it("tolerates a nonsense viewport", () => {
		assert.deepEqual(scroll(at(9), vp(0, -3), 0), { topLine: 9, reason: "follow" });
	});
});

describe("follow — the human wins", () => {
	it("a mouse move inside the break window suspends follow", () => {
		const moved = notePointerMove(following, T0);
		assert.equal(isBroken(moved, T0), true);
		assert.equal(isBroken(moved, T0 + DEFAULT_BREAK_MS - 1), true);
		assert.equal(isBroken(moved, T0 + DEFAULT_BREAK_MS), false);
		assert.deepEqual(scroll(at(17), vp(1, 21), 1, moved, T0 + 100), { topLine: 1, reason: "mouse-break" });
	});

	it("re-engages on its own once the user stops moving", () => {
		const moved = notePointerMove(following, T0);
		assert.deepEqual(scroll(at(17), vp(1, 21), 1, moved, T0 + DEFAULT_BREAK_MS + 1), { topLine: 9, reason: "follow" });
	});

	it("breakMs is tunable", () => {
		const moved = notePointerMove(following, T0);
		assert.equal(isBroken(moved, T0 + 500, 250), false);
	});

	it("not following anything, and a peer with no cursor, both hold still", () => {
		assert.deepEqual(scroll(at(17), vp(1, 21), 1, initialFollow()), { topLine: 1, reason: "not-following" });
		assert.deepEqual(scroll(null, vp(1, 21), 1), { topLine: 1, reason: "no-cursor" });
	});

	it("stopping follow does not lose the pointer timestamp, starting needs an id", () => {
		const moved = notePointerMove(following, T0);
		const stopped = stopFollowing(moved);
		assert.equal(stopped.following, null);
		assert.equal(stopped.lastPointerMoveAt, T0);
		assert.equal(startFollowing(stopped, "c3", T0 + 1).following, "c3");
		assert.throws(() => startFollowing(stopped, "", T0 + 1), /actor id/);
	});
});
