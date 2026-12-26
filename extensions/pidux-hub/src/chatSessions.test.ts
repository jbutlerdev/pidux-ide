/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	freshApplies, FRESH_ASK_MS,
  chatFallbackTarget,
  conversationKey,
  keyFromText,
  MAX_BINDINGS,
  newestChatSessionIn,
  promptableIds,
  pruneBindings,
  resolveBinding,
  shouldAskTheBox,
  type Binding,
} from './chatSessions.js';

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

test('the first turn has to be nameable from the sentence alone', () => {
	// On the turn that starts a conversation, `context.history` is still empty — the key can
	// only come from the request text. If the two encodings disagree by a character, the
	// binding is written under one name and looked up under another, and the reloaded window
	// starts a brand new agent instead of resuming. That is the exact bug this pins.
	const said = 'Remember this word exactly: pidux7c3k9x. Now reply with exactly: ready4f2a';
	assert.equal(keyFromText(said), conversationKey([{ prompt: said }]));
	assert.equal(keyFromText('   collapse   this   '), keyFromText('collapse this'));
	assert.equal(keyFromText('   '), '');
});

test('a workspace does not remember every chat it ever had', () => {
	const store: Record<string, Binding> = {};
	for (let i = 0; i < MAX_BINDINGS + 40; i++) {
		store[`k${String(i)}`] = B('beta', `s${String(i)}`);
	}
	const kept = pruneBindings(store);
	assert.equal(Object.keys(kept).length, MAX_BINDINGS);
	assert.ok(kept.k239, 'the recent conversations survive');
	assert.equal(kept.k3, undefined, 'the oldest are what go');
});

test('a workspace under the cap is left exactly as it was', () => {
	const store = { hello: B('beta', 'one') };
	assert.deepEqual(pruneBindings(store), store, 'no copy, no reordering, nothing to notice');
});

const B = (serverId: string, sessionId: string): Binding => ({ serverId, sessionId });

test('a remembered conversation keeps its own session, whatever the rail is pointing at', () => {
	const mine = B('beta', 'sess-mine');
	const r = resolveBinding({ binding: mine, bindingAlive: true, aim: B('beta', 'sess-other'), started: false });
	assert.equal(r.kind, 'bound');
	assert.deepEqual(r.kind === 'bound' ? r.binding : null, mine);
});

test('a remembered conversation whose session died gets a new one rather than a dead input box', () => {
	const r = resolveBinding({ binding: B('beta', 'gone'), bindingAlive: false, aim: null, started: false });
	assert.equal(r.kind, 'create');
	assert.match(r.why, /no longer known|gone|lost/i);
});

test('when nobody asked whether the session is alive, the record is trusted', () => {
	// A fresh window asks once; a mid-conversation turn should not fan out a daemon request
	// per keystroke, so "unknown" has to mean "carry on with what is written down".
	const r = resolveBinding({ binding: B('beta', 'x'), aim: null, started: false });
	assert.equal(r.kind, 'bound');
});

test('a first turn joins the session the panel is aimed at', () => {
	// Clicking a running session and then typing at it is the obvious gesture; the binding
	// then pins it, so reloading does not silently move the chat to another agent.
	const aimed = B('beta', 'running');
	const r = resolveBinding({ aim: aimed, started: true });
	assert.equal(r.kind, 'aim');
	assert.deepEqual(r.kind === 'aim' ? r.binding : null, aimed);
});

test('a first turn with nothing aimed gets its own session', () => {
	const r = resolveBinding({ aim: null, started: true });
	assert.equal(r.kind, 'create');
});

test('a reloaded window goes back to the agent this window was talking to, not to the rail', () => {
	// The pane comes back blank, so the conversation cannot name itself: the slot is the only
	// record of who it was talking to. Without it, reopening the window and typing hands you a
	// fresh agent with no memory — while the old one is still sitting there holding the answer.
	const before = B('beta', 'was-answering-me');
	const r = resolveBinding({ slot: before, slotAlive: true, aim: B('beta', 'whatever-the-rail-selects'), started: true });
	assert.equal(r.kind, 'bound');
	assert.deepEqual(r.kind === 'bound' ? r.binding : null, before);
});

