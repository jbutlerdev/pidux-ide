/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * vscodeLsp — language features for `pidux://` documents, answered by a
 * language server the *daemon* owns.
 *
 * The heavy parts are elsewhere and already tested: LspChannel does the
 * request/response routing over the daemon's websocket, remoteLspBridge does
 * the pidux:// ↔ file:// rewriting (values *and* WorkspaceEdit.changes keys).
 * This file only builds LSP-shaped params from vscode shapes and back, and
 * keeps the server's document view in step.
 *
 * The daemon owns the server lifecycle (§2): we send initialize once and never
 * send shutdown/exit — closing a window must not kill the server out from under
 * every other client.
 */
import * as vscode from 'vscode';
import { ensureAndAttach, translateIncoming, translateOutgoing, type UriMap } from './remoteLspBridge.js';
import { LspChannel } from './lspChannel.js';
import { makeLspUriMap, parsePiduxUri, splitUnderRoot } from './remoteFsProvider.js';
import type { PiduxServerRef, ServerLookup } from './vscodeFsProvider.js';

export interface LspServerSpec {
	cmd: string;
	args?: string[];
	languages: string[];
}

export interface LspDeps {
	lookup: ServerLookup;
	fetch: (url: string, opts?: unknown) => Promise<Response>;
	WebSocketCtor?: new (url: string, protocols?: string | string[]) => unknown;
	/** The daemon's exported roots, which are the only absolute paths a language
	 *  server may be started in. A URI path is absolute on the SERVER, and the
	 *  configured root is the longest one containing it — guessing (by prefixing
	 *  "/") would spawn one server per directory under a nested root. */
	roots: { of(serverId: string): Promise<string[]> };
	/** A server that will not answer is a support question, not a dialog. */
	onError?(what: string, err: unknown): void;
}

/** One remote language server, lazily started, shared by every document of its languages. */
class RemoteLanguageServer {
	/** How long to leave a server that failed to start alone (see connect). */
	private static readonly FAIL_COOLDOWN_MS = 15_000;
	private channel: LspChannel | undefined;
	private opening: Promise<LspChannel> | undefined;
	private readonly openedDocuments = new Set<string>();
	/** True once initialize came back. A server may legally answer `result: null`
	 * (LSP 3.17), which a "did we get a result?" test read as never initialized —
	 * and the smoke trusts this flag to mean the server is talking to us. */
	private ready = false;
	/** When ensure/initialize last failed, so a server that cannot start is not
	 * re-spawned on every keystroke (see connect). */
	private failedAt = 0;

	constructor(
		private readonly srv: PiduxServerRef,
		private readonly spec: LspServerSpec,
		private readonly cwd: string,
		private readonly deps: LspDeps,
	) {}

	private get map(): UriMap {
		// Lives in the vscode-free module so it can be tested: this translation is
		// the LSP adapter's whole contract, and a version of it that joined `cwd`
		// to a path that was already absolute was invisible to every fixture,
		// because both directions were wrong in the same way.
		return makeLspUriMap(this.srv.id, this.cwd);
	}

