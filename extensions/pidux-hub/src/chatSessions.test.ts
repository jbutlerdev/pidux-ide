/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationKey, resolveBinding, type Binding } from './chatSessions.js';

// The shape vscode.d.ts declares: a human turn is a ChatRequestTurn (it has `prompt`), an
// agent turn is a ChatResponseTurn (it has `response`, no prompt, and no role on either).
const user = (prompt: string) => ({ prompt });
const assistant = (text: string) => ({ response: [{ value: { value: text } }] });

test('conversationKey: nothing has been said, so there is nothing to resume', () => {
	assert.equal(conversationKey([]), '');
});

test('conversationKey: the first thing the person typed names the conversation', () => {
	assert.equal(conversationKey([user('  fix   the\n  flake  ')]), `${'fix the flake'.length}\u0000fix the flake`);
});

test('conversationKey: the agent talking does not name anything', () => {
	assert.equal(conversationKey([assistant('sure'), assistant('anything else?')]), '');
});

test('conversationKey: later turns never move the name', () => {
	const first = [user('rename the file'), assistant('done'), user('and now the test?')];
	assert.equal(conversationKey(first), conversationKey([user('rename the file')]));
});

test('conversationKey: two chats that start with the same 160 characters are still two chats', () => {
	const shared = 'a'.repeat(200);
	const a = [user(shared)];
	const b = [user(`${shared}b`)];
	assert.notEqual(conversationKey(a), conversationKey(b), 'the length prefix is what keeps a truncated key honest');
	assert.ok(conversationKey(a).length < 200, 'and the key stays short enough to be a storage key');
});

test('conversationKey: a turn that is not text does not become the identity', () => {
	assert.equal(conversationKey([{}, user('real question')]), `${'real question'.length}\u0000real question`);
	assert.equal(conversationKey([{ prompt: 42 }]), '');
});

const B = (serverId: string, sessionId: string): Binding => ({ serverId, sessionId });

test('a remembered conversation keeps its own session, whatever the rail is pointing at', () => {
	const mine = B('beta', 'sess-mine');
	const r = resolveBinding({ key: '5\u0000hello', binding: mine, bindingAlive: true, aim: B('beta', 'sess-other') });
	assert.equal(r.kind, 'bound');
	assert.deepEqual(r.kind === 'bound' ? r.binding : null, mine);
});

test('a remembered conversation whose session died gets a new one rather than a dead input box', () => {
	const r = resolveBinding({ key: '5\u0000hello', binding: B('beta', 'gone'), bindingAlive: false, aim: null });
	assert.equal(r.kind, 'create');
	assert.match(r.why, /no longer known|gone|lost/i);
});

test('when nobody asked whether the session is alive, the record is trusted', () => {
	// A fresh window asks once; a mid-conversation turn should not fan out a daemon request
	// per keystroke, so "unknown" has to mean "carry on with what is written down".
	const r = resolveBinding({ key: '5\u0000hello', binding: B('beta', 'x'), aim: null });
	assert.equal(r.kind, 'bound');
});

test('a brand-new conversation joins the session the panel is aimed at', () => {
	// Clicking a running session and then typing at it is the obvious gesture; the binding
	// then pins it, so reloading does not silently move the chat to another agent.
	const aimed = B('beta', 'running');
	const r = resolveBinding({ key: '', aim: aimed });
	assert.equal(r.kind, 'aim');
	assert.deepEqual(r.kind === 'aim' ? r.binding : null, aimed);
});

test('a brand-new conversation with nothing aimed gets its own session', () => {
	const r = resolveBinding({ key: '', aim: null });
	assert.equal(r.kind, 'create');
});

test('a binding written down for another conversation is not this one', () => {
	const r = resolveBinding({ key: '5\u0000hello', binding: undefined, aim: null });
	assert.equal(r.kind, 'create');
});

test('a binding whose server vanished is not a binding either', () => {
	// "alive" is decided by asking the server it names, so a server that dropped off the
	// fleet has to come back as unknown/false rather than be trusted on the strength of a name.
	const r = resolveBinding({ key: '5\u0000hello', binding: B('stale-box', 'x'), bindingAlive: false, aim: B('beta', 'y') });
	assert.equal(r.kind, 'create', 'and it must not fall back to the aim, which would move the conversation to another agent mid-chat');
});
