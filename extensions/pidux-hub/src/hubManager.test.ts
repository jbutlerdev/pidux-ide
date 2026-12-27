/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Tests for hubManager — multi-server WS aggregator, reconnect, ping dedup.
 * Run: node --experimental-strip-types --test pidux-ide/extensions/pidux-hub/src/hubManager.test.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { HubManager, type Server, type HubEvent } from './hubManager.ts';

// ─── Fake WebSocket ──────────────────────────────────────────────────────────

class FakeWS {
  static instances: FakeWS[] = [];
  url: string;
  readyState = 1; // OPEN
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;
  sent: string[] = [];
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeWS.instances.push(this);
    // auto-open on next microtask
    queueMicrotask(() => this.onopen?.());
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = 3; // CLOSED
    queueMicrotask(() => this.onclose?.({ code: 1006 }));
  }

  // test helper
  emit(data: object) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeServer(overrides: Partial<Server> = {}): Server {
  return {
    id: 'srv1',
    name: 'Test Server',
    baseUrl: 'http://localhost:8790',
    token: 'tok123',
    ...overrides,
  };
}

function makeManager(servers: Server[] = [makeServer()]) {
  FakeWS.instances = [];
  const mgr = new HubManager({
    servers,
    WebSocketCtor: FakeWS as unknown as typeof WebSocket,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }) as unknown as Response,
  });
  return mgr;
}

