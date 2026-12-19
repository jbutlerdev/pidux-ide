/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Mission Control request builders + palette folding.
 * Run: node --experimental-strip-types --test \
 *   pidux-ide/src/vs/workbench/contrib/pidux/browser/missionControl/requests.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	buildAbortRequest,
	buildComponentActionRequest,
	buildComponentsRequest,
	schemeForBareAddress,
	buildCommandPalette,
	buildCommandRequest,
	buildCreateSessionRequest,
	buildDialogAnswer,
	buildDialogResponseRequest,
	buildFollowUpRequest,
	buildMessagesRequest,
	buildModeToggleRequest,
	buildPromptRequest,
	appendServerEntry,
	buildServerEntry,
	buildSteerRequest,
	MESSAGES_PAGE,
	messageRowsToEntries,
} from "../../../src/vs/workbench/contrib/pidux/browser/missionControl/requests.js";
import type { SlashCommand } from "../../../src/vs/workbench/contrib/pidux/browser/protocol.js";
import { parseServers } from "../../../src/vs/workbench/contrib/pidux/browser/piduxState.js";

describe("mode toggle (protocol-v2 §4)", () => {
	it("always sends both axes", () => {
		assert.deepEqual(buildModeToggleRequest("s1", "involved", "worktree"), {
			method: "PUT",
			path: "/api/sessions/s1/mode",
			body: { execution_mode: "involved", involved_strategy: "worktree" },
		});
		assert.deepEqual(buildModeToggleRequest("s1", "auto", "virtual").body, {
			execution_mode: "auto",
			involved_strategy: "virtual",
		});
	});

	it("refuses values the daemon would reject", () => {
		assert.throws(() => buildModeToggleRequest("s1", "Involved" as never, "virtual"), /execution_mode must be one of/);
		assert.throws(() => buildModeToggleRequest("s1", "involved", "branch" as never), /involved_strategy must be one of/);
		assert.throws(() => buildModeToggleRequest("  ", "auto", "virtual"), /session id is required/);
	});
});

describe("slash-command palette", () => {
	const commands: SlashCommand[] = [
		{ name: "compact", description: "Summarise the context" },
		{ name: "Model", description: "Switch model" },
		{ name: "compact", description: "shadowing discovered command" },
		{ name: "goal", information: "checklist" },
		{ name: "", description: "unusable" },
		{ name: "skill:review", description: "Run review" },
	];

	it("dedupes by name (first wins) and sorts case-insensitively", () => {
		const entries = buildCommandPalette({ commands });
		assert.deepEqual(entries.map(e => e.label), ["/compact", "/goal", "/Model", "/skill:review"]);
		assert.equal(entries[0].description, "Summarise the context");
		assert.deepEqual(entries.map(e => e.insertText), ["/compact ", "/goal ", "/Model ", "/skill:review "]);
	});

	it("accepts a bare array and falls back to `information`", () => {
		const entries = buildCommandPalette(commands);
		assert.equal(entries.find(e => e.label === "/goal")!.description, "checklist");
	});

	it("filters on name or description, case-insensitively", () => {
		assert.deepEqual(buildCommandPalette({ commands }, { query: "MOD" }).map(e => e.label), ["/Model"]);
		assert.deepEqual(buildCommandPalette({ commands }, { query: "checklist" }).map(e => e.label), ["/goal"]);
		assert.deepEqual(buildCommandPalette({ commands }, { query: "nothing" }), []);
	});

	it("scopes ids per session so two servers' palettes can coexist", () => {
		const a = buildCommandPalette({ commands }, { sessionId: "s1" })[0];
		const b = buildCommandPalette({ commands }, { sessionId: "s2" })[0];
		assert.notEqual(a.id, b.id);
		assert.match(a.id, /^pidux\.slash\.compact\.s1$/);
	});

	it("survives a junk response", () => {
		assert.deepEqual(buildCommandPalette({}), []);
		assert.deepEqual(buildCommandPalette({ commands: [null as unknown as SlashCommand, { name: " ok " }] }).map(e => e.label), ["/ok"]);
	});

	it("executes as a prompt", () => {
		const entry = buildCommandPalette({ commands })[0];
		assert.deepEqual(buildCommandRequest("s1", entry), {
			method: "POST",
			path: "/api/sessions/s1/prompt",
			body: { text: "/compact" },
		});
	});
});

