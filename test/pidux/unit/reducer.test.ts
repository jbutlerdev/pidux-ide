/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Mission Control reducer: the hub stream folded into the strip's view model.
 * Run: node --experimental-strip-types --test \
 *   pidux-ide/src/vs/workbench/contrib/pidux/browser/missionControl/reducer.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	applyServerLink,
	evictPresence,
	foldSubagents,
	getSession,
	initialState,
	isStaleDialogResponse,
	needsRehydrateOnLink,
	type ServerLink,
	orderServers,
	orderSessions,
	pendingChanges,
	reduce,
	removeServer,
	resolveDialog,
	serverBadge,
	sessionKey,
	upsertServer,
} from "../../../src/vs/workbench/contrib/pidux/browser/missionControl/reducer.js";
import type { HubEvent, MessageEntry, ProposedChange, SessionRow } from "../../../src/vs/workbench/contrib/pidux/browser/protocol.js";

const S = "srv";
const T0 = 1_000_000;
const ctx = (now = T0, at?: number) => ({ serverId: S, now, ...(at === undefined ? {} : { at }) });

/**
 * A presence frame as the daemon sends it: payload at the top level (§3), not
 * under `data`. Kept separate from ev() so the two shapes cannot be confused.
 */
function pev(type: string, sessionId: string | undefined, payload: Record<string, unknown>): any {
	return { type, session_id: sessionId, ...payload };
}

function ev(type: string, sessionId: string | undefined, data?: unknown): HubEvent {
	return { type, ...(sessionId === undefined ? {} : { session_id: sessionId }), ...(data === undefined ? {} : { data }) };
}

function seeded(state = initialState()) {
	return applyServerLink(upsertServer(state, S, "lab", T0), S, "connected", T0);
}

function message(entryId: string, ts: string, role: string, text: string): HubEvent {
	return ev("message", "s1", { type: "message", id: entryId, timestamp: ts, message: { role, content: [{ type: "text", text }] } } as MessageEntry);
}

function row(partial: Partial<SessionRow> = {}): SessionRow {
	return {
		id: "s1", mode: "hosted", name: "auth refactor", cwd: "/srv/app", status: "idle",
		model: "pi/opus", provider: "pi", pid: 42, session_file: null,
		created_at: "2026-01-01T00:00:00Z", last_active_at: "2026-01-02T00:00:00Z",
		message_count: 3, archived: false, execution_mode: "auto", involved_strategy: "virtual",
		...partial,
	};
}

function change(partial: Partial<ProposedChange> = {}): ProposedChange {
	return {
		id: "c1", session_id: "s1", path: "a.ts", op: "edit", base_sha256: "abc", content: null,
		hunks: [], status: "pending", created_at: "2026-01-01T00:00:00.000Z", ...partial,
	};
}