	/** Ensure the process (daemon side) and open one channel to it. */
	async connect(): Promise<LspChannel> {
		if (this.channel && !this.channel.isClosed) {
			return this.channel;
		}
		if (this.opening) {
			return this.opening;
		}
		// A server whose cmd does not exist, or whose cwd the daemon cannot spawn
		// in, fails here — and every provider call funnels through connect(). With
		// no memory of that, each completion/hover/symbol while the user types is a
		// fresh POST /api/lsp/ensure plus a websocket plus an initialize: against a
		// remote daemon that is a self-inflicted pile-up, and the daemon can only
		// reuse a pool entry that a successful spawn created. One quiet cooldown per
		// server, then a single retry that can succeed.
		const since = Date.now() - this.failedAt;
		if (this.failedAt !== 0 && since < RemoteLanguageServer.FAIL_COOLDOWN_MS) {
			throw new Error(`language server ${this.spec.cmd} failed to start ${Math.round(since / 1000)}s ago; retrying in ${Math.ceil((RemoteLanguageServer.FAIL_COOLDOWN_MS - since) / 1000)}s`);
		}
		this.opening = (async () => {
			let session: Awaited<ReturnType<typeof ensureAndAttach>> | undefined;
			let ch: LspChannel | undefined;
			try {
				session = await ensureAndAttach(
				{
					fetch: this.deps.fetch as never,
					WebSocketCtor: (this.deps.WebSocketCtor
					?? (globalThis as unknown as { WebSocket?: new (url: string, protocols?: string | string[]) => unknown }).WebSocket) as never,
					baseUrl: this.srv.baseUrl,
					token: this.srv.token,
					cfAccessClientId: this.srv.cfAccessClientId,
					cfAccessClientSecret: this.srv.cfAccessClientSecret,
				},
				{ cmd: this.spec.cmd, args: this.spec.args ?? [], cwd: this.cwd, languages: this.spec.languages },
			);
			ch = new LspChannel(session.ws as never);
			const rootUri = 'file://' + this.cwd.split('/').map(encodeURIComponent).join('/');
			// §2: exactly one initialize reaches the child; the daemon caches the
			// answer for anyone who races us, so sending ours is still required —
			// servers refuse every other request until it arrives.
			await ch.request('initialize', {
				processId: null,
				clientInfo: { name: 'pidux-ide', version: '0.1.0' },
				rootUri,
				capabilities: {
					textDocument: {
						completion: { completionItem: { snippetSupport: false, documentationFormat: ['plaintext'] } },
						hover: { contentFormat: ['plaintext', 'markdown'] },
						definition: {},
						references: {},
						documentSymbol: { hierarchicalDocumentSymbolSupport: true },
						signatureHelp: {},
					},
					workspace: { workspaceFolders: true },
				},
				workspaceFolders: [{ uri: rootUri, name: this.cwd.split('/').pop() ?? this.cwd }],
			});
			this.ready = true;
			ch.notify('initialized', {});
			// Documents opened while we were connecting must be re-announced.
			this.openedDocuments.clear();
			this.channel = ch;
			this.failedAt = 0;
			return ch;
			} catch (err) {
				// Nobody else holds this socket. Left open it stays attached to the
				// daemon's pooled server — and any attach cancels the 5-minute idle
				// reap (§2), so the child outlives us with no reader on the pipe.
				this.ready = false;
				this.failedAt = Date.now();
				try { ch?.close(); } catch { /* already gone */ }
				try { (session?.ws as { close?: () => void } | undefined)?.close?.(); } catch { /* already gone */ }
				throw err;
			}
		})().finally(() => { this.opening = undefined; });
		return this.opening;
	}

	/** Translate, forward, translate back. A dead server is no result, not an error dialog. */
	async request<T = unknown>(method: string, params: unknown): Promise<T | undefined> {
		try {
			const ch = await this.connect();
			const out = translateOutgoing(params, this.map);
			const res = await ch.request(method, out);
			return translateIncoming(res, this.map) as T;
		} catch (err) {
			// Swallowed, because a language server that will not answer must not
			// interrupt typing — but "silently never works" is how a wrong cwd or
			// a dead child hides for weeks, so the reason goes to the output log.
			this.deps.onError?.(`language server request ${method} for ${this.cwd}`, err);
			return undefined;
		}
	}

	async didOpen(doc: vscode.TextDocument): Promise<void> {
		const uri = doc.uri.toString();
		try {
			const ch = await this.connect();
			if (this.openedDocuments.has(uri)) {
				return;
			}
			this.openedDocuments.add(uri);
			this.announce(ch, doc);
		} catch (err) {
			this.deps.onError?.(`didOpen ${doc.uri.toString(true)}`, err);
		}
	}