test('a conversation binding outranks the workspace slot', () => {
	const r = resolveBinding({ binding: B('beta', 'mine'), bindingAlive: true, slot: B('beta', 'someone-elses'), slotAlive: true, aim: null, started: false });
	assert.equal(r.kind === 'bound' ? r.binding.sessionId : '', 'mine');
});

test('a dead slot does not hand the chat to the rail either', () => {
	const r = resolveBinding({ slot: B('beta', 'gone'), slotAlive: false, aim: B('beta', 'selected-now'), started: true });
	assert.equal(r.kind, 'create');
});

test('an unknown slot is trusted the way an unknown binding is', () => {
	const r = resolveBinding({ slot: B('beta', 'x'), aim: null, started: true });
	assert.equal(r.kind, 'bound');
});

test('a conversation already under way with nothing on record gets its own session', () => {
	// The rail may be pointing at anything by now. Moving an ongoing chat to it would be the
	// same switcheroo the binding exists to prevent, just arriving as a recovery.
	const r = resolveBinding({ binding: undefined, aim: B('beta', 'whatever-is-selected'), started: false });
	assert.equal(r.kind, 'create', 'it gets a session of its own instead of inheriting the selection');
});

test('a binding written down for another conversation is not this one', () => {
	const r = resolveBinding({ binding: undefined, aim: null, started: false });
	assert.equal(r.kind, 'create');
});

test('a binding whose server vanished is not a binding either', () => {
	// "alive" is decided by asking the server it names, so a server that dropped off the
	// fleet has to come back as unknown/false rather than be trusted on the strength of a name.
	const r = resolveBinding({ binding: B('stale-box', 'x'), bindingAlive: false, aim: B('beta', 'y'), started: false });
	assert.equal(r.kind, 'create', 'and it must not fall back to the aim, which would move the conversation to another agent mid-chat');
});

test('a pidux workspace folder names the daemon and the directory it means', () => {
	// `fsPath` of `pidux://beta/repo` is `/beta/repo` — a path on nobody's machine, which the
	// daemon refuses, and the empty-state button that says "ask about this workspace" answers
	// with nothing. The authority is the server; the path is the cwd.
	const t = chatFallbackTarget({ scheme: 'pidux', authority: 'beta', path: '/home/jbutler/repo' }, ['other']);
	assert.deepEqual(t, { serverId: 'beta', cwd: '/home/jbutler/repo' });
});

test('a local folder goes to the only server there is', () => {
	const t = chatFallbackTarget({ scheme: 'file', authority: '', path: '/home/jbutler/repo' }, ['beta']);
	assert.deepEqual(t, { serverId: 'beta', cwd: '/home/jbutler/repo' });
});

test('a folder that names no daemon starts no session', () => {
	assert.equal(chatFallbackTarget({ scheme: 'pidux', authority: '', path: '/repo' }, ['beta']), null);
	assert.equal(chatFallbackTarget({ scheme: 'file', authority: '', path: '/repo' }, []), null);
});

// The probe that decides whether a chat keeps its agent is the one piece of this feature that
// talks to the daemon, and it is where the feature died: `GET /api/sessions` answers with a bare
// array, the probe read `body.sessions`, and every binding was judged dead on every message.
test('the fleet list is read as the bare array the daemon actually sends', () => {
	const ids = promptableIds([{ id: 'a', mode: 'hosted' }, { id: 'b', mode: 'hosted' }], 200);
	assert.ok(ids);
	assert.equal(ids.has('a') && ids.has('b'), true);
});