describe("fold — transcript", () => {
	it("orders out-of-order message entries by timestamp, not arrival", () => {
		let st = seeded();
		st = reduce(st, message("m3", "2026-01-01T00:00:03Z", "assistant", "third"), ctx());
		st = reduce(st, message("m1", "2026-01-01T00:00:01Z", "user", "first"), ctx());
		st = reduce(st, message("m2", "2026-01-01T00:00:02Z", "assistant", "second"), ctx());
		const s = getSession(st, S, "s1")!;
		assert.deepEqual(s.transcript.map(t => t.text), ["first", "second", "third"]);
		assert.deepEqual(s.transcript.map(t => t.kind), ["user", "agent", "agent"]);
	});

	it("breaks a timestamp tie on entry id (deterministic)", () => {
		let st = seeded();
		st = reduce(st, message("b", "2026-01-01T00:00:01Z", "user", "b"), ctx());
		st = reduce(st, message("a", "2026-01-01T00:00:01Z", "user", "a"), ctx());
		assert.deepEqual(getSession(st, S, "s1")!.transcript.map(t => t.key), ["a", "b"]);
	});

	it("drops a duplicate delivery of the same entry id", () => {
		let st = seeded();
		st = reduce(st, message("m1", "2026-01-01T00:00:01Z", "user", "hello"), ctx());
		const session = getSession(st, S, "s1")!;
		const after = reduce(st, message("m1", "2026-01-01T00:00:01Z", "user", "hello"), ctx(T0 + 10));
		assert.equal(getSession(after, S, "s1"), session, "a duplicate must not even bump the session");
		assert.equal(session.transcript.length, 1);
	});

	it("renders tool calls and images the way the daemon previews them", () => {
		let st = seeded();
		st = reduce(st, ev("message", "s1", {
			type: "message", id: "m9", timestamp: "2026-01-01T00:00:01Z",
			message: { role: "assistant", content: [{ type: "thinking", text: "hmm" }, { type: "toolCall", name: "bash" }, { type: "image" }, { type: "text", text: "done" }] },
		}), ctx());
		assert.equal(getSession(st, S, "s1")!.transcript[0].text, "⟨tool:bash⟩\n⟨image⟩\ndone");
	});

	it("collapses a duplicate user_prompt echo inside the daemon's 1500ms window", () => {
		let st = seeded();
		st = reduce(st, ev("user_prompt", "s1", { text: "hi", source: "remote" }), ctx());
		st = reduce(st, ev("user_prompt", "s1", { text: "hi", source: "remote" }), ctx(T0 + 500));
		assert.equal(getSession(st, S, "s1")!.transcript.length, 1);
		// a genuine repeat later is a genuine repeat
		st = reduce(st, ev("user_prompt", "s1", { text: "hi", source: "remote" }), ctx(T0 + 5000));
		assert.equal(getSession(st, S, "s1")!.transcript.length, 2);
	});

	it("never mutates the state it was given", () => {
		const before = seeded();
		const snapshot = JSON.parse(JSON.stringify(before));
		reduce(before, message("m1", "2026-01-01T00:00:01Z", "user", "x"), ctx());
		reduce(before, ev("status", "s1", { status: "running" }), ctx());
		assert.deepEqual(before, snapshot);
	});
});

describe("fold — session life", () => {
	it("status frames drive running/idle and agent_settled marks settled", () => {
		let st = seeded();
		st = reduce(st, ev("status", "s1", { status: "running" }), ctx());
		assert.equal(getSession(st, S, "s1")!.life, "running");
		st = reduce(st, ev("status", "s1", { status: "idle" }), ctx(T0 + 10));
		assert.equal(getSession(st, S, "s1")!.life, "idle");
		st = reduce(st, ev("agent_settled", "s1", null), ctx(T0 + 20));
		assert.equal(getSession(st, S, "s1")!.life, "settled");
	});

	it("ignores an out-of-order status frame that carries an older timestamp", () => {
		let st = seeded();
		st = reduce(st, ev("status", "s1", { status: "running" }), ctx(T0 + 5000, T0 + 5000));
		st = reduce(st, ev("agent_settled", "s1", null), ctx(T0 + 6000, T0 + 6000));
		// a replayed backlog frame from before the turn arrives late
		const after = reduce(st, ev("status", "s1", { status: "running" }), ctx(T0 + 7000, T0 + 1000));
		assert.equal(getSession(after, S, "s1")!.life, "settled", "a stale frame must not resurrect a finished turn");
	});

	it("hydrates a session row and lets terminal states win", () => {
		let st = seeded();
		st = reduce(st, ev("session", "s1", row({ status: "running" })), ctx());
		const s1 = getSession(st, S, "s1")!;
		assert.equal(s1.life, "running");
		assert.equal(s1.name, "auth refactor");
		assert.equal(s1.mode, "hosted");
		// a late row snapshot cannot undo a live frame…
		st = reduce(st, ev("status", "s1", { status: "idle" }), ctx(T0 + 10));
		st = reduce(st, ev("session", "s1", row({ status: "running" })), ctx(T0 + 20));
		assert.equal(getSession(st, S, "s1")!.life, "idle");
		// …but "the process is gone" is authoritative
		st = reduce(st, ev("session", "s1", row({ status: "exited" })), ctx(T0 + 30));
		assert.equal(getSession(st, S, "s1")!.life, "exited");
	});

	it("infers compacting from the built-in /compact prompt and clears it on settle", () => {
		let st = seeded();
		st = reduce(st, ev("user_prompt", "s1", { text: "/compact", source: "remote", command: "builtin" }), ctx());
		assert.equal(getSession(st, S, "s1")!.compacting, true);
		assert.equal(getSession(st, S, "s1")!.life, "compacting");
		st = reduce(st, ev("status", "s1", { status: "running" }), ctx(T0 + 10));
		st = reduce(st, ev("agent_settled", "s1", null), ctx(T0 + 20));
		assert.equal(getSession(st, S, "s1")!.compacting, false);
		assert.equal(getSession(st, S, "s1")!.life, "settled");
	});

	it("a non-builtin /compact text is not a compaction", () => {
		let st = seeded();
		st = reduce(st, ev("user_prompt", "s1", { text: "please /compact later", source: "cron" }), ctx());
		assert.equal(getSession(st, S, "s1")!.compacting, false);
	});
});