	async didChange(doc: vscode.TextDocument): Promise<void> {
		const uri = doc.uri.toString();
		try {
			// Ask the channel FIRST and only then whether this document is known to
			// it: a reconnect clears the set, so a check made before connect() would
			// let a didChange through to a server that never saw the didOpen — and
			// nothing ever re-announces it, so navigation would answer from the bytes
			// that were saved before the drop for the rest of the session.
			const ch = await this.connect();
			if (!this.openedDocuments.has(uri)) {
				this.openedDocuments.add(uri);
				this.announce(ch, doc);
				return;
			}
			// Full-sync on save rather than incremental typing: the server only
			// needs the saved bytes to answer navigation, and incremental ranges
			// would have to be translated twice for no user-visible gain.
			ch.notify('textDocument/didChange', translateOutgoing({
				textDocument: { uri, version: Date.now() },
				contentChanges: [{ text: doc.getText() }],
			}, this.map));
		} catch (err) {
			this.deps.onError?.(`didChange ${doc.uri.toString(true)}`, err);
		}
	}

	/** The didOpen body, shared so a reconnect cannot send a change nobody opened. */
	private announce(ch: LspChannel, doc: vscode.TextDocument): void {
		ch.notify('textDocument/didOpen', translateOutgoing({
			textDocument: {
				uri: doc.uri.toString(),
				languageId: doc.languageId,
				version: 1,
				text: doc.getText(),
			},
		}, this.map));
	}

	async didClose(doc: vscode.TextDocument): Promise<void> {
		const uri = doc.uri.toString();
		if (!this.openedDocuments.delete(uri)) {
			return;
		}
		try {
			const ch = await this.connect();
			ch.notify('textDocument/didClose', translateOutgoing({ textDocument: { uri } }, this.map));
		} catch (err) {
			this.deps.onError?.(`didClose ${doc.uri.toString(true)}`, err);
		}
	}

	dispose(): void {
		// No shutdown/exit: the daemon owns the process and reaps it when the
		// last client detaches (§2). Closing the socket is our whole duty here.
		this.channel?.close();
		this.channel = undefined;
		this.openedDocuments.clear();
	}

	/** Exposed for the smoke test: proves initialize completed without a dialog. */
	get initialized(): boolean {
		return this.ready;
	}
}

function piduxDocs(language: string): vscode.DocumentFilter {
	return { scheme: 'pidux', language };
}

function toPosition(p: { line: number; character: number }): vscode.Position {
	return new vscode.Position(p.line, p.character);
}

function toRange(r: { start: { line: number; character: number }; end: { line: number; character: number } }): vscode.Range {
	return new vscode.Range(toPosition(r.start), toPosition(r.end));
}

function docUriParams(doc: vscode.TextDocument, position: vscode.Position): {
	textDocument: { uri: string };
	position: { line: number; character: number };
} {
	return {
		textDocument: { uri: doc.uri.toString() },
		position: { line: position.line, character: position.character },
	};
}

/**
 * Registers completion/hover/definition/references/symbol providers for every
 * language a configured server claims. Returns the disposables (which also
 * close the channels).
 */
export class PiduxLanguageFeatures {
	private readonly servers = new Map<string, RemoteLanguageServer>();
	private readonly disposables: vscode.Disposable[] = [];

	constructor(private readonly deps: LspDeps, private readonly specs: LspServerSpec[]) {}

	private async serverFor(doc: vscode.TextDocument): Promise<RemoteLanguageServer | undefined> {
		const spec = this.specs.find((s) => s.languages.includes(doc.languageId));
		if (!spec) {
			return undefined;
		}
		const parsed = parsePiduxUri(doc.uri.toString());
		const srv = this.deps.lookup(parsed.serverId);
		if (!srv) {
			return undefined;
		}
		let cwd: string;
		try {
			cwd = splitUnderRoot(parsed.root, await this.deps.roots.of(parsed.serverId)).root;
		} catch (err) {
			this.deps.onError?.(`cannot place ${doc.uri.toString(true)} inside any root of ${srv.id}`, err);
			return undefined;
		}
		const key = `${srv.id}|${cwd}|${spec.cmd}`;
		let server = this.servers.get(key);
		if (!server) {
			server = new RemoteLanguageServer(srv, spec, cwd, this.deps);
			this.servers.set(key, server);
			this.disposables.push(new vscode.Disposable(() => server?.dispose()));
		}
		return server;
	}

