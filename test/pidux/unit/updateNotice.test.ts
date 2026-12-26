/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Whether to tell a beta tester their 800 MB download is stale. The rule worth
// defending is the direction: every path that cannot *prove* a newer build says
// none or unknown, because an app that cries wolf teaches people to dismiss the
// notice that would have saved them. Run:
//   node --experimental-strip-types --import ./test/pidux/registerTsHooks.mjs \
//     --test $(find test/pidux/unit -name '*.test.ts' | sort)
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { platformTag, sameCommit, updateDecision, versionIsNewer, type IDEBuildInfo } from '../../../src/vs/workbench/contrib/pidux/browser/missionControl/updateNotice.js';

const FULL = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const OTHER = '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432';

test('the same commit from two sources is one build', () => {
	for (const [a, b] of [[FULL, FULL], [FULL, FULL.slice(0, 7)], [FULL.toUpperCase(), FULL], [` ${FULL} `, FULL]] as const) {
		assert.equal(sameCommit(a, b), true, `${a} vs ${b}`);
	}
	// Under seven characters a prefix match would call any two builds identical,
	// which is the exact false negative that hides a real update.
	assert.equal(sameCommit('a1b2c3d', 'a1b2c3e'), false);
	assert.equal(sameCommit('a1b2c3', 'a1b2c3d'), false, 'too short to mean anything');
	assert.equal(sameCommit('', FULL), false, 'empty is not a match for anything');
});

test('versions compare numerically, and junk is never "newer"', () => {
	assert.equal(versionIsNewer('1.153.0', '1.152.9'), true);
	assert.equal(versionIsNewer('1.152.10', '1.152.9'), true, 'a string compare would get this backwards');
	assert.equal(versionIsNewer('1.152.0', '1.152.0'), false);
	assert.equal(versionIsNewer('1.151.9', '1.152.0'), false);
	assert.equal(versionIsNewer('nonsense', '1.152.0'), false);
	assert.equal(versionIsNewer('v1.153.0', '1.152.0'), true, 'GitHub tags carry the v, product.json does not');
});

const published = (over: Partial<IDEBuildInfo> = {}): IDEBuildInfo => ({
	commit: OTHER, version: '1.153.0', platform: 'linux-x64', publishedAt: '2026-12-22T08:00:00Z',
	url: 'https://github.com/o/r/releases/download/main/pidux-ide-1.153.0-linux-x64.tar.gz',
	releaseUrl: 'https://github.com/o/r/releases/tag/main', ...over,
});

test('a different published commit is an update, and the label is something a human reads', () => {
	const v = updateDecision({ version: '1.152.0', commit: FULL }, published());
	assert.equal(v.kind, 'available');
	assert.equal(v.url, 'https://github.com/o/r/releases/download/main/pidux-ide-1.153.0-linux-x64.tar.gz');
	assert.match(v.label, /1\.153\.0/);
	assert.match(v.label, /9f8e7d6/, 'the short sha, so they can tell two builds of the same version apart');
	assert.match(v.label, /2026-12-22/, 'how new it is, rather than a bare "new version available"');
});

test('this window already is the published build', () => {
	assert.equal(updateDecision({ version: '1.152.0', commit: FULL }, published({ commit: FULL.slice(0, 7) })).kind, 'none');
});

test('a dismissed build stays dismissed', () => {
	const local = { version: '1.152.0', commit: FULL };
	assert.equal(updateDecision(local, published(), { dismissedCommit: OTHER.slice(0, 7) }).kind, 'none',
		'"not now" for this build means the next window does not ask again');
	assert.equal(updateDecision(local, published(), { dismissedCommit: 'ffffffff00000000' }).kind, 'available',
		'a newer publish is news again');
});

test('a network failure is silent on the quiet path and honest when asked', () => {
	const local = { version: '1.152.0', commit: FULL };
	for (const [remote, expected] of [
		[undefined, 'the daemon did not answer the update check'],
		[published({ checkError: 'github said 403' }), 'github said 403'],
	] as const) {
		assert.equal(updateDecision(local, remote).kind, 'none', 'a laptop with no network must not compete with the real notice');
		const forced = updateDecision(local, remote, { force: true });
		assert.equal(forced.kind, 'unknown');
		assert.equal(forced.why, expected);
	}
});

test('when the daemon cannot tell, nothing is offered — and a human asking is told why', () => {
	const local = { version: '1.152.0', commit: FULL };
	const blind = published({ commit: undefined, version: undefined, url: undefined, reason: 'the rolling release carries no build-info.json asset' });
	assert.equal(updateDecision(local, blind).kind, 'none', 'this is the state of every publish before the asset existed');
	const forced = updateDecision(local, blind, { force: true });
	assert.equal(forced.kind, 'unknown');
	assert.match(forced.why, /build-info/, 'the maintainer-readable reason reaches the person who can fix the publish');
});

test('an update without anything to download is not an offer', () => {
	const local = { version: '1.152.0', commit: FULL };
	const noTarball = updateDecision(local, published({ url: undefined }));
	assert.equal(noTarball.kind, 'available', 'the release page is still somewhere to go');
	assert.match(noTarball.url, /releases\/tag\/main$/);
	assert.equal(updateDecision(local, published({ url: undefined, releaseUrl: undefined })).kind, 'unknown',
		'"newer" with nothing to click is a tease');
});

test('without commits on both sides the version is the only evidence, and junk proves nothing', () => {
	const old = { version: '1.152.0' };
	assert.equal(updateDecision(old, published({ commit: undefined })).kind, 'available');
	assert.equal(updateDecision(old, published({ commit: undefined, version: '1.152.0' })).kind, 'none');
	assert.equal(updateDecision(old, published({ commit: undefined, version: 'garbage' })).kind, 'unknown');
	assert.equal(updateDecision({ commit: FULL }, published({ version: undefined })).kind, 'available',
		'a window that knows its own sha does not need a version to be told it is old');
	assert.equal(updateDecision({}, published()).kind, 'unknown',
		'a window with neither a commit nor a version is not comparable, so nothing is offered');
});

test('the platform tag matches what the release assets are named', () => {
	assert.deepEqual(
		[['linux', 'x64'], ['linux', 'arm64'], ['darwin', 'arm64'], ['darwin', 'x64'], ['win32', 'x64'], ['linux', 'ia32']]
			.map(([p, a]) => platformTag(p, a)),
		['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64'],
	);
});
