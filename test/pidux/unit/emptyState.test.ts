/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Why an empty panel says what it says.
 * Run: node --experimental-strip-types --import ./test/pidux/registerTsHooks.mjs \
 *   --test test/pidux/unit/emptyState.test.ts
 *
 * The regression this pins: a connected socket with zero sessions printed
 * "Connecting to <server>…", because the pane's empty state never consulted
 * the link state that was already in the store. A user staring at that message
 * debugs a connection that is fine.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { emptyCauseFor, type EmptyInput } from "../../../src/vs/workbench/contrib/pidux/browser/missionControl/emptyState.js";
import type { ServerLink } from "../../../src/vs/workbench/contrib/pidux/browser/missionControl/reducer.js";

const NONE: EmptyInput = { serverIds: [], problems: [], links: {}, count: 0 };

describe("emptyCauseFor", () => {
	it("says nothing when the pane has rows to draw", () => {
		assert.equal(emptyCauseFor({ ...NONE, count: 3 }), "rows");
	});

	it("names a missing setting as the user's own fix", () => {
		assert.equal(emptyCauseFor(NONE), "noServers");
	});

	it("prefers a named failure over any link guess", () => {
		assert.equal(
			emptyCauseFor({ serverIds: ["a"], problems: ["401 from a"], links: { a: "connected" }, count: 0 }),
			"problems",
		);
	});

	for (const [name, serverIds, links, want] of [
		// the regression: idle, not pending
		["a live socket with nothing to show", ["a"], { a: "connected" }, "connectedIdle"],
		// a live socket outranks a dead one, because something can still be shown
		["one dead server among a live one", ["a", "b"], { a: "connected", b: "down" }, "connectedIdle"],
		["a dead server among a retrying one", ["a", "b"], { a: "reconnecting", b: "down" }, "down"],
		["everything still trying", ["a", "b"], { a: "reconnecting", b: "reconnecting" }, "reconnecting"],
		// configured, but nobody has ever reported on it
		["a server nobody has heard from", ["a"], {}, "connecting"],
	] as const) {
		it(`says the truth when ${name}`, () => {
			assert.equal(
				emptyCauseFor({ serverIds, problems: [], links: links as Record<string, ServerLink>, count: 0 }),
				want,
			);
		});
	}

	it("only believes the link of a configured server", () => {
		// `b` is connected but is not in pidux.servers, so this window has no
		// live connection to show anything with.
		assert.equal(emptyCauseFor({ serverIds: ["a"], problems: [], links: { b: "connected" }, count: 0 }), "connecting");
	});
});
