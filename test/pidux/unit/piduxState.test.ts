/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * The panels' state store: config parsing, the fold from hub frames to the rows
 * the panes paint, hydration rows, link reporting and peer eviction.
 *
 * There is no socket here any more (the renderer's CSP forbids one — see
 * piduxState.ts), so the fakes are just a clock: frames go in the way the
 * extension's bridge delivers them, and the assertions are on what a user would
 * see. A test that could pass with the fold deleted is the failure this file
 * exists to prevent, so several of them assert on the *absence* of something.
 *
 * Run: node --experimental-strip-types --import test/pidux/registerTsHooks.mjs \
 *        --test test/pidux/unit/piduxState.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PiduxState, parseServers } from "../../../src/vs/workbench/contrib/pidux/browser/piduxState.js";
import { ago, repoName, renderMissionStrip } from "../../../src/vs/workbench/contrib/pidux/browser/missionControl/missionControlView.js";
import { getSession } from "../../../src/vs/workbench/contrib/pidux/browser/missionControl/reducer.js";
import { groupByFile } from "../../../src/vs/workbench/contrib/pidux/browser/presenceOverlay/actorMap.js";

import type { HubEvent, SessionRow } from "../../../src/vs/workbench/contrib/pidux/browser/protocol.js";

/**
 * A frame as the daemon really sends it: often partial, because what the store does
 * with a half-populated or unknown-type frame is exactly what is under test. Cast
 * through `unknown` and not `any` — it keeps the ban on `any` doing its job (a field
 * the store *does* read is still checked wherever it is written plainly) and states
 * the claim actually being made here: the store only reads the fields present.
 */
const wire = (frame: object): HubEvent => frame as unknown as HubEvent;
const wireRows = (rows: readonly object[]): readonly SessionRow[] => rows as unknown as readonly SessionRow[];

function makeClock(start = 1_000) {
	const queue: { at: number; fn: () => void; id: number }[] = [];
	let id = 0;
	let now = start;
	return {
		now: () => now,
		set(fn: () => void, ms: number): number { const h = ++id; queue.push({ at: now + ms, fn, id: h }); return h; },
		clear(handle: number): void { const i = queue.findIndex(t => t.id === handle); if (i >= 0) { queue.splice(i, 1); } },
		advance(ms: number): void {
			now += ms;
			for (;;) {
				const due = queue.filter(t => t.at <= now).sort((a, b) => a.at - b.at)[0];
				if (!due) { return; }
				queue.splice(queue.indexOf(due), 1);
				due.fn();
			}
		},
		pending: () => queue.length,
	};
}

const SERVER = [{ id: "lab", baseUrl: "http://h:8899", token: "t", name: "Lab box" }];

function store(servers = SERVER, opts: { presenceIntervalMs?: number } = {}) {
	const clock = makeClock();
	const changes: number[] = [];
	const s = new PiduxState(servers, {
		now: clock.now,
		setTimeout: (fn, ms) => clock.set(fn, ms),
		clearTimeout: h => clock.clear(h),
		...opts,
	}, () => changes.push(clock.now()));
	s.start();
	return { store: s, clock, changes };
}

const SESSION_FRAME = {
	type: "session",
	session_id: "s1",
	data: { id: "s1", mode: "hosted", name: "auth refactor", cwd: "/repo", status: "running", model: null },
};

const PROPOSED_FRAME = {
	type: "proposed_change",
	session_id: "s1",
	data: {
		id: "c1", session_id: "s1", path: "src/a.ts", op: "edit", base_sha256: "b", content: "x\n",
		hunks: [{ old_start: 1, old_lines: 1, new_start: 1, new_lines: 2, context: "x", added: 1, removed: 0 }],
		status: "pending", created_at: "now",
	},
};

// ─── config ──────────────────────────────────────────────────────────────────

