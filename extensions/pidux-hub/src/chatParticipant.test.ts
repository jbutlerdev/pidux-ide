/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assistantRowsFromRows, historyLinesFrom, historyWindow, imagesFromRequest, MAX_IMAGES,
  assistantTextFrom,
  modeForCommand,
  NO_TARGET_REPLY,
  runChatTurn,
  waitForReply,
  type ChatStream,
  type ChatTarget,
  type ChatTurnDeps,
  type TranscriptRow,
} from './chatParticipant.ts';
import type { HubEvent } from './types.ts';

const target: ChatTarget = { serverId: 'lab', sessionId: 's1', name: 'repo' };

function recorder(): ChatStream & { lines: string[]; notes: string[] } {
  const lines: string[] = [];
  const notes: string[] = [];
  return {
    lines,
    notes,
    progress: (v: string) => notes.push(v),
    markdown: (v: string) => lines.push(v),
  };
}

function deps(over: Partial<ChatTurnDeps> = {}): ChatTurnDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    target: () => target,
    prompt: async (_t, text) => {
      calls.push(`prompt:${text}`);
      return { status: 202 };
    },
    setMode: async (_t, mode) => {
      calls.push(`mode:${mode}`);
      return { status: 200 };
    },
    readTranscriptRows: async () => [],
    awaitReply: async () => 'the agent says hi',
    ...over,
  };
}

test('modeForCommand reads exactly the two commands we register', () => {
  const cases: Array<[string | undefined, 'auto' | 'involved' | undefined]> = [
    ['auto', 'auto'],
    ['involved', 'involved'],
    [undefined, undefined],
    ['', undefined],
    // vscode hands the command through verbatim; a typo is not a mode.
    ['Involved', undefined],
    ['involved ', undefined],
  ];
  for (const [command, want] of cases) {
    assert.equal(modeForCommand(command), want, `command ${String(command)}`);
  }
});

test('a chat with no session selected refuses instead of talking to nothing', async () => {
  const stream = recorder();
  const d = deps({ target: () => null });
  const outcome = await runChatTurn(d, 'hello', undefined, stream);
  assert.equal(outcome, 'no-target');
  assert.equal(stream.lines[0], NO_TARGET_REPLY);
  assert.match(stream.lines[0], /No session is selected/);
  assert.deepEqual(d.calls, [], 'nothing may reach the daemon without a target');
});

test('/involved switches the selected session rather than prompting it', async () => {
  const stream = recorder();
  const d = deps();
  const outcome = await runChatTurn(d, '', 'involved', stream);
  assert.equal(outcome, 'mode');
  assert.deepEqual(d.calls, ['mode:involved']);
  assert.match(stream.lines[0], /involved/);
});

test('/auto without a selection does not switch anything', async () => {
  const d = deps({ target: () => null });
  const outcome = await runChatTurn(d, '', 'auto', recorder());
  assert.equal(outcome, 'no-target');
  assert.deepEqual(d.calls, []);
});

test('a refused prompt is reported, not swallowed', async () => {
  // performFor answers { status: 0 } when the extension never sent anything, so
  // a `>= 400` test here would let "never sent" look like success.
  for (const status of [0, 400, 403, 500]) {
    const stream = recorder();
    const d = deps({ prompt: async () => ({ status, body: { error: 'no' } }) });
    const outcome = await runChatTurn(d, 'do a thing', undefined, stream);
    assert.equal(outcome, 'prompt-failed', `status ${status}`);
    assert.match(stream.lines[0], new RegExp(String(status)));
  }
});

test('an agent reply is painted as markdown', async () => {
  const stream = recorder();
  const outcome = await runChatTurn(deps({ awaitReply: async () => 'done: 3 tests pass' }), 'run the tests', undefined, stream);
  assert.equal(outcome, 'answered');
  assert.equal(stream.lines[0], 'done: 3 tests pass');
  assert.ok(stream.notes.length > 0, 'the user gets a progress line while waiting');
});

