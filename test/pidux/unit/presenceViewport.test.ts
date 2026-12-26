/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Presence viewports (§3): the wire conversion, the absent-is-not-zero merge,
 * the refusal of nonsense and the clamp to the viewer's document.
 * Run: node --experimental-strip-types --import ./test/pidux/registerTsHooks.mjs \
 *   --test 'test/pidux/unit/presenceViewport.test.ts'
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	clampViewportToLines,
	mergeViewport,
	normalizeViewport,
	toWireViewport,
	viewportFromVisibleLines,
	type Viewport,
	type WireViewport,
} from "../../../src/vs/workbench/contrib/pidux/browser/presenceOverlay/presenceViewport.js";
import {
	buildPresenceFrame,
	emptyPresence,
	reducePresence,
	viewportRects,
} from "../../../src/vs/workbench/contrib/pidux/browser/presenceOverlay/actorMap.js";
import type { PresenceActor } from "../../../src/vs/workbench/contrib/pidux/browser/protocol.js";

const T0 = 1_000_000;

function human(id: string, name = id, color?: string): PresenceActor {
	return { id, name, kind: "human", color };
}

/**
 * An inbound `presence_update` in the shape the pure reducer is fed: Mission
 * Control's reducer wraps the daemon's top-level frame into `data`, so the
 * viewport arrives here as a sibling of cursor and selection — still spelled in
 * the wire's snake_case, which only presenceViewport.js is allowed to read.
 */
function update(actor: PresenceActor, extra: Record<string, unknown> = {}) {
	return { type: "presence_update", data: { actor, file: "a.ts", cursor: { line: 3, character: 0 }, ...extra } };
}

describe("normalizeViewport (wire → model)", () => {
	const tests: { name: string; raw: WireViewport | null | undefined; want: Viewport | null }[] = [
		{ name: "a rect converts to camelCase", raw: { start_line: 5, end_line: 12 }, want: { startLine: 5, endLine: 12 } },
		{ name: "a one-line window is a rect", raw: { start_line: 7, end_line: 7 }, want: { startLine: 7, endLine: 7 } },
		{ name: "fractional lines are truncated", raw: { start_line: 4.9, end_line: 9.9 }, want: { startLine: 4, endLine: 9 } },
		{ name: "absent is not a rect", raw: undefined, want: null },
		{ name: "null is not a rect", raw: null, want: null },
		{ name: "an empty object is not a rect", raw: {}, want: null },
		// A zeroed rect would paint over the whole file, so it is refused rather
		// than drawn as {1,1}… or worse, {0,0} = everything.
		{ name: "a zeroed rect is refused", raw: { start_line: 0, end_line: 0 }, want: null },
		{ name: "a start before line 1 is refused", raw: { start_line: -3, end_line: 20 }, want: null },
		{ name: "endLine above its start is refused, not swapped", raw: { start_line: 9, end_line: 8 }, want: null },
		{ name: "a missing end is nonsense", raw: { start_line: 3 }, want: null },
		{ name: "a string line is nonsense", raw: { start_line: "5" as unknown as number, end_line: 9 }, want: null },
		{ name: "Infinity is nonsense", raw: { start_line: 1, end_line: Infinity }, want: null },
		{ name: "the document's length is not checked here", raw: { start_line: 1, end_line: 100000 }, want: { startLine: 1, endLine: 100000 } },
	];
	for (const tc of tests) {
		it(tc.name, () => {
			assert.deepEqual(normalizeViewport(tc.raw), tc.want);
		});
	}
});

