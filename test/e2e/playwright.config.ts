/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The configuration the pidux suite actually needs — and until now it had none, which is a
 * configuration of its own: `npx playwright test test/e2e/pidux.spec.ts` ran on Playwright's
 * defaults, so the number of Electron workbenches, daemons and scripted agents alive at once
 * was decided by however many cores the runner happened to have. A suite whose concurrency is
 * set by the machine is one where "34/34 here" and "33/34 there" are both honest answers — and
 * that is exactly how a UI flow came to fail late in a full run and pass alone.
 *
 * Four workers, because that is what an 8-core box ran without complaint (six did too); zero
 * retries, because a test that has to be asked twice is a test that is not being read; and a
 * screenshot on failure, because the alternative is guessing from a log line.
 */
import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: '.',
	outputDir: '../../test-results/pidux-e2e',
	// One test per worker, serially. Each test is a whole IDE: an Electron workbench, an
	// extension host, a daemon and a scripted agent. The tests share nothing — every one
	// starts its daemon on a free port with its own profile directory — so nothing about
	// them *requires* serial; four at a time simply cannot boot on an eight-core box inside
	// the window's 60 s boot wait (measured: four `.part.sidebar` timeouts at once, no other
	// symptom). Parallel Electron is a bigger machine and a longer boot budget, not a flag.
	//
	// Pinning it is the point. With no config at all Playwright chose the worker count from
	// the runner's core count, so "34/34" on one box and "33/34" on another were both honest
	// readings of the same commit.
	fullyParallel: false,
	workers: 1,
	retries: 0,
	// Matches the file-level test.setTimeout(300_000) the suite sets around its Electron boots.
	timeout: 300_000,
	// json as well as line: the CI log is not readable from here without admin scope, so the
	// run has to leave the verdict somewhere that can be fetched — the artifact step in
	// .github/workflows/pidux.yml ships this file plus the failure screenshots.
	reporter: [
		['line'],
		['html', { open: 'never', outputFolder: '../../test-results/pidux-e2e-report' }],
		['json', { outputFile: '../../test-results/pidux-e2e/results.json' }],
	],
	use: {
		screenshot: 'only-on-failure',
		trace: 'off',
	},
});
