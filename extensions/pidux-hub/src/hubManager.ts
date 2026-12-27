/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * hubManager — multi-server WebSocket aggregator + REST helpers.
 * Pure, vscode-free. Constructor-injected fetch/WebSocket for testability; the
 * backoff is asserted by watching what it hands setTimeout (see the test), not
 * through a fake clock — there is no clock seam, and a "clock" option passed to
 * a class that ignores it proves nothing.
 */

// One home for the shared shapes is types.ts (§1–§4 wire types are declared
// there once); re-exported so existing imports keep resolving.
export type { Server, HubEvent } from './types.ts';
import type { Server, HubEvent } from './types.ts';

export type Subscriber = (event: HubEvent, serverId: string) => void;

export type ServerState = 'idle' | 'connected' | 'reconnecting' | 'disconnected';

export interface HubManagerOpts {
  servers: Server[];
  WebSocketCtor: new (url: string, protocols?: string | string[]) => any;
  fetch: (url: string, opts?: any) => Promise<Response>;
  baseBackoffMs?: number;
  /** Called whenever a server's connection state changes (see setState). */
  onState?: (serverId: string, state: ServerState) => void;
}

const DEFAULT_BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
/** The daemon pings every 30s; nothing for over two intervals means the socket lies. */
const LIVENESS_TIMEOUT_MS = 70_000;
/**
 * A connection that has not delivered a *single* frame within one keepalive
 * interval is not a connection: the daemon's 30s ping is a text frame, so a
 * healthy socket always says something inside that window. Observed in the real
 * thing: a hub opened during the activation storm reported "connected", was
 * listed as a client by the daemon, and then stayed silent forever — presence
 * and change review stayed empty with no error to follow. Reconnect it.
 */
const FIRST_FRAME_TIMEOUT_MS = 40_000;

interface ServerStateEntry {
  state: ServerState;
  ws: any | null;
  reconnectTimer: any | null;
  backoffMs: number;
  /** Fires when a connection has gone a full keepalive interval without a frame. */
  livenessTimer: any | null;
  /** Frames received on this connection; 0 after one keepalive interval is a dud. */
  frames: number;
  /** Silences the handlers of the connection that is being torn down. */
  teardown?: () => void;
}

/**
 * Attach a socket handler either way round. The extension host does not hand
 * extensions node's plain WebSocket: vscode replaces globalThis.WebSocket with
 * @vscode/proxy-agent's wrapper (src/vs/workbench/api/node/proxyResolver.ts) so
 * extensions honour http.proxy, and that wrapper dispatches *events* only —
 * assigning ws.onmessage on it produced a socket that reported "connected" and
 * then received nothing, forever, with no error anywhere. The ctor is injected,
 * so both spellings are honoured instead of betting on which one is in play.
 */
function listen(ws: any, type: string, fn: (ev: any) => void): void {
  if (typeof ws?.addEventListener === 'function') {
    ws.addEventListener(type, fn);
  } else {
    ws[`on${type}`] = fn;
  }
}

export class HubManager {
  private servers: Map<string, Server>;
  private states: Map<string, ServerStateEntry>;
  private subscribers: Set<Subscriber>;
  private WebSocketCtor: new (url: string, protocols?: string | string[]) => any;
  private fetchFn: (url: string, opts?: any) => Promise<Response>;
  private running = false;

  private baseBackoffMs: number;
  private readonly onState: HubManagerOpts['onState'];

  constructor(opts: HubManagerOpts) {
    this.servers = new Map(opts.servers.map((s) => [s.id, s]));
    this.states = new Map();
    this.subscribers = new Set();
    this.WebSocketCtor = opts.WebSocketCtor;
    this.fetchFn = opts.fetch;
    this.baseBackoffMs = opts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.onState = opts.onState;
    for (const s of opts.servers) {
      this.states.set(s.id, { state: 'idle', ws: null, reconnectTimer: null, backoffMs: this.baseBackoffMs, livenessTimer: null, frames: 0 });
    }
  }