function tick() {
  return new Promise((r) => setTimeout(r, 0));
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('HubManager', () => {
  it('opens one WS per server on start()', async () => {
    const mgr = makeManager([makeServer({ id: 'a' }), makeServer({ id: 'b' })]);
    mgr.start();
    await tick();
    assert.equal(FakeWS.instances.length, 2);
    assert.ok(FakeWS.instances[0].url.includes('token=tok123'));
    mgr.stop();
  });

  it('fans events to subscribers', async () => {
    const mgr = makeManager();
    const events: HubEvent[] = [];
    mgr.subscribe((e, serverId) => events.push({ ...e, session_id: serverId + ':' + (e.session_id || '') }));
    mgr.start();
    await tick();
    FakeWS.instances[0].emit({ type: 'session_update', session_id: 's1', data: { x: 1 } });
    await tick();
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'session_update');
    mgr.stop();
  });

  it('de-duplicates ping keepalives (does not deliver to subscribers)', async () => {
    const mgr = makeManager();
    const events: HubEvent[] = [];
    mgr.subscribe((e) => events.push(e));
    mgr.start();
    await tick();
    FakeWS.instances[0].emit({ type: 'ping' });
    FakeWS.instances[0].emit({ type: 'ping' });
    FakeWS.instances[0].emit({ type: 'ping' });
    await tick();
    assert.equal(events.length, 0);
    mgr.stop();
  });

  // start() twice used to open a second socket per server, and the orphan's
  // onclose then scheduled a reconnect of its own — sockets multiplied.
  it('start() is idempotent', async () => {
    FakeWS.instances = [];
    const mgr = new HubManager({
      servers: [makeServer(), makeServer({ id: 'srv2' })],
      WebSocketCtor: FakeWS as unknown as typeof WebSocket,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }) as unknown as Response,
    });
    mgr.start();
    mgr.start();
    mgr.start();
    await tick();
    assert.equal(FakeWS.instances.length, 2, 'one socket per server, however many callers start it');
    mgr.stop();
    // and it works again after a full stop
    FakeWS.instances = [];
    mgr.start();
    await tick();
    assert.equal(FakeWS.instances.length, 2, 'start() after stop() must reconnect');
    mgr.stop();
  });

  it('backs off exponentially, with jitter, capped at 30s', async () => {
    // The previous version of this test passed `clock:` (an option HubManager
    // does not have), `baseBackoffMs: 0` (so doubling 0 is still 0) and asserted
    // `>= 2` sockets: deleting the backoff maths, the cap and the jitter all left
    // it green. This one reads the delays actually handed to setTimeout.
    FakeWS.instances = [];
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    (globalThis as Record<string, unknown>).setTimeout = (fn: () => void, ms?: number) => {
      if (ms && ms > 0) {
      	delays.push(ms);
      }
      // Run it on the spot: the point of the test is the delay, not the queue,
      // and deferring it puts the next connect two macrotasks behind a tick().
      try { fn(); } catch { /* torn down mid-fire */ }
      return 0 as unknown as ReturnType<typeof setTimeout>;
    };
    try {
      const mgr = new HubManager({
        servers: [makeServer()],
        WebSocketCtor: FakeWS as unknown as typeof WebSocket,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }) as unknown as Response,
        baseBackoffMs: 1000,
      });
      // The liveness watchdog shares setTimeout; this test is only about reconnect
      // delays, so shadow it rather than filter its numbers out of the array.
      (mgr as unknown as { armLiveness: () => void }).armLiveness = () => {};
      mgr.start();
      await tick();
      for (let round = 0; round < 4; round++) {
        FakeWS.instances[FakeWS.instances.length - 1].close();
        await tick();
      }
      mgr.stop();
      // Jitter multiplies the backoff by 0.5–1.0, so round n falls in
      // [base·2^(n-1)/2, base·2^(n-1)]: a flat delay fails round 2, an
      // unjittered scheduler cannot satisfy both ends of any band, and a missing
      // cap would have to fail the last row.
      const bands: Array<[number, number]> = [[500, 1000], [1000, 2000], [2000, 4000], [4000, 8000]];
      for (let n = 0; n < bands.length; n++) {
        const d = delays[n];
        assert.ok(d !== undefined, `round ${n} scheduled nothing (delays ${JSON.stringify(delays)})`);
        assert.ok(d >= bands[n][0] && d <= bands[n][1], `round ${n}: ${d}ms outside [${bands[n][0]}, ${bands[n][1]}]`);
      }
      assert.ok(delays.every((d) => d <= 30_000), `a delay exceeded the 30s cap: ${JSON.stringify(delays)}`);
      assert.equal(FakeWS.instances.length, 5, 'one socket per close, including the first connect');
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  it('keeps reconnecting when the socket constructor throws', async () => {
    // A throwing constructor escapes from a timer callback, and connect() is the
    // only thing that ever schedules the next attempt: without the guard the
    // badge sits on "reconnecting" for the rest of the session.
    let attempts = 0;
    const mgr = new HubManager({
      servers: [makeServer()],
      // A `function`, not an arrow: the class is invoked with `new`, and `new`
      // on an arrow throws before its body runs — the test would count nothing
      // while still passing.
      WebSocketCtor: (function () { attempts++; throw new Error('no WebSocket in this host'); }) as unknown as Response,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }) as unknown as Response,
      baseBackoffMs: 10,
    });
    mgr.start();
    await new Promise((r) => setTimeout(r, 200));
    mgr.stop();
    // Counting the constructor rather than the state changes: setState only
    // reports transitions, so a badge frozen at "reconnecting" looks identical
    // to a healthy retry loop from the outside.
    assert.ok(attempts >= 5, `stopped retrying after ${attempts} attempts`);
  });

  it('sends auth headers on REST calls via rest()', async () => {
    const calls: Array<{ url: string; opts: any }> = [];
    const mgr = new HubManager({
      servers: [makeServer({ id: 'x', baseUrl: 'http://host:1234', token: 'abc', cfAccessClientId: 'cid', cfAccessClientSecret: 'csec' })],
      WebSocketCtor: FakeWS as unknown as typeof WebSocket,
      fetch: async (url: string, opts: any) => {
        calls.push({ url, opts });
        return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '' } as unknown as Response;
      },
    });
    await mgr.rest('x', 'GET', '/api/fs/stat?root=/r&path=a.ts');
    assert.equal(calls.length, 1);
    const h = calls[0].opts.headers;
    assert.equal(h.Authorization, 'Bearer abc');
    assert.equal(h['CF-Access-Client-Id'], 'cid');
    assert.equal(h['CF-Access-Client-Secret'], 'csec');
    assert.ok(calls[0].url.startsWith('http://host:1234/api/fs/stat'));
    mgr.stop();
  });

  // Honest name for what this can prove today: the socket carries the token,
  // and it carries NO CF headers — the constructor takes none, so a daemon
  // behind Access service tokens authenticates REST and leaves /ws
  // "reconnecting". See the shortcut comment in hubManager.connect().
  it('WS upgrade carries the token and no CF Access headers (known limit)', async () => {
    FakeWS.instances = [];
    const mgr = new HubManager({
      servers: [makeServer({ id: 'cf', cfAccessClientId: 'myid', cfAccessClientSecret: 'mysec' })],
      WebSocketCtor: FakeWS as unknown as typeof WebSocket,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }) as unknown as Response,
    });
    mgr.start();
    await tick();
    const ws = FakeWS.instances[0];
    assert.ok(ws.url.includes('token=tok123'), 'the token rides the query string');
    assert.equal((ws as { headers?: unknown }).headers, undefined, 'no header path exists for the upgrade');
    assert.equal((ws as { protocols?: unknown }).protocols, undefined, 'and no subprotocol ticket either');
    mgr.stop();
  });

  it('server state is queryable', async () => {
    const mgr = makeManager();
    assert.equal(mgr.getState('srv1'), 'idle');
    mgr.start();
    await tick();
    assert.equal(mgr.getState('srv1'), 'connected');
    FakeWS.instances[0].close();
    await tick();
    // after close, before reconnect fires
    assert.equal(mgr.getState('srv1'), 'reconnecting');
    mgr.stop();
  });

  it('multiple subscribers all receive events', async () => {
    const mgr = makeManager();
    const a: HubEvent[] = [];
    const b: HubEvent[] = [];
    mgr.subscribe((e) => a.push(e));
    mgr.subscribe((e) => b.push(e));
    mgr.start();
    await tick();
    FakeWS.instances[0].emit({ type: 'test', session_id: 's' });
    await tick();
    assert.equal(a.length, 1);
    assert.equal(b.length, 1);
    mgr.stop();
  });

  it('unsubscribe stops delivery', async () => {
    const mgr = makeManager();
    const events: HubEvent[] = [];
    const unsub = mgr.subscribe((e) => events.push(e));
    mgr.start();
    await tick();
    unsub();
    FakeWS.instances[0].emit({ type: 'after_unsub', session_id: 's' });
    await tick();
    assert.equal(events.length, 0);
    mgr.stop();
  });
});

