/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Presence actor map: join/update/leave/TTL, grouping, colours, decorations.
 * Run: node --experimental-strip-types --test \
 *   pidux-ide/src/vs/workbench/contrib/pidux/browser/presenceOverlay/actorMap.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	AGENT_TTL_MS,
	PRESENCE_PALETTE,
	PRESENCE_TTL_MS,
	assignColor,
	buildPresenceFrame,
	cursorDecorations,
	emptyPresence,
	evictStale,
	followersOf,
	viewportRects,
	groupByFile,
	reducePresence,
	ttlFor,
	type PresenceBook,
} from "../../../src/vs/workbench/contrib/pidux/browser/presenceOverlay/actorMap.js";
import type { PresenceActor } from "../../../src/vs/workbench/contrib/pidux/browser/protocol.js";

const T0 = 1_000_000;

function human(id: string, name = id, color?: string): PresenceActor {
	return { id, name, kind: "human", color };
}

function update(actor: PresenceActor, file: string | null, line: number, character = 0) {
	return { type: "presence_update", data: { actor, file, cursor: { line, character } } };
}

function snapshot(actors: PresenceActor[]) {
	return { type: "presence_state", data: { actors: actors.map(a => ({ actor: a, file: "a.ts" })) } };
}

describe("join / update / leave", () => {
	it("starts empty", () => {
		const b = emptyPresence();
		assert.deepEqual(b.actors, {});
		assert.equal(b.sawSnapshot, false);
	});

	it("joins on presence_update and keys by actor id", () => {
		const b = reducePresence(emptyPresence(), update(human("c1", "jacob"), "a.ts", 10, 4), T0);
		assert.deepEqual(Object.keys(b.actors), ["c1"]);
		assert.equal(b.actors.c1.actor.name, "jacob");
		assert.deepEqual(b.actors.c1.cursor, { line: 10, character: 4 });
		assert.equal(b.actors.c1.lastSeenAt, T0);
	});

	it("does not mutate its argument", () => {
		const before = emptyPresence();
		reducePresence(before, update(human("c1"), "a.ts", 1), T0);
		assert.deepEqual(before.actors, {});
	});

	it("duplicate updates are idempotent apart from lastSeenAt", () => {
		let b = reducePresence(emptyPresence(), update(human("c1"), "a.ts", 3), T0);
		b = reducePresence(b, update(human("c1"), "a.ts", 3), T0 + 500);
		assert.equal(Object.keys(b.actors).length, 1);
		assert.equal(b.actors.c1.lastSeenAt, T0 + 500);
	});

	it("an update that omits cursor keeps the previous one", () => {
		let b = reducePresence(emptyPresence(), update(human("c1"), "a.ts", 3, 2), T0);
		b = reducePresence(b, { type: "presence_update", data: { actor: human("c1"), file: "a.ts" } }, T0 + 10);
		assert.deepEqual(b.actors.c1.cursor, { line: 3, character: 2 });
	});

	it("an explicit null cursor clears it (the peer closed the file)", () => {
		let b = reducePresence(emptyPresence(), update(human("c1"), "a.ts", 3), T0);
		b = reducePresence(b, { type: "presence_update", data: { actor: human("c1"), file: null, cursor: null } }, T0 + 10);
		assert.equal(b.actors.c1.cursor, null);
		assert.equal(b.actors.c1.file, null);
	});

	it("a backwards selection is normalised, not dropped", () => {
		const b = reducePresence(emptyPresence(), {
			type: "presence_update",
			data: { actor: human("c1"), file: "a.ts", cursor: { line: 9, character: 0 }, selection: { start: { line: 9, character: 3 }, end: { line: 9, character: 1 } } },
		}, T0);
		assert.deepEqual(b.actors.c1.selection, { start: { line: 9, character: 1 }, end: { line: 9, character: 3 } });
	});

	it("malformed and unknown frames change nothing", () => {
		const b = emptyPresence();
		assert.equal(reducePresence(b, { type: "presence_update", data: {} }, T0), b);
		assert.equal(reducePresence(b, { type: "presence_state" }, T0), b);
		assert.equal(reducePresence(b, { type: "fs_event", data: { whatever: true } }, T0), b);
	});

	it("presence_state replaces the set — a leave is an absence in the snapshot", () => {
		let b = reducePresence(emptyPresence(), update(human("c1"), "a.ts", 1), T0);
		b = reducePresence(b, update(human("c2", "other"), "a.ts", 2), T0);
		b = reducePresence(b, snapshot([human("c1")]), T0 + 100);
		assert.deepEqual(Object.keys(b.actors), ["c1"]);
		assert.equal(b.sawSnapshot, true);
		assert.equal(b.lastSnapshotAt, T0 + 100);
	});

	it("presence_state also carries file/cursor for late joiners", () => {
		const b = reducePresence(emptyPresence(), {
			type: "presence_state",
			data: { actors: [{ actor: human("c1", "jacob"), file: "b.ts", cursor: { line: 4, character: 2 }, following: "c9" }] },
		}, T0);
		assert.equal(b.actors.c1.file, "b.ts");
		assert.deepEqual(b.actors.c1.cursor, { line: 4, character: 2 });
		assert.equal(b.actors.c1.following, "c9");
	});
});

