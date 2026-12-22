/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { workspaceTabs, workspaceTabKey } from '../../../src/vs/workbench/contrib/pidux/browser/missionControl/workspaceTabs.js';
import type { MissionState, ServerState, SessionState } from '../../../src/vs/workbench/contrib/pidux/browser/missionControl/reducer.js';
import type { ProposedChange } from '../../../src/vs/workbench/contrib/pidux/browser/protocol.js';
import { sessionKey } from '../../../src/vs/workbench/contrib/pidux/browser/missionControl/reducer.js';

const server = (id: string, over: Partial<ServerState> = {}): ServerState => ({
	id, name: id, link: 'connected', latencyMs: 4, lastEventAt: 1000, lastError: null, ...over,
} as ServerState);

const change = (id: string, status: string): ProposedChange => ({
	id, session_id: 's', path: 'x.go', op: 'modify', base_sha256: null, content: null,
	hunks: [], status: status as ProposedChange['status'], created_at: '2026-12-22T10:00:00Z',
} as ProposedChange);

const session = (id: string, cwd: string, over: Partial<SessionState> = {}): SessionState => ({
	id, name: id, cwd, executionMode: 'auto', transcript: [], dialog: null,
	changeOrder: [], changes: {}, ...over,
} as SessionState);

const state = (
	servers: readonly ServerState[],
	sessions: ReadonlyArray<{ serverId: string; session: SessionState }>,
): MissionState => {
	const serverMap: Record<string, ServerState> = {};
	for (const s of servers) { serverMap[s.id] = s; }
	const sessionMap: Record<string, SessionState> = {};
	for (const { serverId, session: s } of sessions) {
		sessionMap[sessionKey(serverId, s.id)] = { ...s, serverId } as SessionState;
	}
	return { servers: serverMap, sessions: sessionMap, clock: 2000, notificationSeq: 0 } as MissionState;
};

describe('workspaceTabs — one tab per workspace, not per daemon', () => {
	it('makes one tab per (server, cwd) that has sessions', () => {
		const st = state([server('gpu'), server('box')], [
			{ serverId: 'gpu', session: session('a', '/srv/api') },
			{ serverId: 'gpu', session: session('b', '/srv/api') },
			{ serverId: 'gpu', session: session('c', '/srv/web') },
		]);
		const tabs = workspaceTabs(st, undefined, 2000);
		assert.equal(tabs.length, 2, 'two folders on one daemon are two workspaces');
		assert.deepEqual(tabs.map(t => [t.serverId, t.cwd]), [['gpu', '/srv/api'], ['gpu', '/srv/web']]);
		assert.equal(tabs[0].sessions, 2, 'both sessions of the folder are counted once');
	});

	it('gives no tab to a daemon with no sessions', () => {
		const tabs = workspaceTabs(state([server('gpu'), server('box')], [{ serverId: 'gpu', session: session('a', '/srv/api') }]), undefined, 2000);
		assert.equal(tabs.length, 1, 'the fleet rail already lists the daemon; a tab for nothing is noise');
	});

	it('labels two same-named folders on two daemons so neither is the mystery one', () => {
		// Two daemons each with a folder called `repo` is the normal multi-host case,
		// and two tabs reading `repo` is how a user spends an afternoon wondering which
		// window they are typing in.
		const st = state([server('gpu'), server('box')], [
			{ serverId: 'gpu', session: session('a', '/home/u/repo') },
			{ serverId: 'box', session: session('b', '/srv/repo') },
		]);
		const tabs = workspaceTabs(st, undefined, 2000);
		assert.deepEqual(tabs.map(t => t.label), ['repo · gpu', 'repo · box'], 'disambiguated symmetrically, not just the second one');
	});

	it('keeps the bare folder name when it is the only one', () => {
		const tabs = workspaceTabs(state([server('gpu')], [{ serverId: 'gpu', session: session('a', '/srv/api') }]), undefined, 2000);
		assert.equal(tabs[0].label, 'api');
		assert.equal(tabs[0].detail, '/srv/api', 'the full path belongs in the tooltip');
	});

	it('counts only pending changes, and says when a workspace is waiting', () => {
		const st = state([server('gpu')], [
			{
				serverId: 'gpu', session: session('a', '/srv/api', {
					changeOrder: ['c1', 'c2'], changes: { c1: change('c1', 'pending'), c2: change('c2', 'applied') },
				})
			},
			{ serverId: 'gpu', session: session('b', '/srv/api', { dialog: { id: 'd1', title: 'approve?', kind: 'confirm' } as never }) },
		]);
		const tabs = workspaceTabs(st, undefined, 2000);
		assert.equal(tabs.length, 1);
		assert.equal(tabs[0].pendingChanges, 1, 'an applied change is not a decision waiting');
		assert.equal(tabs[0].needsYou, true, 'a blocked session is the reason to look at that tab');
	});

	it('maps the link to a dot the user can read at a glance', () => {
		const st = state([
			server('ok'),
			server('slow', { link: 'reconnecting' }),
			server('dead', { link: 'down' }),
			server('lying', { lastError: '401 from /api/sessions' }),
		], [
			{ serverId: 'ok', session: session('a', '/a') },
			{ serverId: 'slow', session: session('b', '/b') },
			{ serverId: 'dead', session: session('c', '/c') },
			{ serverId: 'lying', session: session('d', '/d') },
		]);
		const tabs = workspaceTabs(st, undefined, 2000);
		assert.deepEqual(tabs.map(t => t.status), ['connected', 'connecting', 'error', 'error'],
			'a link that claims to be up while an error is set is not green');
	});

	it('activates exactly the tab the user aimed at, and none when nobody aimed', () => {
		const st = state([server('gpu')], [
			{ serverId: 'gpu', session: session('a', '/a') },
			{ serverId: 'gpu', session: session('b', '/b') },
		]);
		const key = workspaceTabKey('gpu', '/b');
		const active = workspaceTabs(st, key, 2000);
		assert.deepEqual(active.map(t => t.active), [false, true]);
		const none = workspaceTabs(st, undefined, 2000);
		assert.deepEqual(none.map(t => t.active), [false, false], 'a highlight the user did not choose is a lie about where they are');
	});
});