  start(): void {
    // Idempotent. Without the guard, a second start() opened a SECOND socket
    // per server, and the orphan's eventual onclose scheduled a reconnect —
    // so sockets multiplied with every caller that thought it owned startup.
    if (this.running) {
    	return;
    }
    this.running = true;
    for (const srv of this.servers.values()) {
      this.connect(srv);
    }
  }

  stop(): void {
    this.running = false;
    for (const [id, entry] of this.states) {
      if (entry.reconnectTimer) {
        clearTimeout(entry.reconnectTimer);
        entry.reconnectTimer = null;
      }
      if (entry.livenessTimer) {
        clearTimeout(entry.livenessTimer);
        entry.livenessTimer = null;
      }
      if (entry.ws) {
        entry.teardown?.();
        entry.teardown = undefined;
        entry.ws.onclose = null;
        entry.ws.onerror = null;
        entry.ws.onmessage = null;
        entry.ws.close();
        entry.ws = null;
      }
      this.setState(id, 'disconnected');
    }
  }

  /**
   * Report a connection-state change. The hub is silent while nothing happens,
   * so a UI that only repaints on incoming frames would keep saying "0
   * connected" after a successful connect — the transition, not the frame, is
   * the news the status bar needs.
   */
  private setState(srvId: string, state: ServerState): void {
    const entry = this.states.get(srvId);
    if (!entry || entry.state === state) {
    	return;
    }
    entry.state = state;
    this.onState?.(srvId, state);
  }

  getState(serverId: string): ServerState {
    return this.states.get(serverId)?.state ?? 'idle';
  }

  subscribe(fn: Subscriber): () => void {
    this.subscribers.add(fn);
    return () => { this.subscribers.delete(fn); };
  }