describe("TTL eviction (injected clock)", () => {
	it("evicts a human after 60s of silence and keeps a fresher one", () => {
		let b = reducePresence(emptyPresence(), update(human("old"), "a.ts", 1), T0);
		b = reducePresence(b, update(human("new"), "a.ts", 1), T0 + 30_000);
		assert.equal(ttlFor(human("x")), PRESENCE_TTL_MS);
		assert.equal(ttlFor({ id: "a", name: "a", kind: "agent" }), AGENT_TTL_MS);

		const at = evictStale(b, T0 + 60_001);
		assert.deepEqual(Object.keys(at.actors), ["new"]);
		// exactly at the boundary nothing is evicted yet
		assert.equal(evictStale(b, T0 + 60_000), b);
	});

	it("agent actors get the 90s synthetic lifetime", () => {
		const agent: PresenceActor = { id: "agent:s1", name: "s1", kind: "agent" };
		const b = reducePresence(emptyPresence(), update(agent, "a.ts", 1), T0);
		assert.deepEqual(Object.keys(evictStale(b, T0 + 89_000).actors), ["agent:s1"]);
		assert.deepEqual(Object.keys(evictStale(b, T0 + 90_001).actors), []);
	});

	it("eviction is identity when nothing expired (no spurious re-render)", () => {
		const b = reducePresence(emptyPresence(), update(human("c1"), "a.ts", 1), T0);
		assert.equal(evictStale(b, T0 + 1000), b);
	});

	it("ttlOverride forces eviction (self-check on a reconnect)", () => {
		const b = reducePresence(emptyPresence(), update(human("c1"), "a.ts", 1), T0);
		assert.deepEqual(Object.keys(evictStale(b, T0 + 1, 0).actors), []);
	});
});

