/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// The declarative-UI surface a hosted agent blocks on. Run:
//   node --experimental-strip-types --import ./test/pidux/registerTsHooks.mjs \
//     --test $(find test/pidux/unit -name '*.test.ts' | sort)
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
	componentRows, dialogButtons, dialogWantsText, flattenComponent, pendingDialogs, pendingNotifications,
} from '../../../src/vs/workbench/contrib/pidux/browser/missionControl/uiSurface.js';
import type { Component, ComponentNode, PendingDialog, SessionNotification } from '../../../src/vs/workbench/contrib/pidux/browser/missionControl/reducer.js';

const who = { serverId: 'demo', sessionId: 's1', sessionName: 'fix the build' };

const dialog = (over: Partial<PendingDialog> = {}): PendingDialog => ({
	id: 'dlg-1', method: 'select', title: 'Pick a colour', requestedAt: 100, ...over,
});

test('a select dialog answers with the option itself', () => {
	const buttons = dialogButtons(dialog({ options: ['red', 'blue'] }));
	assert.deepEqual(buttons.map(b => b.label), ['red', 'blue', 'Cancel']);
	assert.deepEqual(buttons[1].action, { kind: 'value', value: 'blue' });
	assert.equal(buttons[2].dismiss, true, 'only Cancel dismisses without answering');
	assert.equal(dialogWantsText(dialog({ options: ['red'] })), false, 'options are the answer');
});

test('a confirm dialog is yes and no, not a text box', () => {
	for (const method of ['confirm', 'confirmTool', 'approve', 'permission']) {
		const buttons = dialogButtons(dialog({ method, title: 'Run this?' }));
		assert.deepEqual(buttons.map(b => b.label), ['Yes', 'No', 'Cancel'], method);
		assert.deepEqual(buttons[0].action, { kind: 'confirm', confirmed: true }, method);
		assert.deepEqual(buttons[1].action, { kind: 'confirm', confirmed: false }, method);
		assert.equal(dialogWantsText(dialog({ method })), false, method);
	}
});

test('an unknown method is still defeatable', () => {
	// Whatever pi's extension host invents next, a person must be able to stop an
	// agent that is waiting forever for a reply.
	const buttons = dialogButtons(dialog({ method: 'quantum_ask' }));
	assert.deepEqual(buttons.map(b => b.label), ['Cancel']);
	assert.equal(dialogWantsText(dialog({ method: 'quantum_ask' })), true, 'free text is the general fallback');
	assert.deepEqual(dialogButtons(dialog({ options: ['', 'x'] })).map(b => b.label), ['x', 'Cancel'], 'a blank option is not a button');
});

test('the agent that has waited longest is at the top', () => {
	const rows = pendingDialogs([
		{ who, dialog: dialog({ requestedAt: 300 }) },
		{ who: { ...who, sessionId: 's2', sessionName: 'other' }, dialog: null },
		{ who: { ...who, sessionId: 's3', sessionName: 'waiting' }, dialog: dialog({ requestedAt: 100 }) },
	]);
	assert.deepEqual(rows.map(r => r.who.sessionName), ['waiting', 'fix the build']);
	assert.equal(rows.length, 2, 'a session with nothing pending contributes nothing');
});

test('important news comes first, then the newest', () => {
	const note = (over: Partial<SessionNotification> = {}): SessionNotification => ({
		id: 1, text: 't', urgency: 'normal', at: 1, ...over,
	});
	const rows = pendingNotifications([
		{ who, notifications: [note({ id: 1, text: 'old normal', at: 5 }), note({ id: 2, text: 'low', at: 9, urgency: 'low' })] },
		{ who: { ...who, sessionId: 's2' }, notifications: [note({ id: 3, text: 'urgent', at: 1, urgency: 'important' }), note({ id: 4, text: 'new normal', at: 8 })] },
	]);
	assert.deepEqual(rows.map(r => r.note.text), ['urgent', 'new normal', 'old normal', 'low']);
});

