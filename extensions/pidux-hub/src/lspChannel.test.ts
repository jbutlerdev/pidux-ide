/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Tests for lspChannel — request/response routing over an injected socket.
 * No websocket, no daemon, no language server: the whole point of the seam.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LspChannel, LspChannelClosed, LspRequestError, type ChannelSocket } from './lspChannel.ts';

class FakeSocket implements ChannelSocket {
  sent: string[] = [];
  closed = 0;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev?: unknown) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;

  send(data: string): void { this.sent.push(data); }
  close(): void { this.closed++; }

  /** What the client actually put on the wire, parsed. */
  frames(): any[] { return this.sent.map((s) => JSON.parse(s)); }

  deliver(msg: unknown): void { this.onmessage?.({ data: typeof msg === 'string' ? msg : JSON.stringify(msg) }); }
}

function channel(opts = {}) {
  const ws = new FakeSocket();
  const timers: Array<{ fn: () => void; ms: number; id: number }> = [];
  let nextTimer = 1;
  const ch = new LspChannel(ws, {
    setTimeout: (fn, ms) => { const t = { fn, ms, id: nextTimer++ }; timers.push(t); return t.id; },
    clearTimeout: (h) => { const i = timers.findIndex((t) => t.id === h); if (i >= 0) { timers.splice(i, 1); } },
    ...opts,
  });
  const fire = (ms: number) => { for (const t of [...timers]) { if (t.ms <= ms) { timers.splice(timers.indexOf(t), 1); t.fn(); } } };
  return { ws, ch, timers, fire };
}

describe('LspChannel requests', () => {
  it('sends a bare jsonrpc frame with our own id and resolves the matching response', async () => {
    const { ws, ch } = channel();
    const p = ch.request('textDocument/hover', { a: 1 });
    assert.deepEqual(ws.frames(), [{ jsonrpc: '2.0', id: 1, method: 'textDocument/hover', params: { a: 1 } }]);
    ws.deliver({ jsonrpc: '2.0', id: 1, result: { contents: 'hi' } });
    assert.deepEqual(await p, { contents: 'hi' });
    assert.equal(ch.inFlight, 0);
  });

  it('routes out-of-order responses to the right caller', async () => {
    const { ws, ch } = channel();
    const a = ch.request('a');
    const b = ch.request('b');
    const c = ch.request('c');
    ws.deliver({ jsonrpc: '2.0', id: 3, result: 'C' });
    ws.deliver({ jsonrpc: '2.0', id: 1, result: 'A' });
    ws.deliver({ jsonrpc: '2.0', id: 2, result: 'B' });
    assert.deepEqual(await Promise.all([a, b, c]), ['A', 'B', 'C']);
  });

  it(`rejects with the server's error code`, async () => {
    const { ws, ch } = channel();
    const p = ch.request('boom');
    ws.deliver({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'unknown' } });
    await assert.rejects(p, (err: unknown) =>
      err instanceof LspRequestError && err.code === -32601 && /unknown/.test(err.message));
  });

  it('ignores keepalive and non-jsonrpc frames instead of mistaking them for traffic', async () => {
    const { ws, ch } = channel();
    const p = ch.request('slow');
    ws.deliver({ type: 'ping' });
    ws.deliver('not json at all {');
    ws.deliver({ jsonrpc: '1.0', id: 1, result: 'wrong version' });
    await Promise.resolve();
    assert.equal(ch.inFlight, 1, 'the request must still be pending');
    ws.deliver({ jsonrpc: '2.0', id: 1, result: 'ok' });
    assert.equal(await p, 'ok');
  });

  it('drops a response whose request already timed out', async () => {
    const { ws, ch, fire } = channel({ requestTimeoutMs: 1000 });
    const settled = ch.request('slow').then(() => 'resolved', (e) => e);
    fire(1000);
    const err = await settled;
    assert.ok(err instanceof LspRequestError && /timed out/.test(err.message), `expected a timeout error, got ${String(err)}`);
    // the late response must not resurrect anything or throw into the socket
    ws.deliver({ jsonrpc: '2.0', id: 1, result: 'too late' });
    assert.equal(ch.inFlight, 0);
  });

  it('ids increase so concurrent requests cannot be confused', async () => {
    const { ws, ch } = channel();
    void ch.request('x');
    void ch.request('y');
    assert.deepEqual(ws.frames().map((f) => f.id), [1, 2]);
    ws.deliver({ jsonrpc: '2.0', id: 1, result: 1 });
    ws.deliver({ jsonrpc: '2.0', id: 2, result: 2 });
  });
});

describe('LspChannel notifications and server requests', () => {
  it('sends a notification with no id and nothing pending', () => {
    const { ws, ch } = channel();
    ch.notify('textDocument/didOpen', { x: 1 });
    assert.deepEqual(ws.frames(), [{ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { x: 1 } }]);
    assert.equal(ch.inFlight, 0);
  });

  it('delivers server notifications to every handler and survives one throwing', () => {
    const { ws, ch } = channel();
    const seen: string[] = [];
    ch.onNotification((m) => { seen.push(m); throw new Error('handler blew up'); });
    ch.onNotification((m) => { seen.push(m); });
    ws.deliver({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: {} });
    assert.deepEqual(seen, ['textDocument/publishDiagnostics', 'textDocument/publishDiagnostics']);
  });

  it('answers a server-initiated request so the server is not left waiting on us', () => {
    const { ws, ch } = channel();
    ws.deliver({ jsonrpc: '2.0', id: '9:4', method: 'window/workDoneProgress/create', params: {} });
    const reply = ws.frames().at(-1);
    assert.equal(reply?.id, '9:4');
    assert.equal(reply?.error?.code, -32601);
  });
});

describe('LspChannel teardown', () => {
  it('close() rejects everything in flight and clears their timers', async () => {
    const { ws, ch, timers, fire } = channel({ requestTimeoutMs: 5000 });
    const p1 = ch.request('one');
    const p2 = ch.request('two');
    assert.equal(timers.length, 2);
    ch.close();
    assert.equal(timers.length, 0, 'timers must not outlive the channel');
    await assert.rejects(p1, LspChannelClosed);
    await assert.rejects(p2, LspChannelClosed);
    assert.equal(ws.closed, 1);
    assert.equal(ch.isClosed, true);
    fire(9999); // nothing left to fire
  });

  it('a socket that dies under us rejects pending requests rather than hanging them', async () => {
    const { ws, ch } = channel();
    const p = ch.request('textDocument/completion');
    ws.onclose?.();
    await assert.rejects(p, LspChannelClosed);
    assert.equal(ch.isClosed, true);
  });

  it('a request after close fails fast', async () => {
    const { ch } = channel();
    ch.close();
    await assert.rejects(ch.request('anything'), LspChannelClosed);
  });

  it('closing twice is harmless', () => {
    const { ws, ch } = channel();
    ch.close();
    ch.close();
    assert.equal(ws.closed, 1);
  });
});