describe("colour assignment stability", () => {
	it("honours the peer's own advertised colour", () => {
		const b = reducePresence(emptyPresence(), update(human("c1", "jacob", "#ff0000"), "a.ts", 1), T0);
		assert.equal(b.colorOf.c1, "#ff0000");
	});

	it("assigns distinct palette slots to uncoloured peers", () => {
		let b = emptyPresence();
		b = reducePresence(b, update(human("c1"), "a.ts", 1), T0);
		b = reducePresence(b, update(human("c2"), "a.ts", 1), T0);
		b = reducePresence(b, update(human("c3"), "a.ts", 1), T0);
		assert.deepEqual([b.colorOf.c1, b.colorOf.c2, b.colorOf.c3], PRESENCE_PALETTE.slice(0, 3));
	});

	it("keeps the same colour across a reconnect (evict + rejoin)", () => {
		let b = reducePresence(emptyPresence(), update(human("c1"), "a.ts", 1), T0);
		const first = b.colorOf.c1;
		b = evictStale(b, T0 + PRESENCE_TTL_MS + 1);
		assert.deepEqual(Object.keys(b.actors), []);
		b = reducePresence(b, update(human("c1"), "a.ts", 2), T0 + 120_000);
		assert.equal(b.colorOf.c1, first, "colour must survive the gap so the user keeps the association");
	});

	it("keeps the colour across a snapshot-driven leave/rejoin too, even if the peer advertises a new one", () => {
		let b = reducePresence(emptyPresence(), update(human("c1", "jacob", "#111111"), "a.ts", 1), T0);
		b = reducePresence(b, snapshot([]), T0 + 10);
		b = reducePresence(b, update(human("c1", "jacob", "#222222"), "a.ts", 1), T0 + 20);
		assert.equal(b.colorOf.c1, "#111111");
	});

	it("reuses a freed slot but never the sticky colour of a live peer", () => {
		let b = emptyPresence();
		for (let i = 0; i < PRESENCE_PALETTE.length; i++) {
			b = reducePresence(b, update(human(`c${i}`), "a.ts", 1), T0);
		}
		assert.deepEqual(Object.values(b.colorOf), [...PRESENCE_PALETTE]);

		// all slots live → overflow falls back to the id hash (still deterministic)
		const over = reducePresence(b, update(human("overflow"), "a.ts", 1), T0 + 1);
		assert.ok(PRESENCE_PALETTE.includes(over.colorOf.overflow));
		const again = reducePresence(b, update(human("overflow"), "a.ts", 1), T0 + 2);
		assert.equal(again.colorOf.overflow, over.colorOf.overflow, "same id → same slot, no roulette");

		// free c2's slot and a newcomer takes it, while c2 keeps its colour for
		// the moment it reconnects
		const freed = evictStale(
			{ ...b, actors: Object.fromEntries(Object.entries(b.actors).filter(([id]) => id !== "c2")) },
			T0 + 3
		);
		const joined = reducePresence(freed, update(human("newcomer"), "a.ts", 1), T0 + 4);
		assert.equal(joined.colorOf.newcomer, PRESENCE_PALETTE[2]);
		assert.equal(joined.colorOf.c2, PRESENCE_PALETTE[2], "c2 is still assigned that slot");
		const back = reducePresence(joined, update(human("c2"), "a.ts", 1), T0 + 5);
		assert.equal(back.colorOf.c2, PRESENCE_PALETTE[2]);
		assert.equal(back.colorOf.newcomer, PRESENCE_PALETTE[2]);
	});

	it("assignColor is stable for the same id once recorded", () => {
		const book: PresenceBook = { actors: {}, colorOf: { c1: "#abcdef" }, sawSnapshot: false, lastSnapshotAt: null };
		assert.equal(assignColor(book, "c1", "#000000"), "#abcdef");
	});
});