test('a silent agent produces a sentence, not a spinner', async () => {
  const stream = recorder();
  const outcome = await runChatTurn(deps({ awaitReply: async () => null }), 'hello', undefined, stream);
  assert.equal(outcome, 'timeout');
  assert.match(stream.lines[0], /did not answer/);
});

test('a cancelled turn says nothing', async () => {
  const stream = recorder();
  const outcome = await runChatTurn(deps({ awaitReply: async () => null }), 'hello', undefined, stream, () => true);
  assert.equal(outcome, 'cancelled');
  assert.deepEqual(stream.lines, []);
});

test('an empty prompt never reaches the daemon', async () => {
  const d = deps();
  const outcome = await runChatTurn(d, '   ', undefined, recorder());
  assert.equal(outcome, 'answered');
  assert.deepEqual(d.calls, []);
});

test('assistantTextFrom only accepts the agent finishing this session', () => {
  const frame = (over: Record<string, unknown>): HubEvent =>
    ({ type: 'message', session_id: 's1', data: over }) as unknown as HubEvent;
  const cases: Array<[HubEvent | undefined, string | null, string]> = [
    [frame({ role: 'assistant', text: 'hi' }), 'hi', 'flat row'],
    [frame({ entry: { role: 'assistant', text: 'nested' } }), 'nested', 'parsed entry'],
    [frame({ role: 'assistant', content: 'content field' }), 'content field', 'content instead of text'],
    [frame({ role: 'user', text: 'hi' }), null, 'the user’s own message'],
    [frame({ role: 'assistant', text: '   ' }), null, 'blank text is not a reply'],
    [frame({ role: 'assistant' }), null, 'no text at all'],
    [undefined, null, 'no frame'],
  ];
  for (const [ev, want, why] of cases) {
    assert.equal(assistantTextFrom(ev, 's1'), want, why);
  }
  // The session guard is the one that matters most: two sessions in one window
  // must not answer each other's questions.
  const other = { type: 'message', session_id: 'other', data: { role: 'assistant', text: 'hi' } } as unknown as HubEvent;
  assert.equal(assistantTextFrom(other, 's1'), null, 'a frame from another session');
});

interface Waiter {
  emit: (row: TranscriptRow) => void;
  unsubscribed: { value: boolean };
}

function waiter(texts: (string | TranscriptRow)[], opts: { cancelled?: () => boolean; socketText?: string; socketId?: string } = {}) {
  let cb: ((row: TranscriptRow) => void) | undefined;
  const unsubscribed = { value: false };
  let clock = 0;
  let slept = 0;
  return {
    unsubscribed,
    waiter: {
      onMessage: (fn: (row: TranscriptRow) => void) => {
        cb = fn;
        return () => {
          unsubscribed.value = true;
        };
      },
      readAssistantRows: async () => texts.map((t, i) => (typeof t === 'string' ? { id: `t${String(i)}`, text: t } : t)),
      isCancelled: () => opts.cancelled?.() ?? false,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
        slept += 1;
        // The socket's answer arrives on the first tick, as it would in life.
        if (opts.socketText !== undefined && slept === 1) {
          cb?.({ id: opts.socketId ?? 'socket', text: opts.socketText });
        }
      },
      deadlineMs: 30_000,
      pollMs: 1_000,
    },
  };
}

test('waitForReply takes the socket when it wins', async () => {
  const h = waiter(['old reply'], { socketText: 'from the socket' });
  assert.equal(await waitForReply(h.waiter), 'from the socket');
  assert.equal(h.unsubscribed.value, true, 'the subscription must not outlive the turn');
});

test('waitForReply falls back to the daemon transcript', async () => {
  // The socket missed the frame (reconnect, or answered before we subscribed);
  // the parsed transcript carries the same bytes.
  let reads = 0;
  const h = waiter([]);
  const wrapped = { ...h.waiter, readAssistantRows: async () => (reads++ < 1 ? [] : [{ id: 'n1', text: 'new answer' }]) };
  assert.equal(await waitForReply(wrapped), 'new answer');
});