describe("parseServers", () => {
	it("accepts what works and reports why the rest was dropped", () => {
		const problems: string[] = [];
		const got = parseServers([
			{ id: "lab", baseUrl: "http://h:8899/", token: "t" },
			{ id: " home ", baseUrl: "https://a.b", token: "t", name: " Home " },
			{ baseUrl: "http://no-id", token: "t" },
			{ id: "x", baseUrl: "h://nope", token: "t" },
			{ id: "lab", baseUrl: "http://dup", token: "t" },
			"just a string",
		], m => problems.push(m));
		assert.deepEqual(got.map(s => s.id), ["lab", "home"]);
		assert.equal(got[0].baseUrl, "http://h:8899");
		assert.equal(got[1].name, " Home ");
		assert.equal(problems.length, 4, problems.join("\n"));
	});

	it("is silent when the setting is simply absent", () => {
		const problems: string[] = [];
		assert.deepEqual(parseServers(undefined, m => problems.push(m)), []);
		assert.equal(problems.length, 0, "unset is not a mistake to warn about");
		assert.equal(parseServers({ oops: true }, () => undefined).length, 0);
	});
});

// ─── frames → what the panels show ──────────────────────────────────────────

describe("PiduxState", () => {
	it("folds hub frames into the rows Mission Control paints", () => {
		const h = store();
		h.store.ingest("lab", wire(SESSION_FRAME));
		h.store.ingest("lab", wire(PROPOSED_FRAME));
		const rows = renderMissionStrip(h.store.getState(), h.clock.now());
		// The proposed change paints twice on purpose: as the count on its session and
		// as a row in the queue, which is the only place "what is waiting on me"
		// across every daemon can be answered without opening a pane per session.
		assert.deepEqual(rows.map(r => r.kind), ["server", "session", "queue", "queueEntry"]);
		assert.equal(rows[0].label, "Lab box", "the server's own name, not its id");
		assert.equal(rows[1].label, "auth refactor");
		assert.match(rows[1].description ?? "", /1 change to review/);
		assert.equal(rows[1].context["pidux.session.canSteer"], true);
		assert.equal(rows[2].badge, "1", "the header counts what a human still has to answer");
		assert.equal(rows[3].label, "auth refactor: a.ts", "who proposed it and which file, not the whole path");
		assert.equal(rows[3].badge, "1 hunk");
		assert.equal(rows[3].queue?.change.id, "c1", "the row carries the change, so the click opens the diff without a lookup");
		assert.ok(h.changes.length >= 3, "every frame asks for a repaint (start + 2)");
	});

	it("keeps two servers' sessions apart", () => {
		const h = store([{ id: "a", baseUrl: "http://a", token: "t" }, { id: "b", baseUrl: "http://b", token: "t" }]);
		h.store.ingest("a", wire({ type: "session", session_id: "s1", data: { id: "s1", mode: "hosted", name: "in A", cwd: "/a", status: "idle" } }));
		h.store.ingest("b", wire({ type: "session", session_id: "s1", data: { id: "s1", mode: "hosted", name: "in B", cwd: "/b", status: "idle" } }));
		const labels = renderMissionStrip(h.store.getState(), h.clock.now()).filter(r => r.kind === "session").map(r => r.label);
		assert.deepEqual(labels, ["in A", "in B"], "the same session id on two servers is two sessions");
	});

	it("ignores a bridge payload that is not a frame instead of throwing", () => {
		const h = store();
		for (const junk of [undefined, null, {}, { type: 42 }, "text"]) {
			h.store.ingest("lab", wire(junk));
		}
		assert.equal(renderMissionStrip(h.store.getState(), h.clock.now()).length, 1, "only the server badge survives");
	});

	it("hydrates from /api/sessions rows and counts what it accepted", () => {
		const h = store();
		const accepted = h.store.ingestRows("lab", wireRows([
			{ id: "s1", mode: "hosted", name: "from list", cwd: "/r", status: "exited" },
			{ mode: "hosted", name: "no id" },
			undefined,
		]));
		assert.equal(accepted, 1);
		const rows = renderMissionStrip(h.store.getState(), h.clock.now());
		assert.equal(rows[1].label, "from list");
		assert.equal(rows[1].tone, "warn", "an exited session is not shown as healthy");
	});

	it("reports the link the extension's socket reports", () => {
		const h = store();
		h.store.link("lab", "connected", { latencyMs: 12 });
		let badge = renderMissionStrip(h.store.getState(), h.clock.now())[0];
		assert.equal(badge.tone, "ok");
		h.store.link("lab", "down", { error: "no frames" });
		badge = renderMissionStrip(h.store.getState(), h.clock.now())[0];
		assert.equal(badge.tone, "error");
	});

	it("drops a peer nobody has heard from, and stops the sweep when disposed", () => {
		const h = store(SERVER, { presenceIntervalMs: 1000 });
		h.store.ingest("lab", wire(SESSION_FRAME));
		h.store.ingest("lab", wire({
			type: "presence_update", session_id: "s1",
			actor: { id: "amy", name: "Amy", kind: "human" }, file: "src/a.ts", cursor: { line: 3, character: 1 },
		}));
		assert.equal(groupByFile(h.store.getState().sessions["lab\u0000s1"].presence).length, 1);
		h.clock.advance(61_000);            // past the 60s human TTL, plus sweeps
		assert.equal(groupByFile(h.store.getState().sessions["lab\u0000s1"].presence).length, 0, "a stale cursor looks exactly like a person who is still here");
		h.store.dispose();
		const before = h.clock.pending();
		h.clock.advance(60_000);
		assert.equal(h.clock.pending(), before, "dispose must not leave a timer rescheduling itself");
	});
});

