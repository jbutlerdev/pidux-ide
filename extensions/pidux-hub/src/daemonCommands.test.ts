/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Run: node --experimental-strip-types --import ../../test/pidux/registerTsHooks.mjs \
//        --test src/daemonCommands.test.ts
import assert from 'node:assert/strict';
import {
	describe, it } from 'node:test';

import { bridgeRequestError } from './types.js';
import {
	commandsRequest,
	commandPickItems,
	diffAgentCommands,
	parseDaemonCommands,
	planAgentCommands,
	type AgentCommand,
	type DaemonCommand,
} from './daemonCommands.js';

describe('parseDaemonCommands — three answers, not two', () => {
	// The empty list and "nobody said anything" have to stay distinguishable: the first is
	// the agent offering nothing (so the palette drops the entries it had), the second is a
	// daemon older than the route, a rotated token or a dead socket, and must leave what is
	// already registered alone rather than wipe it.
	const cases: Array<[string, number, unknown, DaemonCommand[] | undefined]> = [
		['a bare array, the shape the older daemons answer with', 200,
			[{ name: 'reload', description: 'reload the agent' }],
			[{ name: 'reload', description: 'reload the agent' }]],
		['the envelope', 200,
			{ commands: [{ name: 'compact', description: 'squeeze the context' }] },
			[{ name: 'compact', description: 'squeeze the context' }]],
		['the agent has none', 200, { commands: [] }, []],
		['a bare empty list', 200, [], []],
		// An app newer than its daemon is the everyday beta state, and this route is newer
		// than the app: a 404 here is a version skew, never a statement about the agent.
		['the route does not exist on an older daemon', 404, { error: '404 page not found' }, undefined],
		['the token was rotated', 401, { error: 'unauthorized' }, undefined],
		['the daemon is behind a tunnel that refused the socket', 500, { error: 'boom' }, undefined],
		['the request was refused by the relay, or the socket never opened', 0, { error: 'fetch failed' }, undefined],
		['a proxy answered with HTML', 200, '<html>Access</html>', undefined],
		['a body with no commands key', 200, { command: [] }, undefined],
		['a commands key that is not a list', 200, { commands: 'reload' }, undefined],
		['nothing at all arrived', 200, undefined, undefined],
	];
	for (const [what, status, body, want] of cases) {
		it(`${what} → ${want === undefined ? 'nobody answered' : `${want.length} command(s)`}`, () => {
			assert.deepEqual(parseDaemonCommands(body, status), want);
		});
	}

	const malformed: Array<[string, unknown, DaemonCommand[]]> = [
		['junk rows are dropped, not turned into entries',
			[null, 42, 'reload', {}, { name: 7 }, { name: '   ' }, { name: '/' }], []],
		['a name keeps its own spelling and loses the leading slash the built-ins carry',
			[{ name: ' /Commit ' }], [{ name: 'Commit', description: '' }]],
		['pi records describe themselves with `information`',
			[{ name: 'review', information: 'walk the diff' }], [{ name: 'review', description: 'walk the diff' }]],
		['description wins when both are there',
			[{ name: 'review', description: 'the real text', information: 'the old field' }],
			[{ name: 'review', description: 'the real text' }]],
		['a good row survives its bad neighbours',
			[{ name: 'ok' }, null, { description: 'nameless' }], [{ name: 'ok', description: '' }]],
	];
	for (const [what, body, want] of malformed) {
		it(`malformed entries: ${what}`, () => {
			assert.deepEqual(parseDaemonCommands(body, 200), want);
		});
	}
});

