/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * The bridge's request whitelist. Run:
 *   node --experimental-strip-types --test extensions/pidux-hub/src/types.test.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { bridgeRequestError, normalizeServerEntries, querySuffix, dialogsFromReply, readBulkReply } from './types.js';

describe('bridge request whitelist', () => {
	// pidux._bridge.request signs with the user's bearer token and any extension
	// can executeCommand, so "anything under /api/" would be a prompt-injection
	// primitive against running agents and a way to apply changes unapproved.
	const allowed = [
		['GET', '/api/sessions'],
		['GET', '/api/sessions/s%201/changes'],
		// A window opened after a component was published, or after a reconnect, can
		// only see the card if the panels can ask for it: the hub keeps no backlog, so
		// the list route is the one thing that can redraw the pane.
		['GET', '/api/sessions/s%201/components'],
		// Declarative button-rows are the agent's own UI; the click has to reach the
		// publisher or the card is a picture.
		['POST', '/api/sessions/s1/component_action'],
		['GET', '/api/fs/roots'],
		['POST', '/api/sessions/s1/abort'],
		['POST', '/api/sessions/s1/prompt'],
		['PUT', '/api/sessions/s1/mode'],
		// The transcript the daemon parsed from pi's jsonl. Read-only, and the panels
		// need it because a hub frame only carries what happened while they were open.
		['GET', '/api/sessions/s1/messages'],
		// What the agent is blocked on. A refusal here is silent — the hydrate reads "no
		// dialogs" and the pane agrees with it — so the question stays invisible and the
		// agent waits forever for an answer no window can offer.
		['GET', '/api/sessions/s1/dialogs'],
		// The agent's own slash-command list. Refusing this is silent too, and the failure a
		// person sees is an agent whose commands nobody thought to type simply never appearing.
		['GET', '/api/sessions/s1/commands'],
		// The fleet-wide hydrate routes. Refusing these is not a warning, it is a pane that
		// says "nothing is waiting to be reviewed" about a daemon holding a dozen proposals,
		// because the hydrate reads an empty list where a refusal should have been.
		['GET', '/api/changes'],
		['GET', '/api/components'],
		['GET', '/api/dialogs'],
		['POST', '/api/sessions/s1/ui'],
		['POST', '/api/sessions/s1/changes/apply'],
		['POST', '/api/sessions/s1/changes/reject'],
		['POST', '/api/sessions/s1/changes/steer'],
		// Deliberate: starting a session is the one POST not scoped to an id. It is
		// no wider than `prompt` (an extension that can drive a running agent can
		// already make it act), the daemon validates `cwd` against its own roots,
		// and the panels only offer it for a folder the window has open.
		['POST', '/api/sessions'],
	];
	for (const [method, path] of allowed) {
		it(`allows ${method} ${path}`, () => {
			assert.equal(bridgeRequestError({ method, path }), undefined);
		});
	}

	const refused: Array<[unknown, unknown, RegExp, string]> = [
		['GET', '/api/sessions/abc', /not a route the panels may request/,
			'the panels ask for changes, messages and dialogs, not a whole session row'],
		['DELETE', '/api/sessions/abc', /not a route the panels may request/, 'deleting a run'],

		['GET', '/etc/passwd', /refusing to fetch/, 'absolute path outside the API'],
		['GET', 'https://evil.example/api/sessions', /refusing to fetch/, 'absolute URL that would leak the token'],
		['GET', '/api/sessions/../secrets', /not a route/, 'traversal inside /api/'],
		// Acting on a component is allowed; *authoring* one is not. A panel that could
		// publish could put the agent's own card in front of the user with the agent
		// never having asked.
		['POST', '/api/sessions/s1/components', /not a route/, 'publishing a component from the panel'],
		['POST', '/api/sessions/s1/commands', /not a route/, 'inventing a command the agent never offered'],
		['DELETE', '/api/sessions/s1/components', /not a route/, 'removing a component from the panel'],
		['POST', '/api/fs/write', /not a route/, `the filesystem is the provider's, not the panels'`],
		['DELETE', '/api/sessions', /not a route/, 'wrong verb for a permitted path'],
		['POST', '/api/sessions/s1/mode', /not a route/, 'the mode route is PUT, and a POST must not reach it either'],
		['POST', '/api/sessions/', /not a route/, 'a trailing slash is not the create route'],
		['POST', '/api/sessions?token=x', /not a route/, 'a query string on the create route'],
		['GET', '/api/sessions/s1/changes?admin=1', /not a route/, 'a query string is not a route'],
		['GET', '/api/sessions/s1/changes/../x', /not a route/, 'traversal after a valid prefix'],
		['GET', '/api/sessions/a/b/changes', /not a route/, 'an id cannot contain a slash'],
		['GET', '/api/sessions/s1/changes#frag', /not a route/, 'a fragment is not a route'],
		[undefined, '/api/sessions', /needs a string method/, 'no method'],
		['GET', undefined, /needs a string method/, 'no path'],
		[42, '/api/sessions', /needs a string method/, 'a non-string method'],
	];
	for (const [method, path, want, why] of refused) {
		it(`refuses ${String(method)} ${String(path)} — ${why}`, () => {
			assert.match(bridgeRequestError({ method, path }) ?? '', want);
		});
	}

	it('refuses an object that is not a request at all', () => {
		assert.match(bridgeRequestError(undefined as unknown as { method?: unknown; path?: unknown }) ?? '', /needs a string method/);
	});
});