describe("grouping and decorations", () => {
	function booked(): PresenceBook {
		let b = emptyPresence();
		b = reducePresence(b, update(human("c1", "jacob"), "src/a.ts", 3, 1), T0);
		b = reducePresence(b, update(human("c2", "amy"), "src/a.ts", 1, 0), T0 + 1);
		b = reducePresence(b, update(human("c3", "bo"), "src/b.ts", 9, 2), T0);
		b = reducePresence(b, update(human("c4", "no-file"), null, 1), T0);
		return b;
	}

	it("groups by file, alphabetical, most recently seen first", () => {
		const groups = groupByFile(booked());
		assert.deepEqual(groups.map(g => g.file), ["src/a.ts", "src/b.ts"]);
		assert.deepEqual(groups[0].actors.map(a => a.actor.id), ["c2", "c1"]);
	});

	it("an actor with no file is in no group and gets no decoration", () => {
		assert.ok(!groupByFile(booked()).some(g => g.actors.some(a => a.actor.id === "c4")));
		assert.deepEqual(cursorDecorations(booked(), "src/none.ts"), []);
	});

	it("decorations carry line/character/selection/colour, sorted", () => {
		const deco = cursorDecorations(booked(), "src/a.ts");
		assert.deepEqual(deco.map(d => [d.actorId, d.line, d.character, d.color]), [
			["c2", 1, 0, PRESENCE_PALETTE[1]],
			["c1", 3, 1, PRESENCE_PALETTE[0]],
		]);
		assert.equal(deco[0].isEmptySelection, true);
	});

	it("the local actor is excluded from its own overlay", () => {
		const deco = cursorDecorations(booked(), "src/a.ts", "c1");
		assert.deepEqual(deco.map(d => d.actorId), ["c2"]);
		assert.deepEqual(groupByFile(booked(), "c1")[0].actors.map(a => a.actor.id), ["c2"]);
	});

	it("followersOf reads the echoed following field", () => {
		let b = reducePresence(emptyPresence(), {
			type: "presence_update",
			data: { actor: human("c2", "amy"), file: "a.ts", cursor: { line: 1, character: 0 }, following: "c1" },
		}, T0);
		b = reducePresence(b, {
			type: "presence_update",
			data: { actor: human("c3", "bo"), file: "a.ts", cursor: { line: 1, character: 0 }, following: "c1" },
		}, T0);
		assert.deepEqual(followersOf(b, "c1"), ["c2", "c3"]);
		assert.deepEqual(followersOf(b, "c9"), []);
	});
});

describe("buildPresenceFrame (client→server, §3)", () => {
	it("emits the contract shape", () => {
		assert.deepEqual(buildPresenceFrame({ sessionId: "s1", actor: human("c1", "jacob", "#7aa2f7"), file: "a.ts", cursor: { line: 2, character: 3 } }), {
			type: "presence",
			session_id: "s1",
			actor: { id: "c1", name: "jacob", kind: "human", color: "#7aa2f7" },
			file: "a.ts",
			cursor: { line: 2, character: 3 },
			selection: null,
			following: null,
		});
	});

	it("validates its trust boundary", () => {
		assert.throws(() => buildPresenceFrame({ sessionId: "", actor: human("c1"), file: null }), /session id is required/);
		assert.throws(() => buildPresenceFrame({ sessionId: "s1", actor: { id: "", name: "x", kind: "human" }, file: null }), /actor id is required/);
	});
});

describe("presence_state is the truth, including about absences", () => {
	// The daemon marshals State with `json:"file,omitempty"` (and the same for
	// cursor/following), so a peer who closed their last file arrives as an entry
	// with no file key at all. Inheriting the previous value there kept them
	// sitting on a file they had left — a ghost cursor until the 60s TTL sweep —
	// and reappeared it on every other actor's event, because each one triggers a
	// snapshot. What a snapshot does not say, it denies.
	it("clears a file and cursor the snapshot does not name", () => {
		let book = reducePresence(emptyPresence(), update(human("amy"), "a.ts", 2, 3), T0);
		book = reducePresence(book, { type: "presence_state", data: { actors: [{ actor: human("amy") }] } }, T0 + 1000);
		assert.equal(book.actors.amy.file, null, "an entry with no file means no file");
		assert.equal(book.actors.amy.cursor, null, "an entry with no cursor means no cursor");
	});

	it("still trusts what the snapshot does name", () => {
		let book = reducePresence(emptyPresence(), update(human("amy"), "old.ts", 1), T0);
		book = reducePresence(book, {
			type: "presence_state",
			data: { actors: [{ actor: human("amy"), file: "new.ts", cursor: { line: 9, character: 1 } }] },
		}, T0 + 1000);
		assert.equal(book.actors.amy.file, "new.ts");
		assert.deepEqual(book.actors.amy.cursor, { line: 9, character: 1 });
	});
});