describe("applyServers — a settings edit without a window reload", () => {
	// The extension reloads its hub sockets when pidux.servers changes. A
	// workbench that never re-reads the list keeps a deleted daemon's sessions on
	// screen forever, and keeps folding frames under an id the user removed.
	it("removes a deleted daemon together with what it owned", () => {
		const h = store();
		h.store.ingest("lab", wire(SESSION_FRAME));
		assert.ok(h.store.getState().sessions["lab\u0000s1"], "precondition: the session is on screen");
		h.store.applyServers([]);
		assert.equal(h.store.getState().sessions["lab\u0000s1"], undefined, "removing the server must remove its sessions");
		assert.equal(h.store.getState().servers.lab, undefined, "and its badge");
		assert.deepEqual(h.store.getServers(), []);
	});

	it("keeps what is still configured and adopts what was added", () => {
		const h = store();
		h.store.ingest("lab", wire(SESSION_FRAME));
		h.store.applyServers([
			{ id: "lab", baseUrl: "http://h:8899", token: "t", name: "Lab box" },
			{ id: "other", baseUrl: "http://h2:8899", token: "t2" },
		]);
		assert.deepEqual(h.store.getServers().map(s => s.id), ["lab", "other"]);
		assert.ok(h.store.getState().sessions["lab\u0000s1"], "the kept daemon keeps its rows");
		assert.ok(h.store.getState().servers.other, "the new daemon gets a badge");
	});

	it("a daemon that comes back starts from its own rows, not stale ones", () => {
		const h = store();
		h.store.ingest("lab", wire(SESSION_FRAME));
		h.store.applyServers([]);
		h.store.applyServers([{ id: "lab", baseUrl: "http://h:8899", token: "t", name: "Lab box" }]);
		assert.equal(h.store.getState().sessions["lab\u0000s1"], undefined, "a removed daemon's rows must not survive a round trip");
		assert.ok(h.store.getState().servers.lab, "but the badge is back, waiting for hydration");
	});
});

// ─── what a session row actually tells you ──────────────────────────────────
// These exist because the first version of the strip showed a session as
//   repo
//   /home/jbutler/pidux-manual/repo
//   [auto]
// — no status, no size, no model, no age, and the absolute path as the loudest
// thing on the row. A screenshot of that is what "the session information is
// terrible" meant. Every assertion below is a line a person can read off the
// panel, which is the only standard that mattered here.

const ROW: Record<string, unknown> = {
	id: "s1", mode: "hosted", name: "auth refactor", cwd: "/home/dev/src/billing-api",
	status: "idle", model: null, provider: null, pid: null, session_file: null,
	created_at: "1970-01-01T00:00:00.000Z", last_active_at: null, message_count: 0,
	archived: false, execution_mode: "auto", involved_strategy: "virtual",
};