test('waitForReply does not re-answer with the previous turn', async () => {
  // The baseline is the whole point: the transcript already holds turn one, so a
  // second turn that never gets a reply must time out, not repeat itself.
  const h = waiter(['turn one answer']);
  const got = await waitForReply({ ...h.waiter, deadlineMs: 3_000, pollMs: 1_000 });
  assert.equal(got, null);
});

test('waitForReply stops when the user cancels', async () => {
  const h = waiter([], { cancelled: () => true });
  assert.equal(await waitForReply(h.waiter), null);
  assert.equal(h.unsubscribed.value, true);
});

test('assistantTextsFromRows survives every shape the daemon has used', () => {
  const cases: Array<[unknown, string[], string]> = [
    [[{ role: 'assistant', text: 'flat' }], ['flat'], 'flat row'],
    [[{ entry: { role: 'assistant', text: 'nested' } }], ['nested'], 'parsed entry object'],
    [[{ text: '{"role":"assistant","text":"from jsonl"}' }], ['from jsonl'], 'raw jsonl line'],
    [[{ role: 'user', text: 'ask' }, { role: 'assistant', text: 'answer' }], ['answer'], 'only the agent'],
    [[{ role: 'assistant', content: 'content field' }], ['content field'], 'content instead of text'],
    [[{ role: 'assistant', text: '  ' }], [], 'blank is not a reply'],
    [{ changes: [] }, [], 'a body that is not a list'],
    [null, [], 'no body at all'],
  ];
  for (const [body, want, why] of cases) {
    assert.deepEqual(assistantRowsFromRows(body).map(r => r.text), want, why);
  }
});

/**
 * Captured from `GET /api/sessions/{id}/messages` on a daemon running real pi
 * (session "repo", 2026-12-16), not written to match an implementation. The row
 * carries the answer twice — flattened, and inside pi's jsonl record — and the
 * record's role sits at `entry.message.role`, not at `entry.role`. A parser that
 * preferred `entry` and looked for `role` on it dropped every row, and the chat
 * sat at "Waiting for the agent…" while the daemon had already answered.
 */
const REAL_ROW = {
	entry_id: '158c5053',
	role: 'assistant',
	text: '\n\npong',
	ts: '2026-12-17T03:54:34.450Z',
	rowid: 171124,
	entry: {
		type: 'message',
		id: '158c5053',
		parentId: '5e9cae92',
		timestamp: '2026-12-17T03:54:34.450Z',
		message: {
			role: 'assistant',
			content: [
				{ type: 'thinking', thinking: 'The user is asking for a response that says exactly "pong".', thinkingSignature: 'reasoning' },
				{ type: 'text', text: '\n\npong' },
			],
			api: 'openai-completions',
			provider: 'spark',
			model: 'qwen3.8-sglang',
		},
	},
};

test('the row the daemon really sends yields the answer and not the thinking', () => {
	const texts = assistantRowsFromRows([REAL_ROW]).map(r => r.text);
	assert.deepEqual(texts, ['\n\npong'], 'the answer, exactly once');
	assert.ok(!texts.some(t => t.includes('thinking') || t.includes('reasoning')), 'private scratch work stays out of the chat');
});

test('the same record off the socket is the same answer', () => {
	const frame = { type: 'message', session_id: 's1', data: REAL_ROW } as unknown as HubEvent;
	assert.equal(assistantTextFrom(frame, 's1'), '\n\npong');
	assert.equal(assistantTextFrom(frame, 'other-session'), null, 'a reply for another session is not this one');
});

test('a row whose role only exists inside the jsonl record still counts', () => {
	const nested = { entry_id: 'x', text: '', entry: { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'nested only' }] } } };
	assert.deepEqual(assistantRowsFromRows([nested]).map(r => r.text), ['nested only']);
	const notAssistant = { entry_id: 'y', text: 'hi', entry: { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } } };
	assert.deepEqual(assistantRowsFromRows([notAssistant]).map(r => r.text), [], 'the user echoing back is not an answer');
});