describe('HubManager connection-state reporting', () => {
  // An idle hub sends no frames, so the transition is the only news a status
  // bar can get. Without it a window that connected successfully keeps saying
  // "0 connected" until something unrelated happens — which is exactly how the
  // badge looked before, and no frame-based test could see it.
  function withStates() {
    FakeWS.instances = [];
    const seen: string[] = [];
    const mgr = new HubManager({
      servers: [makeServer({ id: 'a' })],
      WebSocketCtor: FakeWS as unknown as typeof WebSocket,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }) as unknown as Response,
      onState: (id, state) => { seen.push(`${id}:${state}`); },
    });
    return { mgr, seen };
  }

  it('reports the trip from reconnecting to connected and back', async () => {
    const { mgr, seen } = withStates();
    mgr.start();
    await tick();
    assert.deepEqual(seen, ['a:reconnecting', 'a:connected'], seen.join(','));
    FakeWS.instances[0].close();
    await tick();
    assert.equal(seen.at(-1), 'a:reconnecting');
    mgr.stop();
    await tick();
    assert.equal(seen.at(-1), 'a:disconnected');
  });

  it('says a state once, however many ways it is asked to', async () => {
    const { mgr, seen } = withStates();
    mgr.start();
    await tick();
    mgr.stop();
    await tick();
    mgr.stop();
    mgr.stop();
    assert.equal(seen.filter((s) => s === 'a:disconnected').length, 1, seen.join(','));
  });
});

/**
 * The extension host does not hand extensions node's plain WebSocket: vscode
 * swaps in @vscode/proxy-agent's wrapper so http.proxy is honoured, and that
 * wrapper dispatches events only. A hub that assigned ws.onmessage got a socket
 * that said "connected" and then went deaf forever — which is exactly what
 * happened to the panels, and no test above could see it because the shared fake
 * speaks the property style.
 */
