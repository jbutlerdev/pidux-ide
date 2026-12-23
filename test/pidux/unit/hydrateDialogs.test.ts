/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Hydrating the questions an agent is blocked on.
 * Run: node --experimental-strip-types --test test/pidux/unit/hydrateDialogs.test.ts
 *
 * The hub has no backlog, so these rows are the only reason a window opened after an
 * agent asked — or one that reconnected across the ask, which the hub does deliberately
 * to a slow client — can show what the session is waiting for. Missing them does not
 * lose a pixel, it loses the answer the agent is waiting on.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { foldDialogs, type DialogRow, type HeldSession } from "../../../src/vs/workbench/contrib/pidux/browser/missionControl/hydrateDialogs.js";

interface Call {
	session_id: string;
	data: Record<string, unknown>;
}

function fold(rows: readonly DialogRow[] | undefined, held: Record<string, HeldSession | undefined>): Call[] {
	const calls: Call[] = [];
	foldDialogs(rows, held, "box/", (event) => calls.push({ session_id: event.session_id, data: event.data }));
	return calls;
}

const question: DialogRow = { session_id: "s1", id: "dlg-colour", method: "select", title: "Which colour?" };

describe("foldDialogs", () => {
	it("paints a pending question through the live frame's own case", () => {
		const calls = fold([question], {});
		assert.equal(calls.length, 1);
		assert.equal(calls[0].session_id, "s1");
		// title and method ride along: the pane draws the control from the record the
		// child wrote, not from a paraphrase of it.
		assert.equal(calls[0].data.method, "select");
		assert.equal(calls[0].data.title, "Which colour?");
	});

	it("closes a question the daemon no longer holds", () => {
		// An empty array is an answer: the daemon was asked and holds nothing.
		const calls = fold([], { "box/s1": { mode: "hosted", dialog: { id: "dlg-colour" } } });
		assert.equal(calls.length, 1);
		assert.equal(calls[0].data.method, "ui_resolved");
		assert.equal(calls[0].session_id, "s1");
	});

	it("says nothing at all when the hydrate never got an answer", () => {
		// The distinction that matters: "the daemon says nothing is waiting" ([]) and "the
		// daemon did not answer" (undefined) cannot look the same, or a network blip silently
		// clears every question on screen and the agent is left blocked with no pane offering
		// the answer.
		const calls = fold(undefined, { "box/s1": { mode: "hosted", dialog: { id: "dlg-colour" } } });
		assert.equal(calls.length, 0);
	});

	it("leaves an attached session's question alone — its TUI answers those", () => {
		const calls = fold([], { "box/s1": { mode: "attached", dialog: { id: "dlg-colour" } } });
		assert.equal(calls.length, 0);
	});

	it("does not close a question that is still pending", () => {
		const calls = fold([question], { "box/s1": { mode: "hosted", dialog: { id: "dlg-colour" } } });
		assert.deepEqual(calls.map((c) => c.data.method), ["select"]);
	});

	it("ignores another server's sessions", () => {
		const calls = fold([], { "other/s1": { mode: "hosted", dialog: { id: "dlg-colour" } } });
		assert.equal(calls.length, 0);
	});

	it("skips a record the pane could not act on", () => {
		const cases: Array<readonly DialogRow[]> = [
			[{ session_id: "s1", method: "select" }], // no id: the answer has nothing to echo back
			[{ session_id: "s1", id: "dlg-x" }],      // no method: no control to draw
			[{ id: "dlg-x", method: "select" }],      // no session: nowhere to put it
		];
		for (const rows of cases) {
			assert.equal(fold(rows, {}).length, 0, `expected ${JSON.stringify(rows[0])} to be skipped`);
		}
	});
});