/** One session, folded the way hydration folds it, rendered at a fixed instant. */
function sessionStrip(over: Record<string, unknown> = {}, activeMsAgo?: number) {
	const h = store();
	const row: Record<string, unknown> = { ...ROW, ...over };
	if (activeMsAgo !== undefined) {
		row.last_active_at = new Date(h.clock.now() - activeMsAgo).toISOString();
	}
	h.store.ingestRows("lab", wireRows([row as never]));
	return { h, row: renderMissionStrip(h.store.getState(), h.clock.now()).find(r => r.kind === "session")! };
}

const sessionOf = (over: Record<string, unknown> = {}, activeMsAgo?: number) => sessionStrip(over, activeMsAgo).row;

describe("session row information", () => {
	it("says repo · size · model · age on the face of the row", () => {
		const row = sessionOf({ model: "claude-sonnet-4", message_count: 3 }, 120_000);
		assert.equal(row.meta, "billing-api · 3 messages · claude-sonnet-4 · 2m ago");
	});

	it("keeps the absolute path off the row but recoverable on hover", () => {
		const row = sessionOf();
		assert.ok(!row.meta!.includes("/home/dev"), "the absolute path must not dominate the row");
		assert.ok(row.title!.includes("/home/dev/src/billing-api"), "…and it must still be reachable");
	});

	it("falls back to the folder name when the daemon has no name for it", () => {
		assert.equal(sessionOf({ name: null }).label, "billing-api");
		assert.equal(sessionOf({ name: "auth refactor" }).label, "auth refactor");
	});

	// The status word is the whole reason to glance at the panel: which of these is
	// working, which is finished, which died.
	// The daemon's own vocabulary (see mapStatus in the reducer). Anything else it
	// might one day say has to read as "unknown" rather than as a blank.
	for (const [status, want] of [
		["running", "running"], ["idle", "idle"], ["exited", "exited"],
		["detached", "detached"], ["closed", "closed"], ["teleporting", "unknown"],
	] as const) {
		it(`calls a ${status} session "${want}"`, () => {
			assert.equal(sessionOf({ status }).status, want);
		});
	}

	it("does not claim messages it was never told about", () => {
		// A row that says "0 messages" when the daemon never reported a count is a
		// row making something up.
		const row = sessionOf({ message_count: 0 }, 5_000);
		assert.equal(row.meta, "billing-api · just now");
	});

	it("leaves the description empty when nothing needs the user", () => {
		assert.equal(sessionOf().description, undefined);
	});
});

describe("ago()", () => {
	for (const [ms, want] of [
		[1_000, "just now"], [44_000, "just now"], [60_000, "1m ago"], [120_000, "2m ago"],
		[3_600_000, "1h ago"], [2 * 86_400_000, "2d ago"],
	] as const) {
		it(`${ms}ms is "${want}"`, () => {
			assert.equal(ago(new Date(1_000 - ms).toISOString(), 1_000), want);
		});
	}

	it("says nothing rather than guessing about a session that never moved", () => {
		assert.equal(ago(null, 1_000), undefined);
		assert.equal(ago("yesterday", 1_000), undefined);
	});
});

describe("repoName()", () => {
	for (const [cwd, want] of [
		["/home/dev/src/billing-api", "billing-api"], ["/repo", "repo"], ["repo", "repo"],
		["/", "/"], ["", ""],
	] as const) {
		it(`reads ${cwd || "(empty)"} as "${want}"`, () => {
			assert.equal(repoName(cwd), want);
		});
	}
});

describe("unnamed session rows", () => {
	// The screenshot that prompted this: an unnamed session read "IDLE repo ·
	// repo · just now" — the folder name twice because the label falls back to it.
	it("does not print the folder twice when the session has no name", () => {
		const row = sessionOf({ name: null, model: "sonnet", message_count: 3 }, 120_000);
		assert.equal(row.label, "billing-api");
		assert.equal(row.meta, "3 messages · sonnet · 2m ago");
	});

	it("keeps the folder on the quiet line when the name says something else", () => {
		const row = sessionOf({ name: "auth refactor", message_count: 1 }, 60_000);
		assert.equal(row.meta, "billing-api · 1 message · 1m ago");
	});
});