describe("prompt / steer / abort", () => {
	it("plain prompt omits deliverAs so the daemon's dedupe guard applies", () => {
		assert.deepEqual(buildPromptRequest("s1", "  hello  "), {
			method: "POST",
			path: "/api/sessions/s1/prompt",
			body: { text: "hello" },
		});
	});

	it("steer and followUp set deliverAs", () => {
		assert.deepEqual(buildSteerRequest("s1", "not that file"), {
			method: "POST", path: "/api/sessions/s1/prompt", body: { text: "not that file", deliverAs: "steer" },
		});
		assert.deepEqual(buildFollowUpRequest("s1", "later"), {
			method: "POST", path: "/api/sessions/s1/prompt", body: { text: "later", deliverAs: "followUp" },
		});
		assert.throws(() => buildPromptRequest("s1", "x", { deliverAs: "queue" }), /deliverAs must be one of/);
	});

	it("keeps attachments out of the body when there are none", () => {
		const b = buildPromptRequest("s1", "x", { images: [], files: [] }).body as Record<string, unknown>;
		assert.deepEqual(Object.keys(b), ["text"]);
		const withFiles = buildPromptRequest("s1", "x", { files: [{ name: "a.txt" }] }).body as Record<string, unknown>;
		assert.deepEqual(withFiles.files, [{ name: "a.txt" }]);
	});

	it("requires text (the daemon allows empty only with attachments; the IDE does not send those here)", () => {
		assert.throws(() => buildPromptRequest("s1", "   "), /prompt text is required/);
	});

	it("abort has no body and encodes the id", () => {
		assert.deepEqual(buildAbortRequest("s/1"), { method: "POST", path: "/api/sessions/s%2F1/abort" });
		assert.throws(() => buildAbortRequest(""), /session id is required/);
	});
});

describe("ctx.ui dialog responses", () => {
	it("value answer", () => {
		assert.deepEqual(buildDialogResponseRequest("s1", "d1", { kind: "value", value: "option-b" }), {
			method: "POST", path: "/api/sessions/s1/ui", body: { id: "d1", value: "option-b" },
		});
	});

	it("confirm answer carries a boolean only", () => {
		assert.deepEqual(buildDialogResponseRequest("s1", "d1", { kind: "confirm", confirmed: false }), {
			method: "POST", path: "/api/sessions/s1/ui", body: { id: "d1", confirmed: false },
		});
	});

	it("cancel answer", () => {
		assert.deepEqual(buildDialogResponseRequest("s1", "d1", { kind: "cancel" }), {
			method: "POST", path: "/api/sessions/s1/ui", body: { id: "d1", cancelled: true },
		});
	});

	it("a dialog id is mandatory (the child's stdin reader requires it)", () => {
		assert.throws(() => buildDialogResponseRequest("s1", "", { kind: "cancel" }), /dialog id is required/);
		assert.throws(() => buildDialogResponseRequest("s1", "d1", { kind: "confirm" } as never), /boolean `confirmed`/);
	});

	it("derives the answer kind from the dialog's method", () => {
		assert.deepEqual(buildDialogAnswer("select", { value: "b" }), { kind: "value", value: "b" });
		assert.deepEqual(buildDialogAnswer("confirm", { confirmed: true }), { kind: "confirm", confirmed: true });
		assert.deepEqual(buildDialogAnswer("confirm", {}), { kind: "confirm", confirmed: false });
		assert.deepEqual(buildDialogAnswer("input", { cancelled: true, value: "x" }), { kind: "cancel" });
		// unknown methods keep the user's text rather than throwing it away
		assert.deepEqual(buildDialogAnswer("weird", { value: "x" }), { kind: "value", value: "x" });
	});
});

