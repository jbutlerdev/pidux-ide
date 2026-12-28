/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// The guard that refuses to bless an artifact against metadata for a build nobody
// is running. real-agent.mjs takes the *published* identity from build-info.json
// and stamps it into the installed product.json before proving the update notice
// can tell two builds apart — so if the two already disagree, the proof compares a
// real artifact against a fiction and passes anyway. (Observed: build-info.json
// said a dead Dec-26 tree while the installed app was another commit entirely.)
// Run:
//   node --experimental-strip-types --import ./test/pidux/registerTsHooks.mjs \
//     --test test/pidux/unit/buildIdentity.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { commitsAgree, identityMismatchMessage } from '../buildIdentity.mjs';
// The workbench's own rule for "is this the same build". The harness must not
// invent its own notion of commit equality, or the guard and the notice can
// disagree about the same pair — so this file asserts they cannot.
import { sameCommit } from '../../../src/vs/workbench/contrib/pidux/browser/missionControl/updateNotice.js';

const LAPTOP = '0fd6b6d7912345678901234567890123456789ab'; // build-info.json, the dead Dec-26 tree
const INSTALLED = '97e8d6b8512345678901234567890123456789cd'; // product.json, what was actually running

test('a full commit agrees with its own abbreviation, case and padding aside', () => {
	assert.equal(commitsAgree(LAPTOP, INSTALLED.slice(0, 0) + LAPTOP), true);
	assert.equal(commitsAgree(LAPTOP, LAPTOP.slice(0, 9)), true, 'a short sha from a log line is the same build');
	assert.equal(commitsAgree(` ${LAPTOP.toUpperCase()} \n`, LAPTOP), true);
});

test('two different commits never agree, and neither does anything too short to mean a build', () => {
	assert.equal(commitsAgree(LAPTOP, INSTALLED), false);
	assert.equal(commitsAgree(LAPTOP.slice(0, 9), INSTALLED.slice(0, 9)), false);
	// Under 7 hex chars any two builds prefix-match — the false positive that
	// would bless the wrong artifact, which is the whole bug class here.
	assert.equal(commitsAgree('0fd6b6', '0fd6b7'), false);
	assert.equal(commitsAgree('', LAPTOP), false, 'an unstamped product.json is not a match for anything');
	assert.equal(commitsAgree(undefined, LAPTOP), false);
});

test('the guard and the update notice share one notion of commit equality', () => {
	const cases: Array<[unknown, unknown]> = [
		[LAPTOP, LAPTOP], [LAPTOP, LAPTOP.slice(0, 7)], [LAPTOP, INSTALLED],
		[LAPTOP.toUpperCase(), LAPTOP + ' '], ['', LAPTOP], [undefined, LAPTOP],
		['0fd6b6', '97e8d6'], [LAPTOP, undefined],
	];
	for (const [a, b] of cases) {
		assert.equal(
			commitsAgree(a, b),
			sameCommit(String(a ?? ''), String(b ?? '')),
			`harness and workbench disagree about ${a} vs ${b}`,
		);
	}
});

const files = {
	publishedFile: '/home/you/pidux-beta/build-info.json',
	productFile: '/home/you/pidux-beta/app-flat/resources/app/product.json',
};

test('identities agree: no message, the run proceeds', () => {
	assert.equal(identityMismatchMessage({ publishedCommit: LAPTOP, installedCommit: LAPTOP.slice(0, 9), ...files }), null);
});

test('identities disagree: the message names both commits and both files', () => {
	const msg = identityMismatchMessage({ publishedCommit: LAPTOP, installedCommit: INSTALLED, ...files });
	assert.ok(msg, 'the laptop case must not be silently blessed');
	assert.match(msg!, /0fd6b6d79/, 'the build-info commit, as a person sees it in a log');
	assert.match(msg!, /97e8d6b85/, 'the installed commit');
	assert.match(msg!, /build-info\.json/, 'which file the published one came from');
	assert.match(msg!, /product\.json/, 'which file the installed one came from');
	assert.match(msg!, /PIDUX_ALLOW_COMMIT_MISMATCH/, 'the opt-out exists and is named');
});

test('an unstamped install is a mismatch, and the message says it is missing rather than empty', () => {
	for (const missing of [undefined, '', '   ']) {
		const msg = identityMismatchMessage({ publishedCommit: LAPTOP, installedCommit: missing, ...files });
		assert.ok(msg, `installed commit ${JSON.stringify(missing)} is not an identity`);
		assert.match(msg!, /no commit/i, 'says the artifact was packaged without the stamp, not just "different"');
	}
});

test('missing published metadata is a mismatch too', () => {
	const msg = identityMismatchMessage({ publishedCommit: undefined, installedCommit: INSTALLED, ...files });
	assert.ok(msg);
	assert.match(msg!, /build-info\.json/);
});