describe("fold — proposed changes, components, dialogs", () => {
	it("upserts a proposed change and keeps the review order stable", () => {
		let st = seeded();
		st = reduce(st, ev("proposed_change", "s1", change({ id: "c1" })), ctx());
		st = reduce(st, ev("proposed_change", "s1", change({ id: "c2" })), ctx());
		assert.deepEqual(pendingChanges(st, S, "s1").map(c => c.id), ["c1", "c2"]);
		// resolution replaces in place (the card must not jump to the bottom)
		st = reduce(st, ev("proposed_change", "s1", change({ id: "c1", status: "applied", resolved_at: "x" })), ctx(T0 + 5));
		assert.deepEqual(pendingChanges(st, S, "s1").map(c => [c.id, c.status]), [["c1", "applied"], ["c2", "pending"]]);
		// a duplicate broadcast of the same frame keeps the list at two rows
		const settled = reduce(st, ev("proposed_change", "s1", change({ id: "c2" })), ctx(T0 + 6));
		assert.deepEqual(pendingChanges(settled, S, "s1").map(c => c.id), ["c1", "c2"]);
	});

	it("records and drops components", () => {
		let st = seeded();
		st = reduce(st, ev("component", "s1", { id: "pidux:goal", title: "Goals", tree: { type: "card", children: [] }, updated_at: "2026-01-01T00:00:00Z" }), ctx());
		assert.ok(getSession(st, S, "s1")!.components["pidux:goal"]);
		st = reduce(st, ev("component_remove", "s1", { id: "pidux:goal" }), ctx(T0 + 1));
		assert.ok(!getSession(st, S, "s1")!.components["pidux:goal"]);
	});

	it("folds ctx.ui dialogs and correlates the answer by id", () => {
		let st = seeded();
		st = reduce(st, ev("session_ui", "s1", { type: "extension_ui_request", id: "d1", method: "select", title: "Pick", options: ["a", "b"] }), ctx());
		const dialog = getSession(st, S, "s1")!.dialog!;
		assert.deepEqual([dialog.id, dialog.method, dialog.options], ["d1", "select", ["a", "b"]]);
		// an answer for a dialog that is not the blocked one is stale
		assert.equal(isStaleDialogResponse(st, S, "s1", "nope"), true);
		assert.equal(isStaleDialogResponse(st, S, "s1", "d1"), false);
		// whoever answers first wins; a late second answer must not clear the next dialog
		const r1 = resolveDialog(st, S, "s1", "d1");
		assert.equal(r1.matched, true);
		assert.equal(r1.state === st, false);
		const r2 = resolveDialog(r1.state, S, "s1", "d1");
		assert.equal(r2.matched, false);
		assert.equal(r2.state, r1.state);
		// a frame from another client resolving it works too
		st = reduce(st, ev("session_ui", "s1", { method: "ui_resolved" }), ctx(T0 + 5));
		assert.equal(getSession(st, S, "s1")!.dialog, null);
	});

	it("keeps a bounded notification list, newest first", () => {
		let st = seeded();
		for (let i = 0; i < 25; i++) {
			st = reduce(st, ev("session_ui", "s1", { method: "notify", message: `n${i}`, urgency: "normal" }), ctx(T0 + i));
		}
		const n = getSession(st, S, "s1")!.notifications;
		assert.equal(n.length, 20);
		assert.equal(n[0].text, "n24");
	});

	it("ignores unknown and malformed frames by identity", () => {
		// one real frame first, so the "socket is alive" bookkeeping has settled
		const st = reduce(seeded(), ev("session", "warm", row({ id: "warm" })), ctx());
		assert.equal(reduce(st, ev("ping", "s1"), ctx()), st);
		assert.equal(reduce(st, ev("fs_event", "s1", { events: [] }), ctx()), st);
		assert.equal(reduce(st, ev("cron_changed", "s1", { job_id: "j" }), ctx()), st);
		assert.equal(reduce(st, { type: "message" } as HubEvent, ctx()), st);
		assert.equal(reduce(st, ev("component", "s1", { tree: {} }), ctx()), st);
		assert.equal(reduce(st, ev("component_remove", "s1", { id: "nope" }), ctx()), st);
		assert.equal(reduce(st, pev("presence_state", undefined, { actors: [] }), ctx()), st);
	});

	it("maps an unrecognised status to unknown instead of guessing", () => {
		const st = reduce(seeded(), ev("status", "s1", { status: "quantum" }), ctx());
		assert.equal(getSession(st, S, "s1")!.life, "unknown");
	});
});

