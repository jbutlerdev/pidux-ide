/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * How long to wait between hydration rounds once the fast ladder has run out.
 */
export const SLOW_HYDRATE_INTERVAL_MS = 30_000;

/** How long the fast, backing-off ladder runs before settling into the slow interval. */
export const FAST_HYDRATE_HORIZON_MS = 90_000;

/**
 * When the next hydration round should run, in milliseconds from now.
 *
 * The thing being waited for is another process: the extension host has to load the hub
 * extension, read the same setting and open its hub socket, and on a loaded machine — a CI
 * runner, or a laptop with a cold Electron — that takes longer than anyone expects. The first
 * rounds are quick so a normal start-up recovers in seconds; then the interval settles at 5 s,
 * because a retry is two GETs against a daemon on localhost and being sure is worth more than
 * being frugal.
 *
 * Past the horizon it keeps asking, slowly. It used to give up at ninety seconds, and giving
 * up is the defect: the pane then says "could not list sessions" about a daemon that is fine,
 * and an idle hosted session sends no frames, so nothing else ever repaints it. The person is
 * left reloading the window to see work that was there all along — the one state this product
 * must never sit in. Whether the caller is still around to care is the caller's business
 * (`alive` in the service), not something this arithmetic gets to decide.
 */
export function nextHydrateDelay(attempt: number, elapsedMs: number): number {
	if (elapsedMs >= FAST_HYDRATE_HORIZON_MS) {
		return SLOW_HYDRATE_INTERVAL_MS;
	}
	// 1 s, 2 s, 4 s, then a 5 s ceiling: the first two doublings cover the ordinary
	// "the extension host is still booting" case without a timer storm.
	return Math.min(1_000 * Math.pow(2, Math.max(0, attempt)), 5_000);
}
