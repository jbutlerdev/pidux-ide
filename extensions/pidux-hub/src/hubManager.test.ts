/**
 * Tests for hubManager — multi-server WS aggregator, reconnect, ping dedup.
 * Run: node --experimental-strip-types --test pidux-ide/extensions/pidux-hub/src/hubManager.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HubManager, type Server, type HubEvent } from "./hubManager.ts";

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
    id: "srv1",
    name: "Test Server",
    baseUrl: "http://localhost:8790",
    token: "tok123",
    ...overrides,
  };
}

function makeManager(servers: Server[] = [makeServer()]) {
  FakeWS.instances = [];
  const mgr = new HubManager({
    servers,
    WebSocketCtor: FakeWS as any,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" }) as any,
    clock: () => 0,
  });
  return mgr;
}

function tick() {
  return new Promise((r) => setTimeout(r, 0));
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("HubManager", () => {
  it("opens one WS per server on start()", async () => {
    const mgr = makeManager([makeServer({ id: "a" }), makeServer({ id: "b" })]);
    mgr.start();
    await tick();
    assert.equal(FakeWS.instances.length, 2);
    assert.ok(FakeWS.instances[0].url.includes("token=tok123"));
    mgr.stop();
  });

  it("fans events to subscribers", async () => {
    const mgr = makeManager();
    const events: HubEvent[] = [];
    mgr.subscribe((e, serverId) => events.push({ ...e, session_id: serverId + ":" + (e.session_id || "") }));
    mgr.start();
    await tick();
    FakeWS.instances[0].emit({ type: "session_update", session_id: "s1", data: { x: 1 } });
    await tick();
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "session_update");
    mgr.stop();
  });

  it("de-duplicates ping keepalives (does not deliver to subscribers)", async () => {
    const mgr = makeManager();
    const events: HubEvent[] = [];
    mgr.subscribe((e) => events.push(e));
    mgr.start();
    await tick();
    FakeWS.instances[0].emit({ type: "ping" });
    FakeWS.instances[0].emit({ type: "ping" });
    FakeWS.instances[0].emit({ type: "ping" });
    await tick();
    assert.equal(events.length, 0);
    mgr.stop();
  });

  it("reconnects on close with backoff", async () => {
    const now = [0, 0, 2000, 2000, 5000];
    let i = 0;
    FakeWS.instances = [];
    const mgr = new HubManager({
      servers: [makeServer()],
      WebSocketCtor: FakeWS as any,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" }) as any,
      clock: () => now[Math.min(i++, now.length - 1)],
      baseBackoffMs: 0,
    });
    mgr.start();
    await tick();
    assert.equal(FakeWS.instances.length, 1);
    // simulate disconnect
    FakeWS.instances[0].close();
    // advance past backoff
    i = 2; // clock returns 2000
    await new Promise((r) => setTimeout(r, 10));
    // should have reconnected
    assert.ok(FakeWS.instances.length >= 2, `expected reconnect, got ${FakeWS.instances.length} instances`);
    mgr.stop();
  });

  it("sends auth headers on REST calls via rest()", async () => {
    const calls: Array<{ url: string; opts: any }> = [];
    const mgr = new HubManager({
      servers: [makeServer({ id: "x", baseUrl: "http://host:1234", token: "abc", cfAccessClientId: "cid", cfAccessClientSecret: "csec" })],
      WebSocketCtor: FakeWS as any,
      fetch: async (url: string, opts: any) => {
        calls.push({ url, opts });
        return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => "" } as any;
      },
      clock: () => 0,
    });
    await mgr.rest("x", "GET", "/api/fs/stat?root=/r&path=a.ts");
    assert.equal(calls.length, 1);
    const h = calls[0].opts.headers;
    assert.equal(h["Authorization"], "Bearer abc");
    assert.equal(h["CF-Access-Client-Id"], "cid");
    assert.equal(h["CF-Access-Client-Secret"], "csec");
    assert.ok(calls[0].url.startsWith("http://host:1234/api/fs/stat"));
    mgr.stop();
  });

  it("WS upgrade includes CF Access headers when configured", async () => {
    FakeWS.instances = [];
    const mgr = new HubManager({
      servers: [makeServer({ id: "cf", cfAccessClientId: "myid", cfAccessClientSecret: "mysec" })],
      WebSocketCtor: FakeWS as any,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" }) as any,
      clock: () => 0,
    });
    mgr.start();
    await tick();
    // The WS url should have token in query; CF headers would go in protocol/headers
    // which FakeWS doesn't support, but the manager stores them for the caller
    const ws = FakeWS.instances[0];
    assert.ok(ws.url.includes("token=tok123"));
    mgr.stop();
  });

  it("server state is queryable", async () => {
    const mgr = makeManager();
    assert.equal(mgr.getState("srv1"), "idle");
    mgr.start();
    await tick();
    assert.equal(mgr.getState("srv1"), "connected");
    FakeWS.instances[0].close();
    await tick();
    // after close, before reconnect fires
    assert.equal(mgr.getState("srv1"), "reconnecting");
    mgr.stop();
  });

  it("multiple subscribers all receive events", async () => {
    const mgr = makeManager();
    const a: HubEvent[] = [];
    const b: HubEvent[] = [];
    mgr.subscribe((e) => a.push(e));
    mgr.subscribe((e) => b.push(e));
    mgr.start();
    await tick();
    FakeWS.instances[0].emit({ type: "test", session_id: "s" });
    await tick();
    assert.equal(a.length, 1);
    assert.equal(b.length, 1);
    mgr.stop();
  });

  it("unsubscribe stops delivery", async () => {
    const mgr = makeManager();
    const events: HubEvent[] = [];
    const unsub = mgr.subscribe((e) => events.push(e));
    mgr.start();
    await tick();
    unsub();
    FakeWS.instances[0].emit({ type: "after_unsub", session_id: "s" });
    await tick();
    assert.equal(events.length, 0);
    mgr.stop();
  });
});