// ─── when the answer arrived before the wait did ────────────────

test('the baseline is read before the prompt, so a fast agent is still answered', async () => {
  // The order is the whole test. A model that replies inside the second the POST
  // returns is already in the transcript when the wait starts; if the baseline is
  // taken then, their answer is filed under "was already here" and the chat waits
  // out the deadline on a session that has plainly answered. The session list
  // showed the reply while the chat spun — that is this bug.
  const order: string[] = [];
  const rows: TranscriptRow[] = [{ id: 'r1', text: 'an old answer' }];
  const stream = recorder();
  const d = deps({
    prompt: async () => {
      order.push('prompt');
      rows.push({ id: 'r2', text: 'pong' }); // the agent is quick
      return { status: 202 };
    },
    readTranscriptRows: async () => {
      order.push('baseline');
      return [rows[0]]; // what was there when the question was asked
    },
    awaitReply: async (_t, _c, baseline) => {
      order.push('wait');
      const fresh = rows.find(r => !baseline.some(b => b.id === r.id));
      return fresh?.text ?? null;
    },
  });
  const outcome = await runChatTurn(d, 'say pong', undefined, stream, () => false);
  assert.deepEqual(order, ['baseline', 'prompt', 'wait'], 'ask, then compare against what came before');
  assert.equal(outcome, 'answered');
  assert.deepEqual(stream.lines, ['pong'], 'the fast answer reaches the chat, not just the session list');
});

test('an agent that adds nothing new is a timeout, not an answer', async () => {
  const stream = recorder();
  const d = deps({
    readTranscriptRows: async () => [{ id: 'r1', text: 'history only' }],
    awaitReply: async (_t, _c, baseline) => baseline.some(b => b.id === 'r1') ? null : 'history only',
  });
  assert.equal(await runChatTurn(d, 'hello', undefined, stream, () => false), 'timeout');
  assert.equal(stream.lines.length, 1, 'it says so once, in one sentence');
});

test('waitForReply compares against the baseline it was given, not a fresh read', async () => {
  const waiter = (baselineRows?: TranscriptRow[]) => ({
    onMessage: () => () => undefined,
    readAssistantRows: async () => [{ id: 'r1', text: 'old' }, { id: 'r2', text: 'the answer' }],
    baselineRows,
    isCancelled: () => false,
    now: (() => { let t = 0; return () => (t += 1000); })(),
    sleep: async () => undefined,
  });
  // The baseline is what was there when the question was asked ('old'); the poll
  // then returns both, and the new one must still count as an answer.
  assert.equal(await waitForReply(waiter([{ id: 'r1', text: 'old' }])), 'the answer');
  // Without one, the first read doubles as the baseline and nothing can be new.
  // That is the shape the bug lived in, so it stays asserted rather than deleted.
  assert.equal(await waitForReply(waiter(undefined)), null);
});

// ─── an agent that says the same thing twice ────────────────────

/** The row shape `GET /api/sessions/{id}/messages` really returns (live daemon). */
const row = (id: string, text: string): Record<string, unknown> => ({
	entry_id: id,
	role: 'assistant',
	text,
	entry: { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }] } },
});

test('a repeated answer is still a new answer', async () => {
	// Ask a session "reply with exactly pong" twice and the second reply is the
	// same string as the first. Judging freshness by text throws it away, and the
	// chat hangs on a session that has answered — which is how this was found.
	const first = assistantRowsFromRows([row('a1', 'pong'), row('a2', 'pong')]);
	assert.deepEqual(first.map(r => r.id), ['a1', 'a2'], 'two rows, two identities');
	const second = assistantRowsFromRows([row('a1', 'pong'), row('a2', 'pong'), row('a3', 'pong')]);
	const baseline = first.map(r => r.id);
	const fresh = second.find(r => !baseline.includes(r.id));
	assert.equal(fresh?.text, 'pong', 'the repeat arrives');
	assert.equal(fresh?.id, 'a3');
});