describe("mergeViewport (absent is not zero, zero is not absent)", () => {
	const seen: Viewport = { startLine: 5, endLine: 12 };
	const tests: { name: string; prev: Viewport | null | undefined; incoming: WireViewport | null | undefined; want: Viewport | null }[] = [
		{ name: "a frame that says nothing leaves the rect alone", prev: seen, incoming: undefined, want: seen },
		{ name: "a refused rect leaves the rect alone", prev: seen, incoming: { start_line: 9, end_line: 8 }, want: seen },
		{ name: "a zeroed rect leaves the rect alone", prev: seen, incoming: { start_line: 0, end_line: 0 }, want: seen },
		{ name: "a scroll replaces the rect", prev: seen, incoming: { start_line: 40, end_line: 61 }, want: { startLine: 40, endLine: 61 } },
		{ name: "an explicit null clears it", prev: seen, incoming: null, want: null },
		{ name: "nothing known and nothing said is nothing", prev: undefined, incoming: undefined, want: null },
		{ name: "nothing known and nonsense said is still nothing", prev: null, incoming: { start_line: 3 }, want: null },
	];
	for (const tc of tests) {
		it(tc.name, () => {
			assert.deepEqual(mergeViewport(tc.prev, tc.incoming), tc.want);
		});
	}
});

describe("toWireViewport / viewportFromVisibleLines (model → wire)", () => {
	it("emits §3's snake_case field names", () => {
		assert.deepEqual(toWireViewport({ startLine: 4, endLine: 9 }), { start_line: 4, end_line: 9 });
	});
	it("says nothing when there is nothing to say", () => {
		assert.equal(toWireViewport(null), null);
		assert.equal(toWireViewport(undefined), null);
	});
	it("builds the outbound rect from the editor's visible lines", () => {
		assert.deepEqual(viewportFromVisibleLines(1, 38), { startLine: 1, endLine: 38 });
	});
	it("refuses a visible range that runs backwards", () => {
		assert.equal(viewportFromVisibleLines(38, 1), null);
	});
});

describe("clampViewportToLines (the drawer's tolerance, the module's clamp)", () => {
	const tests: { name: string; viewport: Viewport | null | undefined; lineCount: number | undefined; want: Viewport | null }[] = [
		{ name: "a rect inside the document is untouched", viewport: { startLine: 5, endLine: 12 }, lineCount: 500, want: { startLine: 5, endLine: 12 } },
		{ name: "endLine past the document is clamped to its last line", viewport: { startLine: 400, endLine: 9000 }, lineCount: 480, want: { startLine: 400, endLine: 480 } },
		{ name: "a wholly off-the-end rect collapses to the last line", viewport: { startLine: 900, endLine: 1200 }, lineCount: 480, want: { startLine: 480, endLine: 480 } },
		{ name: "a start below line 1 is lifted to it", viewport: { startLine: 0, endLine: 4 }, lineCount: 10, want: { startLine: 1, endLine: 4 } },
		{ name: "without a line count the rect is tolerated as sent", viewport: { startLine: 1, endLine: 9000 }, lineCount: undefined, want: { startLine: 1, endLine: 9000 } },
		{ name: "an empty model has nothing to draw", viewport: { startLine: 1, endLine: 4 }, lineCount: 0, want: null },
		{ name: "a garbage line count has nothing to draw", viewport: { startLine: 1, endLine: 4 }, lineCount: NaN, want: null },
		{ name: "no rect is no rect", viewport: null, lineCount: 10, want: null },
	];
	for (const tc of tests) {
		it(tc.name, () => {
			assert.deepEqual(clampViewportToLines(tc.viewport, tc.lineCount), tc.want);
		});
	}
});