test('an envelope is tolerated rather than trusted away', () => {
	const ids = promptableIds({ sessions: [{ id: 'a', mode: 'hosted' }] }, 200);
	assert.ok(ids?.has('a'));
});

test('an unanswered read is nobody at home, not an empty room', () => {
	// A tunnel blip that reads as "your agent is gone" throws away a live conversation — and
	// with two daemons configured, it hands the conversation to the other machine.
	assert.equal(promptableIds([], 0), undefined);
	assert.equal(promptableIds([], 401), undefined);
	assert.equal(promptableIds(undefined, 503), undefined);
	assert.equal(promptableIds('not rows', 200), undefined);
});

test('an adopted transcript is not somebody you can talk to', () => {
	// The sweep adopts every pi transcript as a `history` row. It has a record and no process:
	// a prompt to it is a 409 forever, so a chat must never be bound to one.
	const ids = promptableIds([{ id: 'live', mode: 'hosted' }, { id: 'adopted', mode: 'history' }], 200);
	assert.equal(ids?.has('live'), true);
	assert.equal(ids?.has('adopted'), false);
});

// A reloaded (or crashed) window loses its workspace note of which agent the Chat pane was
// having, and a fresh agent that never heard the earlier turns answers "I don't know what you
// mean" to a conversation the person is still in. The box records the agents it started and where,
// so it is the durable copy of that fact — subject to these rules.
test('the durable slot is the newest agent started in this folder', () => {
  // The daemon's own list arrives newest-first, which would let a comparator that does nothing
  // still return the newest row by accident. Both orders are asserted so the comparator has to be
  // the thing doing the work — the first version of this function compared `lastActivity`, a field
  // the wire has never carried, so every date parsed to 0 and the test passed on luck.
  const rows = [
    { id: 'new', mode: 'hosted', cwd: '/repo', serverId: 'beta', last_active_at: '2026-12-25T10:00:00Z' },
    { id: 'old', mode: 'hosted', cwd: '/repo', serverId: 'beta', last_active_at: '2026-12-01T10:00:00Z' },
  ];
  assert.deepEqual(newestChatSessionIn(rows, '/repo', 'beta'), { serverId: 'beta', sessionId: 'new' });
  assert.deepEqual(newestChatSessionIn([...rows].reverse(), '/repo', 'beta'), { serverId: 'beta', sessionId: 'new' });
  // A row with no usable date must not win over one that has it.
  assert.deepEqual(newestChatSessionIn([
    { id: 'undated', mode: 'hosted', cwd: '/repo', serverId: 'beta' },
    { id: 'dated', mode: 'hosted', cwd: '/repo', serverId: 'beta', created_at: '2026-12-01T10:00:00Z' },
  ], '/repo', 'beta'), { serverId: 'beta', sessionId: 'dated' });
});

test('a transcript with nobody behind it is not somebody to return to', () => {
  // The sweep adopts every pi transcript on the box as a `history` row. Prompting one is a 409
  // forever, so "the most recent record in this folder" is not good enough — mode decides.
  const rows = [
    { id: 'agent', mode: 'hosted', cwd: '/repo', serverId: 'beta', last_active_at: '2026-12-01T10:00:00Z' },
    { id: 'adopted', mode: 'history', cwd: '/repo', serverId: 'beta', last_active_at: '2026-12-25T10:00:00Z' },
  ];
  assert.deepEqual(newestChatSessionIn(rows, '/repo', 'beta'), { serverId: 'beta', sessionId: 'agent' });
});

test('another folder, or another box, is another conversation', () => {
  const rows = [
    { id: 'elsewhere', mode: 'hosted', cwd: '/other', serverId: 'beta', last_active_at: '2026-12-25T10:00:00Z' },
    { id: 'other-box', mode: 'hosted', cwd: '/repo', serverId: 'gpu', last_active_at: '2026-12-25T10:00:00Z' },
  ];
  assert.equal(newestChatSessionIn(rows, '/repo', 'beta'), null);
  assert.equal(newestChatSessionIn([], '/repo', 'beta'), null);
});

