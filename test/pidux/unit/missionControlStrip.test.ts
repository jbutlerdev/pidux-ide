/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * The strip's declarative-UI rows: what the pane shows when an agent asks
 * something or publishes a component. Run:
 *   node --experimental-strip-types --import ./test/pidux/registerTsHooks.mjs \
 *     --test $(find test/pidux/unit -name '*.test.ts' | sort)
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { applyServerLink, initialState, reduce, touchSession, upsertServer } from '../../../src/vs/workbench/contrib/pidux/browser/missionControl/reducer.js';
import { renderMissionStrip } from '../../../src/vs/workbench/contrib/pidux/browser/missionControl/missionControlView.js';
import type { HubEvent } from '../../../src/vs/workbench/contrib/pidux/browser/protocol.js';

const S = 'srv';
const T0 = 1_000_000;
const ctx = (now = T0) => ({ serverId: S, now });

function ev(type: string, sessionId: string | undefined, data?: unknown): HubEvent {
	return { type, ...(sessionId === undefined ? {} : { session_id: sessionId }), ...(data === undefined ? {} : { data }) } as HubEvent;
}

/** A connected server: the strip reads its badge for every session row, so a
 *  state with sessions and no server entry is not a state the app can be in. */
const base = applyServerLink(upsertServer(initialState(), S, 'lab', T0), S, 'connected', T0);

const ui = (data: Record<string, unknown>, now = T0) => reduce(base, ev('session_ui', 's1', data), ctx(now));

describe('the strip draws what the agent asked to show', () => {
	it('puts a blocked question above everything else, with the answers attached', () => {
		const state = ui({ id: 'dlg-9', method: 'select', prompt: 'Which branch should I push?', options: ['main', 'dev'] });
		const rows = renderMissionStrip(state, T0 + 60_000);

		assert.equal(rows[0].kind, 'dialog', 'a session that cannot continue is the first thing on screen');
		assert.equal(rows[0].label, 'Which branch should I push?');
		assert.equal(rows[0].dialogId, 'dlg-9', 'the correlation token the answer must carry');
		assert.deepEqual(rows[0].buttons?.map(b => b.label), ['main', 'dev', 'Cancel']);
		assert.equal(rows[0].status, 'waiting for you');
		assert.equal(rows[0].wantsText, false, 'options are the answer here, so no text box');
		assert.equal(rows[0].description?.includes('1m ago'), true, 'how long the agent has been stuck is on the face of the row');
		assert.ok(rows.some(r => r.kind === 'session'), 'and the session itself is still listed');
	});

	it('the agent that has waited longest is first, not the one that asked most recently', () => {
		let state = base;
		state = reduce(state, ev('session_ui', 'old', { id: 'a', method: 'confirm', title: 'old question' }), ctx(T0));
		state = reduce(state, ev('session_ui', 'new', { id: 'b', method: 'confirm', title: 'new question' }), ctx(T0 + 300_000));
		const dialogs = renderMissionStrip(state, T0 + 600_000).filter(r => r.kind === 'dialog');
		assert.deepEqual(dialogs.map(r => r.label), ['old question', 'new question']);
	});

	it('an answered question leaves the strip, and a resolve without one changes nothing', () => {
		const asked = ui({ id: 'dlg-9', method: 'input', prompt: 'Commit message?' });
		assert.equal(renderMissionStrip(asked, T0).filter(r => r.kind === 'dialog').length, 1);
		const answered = reduce(asked, ev('session_ui', 's1', { method: 'ui_resolved' }), ctx(T0 + 5));
		assert.equal(renderMissionStrip(answered, T0).filter(r => r.kind === 'dialog').length, 0);
		// A stray resolve (another window answered first) must not invent a row.
		assert.equal(renderMissionStrip(reduce(base, ev('session_ui', 's1', { method: 'ui_resolved' }), ctx()), T0).filter(r => r.kind === 'dialog').length, 0);
	});

	it('a text dialog gets a text box, a confirm gets yes and no', () => {
		const text = renderMissionStrip(ui({ id: 'd', method: 'input', prompt: 'Commit message?', placeholder: 'fix: …' }), T0)[0];
		assert.equal(text.wantsText, true);
		assert.deepEqual(text.buttons?.map(b => b.label), ['Cancel'], 'typing is the answer, so only Cancel is a button');

		const confirm = renderMissionStrip(ui({ id: 'd', method: 'confirm', title: 'Run the migration?' }), T0)[0];
		assert.deepEqual(confirm.buttons?.map(b => b.label), ['Yes', 'No', 'Cancel']);
		assert.equal(confirm.wantsText, false);
	});

	it('notifications and components sit under the session that made them', () => {
		let state = touchSession(base, S, 's1');
		state = reduce(state, ev('session_ui', 's1', { method: 'notify', message: 'tests are green', urgency: 'important' }), ctx());
		state = reduce(state, ev('component', 's1', { id: 'plan', title: 'Release plan', updated_at: '', tree: { type: 'section', title: 'Release plan', children: [{ type: 'list', items: [{ label: 'tag', done: true }] }] } }), ctx());

		const rows = renderMissionStrip(state, T0);
		const kinds = rows.map(r => `${r.kind}`);
		assert.deepEqual(kinds, ['server', 'session', 'notify', 'component'], 'the question of who asked comes before what they said');
		assert.equal(rows[2].label, 'tests are green');
		assert.equal(rows[2].tone, 'warn', 'important news is not drawn in the same grey as the rest');
		assert.equal(rows[3].label, 'Release plan');
		assert.deepEqual(rows[3].lines?.map(l => `${l.kind}:${l.text}`), ['text:Release plan', 'item:tag']);
	});

	it('a session_ui frame with nothing in it does not draw a row', () => {
		// The daemon relays whatever the child prints; a frame missing `id` or
		// `method` must not become an empty row that looks like a question.
		for (const data of [{}, { method: '' }, { id: 'x' }, { method: 'notify', message: '' }, null]) {
			const rows = renderMissionStrip(reduce(base, ev('session_ui', 's1', data as Record<string, unknown>), ctx()), T0);
			assert.equal(rows.filter(r => r.kind === 'dialog' || r.kind === 'notify').length, 0, JSON.stringify(data));
		}
	});
});