describe("the actor map carries the viewport", () => {
	it("folds the wire's snake_case rect into camelCase", () => {
		const book = reducePresence(emptyPresence(), update(human("amy"), { viewport: { start_line: 41, end_line: 62 } }), T0);
		assert.deepEqual(book.actors.amy.viewport, { startLine: 41, endLine: 62 });
	});

	it("leaves the previous rect alone when the frame carries none", () => {
		let book = reducePresence(emptyPresence(), update(human("amy"), { viewport: { start_line: 41, end_line: 62 } }), T0);
		book = reducePresence(book, update(human("amy")), T0 + 100);
		assert.deepEqual(book.actors.amy.viewport, { startLine: 41, endLine: 62 }, "a cursor beat is not a statement about the viewport");
		assert.equal(book.actors.amy.lastSeenAt, T0 + 100, "the beat still refreshed the actor");
	});

	it("does not invent a zeroed rect for an actor who never scrolled", () => {
		const book = reducePresence(emptyPresence(), update(human("amy")), T0);
		assert.equal(book.actors.amy.viewport, null);
	});

	it("a snapshot denies a viewport it does not name", () => {
		let book = reducePresence(emptyPresence(), update(human("amy"), { viewport: { start_line: 41, end_line: 62 } }), T0);
		book = reducePresence(book, { type: "presence_state", data: { actors: [{ actor: human("amy"), file: "a.ts" }] } }, T0 + 100);
		assert.equal(book.actors.amy.viewport, null);
	});

	it("a snapshot trusts a viewport it does name", () => {
		const book = reducePresence(emptyPresence(), {
			type: "presence_state",
			data: { actors: [{ actor: human("amy"), file: "a.ts", viewport: { start_line: 2, end_line: 40 } }] },
		}, T0);
		assert.deepEqual(book.actors.amy.viewport, { startLine: 2, endLine: 40 });
	});
});

describe("viewportRects (what the drawer paints)", () => {
	function booked(): ReturnType<typeof emptyPresence> {
		let book = reducePresence(emptyPresence(), update(human("amy"), { viewport: { start_line: 41, end_line: 62 } }), T0);
		book = reducePresence(book, update(human("bo"), { viewport: { start_line: 1, end_line: 9000 } }), T0 + 10);
		book = reducePresence(book, update(human("self"), { viewport: { start_line: 5, end_line: 6 } }), T0 + 20);
		book = reducePresence(book, { type: "presence_update", data: { actor: human("zed"), file: "b.ts", cursor: { line: 1, character: 0 }, viewport: { start_line: 1, end_line: 4 } } }, T0 + 30);
		book = reducePresence(book, update(human("noscroll")), T0 + 40);
		return book;
	}

	it("lists the peers looking at this file, in line order, excluding self", () => {
		const rects = viewportRects(booked(), "a.ts", "self", 500);
		assert.deepEqual(rects.map(r => [r.actorId, r.startLine, r.endLine, r.color]), [
			["bo", 1, 500, "#9ece6a"],
			["amy", 41, 62, "#7aa2f7"],
		]);
	});

	it("tolerates an endLine past the document when no line count is given", () => {
		const rects = viewportRects(booked(), "a.ts", "self");
		assert.deepEqual(rects.map(r => [r.actorId, r.endLine]), [["bo", 9000], ["amy", 62]]);
	});

	it("says nothing about an actor with no viewport", () => {
		const book = reducePresence(emptyPresence(), update(human("noscroll")), T0);
		assert.deepEqual(viewportRects(book, "a.ts"), []);
	});
});

describe("buildPresenceFrame publishes the viewport", () => {
	it("converts to the wire's snake_case names", () => {
		const frame = buildPresenceFrame({ sessionId: "s1", actor: human("c1", "jacob", "#7aa2f7"), file: "a.ts", cursor: { line: 2, character: 3 }, viewport: { startLine: 41, endLine: 62 } });
		assert.deepEqual(frame.viewport, { start_line: 41, end_line: 62 });
	});

	it("omits the key entirely rather than publishing a zeroed rect", () => {
		const frame = buildPresenceFrame({ sessionId: "s1", actor: human("c1"), file: "a.ts" });
		assert.equal(Object.hasOwn(frame, "viewport"), false, "absent must stay absent, not become line 0");
	});

	it("publishes an explicit null as null", () => {
		const frame = buildPresenceFrame({ sessionId: "s1", actor: human("c1"), file: "a.ts", viewport: null });
		assert.equal(frame.viewport, null);
	});
});