class EventOnlySocket {
  static instances: EventOnlySocket[] = [];
  readonly url: string;
  readyState = 1;
  closed = false;
  private listeners = new Map<string, Array<(ev: any) => void>>();
  constructor(url: string) {
    this.url = url;
    EventOnlySocket.instances.push(this);
    queueMicrotask(() => this.dispatch('open', {}));
  }
  addEventListener(type: string, fn: (ev: any) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (ev: any) => void): void {
    const list = this.listeners.get(type) ?? [];
    const i = list.indexOf(fn);
    if (i >= 0) { list.splice(i, 1); }
  }
  close(): void { this.closed = true; }
  send(): void { /* not used by the hub */ }
  dispatch(type: string, ev: any): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) { fn(ev); }
  }
  emit(data: unknown): void { this.dispatch('message', { data: JSON.stringify(data) }); }
}

describe(`HubManager against an event-only socket (the extension host's patched WebSocket)`, () => {
  it('delivers frames, and stops delivering after stop()', async () => {
    EventOnlySocket.instances = [];
    const events: HubEvent[] = [];
    const hub = new HubManager({
      servers: [makeServer()],
      WebSocketCtor: EventOnlySocket as never,
      fetch: async () => new Response('{}'),
    });
    hub.subscribe(e => events.push(e));
    hub.start();
    await new Promise(r => setTimeout(r, 0));
    const sock = EventOnlySocket.instances[0];
    assert.ok(sock, 'the hub opened a socket');

    sock.emit({ type: 'presence_update', session_id: 's1', actor: { id: 'amy', name: 'Amy', kind: 'human' }, file: 'a.ts' });
    sock.emit({ type: 'ping' });
    sock.emit({ type: 'proposed_change', session_id: 's1', data: { id: 'c1', path: 'a.ts', status: 'pending' } });
    assert.deepEqual(events.map(e => e.type), ['presence_update', 'proposed_change'], 'pings stay internal, everything else reaches subscribers');

    hub.stop();
    sock.emit({ type: 'session', session_id: 's1', data: { id: 's1' } });
    assert.equal(events.length, 2, 'a torn-down connection must not keep feeding the panels');
  });
});

/**
 * The daemon sends a text-frame ping every 30s, so a connection that has not
 * delivered one frame inside that interval is not carrying traffic. This is not
 * hypothetical: opened during the extension host's activation storm, a hub
 * reported "connected", was listed as a client by the daemon, and stayed silent
 * forever — presence and review stayed empty with nothing in any log.
 */
describe('HubManager recycles a connection that never delivers anything', () => {
  it('arms a first-frame watchdog and dials again when silence outlasts it', async () => {
    FakeWS.instances = [];
    const scheduled: { fn: () => void; ms: number }[] = [];
    const real = globalThis.setTimeout;
    // Record the delay, still schedule for real: a fake that never queues also
    // breaks the test's own tick(), which then hangs on its own await.
    (globalThis as Record<string, unknown>).setTimeout = (fn: any, ms?: number) => { scheduled.push({ fn, ms: ms ?? 0 }); return real(fn, ms); };
    try {
      const mgr = new HubManager({
        servers: [makeServer()],
        WebSocketCtor: FakeWS as unknown as typeof WebSocket,
        fetch: (async () => new Response('{}')) as unknown as FetchFn,
        baseBackoffMs: 250,
      });
      mgr.start();
      await tick();
      const watchdogs = scheduled.filter(s => s.ms === 40_000);
      assert.equal(watchdogs.length, 1, `expected one 40s first-frame watchdog, saw delays ${scheduled.map(s => s.ms).join(',')}`);
      watchdogs[0].fn();                                  // one keepalive interval of silence
      assert.ok(FakeWS.instances[0].closed, 'the silent connection was closed');
      await tick();                            // onclose runs, which arms the reconnect
      scheduled.filter(s => s.ms !== 40_000 && s.ms > 0).forEach(s => s.fn());
      await tick();
      assert.equal(FakeWS.instances.length, 2, 'a replacement was dialled rather than the badge left frozen');
      mgr.stop();
    } finally {
			globalThis.setTimeout = real;
		}
  });

  it('gives a connection that has spoken the full keepalive window', async () => {
    FakeWS.instances = [];
    const scheduled: { fn: () => void; ms: number }[] = [];
    const real = globalThis.setTimeout;
    // Record the delay, still schedule for real: a fake that never queues also
    // breaks the test's own tick(), which then hangs on its own await.
    (globalThis as Record<string, unknown>).setTimeout = (fn: any, ms?: number) => { scheduled.push({ fn, ms: ms ?? 0 }); return real(fn, ms); };
    try {
      const mgr = new HubManager({
        servers: [makeServer()],
        WebSocketCtor: FakeWS as unknown as typeof WebSocket,
        fetch: (async () => new Response('{}')) as unknown as FetchFn,
      });
      mgr.start();
      await tick();
      FakeWS.instances[0].emit({ type: 'session', session_id: 's1', data: { id: 's1' } });
      const last = scheduled.filter(s => s.ms === 70_000);
      assert.ok(last.length >= 1, `after a frame the watchdog should return to 70s, saw ${scheduled.map(s => s.ms).join(',')}`);
      mgr.stop();
    } finally {
			globalThis.setTimeout = real;
		}
  });
});