describe("buildCreateSessionRequest", () => {
	// The cwd is absolute ON THE DAEMON. A relative or empty one would start the
	// agent wherever the daemon process happens to be sitting, so the builder
	// refuses it rather than letting the daemon guess what the user meant.
	it("starts a session in a server-side folder", () => {
		assert.deepEqual(buildCreateSessionRequest("/srv/repo", "repo"), {
			method: "POST",
			path: "/api/sessions",
			body: { cwd: "/srv/repo", name: "repo" },
		});
	});

	it("omits the name when there is none to offer", () => {
		assert.deepEqual(buildCreateSessionRequest("/srv/repo").body, { cwd: "/srv/repo" });
		assert.deepEqual(buildCreateSessionRequest("/srv/repo", "   ").body, { cwd: "/srv/repo" });
	});

	for (const [cwd, why] of [
		["", "an empty cwd"],
		["   ", "a blank cwd"],
		["srv/repo", "a relative cwd, which the daemon would resolve against itself"],
		["/srv/../etc", "traversal out of the intended folder"],
		["~/repo", "a shell home the daemon was never asked to expand"],
	] as const) {
		it(`refuses ${why}`, () => {
			assert.throws(() => buildCreateSessionRequest(cwd), /absolute server-side cwd/);
		});
	}

	it("refuses a cwd that is not a string at all", () => {
		assert.throws(() => buildCreateSessionRequest(undefined as unknown as string), /absolute server-side cwd/);
	});
});

describe("buildMessagesRequest", () => {
	// The transcript lives on the daemon, not in the frames this window happened
	// to be open for, so the ask has to be its own builder.
	it("asks for the transcript with a bounded page", () => {
		assert.deepEqual(buildMessagesRequest("s 1"), {
			method: "GET",
			path: "/api/sessions/s%201/messages",
			query: { limit: MESSAGES_PAGE },
		});
	});

	it("refuses a page that would freeze the panel", () => {
		for (const limit of [0, -1, 1.5, 201, NaN, "50" as unknown as number]) {
			assert.throws(() => buildMessagesRequest("s1", limit), /limit/, `limit ${String(limit)} should be refused`);
		}
	});

	it("refuses a session id that would build a stray path", () => {
		assert.throws(() => buildMessagesRequest(""), /required/);
		assert.throws(() => buildMessagesRequest("   "), /required/);
	});
});

describe("messageRowsToEntries", () => {
	// The daemon hands back pi's raw jsonl line in `entry` and the live hub frame
	// carries that same object, so passing it through unchanged is what lets the
	// reducer's seen-message set dedupe hydrate against live delivery.
	it("passes the raw entry through so live delivery dedupes", () => {
		const raw = { id: "e1", timestamp: "t", message: { role: "assistant", content: "hi" } };
		const out = messageRowsToEntries([{ entry: raw, entry_id: "e1" }]);
		assert.equal(out.length, 1);
		assert.equal(out[0].id, "e1");
		assert.equal(out[0].message?.role, "assistant");
	});

	it("reads an entry stored as jsonl text", () => {
		const line = JSON.stringify({ id: "e2", timestamp: "t", message: { role: "user", content: "x" } });
		assert.equal(messageRowsToEntries([{ entry: line }])[0]?.id, "e2");
	});

	it("falls back to entry_id/role/text when there is no entry", () => {
		const row = messageRowsToEntries([{ entry_id: "e3", role: "tool", text: "ran", ts: "t3" }])[0];
		assert.equal(row?.id, "e3");
		assert.equal(row?.message?.role, "tool");
		assert.equal(row?.timestamp, "t3");
	});

	it("drops a row with no id rather than inventing one", () => {
		// An invented id means the same message arriving on the socket prints twice.
		assert.deepEqual(messageRowsToEntries([{ role: "user", text: "orphan" }]), []);
		assert.deepEqual(messageRowsToEntries([{ entry: "{not json", entry_id: "" }]), []);
	});

	it("survives the body shapes the daemon has used", () => {
		for (const body of [null, undefined, {}, "nope", { messages: null }]) {
			assert.doesNotThrow(() => messageRowsToEntries(body));
		}
		assert.equal(messageRowsToEntries({ messages: [{ entry_id: "m", text: "y" }] })[0]?.id, "m");
		assert.equal(messageRowsToEntries({ rows: [{ entry_id: "r", text: "y" }] })[0]?.id, "r");
	});
});