describe("fold — servers", () => {
	it("badge reports link, latency and attention", () => {
		let st = seeded();
		st = applyServerLink(st, S, "connected", T0, { latencyMs: 34 });
		const badge = serverBadge(st, S)!;
		assert.deepEqual([badge.link, badge.tone, badge.latencyMs, badge.label], ["connected", "ok", 34, "lab · 34ms"]);
		st = reduce(st, ev("status", "s1", { status: "running" }), ctx());
		assert.equal(serverBadge(st, S)!.attention, true);
	});

	it("a disconnect mid-turn flags the session stale, the next frame clears it", () => {
		let st = seeded();
		st = reduce(st, ev("status", "s1", { status: "running" }), ctx());
		st = reduce(st, message("m1", "2026-01-01T00:00:01Z", "user", "go"), ctx());
		st = applyServerLink(st, S, "reconnecting", T0 + 100, { error: "socket closed" });
		const dropped = getSession(st, S, "s1")!;
		assert.equal(dropped.stale, true, "the turn's outcome is unknown while the socket is down");
		assert.equal(dropped.life, "running", "keep the last known state, greyed");
		assert.equal(serverBadge(st, S)!.stale, true);
		assert.equal(serverBadge(st, S)!.tone, "warn");

		// reconnect: still stale until the daemon actually speaks about this session
		st = applyServerLink(st, S, "connected", T0 + 200, { latencyMs: 40, error: null });
		assert.equal(getSession(st, S, "s1")!.stale, true);
		st = reduce(st, ev("status", "s1", { status: "idle" }), ctx(T0 + 300));
		assert.equal(getSession(st, S, "s1")!.stale, false);
		assert.equal(getSession(st, S, "s1")!.life, "idle");
	});

	it("a session that was idle when the socket dropped is not flagged", () => {
		let st = seeded();
		st = reduce(st, ev("status", "s1", { status: "idle" }), ctx());
		st = applyServerLink(st, S, "down", T0 + 10, { error: "no route" });
		assert.equal(getSession(st, S, "s1")!.stale, false);
		assert.equal(serverBadge(st, S)!.tone, "error");
	});

	it("only the owning server's sessions are flagged", () => {
		let st = seeded();
		st = upsertServer(st, "other", "other", T0);
		st = applyServerLink(st, "other", "connected", T0);
		st = reduce(st, ev("status", "s2", { status: "running" }), { serverId: "other", now: T0 });
		st = applyServerLink(st, S, "reconnecting", T0 + 10);
		assert.equal(getSession(st, "other", "s2")!.stale, false);
	});

	it("removeServer drops its sessions", () => {
		let st = seeded();
		st = reduce(st, ev("status", "s1", { status: "idle" }), ctx());
		st = removeServer(st, S);
		assert.deepEqual(Object.keys(st.sessions), []);
		assert.equal(serverBadge(st, S), undefined);
	});

	it("frames from two servers do not collide on the same session id", () => {
		let st = seeded();
		st = applyServerLink(upsertServer(st, "other", "other", T0), "other", "connected", T0);
		st = reduce(st, ev("status", "s1", { status: "running" }), ctx());
		st = reduce(st, ev("status", "s1", { status: "idle" }), { serverId: "other", now: T0 });
		assert.equal(getSession(st, S, "s1")!.life, "running");
		assert.equal(getSession(st, "other", "s1")!.life, "idle");
		assert.ok(sessionKey(S, "s1") !== sessionKey("other", "s1"));
	});

	it("frames only bump lastEventAt while connected", () => {
		let st = seeded();
		st = reduce(st, ev("status", "s1", { status: "idle" }), ctx());
		assert.equal(st.servers[S].lastEventAt, T0);
		st = applyServerLink(st, S, "down", T0 + 5);
		st = reduce(st, ev("status", "s1", { status: "idle" }), ctx(T0 + 10));
		assert.equal(st.servers[S].lastEventAt, T0, "a frame on a dead link is not evidence of life");
	});
});