describe("viewport inheritance is scoped to the file it was measured in", () => {
	// The rect says where someone is *reading*, which is a fact about one document. A beat that
	// says nothing about the viewport must keep it (or it blinks out on every keystroke), and a
	// beat in a different file must drop it (or someone is drawn reading a file they never opened).
	const withViewport = (actor: PresenceActor, file: string, startLine: number, endLine: number) => ({
		type: "presence_update",
		data: { actor, file, cursor: { line: 3, character: 0 }, viewport: { start_line: startLine, end_line: endLine } },
	});

	it("survives a beat that says nothing about the viewport", () => {
		const c1 = human("c1");
		let b = reducePresence(emptyPresence(), withViewport(c1, "a.ts", 100, 130), T0);
		b = reducePresence(b, update(c1, "a.ts", 104), T0);
		assert.deepEqual(
			viewportRects(b, "a.ts").map(r => [r.actorId, r.startLine, r.endLine]),
			[["c1", 100, 130]],
		);
	});

	it("does not follow the actor into another file", () => {
		const c1 = human("c1");
		let b = reducePresence(emptyPresence(), withViewport(c1, "a.ts", 100, 130), T0);
		b = reducePresence(b, update(c1, "b.ts", 1), T0);
		assert.deepEqual(viewportRects(b, "b.ts"), [], "a rect from a.ts was drawn in b.ts");
		// …and a.ts's own rect is gone too: the actor is not reading it any more.
		assert.deepEqual(viewportRects(b, "a.ts"), []);
	});

	it("returns when the actor comes back and scrolls", () => {
		const c1 = human("c1");
		let b = reducePresence(emptyPresence(), withViewport(c1, "a.ts", 100, 130), T0);
		b = reducePresence(b, update(c1, "b.ts", 1), T0);
		b = reducePresence(b, withViewport(c1, "b.ts", 2, 9), T0);
		b = reducePresence(b, update(c1, "b.ts", 5), T0);
		assert.deepEqual(
			viewportRects(b, "b.ts").map(r => [r.actorId, r.startLine, r.endLine]),
			[["c1", 2, 9]],
		);
	});
});

describe("a file key is folded once, at the door", () => {
	// The overlay used to compare a peer's `/`-joined key against whatever text the
	// frame happened to carry, so a Windows peer (`src\a.ts`) or a path an agent
	// echoed from a model (`SRC/A.TS`) matched nothing: a book full of peers and an
	// empty editor, green suite included. Folding when the frame is folded — rather
	// than at each comparison — is what lets `cursorDecorations`, `viewportRects`,
	// `groupByFile` and the planner's re-check stay plain `===`.
	const view = (actor: PresenceActor, file: string, startLine: number, endLine: number) => ({
		type: "presence_update",
		data: { actor, file, cursor: { line: 3, character: 0 }, viewport: { start_line: startLine, end_line: endLine } },
	});

	it("folds separators and case as the frame is folded", () => {
		let b = reducePresence(emptyPresence(), update(human("amy"), "src\\a.TS", 4), T0);
		assert.equal(b.actors.amy.file, "src/a.ts", "the book holds the canonical key, not the wire's spelling");
		b = reducePresence(b, update(human("bo"), "src/A.ts", 6), T0 + 10);
		assert.deepEqual(cursorDecorations(b, "src/a.ts").map(c => c.actorId), ["amy", "bo"], "the lookup needs no fold of its own");
		assert.deepEqual(groupByFile(b).map(g => g.file), ["src/a.ts"], "two spellings of one file are one group, not two rows in the pane");
	});

	it("keeps the rect when a beat only re-spells the same file", () => {
		// The inheritance rule is `prev.file === file`. Un-folded, `src\a.ts` →
		// `src/A.TS` read as a file change and dropped a rect nobody had moved.
		const c1 = human("c1");
		let b = reducePresence(emptyPresence(), view(c1, "src\\a.ts", 100, 130), T0);
		b = reducePresence(b, update(c1, "src/A.TS", 104), T0);
		assert.deepEqual(
			viewportRects(b, "src/a.ts").map(r => [r.actorId, r.startLine, r.endLine]),
			[["c1", 100, 130]],
			"a re-spelling is not a file change, so the reading rect stands",
		);
	});
});
