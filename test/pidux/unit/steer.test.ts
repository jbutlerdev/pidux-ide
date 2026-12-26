/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Comment-to-Steer + apply/reject/steer payloads.
 * Run: node --experimental-strip-types --test \
 *   pidux-ide/src/vs/workbench/contrib/pidux/browser/diffWorkbench/steer.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	buildApplyRequest,
	buildLineCommentSteer,
	buildRejectRequest,
	buildSteerPrompt,
	buildSteerRequest,
} from "../../../src/vs/workbench/contrib/pidux/browser/diffWorkbench/steer.js";
import type { Hunk, ProposedChange } from "../../../src/vs/workbench/contrib/pidux/browser/protocol.js";

const HUNKS: Hunk[] = [
	{ id: 0, old_start: 2, old_lines: 1, new_start: 2, new_lines: 1, lines: ["-two", "+TWO"] },
	{ id: 1, old_start: 5, old_lines: 1, new_start: 5, new_lines: 1, lines: ["-five", "+FIVE"] },
	{ id: 2, old_start: 8, old_lines: 0, new_start: 9, new_lines: 1, lines: ["+extra"] },
];

const CHANGE: ProposedChange = {
	id: "chg 1",
	session_id: "s1",
	path: "src/a.ts",
	op: "edit",
	base_sha256: "abc",
	content: null,
	hunks: HUNKS,
	status: "pending",
	created_at: "2026-01-01T00:00:00.000Z",
};

describe("buildSteerPrompt", () => {
	it("reproduces §4's template for one hunk", () => {
		assert.equal(
			buildSteerPrompt({ path: "src/a.ts", hunkIds: [3], comment: "use const, not let" }),
			"Change to `src/a.ts` hunk #3 rejected: use const, not let. Please redo it."
		);
	});

	it("lists several hunks and anchors a line range", () => {
		assert.equal(
			buildSteerPrompt({ path: "a.ts", hunkIds: [2, 0], comment: "wrong name", lineRange: { startLine: 14, endLine: 9 } }),
			"Change to `a.ts` hunk #0, hunk #2 (lines 9-14) rejected: wrong name. Please redo it."
		);
	});

	it("refuses an empty comment, path or selection", () => {
		assert.throws(() => buildSteerPrompt({ path: "a.ts", hunkIds: [0], comment: "  " }), /comment is required/);
		assert.throws(() => buildSteerPrompt({ path: "", hunkIds: [0], comment: "x" }), /path is required/);
		assert.throws(() => buildSteerPrompt({ path: "a.ts", hunkIds: [], comment: "x" }), /at least one hunk id/);
	});
});

describe("change request builders", () => {
	it("apply with a subset sends the hunk ids", () => {
		assert.deepEqual(buildApplyRequest("s1", "c1", [2, 0]), {
			method: "POST",
			path: "/api/sessions/s1/changes/apply",
			body: { id: "c1", hunks: [0, 2] },
		});
	});

	it("apply without a subset omits the field (daemon writes content)", () => {
		assert.deepEqual(buildApplyRequest("s1", "c1"), {
			method: "POST",
			path: "/api/sessions/s1/changes/apply",
			body: { id: "c1" },
		});
	});

	it("an empty selection is refused instead of meaning 'everything'", () => {
		assert.throws(() => buildApplyRequest("s1", "c1", []), /use reject/);
	});

	it("reject", () => {
		assert.deepEqual(buildRejectRequest("s1", "c1"), {
			method: "POST",
			path: "/api/sessions/s1/changes/reject",
			body: { id: "c1" },
		});
	});

	it("steer carries raw comment + hunk ids (the daemon composes the prompt)", () => {
		assert.deepEqual(buildSteerRequest("s1", "c1", [1], "typo"), {
			method: "POST",
			path: "/api/sessions/s1/changes/steer",
			body: { id: "c1", hunks: [1], comment: "typo" },
		});
		assert.throws(() => buildSteerRequest("s1", "c1", [1], ""), /comment is required/);
	});

	it("ids are percent-encoded into the path", () => {
		assert.equal(buildRejectRequest("s/1", "chg 1").path, "/api/sessions/s%2F1/changes/reject");
		assert.throws(() => buildRejectRequest("s1", "  "), /change id is required/);
	});

	it("rejects a non-integer hunk id", () => {
		assert.throws(() => buildSteerRequest("s1", "c1", [1.5], "x"), /non-negative integer/);
	});
});

describe("buildLineCommentSteer", () => {
	it("steers exactly the hunks the comment's range covers", () => {
		const r = buildLineCommentSteer("s1", CHANGE, { startLine: 5, endLine: 5 }, "not this");
		assert.deepEqual(r.hunkIds, [1]);
		assert.deepEqual(r.request.body, { id: "chg 1", hunks: [1], comment: "not this" });
		assert.match(r.prompt, /hunk #1 \(lines 5-5\)/);
	});

	it("a range spanning two hunks steers both", () => {
		const r = buildLineCommentSteer("s1", CHANGE, { startLine: 1, endLine: 9 }, "redo");
		assert.deepEqual(r.hunkIds, [0, 1, 2]);
	});

	it("a comment outside every hunk throws instead of steering the file", () => {
		assert.throws(
			() => buildLineCommentSteer("s1", CHANGE, { startLine: 40, endLine: 41 }, "hmm"),
			/do not overlap any hunk/
		);
	});
});