describe("the transcript's own honesty", () => {
	// A session whose jsonl the daemon never located reports zero messages while
	// still answering prompts. Keeping the path the daemon found (or did not) is
	// what lets the pane say "the transcript has not been found" instead of
	// "nothing said yet", which would be a lie about a working session.
	it("keeps the jsonl path the daemon found", () => {
		const { h } = sessionStrip({ session_file: "/home/dev/.pi/agent/sessions/x/y.jsonl" });
		assert.equal(getSession(h.store.getState(), "lab", "s1")?.sessionFile, "/home/dev/.pi/agent/sessions/x/y.jsonl");
	});

	it("keeps null rather than guessing when the daemon never found it", () => {
		const { h } = sessionStrip({ session_file: null });
		assert.equal(getSession(h.store.getState(), "lab", "s1")?.sessionFile, null);
	});
});

describe("a user message has one row, whichever way it arrived", () => {
	// The send broadcasts a `user_prompt` and the tailer later reads the same
	// sentence out of pi's jsonl as a `message` row. Different ids, one sentence —
	// on a daemon that finds the jsonl (CI does, the laptop did not) the panel
	// printed it twice, which is the complaint that started this.
	const prompt = (text: string) => ({ type: "user_prompt", session_id: "s1", data: { text, source: "remote" } });
	const userRow = (id: string, text: string) => ({
		type: "message",
		session_id: "s1",
		data: { id, timestamp: "2026-12-16T10:00:00Z", message: { role: "user", content: text } },
	});
	const agentRow = (id: string, text: string) => ({
		type: "message",
		session_id: "s1",
		data: { id, timestamp: "2026-12-16T10:00:01Z", message: { role: "assistant", content: text } },
	});
	const rowsOf = (h: ReturnType<typeof store>) =>
		(getSession(h.store.getState(), "lab", "s1")?.transcript ?? []).map(r => `${r.kind}:${r.text}`);

	it("collapses the broadcast and the tailed row, broadcast first", () => {
		const h = store();
		h.store.ingest("lab", wire(prompt("add a TODO comment")));
		h.store.ingest("lab", wire(userRow("jsonl-1", "add a TODO comment")));
		assert.deepEqual(rowsOf(h), ["user:add a TODO comment"]);
	});

	it("collapses them the other way round too", () => {
		const h = store();
		h.store.ingest("lab", wire(userRow("jsonl-1", "add a TODO comment")));
		h.store.ingest("lab", wire(prompt("add a TODO comment")));
		assert.deepEqual(rowsOf(h), ["user:add a TODO comment"]);
	});

	it("does not confuse two sentences, or an agent echoing one back", () => {
		const h = store();
		h.store.ingest("lab", wire(prompt("yes")));
		h.store.ingest("lab", wire(userRow("jsonl-2", "run it")));
		h.store.ingest("lab", wire(agentRow("jsonl-3", "yes")));
		assert.deepEqual(rowsOf(h), ["user:yes", "user:run it", "agent:yes"]);
	});
});

describe("the same words sent twice", () => {
	// The cross-channel collapse must not turn into "the panel dedupes what you
	// typed": asking again later is a second message and has to read as one.
	it("keeps two sends of the same words as two messages", () => {
		const h = store();
		const send = (text: string) => h.store.ingest("lab", wire({
			type: "user_prompt", session_id: "s1", data: { text, source: "remote" },
		}));
		send("run the tests");
		h.clock.advance(60_000);
		send("run the tests");
		const rows = (getSession(h.store.getState(), "lab", "s1")?.transcript ?? []).map(r => `${r.kind}:${r.text}`);
		assert.deepEqual(rows, ["user:run the tests", "user:run the tests"]);
	});

	describe('a configured server id is folded to the case a URI authority carries', () => {
		it('lower-cases the id and drops a second entry that folds onto the first', () => {
			// vscode lowercases a URI's authority, so `pidux://gpu-Box/…` is served as
			// `pidux://gpu-box/…`. The workbench and the extension host key the same
			// servers by the same id, so both must fold it the same way at the read —
			// a mixed-case id is otherwise reachable from one layer and not the other,
			// which is the shape of a bug that reads as "the second daemon is broken".
			const problems: string[] = [];
			const servers = parseServers([{ id: ' gpu-Box ', baseUrl: 'http://h:8790', token: 't' }], m => problems.push(m));
			assert.equal(servers.length, 1);
			assert.equal(servers[0].id, 'gpu-box');

			const dupes = parseServers([
				{ id: 'Box', baseUrl: 'https://a:8790', token: 't' },
				{ id: 'box', baseUrl: 'https://b:8790', token: 't' },
			], m => problems.push(m));
			assert.equal(dupes.length, 1, 'two entries folding to one authority are one server');
			assert.equal(dupes[0].baseUrl, 'https://a:8790');
			assert.ok(problems.some(p => p.includes('box')), 'the entry that was dropped says why');
		});
	});
});