describe('querySuffix', () => {
	// The route table refuses a path carrying `?`, which is what stops a parameter
	// being smuggled past it. That only works if a builder that legitimately needs
	// a parameter has somewhere to put it, so the query travels apart and is
	// joined here, in one place, with the encoding done.
	it('is empty when there is nothing to ask for', () => {
		assert.equal(querySuffix(undefined), '');
		assert.equal(querySuffix({}), '');
	});

	it('encodes keys and values rather than trusting them', () => {
		assert.equal(querySuffix({ limit: 50 }), '?limit=50');
		assert.equal(
			querySuffix({ before: '1?after=2', session: '/home/dev/src' }),
			'?before=1%3Fafter%3D2&session=%2Fhome%2Fdev%2Fsrc',
		);
	});

	it('keeps the path itself clean so the route table still matches', () => {
		// The pair a builder produces must still be a permitted route: the query is
		// never part of what bridgeRequestError looks at.
		const request = { method: 'GET', path: '/api/sessions/s1/messages', query: { limit: 50 } };
		assert.equal(bridgeRequestError(request), undefined);
		assert.match(bridgeRequestError({ method: 'GET', path: request.path + querySuffix(request.query) }) ?? '', /not a route/);
	});
});

describe('normalizeServerEntries — the case a server id can actually travel as', () => {
	it('folds the id to lower case, because vscode lowercases a URI authority', () => {
		// `pidux://gpu-Box/…` arrives at the provider as `pidux://gpu-box/…`, so an
		// id configured with a capital letter is unreachable through its own URI:
		// the explorer stays empty and search answers "nothing here", while the
		// setting that caused it looks perfectly correct. Two windows on two
		// daemons failed exactly this way until the folding was done at the read.
		const [only] = normalizeServerEntries([{ id: ' gpu-Box ', baseUrl: 'http://h:8790/', token: 't' }]);
		assert.equal(only?.id, 'gpu-box');
		assert.equal(only?.baseUrl, 'http://h:8790');
	});

	it('keeps the human name in the case the human typed', () => {
		// Only the identifier is case-insensitive; the label is for reading.
		const [only] = normalizeServerEntries([{ id: 'GPU-Box', baseUrl: 'https://h:8790', token: 't' }]);
		assert.equal(only?.id, 'gpu-box');
		assert.equal(only?.name, 'GPU-Box');
	});

	it('treats two entries that fold to one id as one server', () => {
		// They would answer to the same authority, so the second could only ever
		// shadow the first — and a pane showing two rows for one tree is worse than
		// one row that is right.
		const out = normalizeServerEntries([
			{ id: 'Box', baseUrl: 'https://a:8790', token: 't' },
			{ id: 'box', baseUrl: 'https://b:8790', token: 't' },
		]);
		assert.equal(out.length, 1);
		assert.equal(out[0]?.baseUrl, 'https://a:8790');
	});

	it('drops an id that could never be an authority, rather than serving an empty tree', () => {
		// "gpu box" or "gpu/box" would be percent-encoded or split by the URI layer,
		// and the failure a user sees is a folder that lists nothing — three steps
		// from the setting that caused it. The entry is refused, like a bad baseUrl.
		assert.deepEqual(normalizeServerEntries([{ id: 'gpu box', baseUrl: 'https://a:8790', token: 't' }]), []);
		assert.deepEqual(normalizeServerEntries([{ id: 'gpu/box', baseUrl: 'https://a:8790', token: 't' }]), []);
	});
});

describe('dialogsFromReply', () => {
	// `[]` and `undefined` are different answers, and only one of them is safe to fold as
	// "nothing is waiting": an app newer than its daemon, a refused route or a dead socket
	// would otherwise clear every blocked-agent question off the screen at the next hydrate.
	const cases: Array<[string, number, unknown, Array<Record<string, unknown>> | undefined]> = [
		['the daemon holds two', 200, { dialogs: [{ id: 'a' }, { id: 'b' }] }, [{ id: 'a' }, { id: 'b' }]],
		['the daemon holds none', 200, { dialogs: [] }, []],
		['a bare array, the shape other list routes answer with', 200, [{ id: 'a' }], [{ id: 'a' }]],
		['the route does not exist on an older daemon', 404, { error: '404 page not found' }, undefined],
		['the token was rotated', 401, { error: 'unauthorized' }, undefined],
		['the socket never opened', 0, { error: 'fetch failed' }, undefined],
		['a proxy returned HTML', 200, '<html>Access</html>', undefined],
		['a body with no dialogs key', 200, {}, undefined],
	];
	for (const [what, status, body, want] of cases) {
		it(`${what} → ${want === undefined ? 'unknown' : `${want.length} row(s)`}`, () => {
			assert.deepEqual(dialogsFromReply(status, body), want);
		});
	}
});

describe('readBulkReply — what one fleet-wide read means', () => {
	// Three answers, and the middle one is the beta channel's everyday case: an app newer
	// than its daemon. A 404 there is not "the agent has nothing to show you", and treating
	// it as an empty list empties the review queue for everyone who updates out of order.
	it('calls a 404 a fallback to the per-session routes, not an empty list', () => {
		assert.deepEqual(readBulkReply('changes', 404, { error: 'not found' }), { kind: 'fallback' });
	});

	it('keeps an empty list as a statement from the daemon', () => {
		assert.deepEqual(readBulkReply('changes', 200, { changes: [] }), { kind: 'list', items: [] });
	});

	it('reads a bare array as the list too', () => {
		assert.deepEqual(readBulkReply('components', 200, [{ id: 'c1' }]), { kind: 'list', items: [{ id: 'c1' }] });
	});

	for (const [what, status, body] of [
		['a 500', 500, { error: 'boom' }],
		['a refused request', 0, { error: 'not a route the panels may request' }],
		['a body with the wrong envelope', 200, { change: [] }],
	] as Array<[string, number, unknown]>) {
		it(`says nobody answered for ${what}`, () => {
			const read = readBulkReply('changes', status, body);
			assert.equal(read.kind, 'unknown');
		});
	}
});
