/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assistantTextFrom,
  assistantTextsFromRows,
  modeForCommand,
  NO_TARGET_REPLY,
  runChatTurn,
  waitForReply,
  type ChatStream,
  type ChatTarget,
  type ChatTurnDeps,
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
  emit: (text: string) => void;
  unsubscribed: { value: boolean };
}

function waiter(texts: string[], opts: { cancelled?: () => boolean; socketText?: string } = {}) {
  let cb: ((text: string) => void) | undefined;
  const unsubscribed = { value: false };
  let clock = 0;
  let slept = 0;
  return {
    unsubscribed,
    waiter: {
      onMessage: (fn: (text: string) => void) => {
        cb = fn;
        return () => {
          unsubscribed.value = true;
        };
      },
      readAssistantTexts: async () => texts,
      isCancelled: () => opts.cancelled?.() ?? false,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
        slept += 1;
        // The socket's answer arrives on the first tick, as it would in life.
        if (opts.socketText !== undefined && slept === 1) {
          cb?.(opts.socketText);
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
  const wrapped = { ...h.waiter, readAssistantTexts: async () => (reads++ < 1 ? [] : ['new answer']) };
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
    assert.deepEqual(assistantTextsFromRows(body), want, why);
  }
});
