/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'node:assert';
import { test } from 'node:test';
import { nextHydrateDelay, SLOW_HYDRATE_INTERVAL_MS } from '../../../src/vs/workbench/contrib/pidux/browser/hydrateLadder.js';

// The ladder is the difference between "the rail is empty for a moment" and "the rail is
// empty until the person reloads the window". It failed twice in production — once at 20 s
// on a loaded CI runner, once when it ran out and nothing ever tried again — so its
// arithmetic is pinned rather than eyeballed.
test('the first tries come back fast, because the thing being waited for is a process starting', () => {
	const rows: Array<{ attempt: number; want: number }> = [
		{ attempt: 0, want: 1_000 },
		{ attempt: 1, want: 2_000 },
		{ attempt: 2, want: 4_000 },
		{ attempt: 3, want: 5_000 }, // the cap, not 8 s: a retry is two GETs against a local daemon
		{ attempt: 12, want: 5_000 },
	];
	for (const row of rows) {
		assert.strictEqual(nextHydrateDelay(row.attempt, 10_000), row.want, `attempt ${row.attempt} inside the horizon`);
	}
});

test('past the horizon it keeps asking, slowly, because the alternative is a pane that never recovers', () => {
	// This is the row that would have caught the release-blocking failure: the old ladder
	// returned at 90 s and left the rail empty about a daemon that was fine. An idle session
	// sends no frames, so nothing else ever repainted it.
	assert.strictEqual(nextHydrateDelay(9, 91_000), SLOW_HYDRATE_INTERVAL_MS);
	assert.strictEqual(nextHydrateDelay(40, 30 * 60_000), SLOW_HYDRATE_INTERVAL_MS);
	assert.ok(SLOW_HYDRATE_INTERVAL_MS >= 15_000, 'a slow retry must not look like polling to the daemon');
});

test('it never tells the caller to stop, because stopping is the defect', () => {
	for (const elapsed of [0, 89_999, 90_001, 3_600_000]) {
		assert.ok(nextHydrateDelay(3, elapsed) > 0, `elapsed ${elapsed} must still schedule a try`);
	}
});