	register(): vscode.Disposable {
		const all: vscode.DocumentFilter[] = [];
		for (const spec of this.specs) {
			for (const lang of spec.languages) {
				all.push(piduxDocs(lang));
			}
		}
		if (all.length === 0) {
			return new vscode.Disposable(() => { /* nothing configured */ });
		}

		// Keep the server's view of open documents current. didOpen on open and
		// didChange on save is enough for navigation; unsaved buffers answer from
		// the last saved bytes, which is what a remote server can honestly do.
		this.disposables.push(vscode.workspace.onDidOpenTextDocument((doc) => {
			if (doc.uri.scheme === 'pidux') {
				void this.serverFor(doc).then((s) => s?.didOpen(doc));
			}
		}));
		this.disposables.push(vscode.workspace.onDidSaveTextDocument((doc) => {
			if (doc.uri.scheme === 'pidux') {
				void this.serverFor(doc).then((s) => s?.didChange(doc));
			}
		}));
		this.disposables.push(vscode.workspace.onDidCloseTextDocument((doc) => {
			if (doc.uri.scheme === 'pidux') {
				void this.serverFor(doc).then((s) => s?.didClose(doc));
			}
		}));
		// Documents already open when this activates (restore session, or the
		// provider registered after the file was opened).
		for (const doc of vscode.workspace.textDocuments) {
			if (doc.uri.scheme === 'pidux' && this.specs.some((s) => s.languages.includes(doc.languageId))) {
				void this.serverFor(doc).then((s) => s?.didOpen(doc));
			}
		}

		this.disposables.push(vscode.languages.registerCompletionItemProvider(all, {
			// (document, position, token, context) — token is third here, unlike
			// most providers, and swapping them type-checks as long as both are
			// objects, which is exactly how you end up reading cancellation off
			// the completion context and never cancelling anything.
			provideCompletionItems: async (doc, position, token, _context) => {
				const res = await (await this.serverFor(doc))?.request<{ items?: RawCompletionItem[] } | RawCompletionItem[]>(
					'textDocument/completion', docUriParams(doc, position));
				if (token.isCancellationRequested || !res) {
					return undefined;
				}
				const items = Array.isArray(res) ? res : res.items ?? [];
				return items.slice(0, 200).map((it) => {
					const item = new vscode.CompletionItem(it.label, it.kind ? it.kind - 1 : undefined);
					if (it.detail) {
						item.detail = it.detail;
					}
					if (typeof it.insertText === 'string') {
						item.insertText = it.insertText;
					}
					return item;
				});
			},
		}, '.'));

		this.disposables.push(vscode.languages.registerHoverProvider(all, {
			provideHover: async (doc, position, token) => {
				const res = await (await this.serverFor(doc))?.request<{ contents: unknown }>('textDocument/hover', docUriParams(doc, position));
				if (token.isCancellationRequested || !res?.contents) {
					return undefined;
				}
				const text = hoverText(res.contents);
				if (!text) {
					return undefined;
				}
				return new vscode.Hover(new vscode.MarkdownString(text));
			},
		}));

		this.disposables.push(vscode.languages.registerDefinitionProvider(all, {
			provideDefinition: async (doc, position, token) => {
				const res = await (await this.serverFor(doc))?.request<RawLocation[] | RawLocation>(
					'textDocument/definition', docUriParams(doc, position));
				if (token.isCancellationRequested || !res) {
					return undefined;
				}
				return toLocations(res);
			},
		}));

		this.disposables.push(vscode.languages.registerReferenceProvider(all, {
			provideReferences: async (doc, position, _ctx, token) => {
				const res = await (await this.serverFor(doc))?.request<RawLocation[]>('textDocument/references', {
					...docUriParams(doc, position),
					context: { includeDeclaration: true },
				});
				if (token.isCancellationRequested || !res) {
					return undefined;
				}
				return toLocations(res);
			},
		}));

		this.disposables.push(vscode.languages.registerDocumentSymbolProvider(all, {
			provideDocumentSymbols: async (doc, token) => {
				const res = await (await this.serverFor(doc))?.request<RawSymbol[]>('textDocument/documentSymbol', {
					textDocument: { uri: doc.uri.toString() },
				});
				if (token.isCancellationRequested || !Array.isArray(res)) {
					return undefined;
				}
				return res.map(toSymbol).filter((s): s is vscode.DocumentSymbol => !!s);
			},
		}));

		return new vscode.Disposable(() => {
			for (const d of this.disposables) {
				d.dispose();
			}
			this.disposables.length = 0;
			this.servers.clear();
		});
	}
}

