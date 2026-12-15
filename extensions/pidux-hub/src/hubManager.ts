/**
 * hubManager — multi-server WebSocket aggregator + REST helpers.
 * Pure, vscode-free. Constructor-injected fetch/WebSocket/clock for testability.
 */

export interface Server {
  id: string;
  name: string;
  baseUrl: string;
  token: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
}

export interface HubEvent {
  type: string;
  session_id?: string;
  data?: unknown;
}

export type Subscriber = (event: HubEvent, serverId: string) => void;

export type ServerState = "idle" | "connected" | "reconnecting" | "disconnected";

export interface HubManagerOpts {
  servers: Server[];
  WebSocketCtor: new (url: string, protocols?: string | string[]) => any;
  fetch: (url: string, opts?: any) => Promise<Response>;
  clock: () => number;
  baseBackoffMs?: number;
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
  private clock: () => number;
  private running = false;

  private baseBackoffMs: number;

  constructor(opts: HubManagerOpts) {
    this.servers = new Map(opts.servers.map((s) => [s.id, s]));
    this.states = new Map();
    this.subscribers = new Set();
    this.WebSocketCtor = opts.WebSocketCtor;
    this.fetchFn = opts.fetch;
    this.clock = opts.clock;
    this.baseBackoffMs = opts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    for (const s of opts.servers) {
      this.states.set(s.id, { state: "idle", ws: null, reconnectTimer: null, backoffMs: this.baseBackoffMs });
    }
  }

  start(): void {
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
      entry.state = "disconnected";
    }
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

    entry.state = "reconnecting";
    const ws = new this.WebSocketCtor(wsUrl);
    entry.ws = ws;

    ws.onopen = () => {
      entry.state = "connected";
      entry.backoffMs = this.baseBackoffMs;
    };

    ws.onmessage = (ev: { data: string }) => {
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
      entry.state = "reconnecting";
      const delay = entry.backoffMs;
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