// ─── Adding a daemon (the settings file is the first wall) ───────────────────

it('a typed address becomes an entry parseServers accepts', () => {
	const draft = buildServerEntry([], 'https://daemon.internal:8891', '  secret-token  ');
	assert.equal(draft.ok, true);
	if (!draft.ok) { return; }
	assert.equal(draft.server.baseUrl, 'https://daemon.internal:8891');
	assert.equal(draft.server.token, 'secret-token', 'the token is trimmed but not otherwise touched');
	assert.equal(draft.server.id, 'daemon-internal-8891');
	assert.equal(draft.server.name, 'daemon.internal', 'the host is the label a person recognises');
	// The whole point: what we just built is what the service reads back.
	assert.deepEqual(parseServers([draft.server]).map(s => s.id), ['daemon-internal-8891']);
});

it('every refusal names what to do about it', () => {
	const cases: Array<{ url: string; token: string; because: string }> = [
		{ url: '', token: 't', because: 'no address' },
		{ url: 'https://host:8891', token: '   ', because: 'no token' },
		{ url: 'ftp://host:8891', token: 't', because: 'a protocol the daemon does not speak' },
		{ url: 'https://user:pw@host:8891', token: 't', because: 'credentials in the url' },
		{ url: 'https://host:8891/?token=abc', token: 't', because: 'a query — a pasted share link' },
		{ url: 'https://host:8891/#frag', token: 't', because: 'a fragment' },
		{ url: 'not a url at all', token: 't', because: 'nonsense' },
	];
	for (const c of cases) {
		const got = buildServerEntry([], c.url, c.token);
		assert.equal(got.ok, false, `expected a refusal for ${c.because}`);
		if (!got.ok) {
			assert.ok(got.why.length > 10, `${c.because}: a refusal has to be readable`);
		}
	}
});

it('the same daemon twice is refused, and a name collision is resolved', () => {
	const first = buildServerEntry([], 'https://host:8891', 't');
	assert.equal(first.ok, true);
	if (!first.ok) { return; }
	const existing = [first.server];

	const dupe = buildServerEntry(existing, 'https://host:8891/', 't2');
	assert.equal(dupe.ok, false, 'a trailing slash does not hide a duplicate');
	if (!dupe.ok) {
		assert.ok(dupe.why.includes('already configured'), `said: ${dupe.why}`);
	}

	// Same host, different port: a different daemon, and an id that cannot collide.
	const second = buildServerEntry(existing, 'https://host:8892', 't2');
	assert.equal(second.ok, true);
	if (second.ok) {
		assert.equal(second.server.id, 'host-8892');
	}

	// An id that is taken gets a suffix rather than being silently dropped by
	// parseServers, which ignores a second entry with the same id.
	const clash = buildServerEntry([{ id: 'lan', baseUrl: 'https://elsewhere', token: 'x' }, ...existing], 'https://lan', 't3');
	assert.equal(clash.ok, true);
	if (clash.ok) {
		assert.equal(clash.server.id, 'lan-2');
	}
});

it('adding a daemon appends to what is there instead of rebuilding it', () => {
	const draft = buildServerEntry([], 'https://two:8790', 't2');
	assert.equal(draft.ok, true);
	if (!draft.ok) { return; }

	// The parsed list has no room for a Cloudflare Access service identity, and
	// the extension host reads those two fields straight out of the configuration
	// and sends them as headers. Rebuilding from parseServers' output therefore
	// stops the first daemon authenticating — the helper must not do that.
	const raw = [
		{ id: 'one', baseUrl: 'https://one:8790', token: 't1', cfAccessClientId: 'a@b', cfAccessClientSecret: 'shh' },
		{ id: 'broken', baseUrl: 'not-a-url' }, // the user's typo: their intent, not ours to erase
		'gibberish',
	];
	const next = appendServerEntry(raw, draft.server);
	assert.equal(next.length, 4, 'append, never rewrite');
	assert.deepEqual(next[0], raw[0], 'an existing entry keeps every field it had');
	assert.deepEqual(next[1], raw[1], 'an entry the service rejected stays in the file');
	assert.equal((next[3] as Record<string, unknown>).baseUrl, 'https://two:8790');

	// The shape we append is the shape the service must accept, or the command
	// reports success over a row that will never connect.
	assert.deepEqual(parseServers(next.slice(1)).map(s => s.id), ['two-8790']);
});