// ─── LSP shapes as the server sends them, mapped into vscode classes ─────────
// Deliberately loose: an LSP response is a union of shapes (Location |
// LocationLink | null, MarkupContent | MarkedString | string) and a provider
// that throws because one variant arrived is worse than one that shows
// nothing. Every field read here is optional-checked.

interface RawCompletionItem { label: string; kind?: number; detail?: string; insertText?: string }
interface RawLocation { uri: string; range: { start: { line: number; character: number }; end: { start?: never; line: number; character: number } } }
interface RawSymbol {
	name: string; kind: number; range: { start: { line: number; character: number }; end: { line: number; character: number } };
	selectionRange?: { start: { line: number; character: number }; end: { line: number; character: number } };
	children?: RawSymbol[];
	detail?: string;
}

function toLocations(res: RawLocation[] | RawLocation | undefined): vscode.Location[] | undefined {
	if (!res) {
		return undefined;
	}
	const list = Array.isArray(res) ? res : [res];
	const out: vscode.Location[] = [];
	for (const loc of list) {
		// LocationLink (targetUri/targetSelectionRange) arrives from some servers
		// for definition; accept both shapes rather than dropping the result.
		const anyLoc = loc as unknown as { uri?: string; targetUri?: string; range?: RawLocation['range']; targetSelectionRange?: RawLocation['range'] };
		const uri = anyLoc.uri ?? anyLoc.targetUri;
		const range = anyLoc.range ?? anyLoc.targetSelectionRange;
		if (!uri || !range?.start) {
			continue;
		}
		out.push(new vscode.Location(vscode.Uri.parse(uri), toRange(range)));
	}
	return out.length ? out : undefined;
}

function hoverText(contents: unknown): string | undefined {
	if (typeof contents === 'string') {
		return contents;
	}
	if (Array.isArray(contents)) {
		const parts = contents.map(hoverText).filter((s): s is string => !!s);
		return parts.length ? parts.join('\n\n') : undefined;
	}
	if (contents && typeof contents === 'object') {
		const c = contents as { value?: unknown; language?: unknown };
		if (typeof c.value === 'string') {
			return typeof c.language === 'string' ? '```' + c.language + '\n' + c.value + '\n```' : c.value;
		}
	}
	return undefined;
}

/** LSP SymbolKind is 1-based, vscode's DocumentSymbolKind is 0-based. */
function toSymbol(s: RawSymbol): vscode.DocumentSymbol | undefined {
	if (!s?.name || !s.range?.start) {
		return undefined;
	}
	const kind = Math.max(0, Math.min(26, (s.kind ?? 1) - 1)) as unknown as vscode.SymbolKind;
	const sel = s.selectionRange ?? s.range;
	const sym = new vscode.DocumentSymbol(s.name, s.detail ?? '', kind, toRange(s.range), toRange(sel));
	if (Array.isArray(s.children)) {
		sym.children = s.children.map(toSymbol).filter((c): c is vscode.DocumentSymbol => !!c);
	}
	return sym;
}