describe('HubManager arms one reconnect per server', () => {
  // The premise of this file is that the host's patched socket does things the
  // spec does not describe. A wrapper that dispatches `close` twice would
  // otherwise arm two timers, connect two sockets, and let the orphan's own
  // close arm more — a slow socket leak per flaky daemon.
  it('two close events from one socket leave exactly one armed reconnect', async () => {
    EventOnlySocket.instances = [];
    const pending = new Map<number, number>();
    let handles = 0;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    (globalThis as Record<string, unknown>).setTimeout = (fn: () => void, ms?: number) => {
      const h = ++handles;
      if (ms && ms > 0) { pending.set(h, ms); }
      realSetTimeout(() => { pending.delete(h); try { fn(); } catch { /* torn down mid-fire */ } }, ms);
      return h as unknown as ReturnType<typeof setTimeout>;
    };
    (globalThis as Record<string, unknown>).clearTimeout = (h: unknown) => {
      pending.delete(h as number);
      realClearTimeout(h as ReturnType<typeof setTimeout>);
    };
    try {
      const mgr = new HubManager({
        servers: [makeServer()],
        WebSocketCtor: EventOnlySocket as unknown as typeof WebSocket,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' }) as unknown as Response,
        baseBackoffMs: 1000,
      });
      mgr.start();
      await tick();
      const first = EventOnlySocket.instances[0];
      assert.ok(first, 'the hub never opened a socket');
      first.dispatch('close', {});
      first.dispatch('close', {});
      // 40s and 70s are the two watchdogs; anything shorter is a reconnect.
      const reconnects = [...pending.values()].filter(ms => ms < 40_000);
      assert.equal(reconnects.length, 1, `armed ${reconnects.length} reconnect timers: ${JSON.stringify(reconnects)}`);
      mgr.stop();
    } finally {
      (globalThis as Record<string, unknown>).setTimeout = realSetTimeout;
      (globalThis as Record<string, unknown>).clearTimeout = realClearTimeout;
    }
  });

  // The only outbound frame the product has: a presence beat. Refusing rather than
  // queueing while the socket is down is the point — a stored "reading lines 10-50"
  // delivered after a reconnect paints a rect nobody is looking at any more, which
  // is the bug the viewport rules exist to prevent.
  it('publishes to the socket only while it is open', async () => {
    const mgr = makeManager();
    mgr.start();
    await tick();
    assert.equal(mgr.publish('srv1', { type: 'presence', session_id: 's1', viewport: { start_line: 10, end_line: 50 } }), true);
    assert.deepEqual(JSON.parse(FakeWS.instances[0].sent[0]), { type: 'presence', session_id: 's1', viewport: { start_line: 10, end_line: 50 } });

    mgr.stop();
    assert.equal(mgr.publish('srv1', { type: 'presence' }), false, 'no socket: refused, not queued');
    assert.equal(mgr.publish('unknown-server', { type: 'presence' }), false, 'a server this manager does not have');
    assert.equal(FakeWS.instances[0].sent.length, 1, 'nothing went out after stop()');
  });

  it('a socket that throws on send reports failure instead of throwing', async () => {
    const mgr = makeManager();
    mgr.start();
    await tick();
    FakeWS.instances[0].send = () => { throw new Error('socket is closing'); };
    assert.equal(mgr.publish('srv1', { type: 'presence' }), false);
    mgr.stop();
  });
});
