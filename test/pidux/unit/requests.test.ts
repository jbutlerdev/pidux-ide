/**
 * Mission Control request builders + palette folding.
 * Run: node --experimental-strip-types --test \
 *   pidux-ide/src/vs/workbench/contrib/pidux/browser/missionControl/requests.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	buildAbortRequest,
	buildCommandPalette,
	buildCommandRequest,
	buildCreateSessionRequest,
	buildDialogAnswer,
	buildDialogResponseRequest,
	buildFollowUpRequest,
	buildModeToggleRequest,
	buildPromptRequest,
	buildSteerRequest,
} from "../../../src/vs/workbench/contrib/pidux/browser/missionControl/requests.js";
import type { SlashCommand } from "../../../src/vs/workbench/contrib/pidux/browser/protocol.js";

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
