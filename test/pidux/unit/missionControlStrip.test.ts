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