  /**
   * Put one frame on a server's socket, as the client's own words.
   *
   * Inbound frames arrive on their own; this is the only way anything says
   * something back, and it exists for presence beats — a peer's overlay can only
   * show this window's viewport if this window publishes it.
   *
   * Returns false rather than queueing when the socket is not open. Presence is
   * level-triggered (the next beat is the whole truth), so a queue would hold a
   * stale "I am reading lines 10-50" and deliver it after the person has moved on
   * — which is a peer drawing a rect nobody is looking at, the exact bug the
   * viewport rules exist to prevent.
   */
  publish(serverId: string, frame: unknown): boolean {
    const entry = this.states.get(serverId);
    const ws = entry?.ws;
    if (!ws || entry?.state !== 'connected' || typeof ws.send !== 'function') {
      return false;
    }
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // A socket that throws on send is on its way to closing; the next beat (or the
      // reconnect) covers it, and nothing here may take the caller down with it.
      return false;
    }
    return true;
  }

  /**
   * REST helper: sends an authenticated request to a server.
   */
  async rest(serverId: string, method: string, path: string, body?: unknown): Promise<any> {
    const srv = this.servers.get(serverId);
    if (!srv) {
    	throw new Error(`unknown server: ${serverId}`);
    }
    const base = srv.baseUrl.replace(/\/+$/, '');
    const url = base + path;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${srv.token}`,
      'Content-Type': 'application/json',
    };
    if (srv.cfAccessClientId) {
    	headers['CF-Access-Client-Id'] = srv.cfAccessClientId;
    }
    if (srv.cfAccessClientSecret) {
    	headers['CF-Access-Client-Secret'] = srv.cfAccessClientSecret;
    }

    const opts: any = { method, headers };
    if (body !== undefined) {
    	opts.body = JSON.stringify(body);
    }
    const res = await this.fetchFn(url, opts);
    const data = await res.json().catch(() => ({})) as { error?: unknown };
    if (!res.ok) {
      throw new Error(`REST ${method} ${path} → ${res.status}: ${data.error ?? res.statusText}`);
    }
    return data;
  }

  // ─── Private ──────────────────────────────────────────────────────────────

  private connect(srv: Server): void {
    if (!this.running) {
    	return;
    }
    const entry = this.states.get(srv.id)!;
    const base = srv.baseUrl.replace(/^http/, 'ws').replace(/\/+$/, '');
    const wsUrl = `${base}/ws?token=${encodeURIComponent(srv.token)}`;

    this.setState(srv.id, 'reconnecting');
    // shortcut: no CF-Access headers on the socket. rest() sends them, but a
    // browser/Electron WebSocket cannot set request headers, so a daemon
    // behind Access *service tokens* authenticates REST and leaves /ws at
    // "reconnecting". Upgrade needs a ticket/subprotocol path or a cookie —
    // upgrade this when the IDE really sits behind Access, not before.
    // A constructor that throws (a malformed baseUrl, a WebSocket global that
    // went away) must not end reconnection for the session: this call is the
    // only thing that ever schedules the next one, and an exception here escapes
    // from a timer callback, leaving the badge frozen at "reconnecting" with no
    // presence and no proposed_change events until the window reloads.
    let ws: any;
    try {
      ws = new this.WebSocketCtor(wsUrl);
    } catch (err) {
      entry.ws = null;
      this.setState(srv.id, 'reconnecting');
      this.scheduleReconnect(srv, entry);
      return;
    }
    entry.ws = ws;
    entry.frames = 0;
    let torn = false;
    entry.teardown = () => { torn = true; };

    listen(ws, 'open', () => {
      if (torn) { return; }
      this.setState(srv.id, 'connected');
      this.armLiveness(entry);
      // The backoff is NOT reset here: a daemon behind a load balancer that
      // accepts the upgrade and then dies (crash loop) would otherwise pin
      // reconnects at baseBackoffMs forever. It resets on the first frame,
      // which is the first proof the server is actually alive.
    });

    listen(ws, 'message', (ev: { data: string }) => {
      if (torn) { return; }
      entry.frames++;
      // First frame from the daemon: this connection earned a fresh backoff.
      entry.backoffMs = this.baseBackoffMs;
      this.armLiveness(entry);
      let frame: HubEvent;
      try {
        frame = JSON.parse(ev.data);
      } catch {
        return;
      }
      // De-duplicate keepalive pings
      if (frame.type === 'ping') {
      	return;
      }
      for (const fn of this.subscribers) {
        fn(frame, srv.id);
      }
    });

    listen(ws, 'close', () => {
      if (torn) { return; }
      if (!this.running) {
      	return;
      }
      entry.ws = null;
      if (entry.livenessTimer) { clearTimeout(entry.livenessTimer); entry.livenessTimer = null; }
      this.setState(srv.id, 'reconnecting');
      this.scheduleReconnect(srv, entry);
    });

    listen(ws, 'error', () => {
      if (torn) { return; }
      // close follows; nothing to do here
    });
  }

  /**
   * A socket can complete the upgrade and then go half-open — a VPN re-attach,
   * a Cloudflare tunnel torn down — and stay "connected" forever, because TCP
   * never errors and nothing here ever sends. The daemon keeps a 30s ping, so
   * one full interval plus slack without a frame means the pipe is dead: close
   * it and let onclose reconnect.
   */
  private armLiveness(entry: ServerStateEntry): void {
    if (entry.livenessTimer) {
    	clearTimeout(entry.livenessTimer);
    }
    entry.livenessTimer = setTimeout(() => {
      entry.livenessTimer = null;
      try { entry.ws?.close(); } catch { /* onclose has already fired or will */ }
    }, entry.frames === 0 ? FIRST_FRAME_TIMEOUT_MS : LIVENESS_TIMEOUT_MS);
  }

  /** Backoff + jitter, shared by the close path and the failed-constructor path. */
  private scheduleReconnect(srv: Server, entry: ServerStateEntry): void {
    // Jitter: a daemon restart drops every window of every user at once, and
    // an unjittered backoff brings them all back on the same tick.
    const delay = Math.round(entry.backoffMs * (0.5 + Math.random() * 0.5));
    entry.backoffMs = Math.min(entry.backoffMs * 2, MAX_BACKOFF_MS);
    // One armed reconnect per server. The whole premise of this file is that the
    // host's patched socket does not behave like the spec's, and a wrapper that
    // dispatches `close` twice would otherwise arm two timers, connect two
    // sockets, and let the orphan's own close arm more.
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
    }
    entry.reconnectTimer = setTimeout(() => {
      this.connect(srv);
    }, delay);
  }
}
