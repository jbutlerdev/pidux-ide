/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Pure comparison behind the harness's identity guard. The published identity for
// a real-agent run comes from build-info.json, and the run then *stamps* that very
// commit into the installed resources/app/product.json before proving the update
// notice can tell two builds apart. So if build-info.json describes a build nobody
// is running — it did, a dead Dec-26 tree, while the installed app was another
// commit — the proof compares a real artifact against metadata for a fiction and
// passes anyway. This module answers "do these two identities mean the same build"
// and words the refusal; real-agent.mjs decides whether to throw or only shout.
//
// Kept pure and .mjs so test/pidux/unit/buildIdentity.test.ts can run it on node
// alone and assert it never drifts from the workbench's own sameCommit().
// Falsified by that test; to falsify the harness wiring itself, point
// PIDUX_BUILD_INFO at a file whose commit differs from the installed app's
// product.json and the run must die before launching Electron.

/** Same rule as `sameCommit()` in src/vs/workbench/contrib/pidux/browser/missionControl/updateNotice.ts —
 *  trim, lowercase, prefix-match, and never below 7 hex chars, where any two builds would match.
 *  The parity is asserted in test/pidux/unit/buildIdentity.test.ts; do not fork this logic. */
export function commitsAgree(a, b) {
	const x = String(a ?? '').trim().toLowerCase();
	const y = String(b ?? '').trim().toLowerCase();
	if (!x || !y) {
		return false;
	}
	const n = Math.min(x.length, y.length);
	if (n < 7) {
		return false;
	}
	return x.slice(0, n) === y.slice(0, n);
}

const short = (c) => (c ? String(c).trim().slice(0, 9) : String(c));

/**
 * Why the published metadata and the installed artifact are not the same build, in
 * words that name both values and both files — or `null` when they are.
 *
 * @param {{ publishedCommit?: string, installedCommit?: string,
 *           publishedFile: string, productFile: string }} ids
 */
export function identityMismatchMessage({ publishedCommit, installedCommit, publishedFile, productFile }) {
	if (commitsAgree(publishedCommit, installedCommit)) {
		return null;
	}
	const installed = String(installedCommit ?? '').trim()
		? `commit ${short(installedCommit)}`
		: 'NO COMMIT AT ALL — packaged without scripts/pidux-build-info.mjs, so it cannot prove anything about a published build';
	const published = String(publishedCommit ?? '').trim()
		? `commit ${short(publishedCommit)}`
		: 'NO COMMIT AT ALL';
	return [
		'the published build-info and the installed app are not the same build, so this run would',
		'bless an artifact against metadata for a build nobody is running (the stamp below writes',
		'the first into the second, and the update-notice check would pass anyway):',
		`  published build-info: ${published}   (from ${publishedFile})`,
		`  installed app:        ${installed}   (from ${productFile})`,
		'Re-download or re-package so the two match, then run again.',
		'If you are certain this is intended, set PIDUX_ALLOW_COMMIT_MISMATCH=1 — the run will',
		'continue, but what it proves afterwards is about two different builds, not the published one.',
	].join('\n');
}