describe('planAgentCommands — only names a command id can carry', () => {
	// The id (`pidux.slash.<name>`) is what keybindings and the palette's history are keyed
	// by, so an entry that is not a plain token is refused rather than registered as an id
	// nothing can bind to and the palette cannot render.
	const unsafe: Array<[string, string]> = [
		['an empty name', ''],
		['a space', 'drop table'],
		['a path', '../../etc/passwd'],
		['a dot, which reads as a relative id', '..'],
		['punctuation that a keybinding string cannot hold', 'why?!'],
		['a name longer than pi itself allows', 'a'.repeat(41)],
		['anything outside ASCII', 'über'],
	];
	for (const [what, name] of unsafe) {
		it(`refuses ${what}`, () => {
			assert.deepEqual(planAgentCommands([{ name, description: 'd' }]), []);
		});
	}

	it('keeps every name the token grammar allows', () => {
		const planned = planAgentCommands([
			{ name: 'reload', description: 'a' },
			{ name: 'commit_now', description: 'b' },
			{ name: 'code-review', description: 'c' },
			{ name: 'A9_-', description: 'd' },
			{ name: 'a'.repeat(40), description: 'e' },
		]);
		assert.deepEqual(planned.map((c) => c.name), ['A9_-', 'a'.repeat(40), 'code-review', 'commit_now', 'reload']);
		const reload = planned.find((c) => c.name === 'reload');
		assert.equal(reload?.id, 'pidux.slash.reload');
		assert.equal(reload?.title, '/reload');
		assert.equal(reload?.description, 'a');
	});

	it('keeps one entry per name, the first one the daemon sent', () => {
		// The daemon lets a discovered command shadow a built-in of the same name and puts
		// the winner first; taking the last would resurrect the shadowed one.
		const planned = planAgentCommands([
			{ name: 'model', description: 'the discovered one' },
			{ name: 'Model', description: 'the built-in it shadows' },
		]);
		assert.deepEqual(planned, [{ name: 'model', id: 'pidux.slash.model', title: '/model', description: 'the discovered one' }]);
	});

	it('orders the list so a refresh does not reshuffle the palette', () => {
		const rows = [{ name: 'zulu', description: '' }, { name: 'Alpha', description: '' }, { name: 'mike', description: '' }];
		const once = planAgentCommands(rows);
		const shuffled = planAgentCommands([...rows].reverse());
		assert.deepEqual(once.map((c) => c.id), ['pidux.slash.alpha', 'pidux.slash.mike', 'pidux.slash.zulu']);
		assert.deepEqual(shuffled, once);
	});

	it('carries junk rows without inventing a command for them', () => {
		// The caller hands this whatever parseDaemonCommands said; a row that is not an
		// object must not become a command named "undefined".
		assert.deepEqual(planAgentCommands([undefined as unknown as DaemonCommand, { name: 'ok', description: '' }]),
			[{ name: 'ok', id: 'pidux.slash.ok', title: '/ok', description: '' }]);
	});
});

describe('diffAgentCommands — touch only what changed', () => {
	const cmd = (name: string): AgentCommand => ({ name, id: `pidux.slash.${name}`, title: `/${name}`, description: '' });
	const reload = cmd('reload');
	const compact = cmd('compact');

	const cases: Array<[string, AgentCommand[], AgentCommand[], string[], string[]]> = [
		['the first refresh registers everything the agent offers', [], [reload, compact], ['pidux.slash.reload', 'pidux.slash.compact'], []],
		['an unchanged list re-registers nothing (a poll must not churn the palette)',
			[reload, compact], [reload, compact], [], []],
		['a command the agent dropped comes off', [reload, compact], [compact], [], ['pidux.slash.reload']],
		['a command the agent gained goes on', [reload], [reload, compact], ['pidux.slash.compact'], []],
		['a renamed command is one off and one on', [reload], [compact], ['pidux.slash.compact'], ['pidux.slash.reload']],
		['the agent now offers nothing', [reload], [], [], ['pidux.slash.reload']],
	];
	for (const [what, prev, next, added, removed] of cases) {
		it(what, () => {
			const delta = diffAgentCommands(prev, next);
			assert.deepEqual(delta.added.map((c) => c.id), added);
			assert.deepEqual(delta.removed.map((c) => c.id), removed);
		});
	}
});

describe('commandsRequest — the route the bridge has to allow', () => {
	it('asks for one session only, and encodes its id', () => {
		assert.deepEqual(commandsRequest('s 1/x'), { method: 'GET', path: '/api/sessions/s%201%2Fx/commands' });
	});

	it('is a route the relay will sign', () => {
		// A route missing from BRIDGE_ROUTES is refused in silence, which looks exactly
		// like an agent with no commands — so the request and the whitelist are asserted
		// together rather than three files apart.
		const request = commandsRequest('s1');
		assert.equal(bridgeRequestError(request), undefined);
	});
});

const cmd = (name: string, description: string): AgentCommand => ({ name, id: `pidux.agentCommand./${name}`, title: name, description });

describe('commandPickItems — the row that makes them findable', () => {
	it('shows what the agent advertises, and nothing false', () => {
	const cases: Array<{ name: string; list: AgentCommand[]; want: Array<{ label: string; description: string }> }> = [
		{ name: 'sorted, with a leading slash like the Chat pane', list: [cmd('compact', 'Compact this session'), cmd('auto', '')], want: [{ label: '/auto', description: '' }, { label: '/compact', description: 'Compact this session' }] },
		{ name: 'a command with no description shows nothing rather than the word undefined', list: [cmd('bare', '')], want: [{ label: '/bare', description: '' }] },
		{ name: 'a daemon that lists a name twice lists it once', list: [cmd('dupe', 'one'), cmd('dupe', 'two')], want: [{ label: '/dupe', description: 'one' }] },
		{ name: 'an agent that advertises nothing is an empty picker, not a row saying so', list: [], want: [] },
	];
		for (const c of cases) {
			assert.deepEqual(commandPickItems(c.list).map(r => ({ label: r.label, description: r.description })), c.want, c.name);
		}
	});
});
