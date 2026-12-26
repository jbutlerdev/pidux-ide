/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run: node --experimental-strip-types --import ./test/pidux/registerTsHooks.mjs \
//        --test extensions/pidux-hub/src/*.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ideUpdateRequest, platformTag, updateBody } from './updateCheck.js';

test('the platform tag is what the published assets are named', () => {
	assert.deepEqual(
		[['linux', 'x64'], ['linux', 'arm64'], ['darwin', 'arm64'], ['darwin', 'x64'], ['win32', 'x64'], ['freebsd', 'ia32']]
			.map(([p, a]) => platformTag(p, a)),
		['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64'],
	);
});

test('the check says which platform the caller is on, not the one the daemon runs', () => {
	// The daemon may sit on a server; the person reading the notice does not.
	assert.deepEqual(ideUpdateRequest('darwin', 'arm64'), {
		method: 'GET', path: '/api/update/ide', query: { platform: 'darwin-arm64' },
	});
});

test('a refused or timed-out request is news, not an empty answer', () => {
	// performFor returns status 0 for both a refusal and a socket that never
	// answered. Either way the panel must be able to tell "we could not ask" from
	// "nothing newer exists" — otherwise a laptop off VPN quietly stops updating.
	const refused = updateBody(0, { error: 'unknown server demo' });
	assert.match(refused.checkError ?? '', /unknown server demo/);
	assert.equal(refused.commit, undefined);
	assert.match(updateBody(0, undefined).checkError ?? '', /0/);
	assert.match(updateBody(403, 'Forbidden').checkError ?? '', /Forbidden/);
});

test('a body that is not the answer says what arrived', () => {
	assert.match(updateBody(200, 'not json').checkError ?? '', /string/);
	assert.match(updateBody(200, null).checkError ?? '', /object/);
});

test('the fields the notice reads survive; everything else does not', () => {
	const b = updateBody(200, {
		commit: 'a1b2c3d4', version: '1.153.0', platform: 'linux-x64', publishedAt: '2026-12-22T08:00:00Z',
		url: 'https://github.com/o/r/releases/download/main/x.tar.gz', releaseUrl: 'https://github.com/o/r/releases/tag/main',
		reason: '', checkError: undefined, assets: [{ name: 'x' }], fetched: 12,
	});
	assert.deepEqual(b, {
		commit: 'a1b2c3d4', version: '1.153.0', platform: 'linux-x64', publishedAt: '2026-12-22T08:00:00Z',
		url: 'https://github.com/o/r/releases/download/main/x.tar.gz', releaseUrl: 'https://github.com/o/r/releases/tag/main',
		reason: undefined, checkError: undefined,
	}, 'a non-string field must not reach the notice, where it would be printed as [object Object]');
});