test('a component tree flattens with its nesting intact', () => {
	const tree: ComponentNode = {
		type: 'section',
		title: 'Release plan',
		children: [
			{ type: 'text', text: 'two things left' },
			{ type: 'list', items: [{ label: 'tag', done: true }, { label: 'publish', note: 'needs token' }] },
			{ type: 'table', rows: [['version', '1.5.9'], ['channel', 'beta']] },
			{ type: 'progress', label: 'tests', value: 3, max: 4 },
			{ type: 'actions', buttons: [{ label: 'Ship it', value: 'ship' }, { label: 'Stop', action: 'cancel' }] },
		],
	};
	const lines = flattenComponent(tree);
	assert.deepEqual(lines.map(l => `${l.kind}:${l.depth}:${l.text}`), [
		'text:0:Release plan',
		'text:1:two things left',
		'item:2:tag',
		'item:2:publish',
		'pair:2:version: 1.5.9',
		'pair:2:channel: beta',
		'progress:1:tests',
		'button:2:Ship it',
		'button:2:Stop',
	]);
	assert.equal(lines[2].done, true, 'a checklist keeps its ticks');
	assert.equal(lines[6].value, 3);
	assert.equal(lines[6].max, 4);
	assert.deepEqual(lines[7].action, { kind: 'value', value: 'ship' });
	assert.deepEqual(lines[8].action, { kind: 'cancel' }, "a button the component marked cancel really cancels");
});

test('a component nobody meant to send cannot take the pane down', () => {
	// Components arrive as JSON from a third-party pi extension: unknown types,
	// missing fields and nulls are the normal case, not the exception.
	for (const bad of [undefined, null, {}, { type: 'wat' }, { type: 'list', items: [null, { label: '' }] },
		{ type: 'tabs', tabs: [null, { children: [null] }] }, { type: 'x', children: undefined }]) {
		assert.doesNotThrow(() => flattenComponent(bad as ComponentNode), JSON.stringify(bad));
	}
	assert.deepEqual(flattenComponent(undefined), []);
	assert.deepEqual(flattenComponent({ type: 'list', items: [null, { label: 'ok' }] }).map(l => l.text), ['ok']);
});

test('tabs keep their label and their contents', () => {
	const lines = flattenComponent({ type: 'tabs', tabs: [{ label: 'diff', children: [{ type: 'text', text: '+1 -0' }] }] });
	assert.deepEqual(lines.map(l => `${l.kind}:${l.depth}:${l.text}`), ['text:1:diff', 'text:2:+1 -0']);
});

test('a component with no title is still attributable', () => {
	const components: Record<string, Component> = {
		c1: { id: 'c1', tree: { type: 'text', text: 'hi' }, updated_at: '' },
		c2: { id: 'c2', title: '  ', tree: { type: 'text', text: 'hi' }, updated_at: '' },
	};
	const rows = componentRows(who, components);
	assert.deepEqual(rows.map(r => r.title).sort(), ['c1', 'c2'], 'an empty title falls back to the id, not to blank');
});

// The click needs the component's own id: the daemon keys components by
// (session, id) and `component_action` names it. Deriving the name from the
// title — which is what the row used to carry — means a renamed component is
// answered under the wrong key and the agent never hears the press.
test('a text node styled by the agent keeps that emphasis', () => {
	const who = { serverId: 'srv', sessionId: 's1', sessionName: 'w' };
	const rows = componentRows(who, {
		c: {
			id: 'c', title: 'T', updated_at: 'x',
			tree: { type: 'card', children: [{ type: 'text', text: 'Build failed', style: 'title' }, { type: 'text', text: 'see log', style: 'muted' }] },
		},
	});
	const texts = rows[0].lines.filter(l => l.kind === 'text');
	assert.equal(texts[0].tone, 'heading', 'style:title is the agent saying this is a heading');
	assert.equal(texts[1].tone, 'muted');
});

test('a component row carries the id the action route needs', () => {
	const who = { serverId: 'srv', sessionId: 's1', sessionName: 'worker' };
	const rows = componentRows(who, {
		'deploy-card': { id: 'deploy-card', title: 'Deploy', tree: { type: 'card', buttons: [{ label: 'Ship it', action: 'approve', value: 'yes' }] }, updated_at: 'x' },
	});
	assert.equal(rows.length, 1);
	assert.equal(rows[0].id, 'deploy-card');
	assert.equal(rows[0].title, 'Deploy');
	const pressed = rows[0].lines.filter(l => l.kind === 'button');
	assert.equal(pressed.length, 1, 'a button-row still draws as a line, but it has to be the pressable kind');
	assert.deepEqual(pressed[0].action, { kind: 'value', value: 'yes' });
	// The name the agent gave the button is what component_action carries; a
	// flatten that keeps only the label sends a press nobody recognises.
	assert.equal(pressed[0].actionName, 'approve');
});
