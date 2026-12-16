/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * lspChannel — JSON-RPC over the daemon's `/api/lsp/{id}` websocket.
 *
 * Pure, vscode-free: the transport is injected as a minimal WebSocket-shaped
 * object so the whole routing table is testable without a socket, a daemon or
 * a language server.
 *
 * What the daemon guarantees (docs/protocol-v2.md §2) and what this therefore
 * assumes:
 *  - one bare JSON object per websocket message (Content-Length framing is the
 *    daemon's business, already stripped);
 *  - request `id`s are rewritten to "<clientId>:<n>" on the way out and routed
 *    back to exactly this client, so a plain numeric id is unique enough here;
 *  - an idle socket gets `{"type":"ping"}` text frames — any frame without a
 *    `jsonrpc` member must be ignored, not treated as a malformed response;
 *  - `shutdown`/`exit` are answered/dropped by the daemon, so sending them is
 *    harmless but pointless: this client never sends them (the daemon owns the
 *    server lifecycle, and a client that closes a window must not kill the
 *    server out under everyone else).
 */

export interface ChannelSocket {
	send(data: string): void;
	close(): void;
	onmessage?: ((ev: { data: string }) => void) | null;
	onclose?: ((ev?: unknown) => void) | null;
	onerror?: ((ev?: unknown) => void) | null;
	readyState?: number;
}

export interface PendingRequest {
	method: string;
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	timer?: unknown;
}

export interface LspChannelOpts {
	/** Injectable timer; tests drive it directly. */
	setTimeout?: (fn: () => void, ms: number) => unknown;
	clearTimeout?: (handle: unknown) => void;
	/** ms before an unanswered request is rejected; 0 disables. */
	requestTimeoutMs?: number;
}

export class LspChannelClosed extends Error {
	readonly pendingMethods: string[];

	constructor(pendingMethods: string[]) {
		super(`lsp channel closed with ${pendingMethods.length} request(s) in flight`);
		this.name = 'LspChannelClosed';
		this.pendingMethods = pendingMethods;
	}
}

export class LspRequestError extends Error {
	readonly code: number;
	readonly data: unknown;

	constructor(code: number, message: string, data?: unknown) {
		super(`lsp ${code}: ${message}`);
		this.name = 'LspRequestError';
		this.code = code;
		this.data = data;
	}
}

/** Server-initiated requests we cannot answer (window/workDoneProgress etc.). */
type NotificationHandler = (method: string, params: unknown) => void;

export class LspChannel {
	private nextId = 1;
	private readonly pending = new Map<number, PendingRequest>();
	private readonly notificationHandlers = new Set<NotificationHandler>();
	private closed = false;
	private readonly setTimeout: (fn: () => void, ms: number) => unknown;
	private readonly clearTimeout: (handle: unknown) => void;
	private readonly requestTimeoutMs: number;

	private readonly ws: ChannelSocket;

	constructor(ws: ChannelSocket, opts: LspChannelOpts = {}) {
		this.ws = ws;
		this.setTimeout = opts.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
		this.clearTimeout = opts.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
		this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
		ws.onmessage = (ev) => this.onMessage(ev.data);
		ws.onclose = () => this.onClosed();
		ws.onerror = () => this.onClosed();
	}

	/** True once the socket is gone; callers use it to decide "degrade or error". */
	get isClosed(): boolean {
		return this.closed;
	}

	/** Number of requests awaiting a response — a cheap health signal for tests. */
	get inFlight(): number {
		return this.pending.size;
	}

	onNotification(handler: NotificationHandler): () => void {
		this.notificationHandlers.add(handler);
		return () => this.notificationHandlers.delete(handler);
	}

	/**
	 * Send a request and await its response. The id is ours, not the daemon's:
	 * it rewrites and restores them, so we only need uniqueness within this
	 * channel.
	 */
	request(method: string, params?: unknown): Promise<unknown> {
		if (this.closed) {
			return Promise.reject(new LspChannelClosed([]));
		}
		const id = this.nextId++;
		return new Promise<unknown>((resolve, reject) => {
			const entry: PendingRequest = { method, resolve, reject };
			if (this.requestTimeoutMs > 0) {
				entry.timer = this.setTimeout(() => {
					if (this.pending.delete(id)) {
						reject(new LspRequestError(-32001, `${method} timed out after ${this.requestTimeoutMs}ms`));
					}
				}, this.requestTimeoutMs);
			}
			this.pending.set(id, entry);
			try {
				this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
			} catch (err) {
				this.pending.delete(id);
				if (entry.timer !== undefined) {
					this.clearTimeout(entry.timer);
				}
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	/** Fire-and-forget. A notification never gets an id, so nothing is pending. */
	notify(method: string, params?: unknown): void {
		if (this.closed) {
			return;
		}
		this.ws.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
	}

	/**
	 * Drop the channel. Pending requests are rejected rather than left hanging:
	 * a language feature that never resolves is worse in an editor than one
	 * that fails fast and shows nothing.
	 */
	close(): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		this.rejectAll();
		try {
			this.ws.close();
		} catch { /* already gone */ }
	}

	private onClosed(): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		this.rejectAll();
	}

	private rejectAll(): void {
		const inFlight = [...this.pending.values()];
		this.pending.clear();
		for (const p of inFlight) {
			if (p.timer !== undefined) {
				this.clearTimeout(p.timer);
			}
			p.reject(new LspChannelClosed([p.method]));
		}
	}

	private onMessage(raw: string): void {
		let msg: any;
		try {
			msg = JSON.parse(raw);
		} catch {
			return; // unparseable frame: nothing sensible to route
		}
		// §2: "Clients must ignore any frame without a jsonrpc member" — that is
		// how the daemon's keepalive arrives.
		if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
			return;
		}

		if (msg.id !== undefined && msg.method === undefined) {
			// A response to one of our requests. The daemon guarantees this
			// socket only sees responses for ids it issued here, so a miss means
			// the request already timed out or was never ours.
			const id = typeof msg.id === 'number' ? msg.id : Number(msg.id);
			const entry = this.pending.get(id);
			if (!entry) {
				return;
			}
			this.pending.delete(id);
			if (entry.timer !== undefined) {
				this.clearTimeout(entry.timer);
			}
			if (msg.error) {
				entry.reject(new LspRequestError(msg.error.code ?? -32603, msg.error.message ?? 'lsp error', msg.error.data));
			} else {
				entry.resolve(msg.result);
			}
			return;
		}

		if (msg.method !== undefined && msg.id === undefined) {
			// Server notification (publishDiagnostics etc.).
			for (const h of this.notificationHandlers) {
				try {
					h(msg.method, msg.params);
				} catch { /* one bad handler must not break the channel */ }
			}
			return;
		}

		// Server-initiated *request*. We answer nothing (no client capabilities
		// ask for progress or workspaces/applyEdit); replying MethodNotFound
		// keeps the server from waiting forever on us.
		if (msg.method !== undefined && msg.id !== undefined) {
			this.ws.send(JSON.stringify({
				jsonrpc: '2.0',
				id: msg.id,
				error: { code: -32601, message: 'Method not found (pidux thin client)' },
			}));
		}
	}
}