// ─── the fleet: subagents, and the queue that spans servers ─────────────────

const proposed = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
	id: 'c1', session_id: 's1', path: 'internal/worker.go', op: 'edit', base_sha256: 'abc', content: null,
	hunks: [{ id: 1 }, { id: 2 }], status: 'pending', created_at: '2026-12-22T08:00:00.000Z', ...over,
});

describe('the fleet', () => {
	it('nests each subagent under the session it works for, and drops the count that replaced them', () => {
		let st = reduce(base, ev('session', 's1', { id: 's1', name: 'pidux', cwd: '/home/u/proj' }), ctx());
		st = reduce(st, ev('status', 's1', { status: 'running' }), ctx());
		st = reduce(st, { type: 'presence_update', session_id: 's1', actor: { id: 'agent:s1:b', name: 'scout-db-perf', kind: 'agent' }, file: '/home/u/proj/db/slow.sql' } as HubEvent, ctx());
		st = reduce(st, { type: 'presence_update', session_id: 's1', actor: { id: 'human:s1', name: 'Jo', kind: 'human' } } as HubEvent, ctx());
		const rows = renderMissionStrip(st, T0 + 5_000);
		const agents = rows.filter(r => r.kind === 'subagent');
		assert.deepEqual(agents.map(a => a.label), ['scout-db-perf'], 'a human cursor is presence, not a worker');
		assert.equal(agents[0].meta, 'slow.sql', 'where it is working is the useful half of the row');
		assert.equal(agents[0].description, 'pidux', 'and the row says whose agent it is');
		const sessionRow = rows.find(r => r.kind === 'session');
		assert.ok(!sessionRow?.description?.includes('subagent'),
			'the rows replaced the count; keeping both would say the same thing twice, badly');
	});

	it('collects every pending change on every server into one queue, newest first', () => {
		let st = reduce(base, ev('session', 's1', { id: 's1', name: 'pidux', cwd: '/home/u/proj' }), ctx());
		// Frames belong to a server, and a server nobody configured has no frames:
		// the second daemon has to be registered before its events fold.
		st = applyServerLink(upsertServer(st, 'dev', 'dev', T0), 'dev', 'connected', T0);
		const devCtx = (now = T0) => ({ serverId: 'dev', now });
		st = reduce(st, ev('session', 's2', { id: 's2', name: 'drover', cwd: '/srv/drover' }), devCtx());
		st = reduce(st, ev('proposed_change', 's1', proposed({ id: 'c-old', created_at: '2026-12-22T07:00:00.000Z' })), ctx());
		st = reduce(st, ev('proposed_change', 's2', proposed({ id: 'c-new', path: 'auth.go', session_id: 's2' })), devCtx());
		st = reduce(st, ev('proposed_change', 's2', proposed({ id: 'c-done', path: 'gone.go', session_id: 's2', status: 'applied' })), devCtx());

		const rows = renderMissionStrip(st, T0 + 5_000);
		const header = rows.find(r => r.kind === 'queue');
		assert.ok(header, 'the pane has to say there is a queue at all');
		assert.equal(header.badge, '2', 'an applied change is not the human’s to do');
		const entries = rows.filter(r => r.kind === 'queueEntry');
		assert.deepEqual(entries.map(r => r.label), ['drover: auth.go', 'pidux: worker.go'], 'newest first, across servers');
		assert.deepEqual(entries.map(r => r.badge), ['2 hunks', '2 hunks']);
		assert.equal(entries[0].queue?.who.serverId, 'dev', 'the row carries its own server: it is not the selected one');
		assert.equal(entries[0].queue?.cwd, '/srv/drover', 'nor its own cwd — the diff cannot be opened without it');
		assert.equal(entries[0].queue?.change.id, 'c-new');
	});

	it('says nothing about a queue when nothing is waiting', () => {
		const rows = renderMissionStrip(base, T0);
		assert.ok(!rows.some(r => r.kind === 'queue'), 'an empty section header is furniture, not information');
	});
});
