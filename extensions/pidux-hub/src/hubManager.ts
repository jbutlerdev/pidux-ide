/**
 * hubManager — multi-server WebSocket aggregator + REST helpers.
 * Pure, vscode-free. Constructor-injected fetch/WebSocket/clock for testability.
 */

// One home for the shared shapes is types.ts (§1–§4 wire types are declared
// there once); re-exported so existing imports keep resolving.
export type { Server, HubEvent } from "./types.ts";
import type { Server, HubEvent } from "./types.ts";

export type Subscriber = (event: HubEvent, serverId: string) => void;

export type ServerState = "idle" | "connected" | "reconnecting" | "disconnected";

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

interface ServerStateEntry {
  state: ServerState;
  ws: any | null;
  reconnectTimer: any | null;
  backoffMs: number;
}

export class HubManager {
  private servers: Map<string, Server>;
  private states: Map<string, ServerStateEntry>;
  private subscribers: Set<Subscriber>;
  private WebSocketCtor: new (url: string, protocols?: string | string[]) => any;
  private fetchFn: (url: string, opts?: any) => Promise<Response>;
  private running = false;

  private baseBackoffMs: number;
  private readonly onState: HubManagerOpts["onState"];

  constructor(opts: HubManagerOpts) {
    this.servers = new Map(opts.servers.map((s) => [s.id, s]));
    this.states = new Map();
    this.subscribers = new Set();
    this.WebSocketCtor = opts.WebSocketCtor;
    this.fetchFn = opts.fetch;
    this.baseBackoffMs = opts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.onState = opts.onState;
    for (const s of opts.servers) {
      this.states.set(s.id, { state: "idle", ws: null, reconnectTimer: null, backoffMs: this.baseBackoffMs });
    }
  }

  start(): void {
    // Idempotent. Without the guard, a second start() opened a SECOND socket
    // per server, and the orphan's eventual onclose scheduled a reconnect —
    // so sockets multiplied with every caller that thought it owned startup.
    if (this.running) return;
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
      if (entry.ws) {
        entry.ws.onclose = null;
        entry.ws.onerror = null;
        entry.ws.onmessage = null;
        entry.ws.close();
        entry.ws = null;
      }
      this.setState(id, "disconnected");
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
    if (!entry || entry.state === state) return;
    entry.state = state;
    this.onState?.(srvId, state);
  }

  getState(serverId: string): ServerState {
    return this.states.get(serverId)?.state ?? "idle";
  }

  subscribe(fn: Subscriber): () => void {
    this.subscribers.add(fn);
    return () => { this.subscribers.delete(fn); };
  }

  /**
   * REST helper: sends an authenticated request to a server.
   */
  async rest(serverId: string, method: string, path: string, body?: unknown): Promise<any> {
    const srv = this.servers.get(serverId);
    if (!srv) throw new Error(`unknown server: ${serverId}`);
    const base = srv.baseUrl.replace(/\/+$/, "");
    const url = base + path;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${srv.token}`,
      "Content-Type": "application/json",
    };
    if (srv.cfAccessClientId) headers["CF-Access-Client-Id"] = srv.cfAccessClientId;
    if (srv.cfAccessClientSecret) headers["CF-Access-Client-Secret"] = srv.cfAccessClientSecret;

    const opts: any = { method, headers };
    if (body !== undefined) opts.body = JSON.stringify(body);
    const res = await this.fetchFn(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`REST ${method} ${path} → ${res.status}: ${(data as any).error ?? res.statusText}`);
    }
    return data;
  }

  // ─── Private ──────────────────────────────────────────────────────────────

  private connect(srv: Server): void {
    if (!this.running) return;
    const entry = this.states.get(srv.id)!;
    const base = srv.baseUrl.replace(/^http/, "ws").replace(/\/+$/, "");
    const wsUrl = `${base}/ws?token=${encodeURIComponent(srv.token)}`;

    this.setState(srv.id, "reconnecting");
    // shortcut: no CF-Access headers on the socket. rest() sends them, but a
    // browser/Electron WebSocket cannot set request headers, so a daemon
    // behind Access *service tokens* authenticates REST and leaves /ws at
    // "reconnecting". Upgrade needs a ticket/subprotocol path or a cookie —
    // upgrade this when the IDE really sits behind Access, not before.
    const ws = new this.WebSocketCtor(wsUrl);
    entry.ws = ws;

    ws.onopen = () => {
      this.setState(srv.id, "connected");
      // The backoff is NOT reset here: a daemon behind a load balancer that
      // accepts the upgrade and then dies (crash loop) would otherwise pin
      // reconnects at baseBackoffMs forever. It resets on the first frame,
      // which is the first proof the server is actually alive.
    };

    ws.onmessage = (ev: { data: string }) => {
      // First frame from the daemon: this connection earned a fresh backoff.
      entry.backoffMs = this.baseBackoffMs;
      let frame: HubEvent;
      try {
        frame = JSON.parse(ev.data);
      } catch {
        return;
      }
      // De-duplicate keepalive pings
      if (frame.type === "ping") return;
      for (const fn of this.subscribers) {
        fn(frame, srv.id);
      }
    };

    ws.onclose = () => {
      if (!this.running) return;
      entry.ws = null;
      this.setState(srv.id, "reconnecting");
      // Jitter: a daemon restart drops every window of every user at once, and
      // an unjittered backoff brings them all back on the same tick.
      const delay = Math.round(entry.backoffMs * (0.5 + Math.random() * 0.5));
      entry.backoffMs = Math.min(entry.backoffMs * 2, MAX_BACKOFF_MS);
      entry.reconnectTimer = setTimeout(() => {
        this.connect(srv);
      }, delay);
    };

    ws.onerror = () => {
      // onclose will follow; nothing to do here
    };
  }
}