it('a missing or corrupt pidux.servers still yields a usable list', () => {
	const draft = buildServerEntry([], 'https://only:8790', 't');
	if (!draft.ok) { assert.fail('draft should be fine'); }
	for (const raw of [undefined, null, 'nonsense', {}, 42]) {
		const next = appendServerEntry(raw, draft.server);
		assert.ok(Array.isArray(next) && next.length === 1, `raw ${JSON.stringify(raw)} must become a one-entry list`);
		assert.equal(parseServers(next).length, 1);
	}
});

// The palette takes a bare `host:port` and has to pick a scheme. The daemon's
// default is plain HTTP, so the tester on the machine that runs piduxd types
// 127.0.0.1:8791 — and a fixed https there produces a pane that says "could not
// list sessions" while the real fault is a handshake nobody asked for.
describe('schemeForBareAddress', () => {
	it('sends loopback and private ranges to http, and everything else to https', () => {
		const cases: Array<[string, 'http' | 'https']> = [
			['127.0.0.1:8790', 'http'],
			['localhost:8790', 'http'],
			['[::1]:8790', 'http'],
			['10.10.199.177:8891', 'http'],
			['192.168.1.5:8790', 'http'],
			['172.16.0.9:8790', 'http'],
			['build.local:8891', 'http'],
			['daemon.internal:8891', 'https'],
			['pidux.example.com', 'https'],
			['daemon.example.com:8790', 'https'],
		];
		for (const [address, want] of cases) {
			assert.equal(schemeForBareAddress(address), want, `bare ${address}`);
		}
	});

	it('leaves an address the human typed alone', () => {
		// The scheme the person wrote is the scheme they meant, even when it
		// contradicts what the host would have been guessed into.
		const draft = buildServerEntry([], 'https://127.0.0.1:8891', 't');
		assert.ok(draft.ok);
		assert.equal(draft.server.baseUrl, 'https://127.0.0.1:8891');
	});

	it('guesses http for loopback through buildServerEntry, not just the helper', () => {
		const draft = buildServerEntry([], '127.0.0.1:8891', 't');
		assert.ok(draft.ok);
		assert.equal(draft.server.baseUrl, 'http://127.0.0.1:8891');
	});
});

// Declarative components: the pane shows a card the agent published, and a
// button-row on that card has to reach the agent. The bridge previously refused
// both routes, and the click fell back to the DIALOG answer route with a
// component id in it — which the daemon never matched to anything, so the button
// looked pressed and nothing happened anywhere.
describe('component requests', () => {
	it("asks the daemon for one session's components", () => {
		const req = buildComponentsRequest('s 1');
		assert.equal(req.method, 'GET');
		assert.equal(req.path, '/api/sessions/s%201/components');
	});

	it("sends a button press as the daemon's component_action route wants it", () => {
		const req = buildComponentActionRequest('s1', 'deploy-card', 'approve', 'yes');
		assert.equal(req.method, 'POST');
		assert.equal(req.path, '/api/sessions/s1/component_action');
		assert.deepEqual(req.body, { id: 'deploy-card', action: 'approve', value: 'yes' });
	});

	it('omits a value the button never had, rather than inventing one', () => {
		const req = buildComponentActionRequest('s1', 'card', 'dismiss');
		assert.deepEqual(req.body, { id: 'card', action: 'dismiss' });
	});

	it('refuses to name no component, and no action', () => {
		assert.throws(() => buildComponentActionRequest('s1', '', 'approve'), /component/);
		assert.throws(() => buildComponentActionRequest('s1', 'card', '  '), /action/);
		assert.throws(() => buildComponentsRequest('  '), /session/);
	});
});