describe("ordering", () => {
	it("orders servers busy-first, then by link, then by name", () => {
		let st = initialState();
		for (const id of ["a", "b", "c", "d"]) {
			st = applyServerLink(upsertServer(st, id, id.toUpperCase(), T0), id, "connected", T0);
		}
		st = applyServerLink(st, "d", "reconnecting", T0);
		st = applyServerLink(st, "c", "down", T0);
		st = reduce(st, ev("status", "busy", { status: "running" }), { serverId: "c", now: T0 });
		assert.deepEqual(orderServers(st), ["c", "a", "b", "d"]);
	});

	it("orders sessions busy-first, then most recently active, then id", () => {
		let st = seeded();
		st = reduce(st, ev("session", "idle-old", row({ id: "idle-old", status: "idle", last_active_at: "2026-01-01T00:00:00Z" })), ctx());
		st = reduce(st, ev("session", "idle-new", row({ id: "idle-new", status: "idle", last_active_at: "2026-01-03T00:00:00Z" })), ctx());
		st = reduce(st, ev("session", "busy", row({ id: "busy", status: "running" })), ctx());
		st = reduce(st, ev("session", "closed", row({ id: "closed", status: "closed" })), ctx());
		st = reduce(st, ev("user_prompt", "cmp", { text: "/compact", source: "remote", command: "builtin" }), ctx());
		assert.deepEqual(orderSessions(st, S).map(s => s.id), ["cmp", "busy", "idle-new", "idle-old", "closed"]);
	});

	it("ignores other servers' sessions", () => {
		let st = seeded();
		st = reduce(st, ev("status", "s1", { status: "idle" }), ctx());
		st = applyServerLink(upsertServer(st, "other", "other", T0), "other", "connected", T0);
		st = reduce(st, ev("status", "s9", { status: "running" }), { serverId: "other", now: T0 });
		assert.deepEqual(orderSessions(st, S).map(s => s.id), ["s1"]);
	});
});

describe("subagent cards", () => {
	const agent = { id: "agent:s1", name: "auth refactor", kind: "agent" as const };

	it("appears on the agent's presence, follows the session's life, and vanishes on eviction", () => {
		let st = seeded();
		st = reduce(st, ev("status", "s1", { status: "running" }), ctx());
		st = reduce(st, pev("presence_update", "s1", { actor: agent, file: "src/a.ts", cursor: { line: 3, character: 0 } }), ctx());
		const cards = foldSubagents(st, S);
		assert.equal(cards.length, 1);
		assert.deepEqual([cards[0].name, cards[0].status, cards[0].file, cards[0].source], ["auth refactor", "running", "src/a.ts", "presence"]);

		// the agent's file moves as it works
		st = reduce(st, pev("presence_update", "s1", { actor: agent, file: "src/b.ts", cursor: { line: 9, character: 2 } }), ctx(T0 + 10));
		assert.equal(foldSubagents(st, S)[0].file, "src/b.ts");

		// the turn settles → the card goes idle but stays visible
		st = reduce(st, ev("agent_settled", "s1", null), ctx(T0 + 20));
		assert.equal(foldSubagents(st, S)[0].status, "idle");

		// the daemon's TTL eviction, published as a snapshot without the actor
		st = reduce(st, pev("presence_state", "s1", { actors: [] }), ctx(T0 + 30));
		assert.deepEqual(foldSubagents(st, S), []);
	});

	it("the client-side TTL evicts too, with the injected clock", () => {
		let st = seeded();
		st = reduce(st, pev("presence_update", "s1", { actor: agent, file: "a.ts", cursor: { line: 1, character: 0 } }), ctx());
		assert.equal(foldSubagents(evictPresence(st, T0 + 89_000), S).length, 1);
		assert.deepEqual(foldSubagents(evictPresence(st, T0 + 90_001), S), []);
		assert.equal(evictPresence(st, T0 + 1), st, "no spurious state churn");
	});

	it("ignores human actors and keeps a stable colour across a reconnect", () => {
		let st = seeded();
		st = reduce(st, pev("presence_update", "s1", { actor: { id: "c1", name: "jacob", kind: "human", color: "#7aa2f7" }, file: "a.ts", cursor: { line: 1, character: 0 } }), ctx());
		assert.deepEqual(foldSubagents(st, S), []);
		st = reduce(st, pev("presence_update", "s1", { actor: agent, file: "a.ts", cursor: { line: 1, character: 0 } }), ctx());
		const colour = foldSubagents(st, S)[0].color;
		st = reduce(st, pev("presence_state", "s1", { actors: [] }), ctx(T0 + 5));
		st = reduce(st, pev("presence_update", "s1", { actor: agent, file: "a.ts", cursor: { line: 1, character: 0 } }), ctx(T0 + 60));
		assert.equal(foldSubagents(st, S)[0].color, colour);
	});

	it("merges thread components (the subagent extension's own statement)", () => {
		let st = seeded();
		st = reduce(st, ev("component", "s1", {
			id: "subagents", title: "Subagents", updated_at: "2026-01-01T00:00:00.000Z",
			tree: {
				type: "card", children: [
					{ type: "thread", title: "researcher", children: [{ type: "progress", label: "3/4", value: 3, max: 4 }] },
					{ type: "thread", title: "reviewer", collapsed: true, children: [{ type: "status-chip", text: "done", tone: "ok" }] },
					{ type: "text", text: "ignored" },
				],
			},
		}), ctx());
		const cards = foldSubagents(st, S);
		assert.deepEqual(cards.map(c => [c.name, c.status, c.progress?.done]), [["researcher", "idle", 3], ["reviewer", "done", undefined]]);
	});

	it("running cards come first, then by last-seen", () => {
		let st = seeded();
		st = reduce(st, ev("status", "s1", { status: "running" }), ctx());
		st = reduce(st, pev("presence_update", "s1", { actor: { id: "agent:old", name: "old", kind: "agent" }, file: "a.ts", cursor: { line: 1, character: 0 } }), ctx(T0));
		st = reduce(st, pev("presence_update", "s1", { actor: { id: "agent:new", name: "new", kind: "agent" }, file: "b.ts", cursor: { line: 1, character: 0 } }), ctx(T0 + 100));
		assert.deepEqual(foldSubagents(st, S).map(c => c.name), ["new", "old"]);
	});
});