describe('a pidux.servers id that cannot be a URI authority is refused, not silently empty', () => {
	it('drops the entry and reports the reason', () => {
		// "gpu box" cannot survive the round trip through `pidux://<id>/…`, and the
		// failure it would cause is a folder that lists nothing. A refused entry with
		// a reason on the status line is a minute of reading; an empty tree is an
		// afternoon spent doubting the daemon. The extension host refuses the same ids.
		const problems: string[] = [];
		assert.equal(parseServers([{ id: 'gpu box', baseUrl: 'http://h:8790', token: 't' }], m => problems.push(m)).length, 0);
		assert.ok(problems.some(p => p.includes('gpu box')), 'the reason reaches the panel status line');
		assert.equal(parseServers([{ id: 'gpu/box', baseUrl: 'http://h:8790', token: 't' }], m => problems.push(m)).length, 0);
	});
});

describe('PiduxState.batch — one repaint for a snapshot that lands at once', () => {
	// Hydrate is not one frame, it is everything the daemon holds: on a real box the sweep
	// has adopted the person's whole pi history, so a window used to fold hundreds of
	// sessions and then a change, a card and a question each, and every one of those folds
	// asked the panes to repaint the whole strip. Hundreds of repaints of hundreds of rows is
	// minutes, and the window sits blank the entire time — which is what a real
	// ~/.pi/agent/sessions measured on real hardware. The snapshot is one event for the user,
	// so it has to be one repaint.
	const rows = (n: number) => Array.from({ length: n }, (_, i) => ({
		id: `s${i}`, name: `session ${i}`, cwd: '/repo', status: 'idle', mode: 'hosted',
	}));

	it('paints once for three hundred sessions folded together', () => {
		const { store: s, changes } = store();
		s.start();
		changes.length = 0;
		s.batch(() => {
			s.ingestRows('lab', wireRows(rows(300)));
			for (let i = 0; i < 300; i++) {
				s.ingest('lab', wire({ type: 'proposed_change', session_id: `s${i}`, data: { id: `c${i}`, session_id: `s${i}`, path: 'a.go', op: 'edit', status: 'pending', hunks: [] } }));
			}
		});
		assert.equal(changes.length, 1, 'a whole snapshot arriving is one change of picture, not six hundred');
		// And the batch must not have swallowed the picture itself.
		assert.ok(getSession(s.getState(), 'lab', 's299'), 'the last session has to be in there');
	});

	it('still paints when nothing is batched', () => {
		const { store: s, changes } = store();
		s.start();
		changes.length = 0;
		s.ingest('lab', wire({ type: 'session', session_id: 'solo', data: { id: 'solo', name: 'solo', cwd: '/r', status: 'idle', mode: 'hosted' } }));
		assert.equal(changes.length, 1);
	});

	it('paints once even when batches nest, and not at all when nothing moved', () => {
		const { store: s, changes } = store();
		s.start();
		changes.length = 0;
		s.batch(() => {
			s.batch(() => { s.ingest('lab', wire({ type: 'session', session_id: 'inner', data: { id: 'inner', name: 'inner', cwd: '/r', status: 'idle', mode: 'hosted' } })); });
			s.batch(() => { /* nothing happened in here */ });
		});
		assert.equal(changes.length, 1, 'the outer batch waits for the last one to close');
	});
});
