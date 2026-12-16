/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * remoteLspBridge — JSON-RPC URI translation for LSP over WS /api/lsp/{id}.
 * Pure, vscode-free. Rewrites every uri/targetUri/item.uri field in nested
 * JSON-RPC structures without touching non-uri string values.
 */

// ─── URI mapping interface ───────────────────────────────────────────────────

export interface UriMap {
  /** pidux://... → file://... (client → server direction) */
  toFile(piduxUri: string): string | undefined;
  /** file://... → pidux://... (server → client direction) */
  toPidux(fileUri: string): string | undefined;
}

// ─── Field names that carry URI values ───────────────────────────────────────

const URI_FIELDS = new Set([
  'uri',
  'targetUri',
  'targetSelectionUri',
]);

// Fields that contain a nested object with a `uri` field inside them
// e.g. textDocument: { uri: "..." }
const NESTED_URI_PARENTS = new Set([
  'textDocument',
  'textDocumentIdentifier',
  'versionedTextDocumentIdentifier',
  'optionalVersionedTextDocumentIdentifier',
  'textDocumentEdit',
]);

// ─── Core recursive rewriter ─────────────────────────────────────────────────

/** An object that carries a `uri` member (LSP nests document descriptors). */
function isUriHolder(v: unknown): v is { uri: string } {
  return typeof v === 'object' && v !== null && Object.hasOwn(v, 'uri') && isUriValue((v as { uri: unknown }).uri);
}

function isUriValue(v: unknown): v is string {
  return typeof v === 'string' && (v.startsWith('pidux://') || v.startsWith('file://'));
}

function rewriteValue(v: string, map: UriMap, direction: 'out' | 'in'): string {
  if (direction === 'out' && v.startsWith('pidux://')) {
    return map.toFile(v) ?? v;
  }
  if (direction === 'in' && v.startsWith('file://')) {
    return map.toPidux(v) ?? v;
  }
  return v;
}

function walkAndRewrite(obj: unknown, map: UriMap, direction: 'out' | 'in'): unknown {
  if (obj === null || obj === undefined) {
  	return obj;
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => walkAndRewrite(item, map, direction));
  }
  if (typeof obj !== 'object') {
  	return obj;
  }

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    if (key === 'changes' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      // WorkspaceEdit's OTHER shape: `changes` is a map whose KEYS are the
      // uris ({"file:///abs/a.ts": [TextEdit…]}), which tsserver's fixAll
      // code actions return. Rewriting values only left those keys as
      // file://, and the workbench then resolved them against the *local*
      // disk — an edit landing in an unrelated local file that happens to
      // share the absolute path, or a phantom document the other way.
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[isUriValue(k) ? rewriteValue(k, map, direction) : k] = walkAndRewrite(v, map, direction);
      }
      result[key] = out;
    } else if (URI_FIELDS.has(key) && isUriValue(value)) {
      result[key] = rewriteValue(value, map, direction);
    } else if (
      NESTED_URI_PARENTS.has(key) &&
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      isUriHolder(value)
    ) {
      // e.g. textDocument: { uri: "pidux://..." } → rewrite the uri inside
      result[key] = { ...value, uri: rewriteValue(value.uri, map, direction) };
    } else if (typeof value === 'object' && value !== null) {
      result[key] = walkAndRewrite(value, map, direction);
    } else {
      result[key] = value;
    }
  }
  return result;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Rewrite outgoing message (client → server): pidux:// → file://
 * Only `uri`-named fields (and known nested containers like textDocument.uri)
 * are touched. Non-uri string values (like `text`, `newName`, `message`) are
 * never modified, even if they contain "pidux://" as substring.
 */
export function translateOutgoing<T = unknown>(msg: T, map: UriMap): T {
  return walkAndRewrite(msg, map, 'out') as T;
}

/**
 * Rewrite incoming message (server → client): file:// → pidux://
 */
export function translateIncoming<T = unknown>(msg: T, map: UriMap): T {
  return walkAndRewrite(msg, map, 'in') as T;
}

// ─── LSP session lifecycle helpers ───────────────────────────────────────────

export interface LspSession {
  lspId: string;
  ws: any; // WebSocket instance
  attached: boolean;
}

export interface LspBridgeOpts {
  fetch: (url: string, opts?: any) => Promise<Response>;
  WebSocketCtor: new (url: string, protocols?: string | string[]) => any;
  baseUrl: string;
  token: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
}

/**
 * Ensure an LSP server is running and return its ID + attach a WebSocket.
 */
export async function ensureAndAttach(
  opts: LspBridgeOpts,
  req: { cmd: string; args?: string[]; cwd: string; languages: string[] },
): Promise<LspSession> {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = {
    Authorization: `Bearer ${opts.token}`,
    'Content-Type': 'application/json',
  };
  if (opts.cfAccessClientId) {
  	headers['CF-Access-Client-Id'] = opts.cfAccessClientId;
  }
  if (opts.cfAccessClientSecret) {
  	headers['CF-Access-Client-Secret'] = opts.cfAccessClientSecret;
  }

  const res = await opts.fetch(`${base}/api/lsp/ensure`, {
    method: 'POST',
    headers,
    body: JSON.stringify(req),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`lsp/ensure failed: ${res.status} ${body}`);
  }
  const { lsp_id } = (await res.json()) as { lsp_id: string };

  // Build WS URL with token query param
  const wsProto = base.startsWith('https') ? 'wss:' : 'ws:';
  const wsHost = base.replace(/^https?:\/\//, '');
  const wsUrl = `${wsProto}//${wsHost}/api/lsp/${lsp_id}?token=${encodeURIComponent(opts.token)}`;

  const ws = new opts.WebSocketCtor(wsUrl);
  // No subprotocol negotiation. shortcut: real Cloudflare Access needs a cookie
  // or a ticket; cfAccessClientId/Secret are sent as headers on the REST call
  // only. Upgrade this when the IDE really sits behind Access, not before.

  return new Promise<LspSession>((resolve, reject) => {
    const drop = () => {
      // A socket whose handshake finishes after we gave up is still attached to
      // the daemon's pooled server, and any attach cancels the 5-minute idle reap
      // (§2). Abandoning it there means the language server lives for the rest of
      // the daemon's life with nobody reading its pipe.
      try { (ws as unknown as { close?: () => void }).close?.(); } catch { /* already gone */ }
    };
    let settled = false;
    const fail = (why: string) => {
      if (settled) {
      	return;
      }
      settled = true;
      clearTimeout(timer);
      drop();
      reject(new Error(why));
    };
    const timer = setTimeout(() => fail('LSP WS connect timeout'), 10_000);
    // A socket that is closed before it ever opened fires neither onopen nor
    // onerror on every engine, and without this the caller waited the full 10 s
    // for a timeout that had nothing to wait for.
    ws.onclose = () => fail('LSP WS closed before it opened');
    ws.onopen = () => {
      if (settled) { drop(); return; } // timed out/errored already; do not hand back a dead session
      settled = true;
      clearTimeout(timer);
      resolve({ lspId: lsp_id, ws, attached: true });
    };
    ws.onerror = (e: any) => fail(`LSP WS error: ${e?.message ?? 'unknown'}`);
  });
}