describe("a link that came back has to be re-filled", () => {
	it("re-hydrates on the way INTO connected, not while sitting in it", () => {
		const cases: [ServerLink | undefined, ServerLink, boolean][] = [
			// First connect: startup hydrates too, and hydrate is single-flight, so
			// saying yes here costs nothing and covers the window whose startup
			// hydrate ran before the extension knew about the server.
			[undefined, "connected", true],
			["reconnecting", "connected", true],
			["down", "connected", true],
			// The hub re-asserts "connected" on heartbeats and after every hydrate;
			// yes here would poll the daemon for a state that has not changed.
			["connected", "connected", false],
			// Losing the link is not a reason to ask the daemon anything: it is the
			// reason the answer would be stale.
			["connected", "reconnecting", false],
			["reconnecting", "down", false],
			[undefined, "down", false],
		];
		for (const [was, now, want] of cases) {
			assert.equal(needsRehydrateOnLink(was, now), want, `${String(was)} -> ${now}`);
		}
	});
});

// Android seeds an input/editor dialog from `data.prefill` and takes a confirm's
// body from `data.message`; those are the field names pi writes. Reading only
// prompt/text left the desktop's text box empty where the phone offered the
// agent's suggested answer, and its confirm with nothing to read.
describe("fold — the dialog fields the agent actually sends", () => {
	const ask = (data: Record<string, unknown>) => {
		const frame = ev("session_ui", "s1", { id: "d1", method: "input", ...data });
		return getSession(reduce(seeded(), frame, ctx()), S, "s1")?.dialog;
	};

	it("keeps the prefill an agent offered", () => {
		const d = ask({ prompt: "Branch name?", prefill: "feat/ponytail" });
		assert.equal(d?.prompt, "Branch name?");
		assert.equal(d?.prefill, "feat/ponytail", "the suggested answer is the agent's, not ours to drop");
	});

	it("reads a confirm written as { message }", () => {
		const d = ask({ method: "confirm", message: "Push to main?" });
		assert.equal(d?.prompt, "Push to main?", "a confirm with no question in it is worse than no confirm");
	});

	it("does not invent a prefill when there is none", () => {
		assert.equal(ask({ prompt: "Branch name?" })?.prefill, undefined);
	});
});
