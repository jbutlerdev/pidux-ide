/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * vscodeFim — the inline-completion provider for pidux servers.
 *
 * Thin: prompt building, context gathering, streaming and abort semantics all
 * live in fimCompletion.ts (node-tested). This file only converts a vscode
 * document into prefix/suffix and back into an InlineCompletionItem.
 */
import * as vscode from 'vscode';
import { FimProvider } from './fimCompletion.js';
import type { PiduxServerRef, ServerLookup } from './vscodeFsProvider.js';

export interface FimSettings {
	enabled: boolean;
	/**
	 * OpenAI-compatible base URL serving /v1/completions. Deliberately NOT the
	 * daemon's baseUrl: piduxd has no completions route (docs/protocol-v2.md
	 * covers fs/lsp/presence/involved only), so pointing FIM at the daemon
	 * would 404 on every keystroke. Empty means "no model configured" and the
	 * provider stays silent.
	 */
	endpoint: string;
	token: string;
	model: string;
	debounceMs?: number;
	maxTokens?: number;
	/** Skip documents larger than this (a 5 MB buffer is not a completion cue). */
	maxDocumentBytes?: number;
}

/** Prefix longer than this is not a cue, it is an entire file. */
const MAX_CONTEXT_CHARS = 100_000;

export class PiduxInlineCompletionProvider implements vscode.InlineCompletionItemProvider {
	private fim: FimProvider | undefined;

	constructor(
		private readonly deps: {
			fetch: (url: string, opts?: unknown) => Promise<Response>;
			settings: () => FimSettings;
			/** Read a sibling file's text (works for pidux:// thanks to the FSP). */
			readFile: (piduxUri: string) => Promise<string>;
			onError?: (err: unknown) => void;
		},
	) {
		this.rebuild();
	}

	/** Called on activation and whenever pidux.fim.* changes. */
	rebuild(): void {
		const s = this.deps.settings();
		this.fim = s.enabled && s.endpoint && s.model
			? new FimProvider({
				fetch: this.deps.fetch as never,
				readFile: this.deps.readFile,
				baseUrl: s.endpoint,
				token: s.token,
				model: s.model,
				debounceMs: s.debounceMs,
				maxTokens: s.maxTokens,
			})
			: undefined;
	}

	get active(): boolean {
		return this.fim !== undefined;
	}

	async provideInlineCompletionItems(
		document: vscode.TextDocument,
		position: vscode.Position,
		_context: vscode.InlineCompletionContext,
		token: vscode.CancellationToken,
	): Promise<vscode.InlineCompletionItem[] | undefined> {
		if (!this.fim) {
			return undefined;
		}
		if (document.lineCount > 20_000) {
			return undefined;
		}
		if (document.getText().length > (this.deps.settings().maxDocumentBytes ?? 1_000_000)) {
			return undefined;
		}

		// A blank cursor position means the model would be inventing a line from
		// nothing; every keystroke in an empty buffer would pay for a request.
		const linePrefix = document.lineAt(position).text.slice(0, position.character);
		if (!linePrefix.trim()) {
			return undefined;
		}

		const prefix = document.getText(new vscode.Range(new vscode.Position(0, 0), position));
		const suffix = document.getText(
			new vscode.Range(position, document.lineAt(document.lineCount - 1).range.end),
		);
		if (prefix.length > MAX_CONTEXT_CHARS || suffix.length > MAX_CONTEXT_CHARS) {
			return undefined;
		}
		if (token.isCancellationRequested) {
			return undefined;
		}

		const current = document.uri.toString();
		const neighbours = siblingUris(document, current);
		// Wire the editor's cancellation to the request: Escape, or the cursor
		// moving, means the answer is worthless the moment it happens, and a
		// stream left running costs the model's time for a ghost text that is
		// already gone. Disposed at the end because a provider lives for the whole
		// window and these listeners are per request.
		const cancelled = token.onCancellationRequested(() => this.fim?.cancel());
		try {
			const text = await this.fim.complete(prefix, suffix, current, neighbours);
			if (token.isCancellationRequested || !text) {
				return undefined;
			}
			return [new vscode.InlineCompletionItem(text, new vscode.Range(position, position))];
		} catch (err) {
			// Inline completions must never surface an error dialog: a model that
			// is down is invisible, and the reason goes to the output channel.
			this.deps.onError?.(err);
			return undefined;
		} finally {
			cancelled.dispose();
		}
	}
}

/**
 * Up to 5 other already-open documents from the same directory — free context
 * (their bytes are already in memory) with no extra round trip. Workspace-wide
 * discovery is deliberately not done here: it would search the whole remote
 * tree on every pause in typing.
 */
function siblingUris(document: vscode.TextDocument, current: string): string[] {
	const dir = current.replace(/\/[^/]*$/, '/');
	const out: string[] = [];
	for (const other of vscode.workspace.textDocuments) {
		if (out.length >= 5) {
			break;
		}
		const uri = other.uri.toString();
		if (uri === current || other.uri.scheme !== document.uri.scheme) {
			continue;
		}
		if (!uri.startsWith(dir)) {
			continue;
		}
		out.push(uri);
	}
	return out;
}

/** Convenience for register.ts: does anything actually serve this document? */
export function fimEnabledFor(uri: vscode.Uri, lookup: ServerLookup): boolean {
	const serverId = uri.scheme === 'pidux' ? uri.authority : undefined;
	return !!serverId && lookup(serverId) !== undefined;
}

export type { PiduxServerRef };