test('rows without an id from the daemon still get a stable one', () => {
	const rows = assistantRowsFromRows([{ role: 'assistant', text: 'one' }, { role: 'assistant', text: 'two' }]);
	assert.deepEqual(rows.map(r => r.id), ['#0', '#1']);
	const byRowid = assistantRowsFromRows([{ rowid: 99, role: 'assistant', text: 'one' }]);
	assert.equal(byRowid[0]?.id, '99', 'the daemon’s own row id wins');
});

// The daemon stores pi's record with the role on entry.message.role and the words
// in content[] parts, thinking and text side by side. A parser that looks for the
// role on the row itself drops the whole conversation — the bug that made the chat
// pane look empty while the agent had answered.
test('historyLinesFrom: both roles, thinking left out, shapes tolerated', () => {
	const cases: readonly { readonly name: string; readonly body: unknown; readonly want: readonly string[] }[] = [
		{
			name: 'pi records, thinking included',
			body: [{ message: { role: 'user', content: [{ type: 'text', text: 'hello there' }] } },
			{ message: { role: 'assistant', content: [{ type: 'thinking', text: 'private scratch' }, { type: 'text', text: 'pong' }] } }],
			want: ['you:hello there', 'agent:pong'],
		},
		{ name: 'flattened rows', body: [{ role: 'user', text: 'a question' }, { role: 'assistant', text: 'an answer' }], want: ['you:a question', 'agent:an answer'] },
		{ name: 'system rows are not conversation', body: [{ role: 'system', text: 'preamble' }], want: [] },
		{ name: 'thinking only contributes nothing', body: [{ role: 'assistant', content: [{ type: 'thinking', text: 'only thinking' }] }], want: [] },
		{ name: 'wrapped body', body: { messages: [{ role: 'assistant', text: 'wrapped' }] }, want: ['agent:wrapped'] },
		{
			name: 'entry arrives JSON-encoded, as the daemon stores it',
			body: [{ entry_id: 7, entry: JSON.stringify({ message: { role: 'assistant', content: [{ type: 'thinking', text: 'scratch' }, { type: 'text', text: 'pong' }] } }) }],
			want: ['agent:pong'],
		},
		{ name: 'junk tolerated', body: [null, 3, 'x', {}], want: [] },
	];
	for (const c of cases) {
		assert.deepStrictEqual(historyLinesFrom(c.body).map(l => `${l.who}:${l.text}`), c.want, c.name);
	}
});

test('historyWindow: a long conversation is truncated, and says how much', () => {
	const many = Array.from({ length: 10 }, (_, i) => ({ who: 'agent' as const, text: `m${String(i)}` }));
	assert.strictEqual(historyWindow(many, 60).omitted, 0);
	const cut = historyWindow(many, 4);
	assert.strictEqual(cut.omitted, 6);
	assert.deepStrictEqual(cut.shown.map(l => l.text), ['m6', 'm7', 'm8', 'm9'], 'the recent messages are the ones worth showing');
});

