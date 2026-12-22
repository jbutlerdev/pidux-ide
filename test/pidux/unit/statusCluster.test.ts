/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { connectionItem, modeItem, peersItem, type ClusterAimed, type ClusterServer } from '../../../src/vs/workbench/contrib/pidux/browser/missionControl/statusCluster.js';

const srv = (over: Partial<ClusterServer> & { name: string }): ClusterServer => ({
	link: 'connected', latencyMs: null, lastError: null, ...over,
});

describe('connectionItem — the state of the fleet, where the eye already is', () => {
	it('says so when nothing is configured, rather than showing a healthy icon', () => {
		const item = connectionItem([]);
		assert.match(item.text, /pidux/);
		assert.match(item.tooltip, /pidux\.servers|no daemon/i, 'the tooltip names the thing to fix');
		// A green-looking icon with nothing behind it is the failure this guards: the
		// status bar is the one place a user checks before deciding the tool is broken.
		assert.doesNotMatch(item.text, /\bbroadcast\b/);
	});

	it('counts what is up out of what is configured, so one dead daemon cannot hide', () => {
		const item = connectionItem([
			srv({ name: 'gpu-box' }),
			srv({ name: 'lab', link: 'down', lastError: 'connect refused' }),
		]);
		assert.equal(item.text.includes('1/2'), true, `expected a 1/2 count in ${item.text}`);
		assert.match(item.tooltip, /gpu-box/);
		assert.match(item.tooltip, /lab/);
		assert.match(item.tooltip, /connect refused/, 'the error that explains the dot is on the tooltip');
	});

	it('shows the round trip where it is useful and an em dash where it is not measured', () => {
		const item = connectionItem([srv({ name: 'gpu-box', latencyMs: 12 }), srv({ name: 'lab', latencyMs: null })]);
		assert.equal(item.name, 'pidux daemons', 'the overflow menu shows a name, not the truncated text');
		assert.match(item.tooltip, /gpu-box[^\n]*12 ms/);
		assert.match(item.tooltip, /lab[^\n]*—/);
	});

	it('calls a reconnecting link reconnecting, not connected and not down', () => {
		// "reconnecting" is the state where the pane's data is stale but not wrong;
		// flattening it to either neighbour would make the dot lie in one direction
		// or the other.
		const item = connectionItem([srv({ name: 'lab', link: 'reconnecting' })]);
		assert.match(item.tooltip, /reconnecting/);
	});
});

describe('modeItem — what the aimed session is doing, clickable to what it should do', () => {
	const aimed = (over: Partial<ClusterAimed> = {}): ClusterAimed => ({
		sessionName: 'router work', executionMode: 'auto', peers: [], ...over,
	});

	it('is absent with no session aimed, because "auto" of nothing is a guess', () => {
		assert.equal(modeItem(undefined), undefined);
	});

	it('names the mode it is in and the session it belongs to', () => {
		const auto = modeItem(aimed());
		assert.ok(auto);
		assert.match(auto.text, /\bauto\b/);
		assert.match(auto.tooltip, /router work/);
		assert.equal(auto.name, 'pidux execution mode');
		const involved = modeItem(aimed({ executionMode: 'involved' }));
		assert.ok(involved);
		assert.match(involved.text, /involved/);
		assert.notEqual(involved.text, auto.text, 'the two modes must not look the same on the bar');
	});
});

describe('peersItem — who else is in this file', () => {
	const aimed = (peers: ClusterAimed['peers']): ClusterAimed => ({
		sessionName: 'router work', executionMode: 'auto', peers,
	});

	it('is absent when nobody else is here', () => {
		assert.equal(peersItem(undefined), undefined);
		assert.equal(peersItem(aimed([])), undefined, 'a lone cursor is not multiplayer');
	});

	it('counts the people, and says who follows whom when the daemon said so', () => {
		const item = peersItem(aimed([
			{ name: 'Ada', file: 'cmd/router.go' },
			{ name: 'Bob', file: 'cmd/router.go', following: 'Ada' },
		]));
		assert.ok(item);
		assert.match(item.text, /2/, 'the count is the number a user wants at a glance');
		assert.match(item.tooltip, /Ada[^\n]*cmd\/router\.go/);
		assert.match(item.tooltip, /Bob[^\n]*following Ada/);
		assert.equal(item.name, 'pidux collaborators');
	});

	it('keeps an unnamed actor rather than dropping them from the count', () => {
		// A peer with no name is still a peer; a count that quietly omits them
		// understates who is watching the file.
		const item = peersItem(aimed([{ file: 'a.go' }]));
		assert.ok(item);
		assert.match(item.text, /1/);
		assert.match(item.tooltip, /a\.go/);
	});
});