// The durable slot is a guess about which agent a folder was having, so the rule for consulting it
// is the rule that stops a guess from outranking something better. These four cases are the
// difference between "the reopened window finds its agent" and "a follow-up question wanders off to
// an unrelated agent" — a failure this file exists to prevent, which the wiring once shipped.
test('the box is asked only when nothing better is known', () => {
  const ok = { kind: 'create' as const, fresh: false, hasSlot: false, hasFolder: true };
  assert.equal(shouldAskTheBox(ok), true);
  // The person clicked a row that can answer: that is what they are looking at.
  assert.equal(shouldAskTheBox({ ...ok, kind: 'aim' }), false);
  assert.equal(shouldAskTheBox({ ...ok, kind: 'bound' }), false);
  // `/new` asked for a different agent; the window's own note is more specific than a guess.
  assert.equal(shouldAskTheBox({ ...ok, fresh: true }), false);
  assert.equal(shouldAskTheBox({ ...ok, hasSlot: true }), false);
  // No folder means no directory, so there is nothing to ask about.
  assert.equal(shouldAskTheBox({ ...ok, hasFolder: false }), false);
});

// `/new` is the only thing a person has to leave an agent, and it arrives looking exactly like a
// continued conversation: same Chat tab, same remembered binding. If the binding is consulted
// first, the message after `/new` goes back to the agent that was just dismissed — the proof caught
// it doing precisely that.
test('/new outranks the conversation\'s own binding and the window slot', () => {
  const bound = { serverId: 'beta', sessionId: 'old-agent' };
  const got = resolveBinding({
    binding: bound,
    bindingAlive: true,
    slot: bound,
    slotAlive: true,
    aim: { serverId: 'beta', sessionId: 'clicked' },
    started: false,
    fresh: true,
  });
  assert.equal(got.kind, 'create');
  // …and only for that message: the next one, which did not ask, is bound again.
  assert.equal(resolveBinding({ binding: bound, bindingAlive: true, started: false }).kind, 'bound');
});

// [Test] freshApplies: the one-shot "not this agent" is a rule with three cases — the conversation
// it was said in, a window-local guess from the command palette, and time. Table-driven because the
// interesting part is which of the three lets it through, and each row is a bug someone could ship.
test('freshApplies honours the conversation it was said in, a palette guess, and the clock', () => {
	const at = 1_700_000_000_000;
	const cases: Array<{ name: string; ask: FreshAsk | undefined; key: string; now: number; want: boolean }> = [
		{ name: 'no ask', ask: undefined, key: 'remember this word', now: at, want: false },
		{ name: 'same conversation', ask: { key: 'remember this word', at }, key: 'remember this word', now: at + 1000, want: true },
		{ name: 'another tab typed next', ask: { key: 'remember this word', at }, key: 'some other sentence', now: at + 1000, want: false },
		{ name: 'at the horizon', ask: { key: 'a', at }, key: 'a', now: at + FRESH_ASK_MS, want: true },
		{ name: 'one ms too late', ask: { key: 'a', at }, key: 'a', now: at + FRESH_ASK_MS + 1, want: false },
		// The palette is handed no chat context, so its key is a guess taken from whatever this
		// window sent last — which after a crash is the previous turn, not the one coming next.
		{ name: 'palette guess, different conversation', ask: { key: 'previous turn', at, anyKey: true }, key: 'the next question', now: at + 5000, want: true },
		{ name: 'palette guess, expired', ask: { key: 'previous turn', at, anyKey: true }, key: 'the next question', now: at + FRESH_ASK_MS + 1, want: false },
		{ name: 'empty key is still a key', ask: { key: '', at }, key: 'anything', now: at + 1000, want: false },
	];
	for (const c of cases) {
		assert.equal(freshApplies(c.ask, c.key, c.now), c.want, c.name);
	}
});