test('imagesFromRequest: every shape vscode hands over, and nothing else', () => {
	const cases: readonly { readonly name: string; readonly refs: readonly unknown[]; readonly want: readonly string[] }[] = [
		{ name: 'data URI', refs: [{ value: 'data:image/png;base64,QUJD' }], want: ['image/png:QUJD'] },
		{ name: 'mimeType + data', refs: [{ value: { mimeType: 'image/jpeg', data: 'x' } }], want: ['image/jpeg:x'] },
		{ name: 'mime spelled mime', refs: [{ value: { mime: 'image/webp', data: 'y' } }], want: ['image/webp:y'] },
		{ name: 'raw bytes', refs: [{ value: { mimeType: 'image/png', data: new Uint8Array([65, 66, 67]) } }], want: ['image/png:QUJD'] },
		{ name: 'fields flat on the reference', refs: [{ mimeType: 'image/gif', data: 'g' }], want: ['image/gif:g'] },
		{ name: 'not an image is skipped', refs: [{ value: { mimeType: 'text/plain', data: 'hello' } }], want: [] },
		{ name: 'no mime is not an image', refs: [{ value: { data: 'nope' } }], want: [] },
				{ name: 'oversized payload is dropped, not forwarded', refs: [{ value: { mimeType: 'image/png', data: 'A'.repeat(12 * 1024 * 1024) } }], want: [] },
		{ name: 'oversized raw bytes are dropped before encoding', refs: [{ value: { mimeType: 'image/png', data: new Uint8Array(9 * 1024 * 1024) } }], want: [] },
		{ name: 'a type the daemon refuses is dropped here, not failed there', refs: [{ value: { mimeType: 'image/tiff', data: 'x' } }], want: [] },
		{ name: 'image/* that is not on the list is not enough', refs: [{ value: { mimeType: 'image/svg+xml', data: 'x' } }], want: [] },
		{ name: 'junk tolerated', refs: [null, 3, 'x', {}], want: [] },
	];
	for (const c of cases) {
		assert.deepStrictEqual(imagesFromRequest(c.refs).map(i => `${i.mimeType}:${i.data}`), c.want, c.name);
	}
});

test('imagesFromRequest stops at the cap rather than at the sender\'s patience', () => {
	const many = Array.from({ length: 12 }, () => ({ value: { mimeType: 'image/png', data: 'A' } }));
		assert.strictEqual(imagesFromRequest(many).length, MAX_IMAGES);
	// Never stricter than the server: dropping a picture the agent would have seen is
	// a silent loss, so the client's ceiling has to be the daemon's.
	assert.ok(MAX_IMAGES >= 8, 'the daemon takes 8 images; the client must not take fewer');
});

test('a turn carries its pictures to the session, not only its words', async () => {
	// Parsing attachments and then dropping them on the way to the bridge is the
	// failure this pins: the human would see their image accepted by the pane and
	// the agent would answer a question about a picture it never received.
	const seen: { readonly text: string; readonly images: readonly DaemonImage[] | undefined }[] = [];
	const deps = {
		target: () => ({ serverId: 'demo', sessionId: 's1' }),
		prompt: (_t: unknown, text: string, images?: readonly DaemonImage[]) => {
			seen.push({ text, images });
			return Promise.resolve({ status: 202 });
		},
		setMode: () => Promise.resolve({ status: 200 }),
		awaitReply: () => Promise.resolve(undefined),
		readTranscriptRows: () => Promise.resolve([]),
	} as unknown as ChatTurnDeps;
	const stream = { markdown: () => undefined, progress: () => undefined } as unknown as ChatStream;
	await runChatTurn(deps, 'what is in this picture?', undefined, stream, () => false,
		[{ type: 'image', data: 'QUJD', mimeType: 'image/png' }]);
	assert.strictEqual(seen.length, 1, 'the prompt went out exactly once');
	assert.deepStrictEqual(seen[0].images?.map(i => `${i.type}:${i.mimeType}:${i.data}`), ['image:image/png:QUJD']);
});

test('waitForReply refuses a frame whose answer the conversation already has', async () => {
  // The bug this pins, seen on screen: a question the agent answered "hi back" was
  // rendered with the *previous* turn's "pong", because the socket path accepted any
  // frame while the transcript path had a baseline rule. A frame already in the
  // conversation is not an answer to this question.
  const h = waiter([{ id: 'p1', text: 'pong' }], { socketText: 'pong', socketId: 'p1' });
  assert.equal(await waitForReply(h.waiter), null, 'a stale frame must not end the wait');
  assert.equal(h.unsubscribed.value, true, 'and the subscription still has to be cleaned up');
});

test('waitForReply still takes a frame that is genuinely new', async () => {
  const h = waiter([{ id: 'p1', text: 'pong' }], { socketText: 'hi back', socketId: 'n1' });
  assert.equal(await waitForReply(h.waiter), 'hi back');
});
