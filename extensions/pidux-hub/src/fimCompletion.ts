/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import type { FetchFn } from './types.js';
/**
 * fimCompletion - fill-in-the-middle inline completion logic.
 * Pure, vscode-free. Constructor-injected fetch/clock/readFile for testability.
 */

// --- Prefix/suffix extraction ---

export function extractFimContext(
  text: string, cursorOffset: number,
): { prefix: string; suffix: string } {
  const offset = Math.max(0, Math.min(cursorOffset, text.length));
  return { prefix: text.slice(0, offset), suffix: text.slice(offset) };
}

// --- Workspace context gathering ---

export async function gatherWorkspaceContext(
  readFile: (path: string) => Promise<string>,
  currentFile: string,
  neighbours: string[],
  opts: { maxNeighbours: number; byteBudget: number },
): Promise<string> {
  const { maxNeighbours, byteBudget } = opts;

  let currentContent = '';
  try {
    currentContent = await readFile(currentFile);
  } catch { /* skip */ }

  const parts: string[] = [];
  let totalBytes = 0;

  parts.push(currentContent);
  totalBytes += currentContent.length;

  const toInclude = neighbours.slice(0, maxNeighbours);
  for (const path of toInclude) {
    if (path === currentFile) {
    	continue;
    }
    try {
      const content = await readFile(path);
      const entry = '\n// --- ' + path + ' ---\n' + content;
      if (totalBytes + entry.length > byteBudget) {
        break;
      }
      parts.push(entry);
      totalBytes += entry.length;
    } catch { /* skip unreadable files */ }
  }

  const result = parts.join('');
  if (result.length > byteBudget) {
    return result.slice(0, byteBudget);
  }
  return result;
}

// --- Prompt construction ---

export function buildPrompt(prefix: string, suffix: string, workspaceContext: string): string {
  const parts: string[] = [];
  if (workspaceContext) {
    parts.push('<workspace_context>');
    parts.push(workspaceContext);
    parts.push('</workspace_context>');
  }
  parts.push('<fim_prefix>');
  parts.push(prefix);
  parts.push('</fim_prefix>');
  parts.push('<fim_suffix>');
  parts.push(suffix);
  parts.push('</fim_suffix>');
  parts.push('<fim_middle>');
  return parts.join('\n');
}

// --- Streaming completion ---

export interface StreamOpts {
  model: string;
  prompt: string;
  stop?: string[];
  maxTokens?: number;
  signal?: AbortSignal;
}

/**
 * Is this rejection the request being cancelled? Matched on `name`, NOT
 * `instanceof Error`: an engine's abort reason is a DOMException, which need
 * not inherit Error, and treating it as a failure would reject a completion
 * the user cancelled instead of answering "insert nothing".
 */
function isAbortError(err: unknown): boolean {
	return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

export async function streamCompletion(
  fetch: FetchFn,
  url: string,
  token: string,
  opts: StreamOpts,
): Promise<string> {
  const body: any = {
    model: opts.model,
    prompt: opts.prompt,
    stream: true,
    max_tokens: opts.maxTokens ?? 128,
  };
  if (opts.stop && opts.stop.length) {
  	body.stop = opts.stop;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
  	headers.Authorization = 'Bearer ' + token;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: opts.signal,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error('completion request failed: ' + res.status + ' ' + text);
  }

  // node's Response body is an async-iterable ReadableStream; the DOM lib types
  // do not say so, so say it here rather than silencing the whole expression.
  const reader = res.body as AsyncIterable<Uint8Array> | null;
  if (!reader) {
  	throw new Error('no response body');
  }

  const stopTokens = opts.stop ?? [];
  let accumulated = '';
  const decoder = new TextDecoder();
  let buffer = '';

  for await (const chunk of reader) {
    if (opts.signal?.aborted) {
    	break;
    }
    buffer += decoder.decode(chunk, { stream: true });

    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      if (!line.startsWith('data: ')) {
      	continue;
      }
      const payload = line.slice(6).trim();
      if (payload === '[DONE]') {
      	break;
      }
      try {
        const json = JSON.parse(payload);
        const text = json.choices?.[0]?.text ?? json.choices?.[0]?.delta?.content ?? '';
        accumulated += text;
      } catch { /* skip malformed lines */ }
    }

    if (stopTokens.length) {
      for (const stop of stopTokens) {
        const idx = accumulated.indexOf(stop);
        if (idx >= 0) {
          return accumulated.slice(0, idx);
        }
      }
    }
  }

  // Both abort exits must agree. The fetch throwing AbortError maps to "" in
  // the caller, but chunks already buffered when the abort lands take the
  // `break` above and used to fall through here as a PARTIAL completion — text
  // computed against a prefix the user had already extended, carrying nothing
  // that says "this was cancelled". A cancelled request produces nothing.
  if (opts.signal?.aborted) {
  	return '';
  }

  if (stopTokens.length) {
    for (const stop of stopTokens) {
      const idx = accumulated.indexOf(stop);
      if (idx >= 0) {
      	return accumulated.slice(0, idx);
      }
    }
  }

  return accumulated;
}

// --- FimProvider (debounce + abort orchestration) ---

export interface FimProviderOpts {
  fetch: (url: string, opts?: any) => Promise<Response>;
  readFile: (path: string) => Promise<string>;
  baseUrl: string;
  token: string;
  model: string;
  debounceMs?: number;
  maxTokens?: number;
  maxNeighbours?: number;
  byteBudget?: number;
}

export class FimProvider {
  private fetchFn: (url: string, opts?: any) => Promise<Response>;
  private readFile: (path: string) => Promise<string>;
  private baseUrl: string;
  private token: string;
  private model: string;
  private debounceMs: number;
  private maxTokens: number;
  private maxNeighbours: number;
  private byteBudget: number;

  private pendingTimer: any = null;
  private pendingResolvers: Array<{ resolve: (v: string) => void; reject: (e: any) => void }> = [];
  private currentAbort: AbortController | null = null;

  constructor(opts: FimProviderOpts) {
    this.fetchFn = opts.fetch;
    this.readFile = opts.readFile;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.token = opts.token;
    this.model = opts.model;
    this.debounceMs = opts.debounceMs ?? 90;
    this.maxTokens = opts.maxTokens ?? 128;
    this.maxNeighbours = opts.maxNeighbours ?? 5;
    this.byteBudget = opts.byteBudget ?? 32_768;
  }

  complete(
    prefix: string,
    suffix: string,
    currentFile: string,
    neighbours: string[],
  ): Promise<string> {
    if (this.currentAbort) {
      this.currentAbort.abort();
      this.currentAbort = null;
    }
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }

    return new Promise<string>((resolve, reject) => {
      this.pendingResolvers.push({ resolve, reject });

      this.pendingTimer = setTimeout(async () => {
        const resolvers = this.pendingResolvers.splice(0);
        this.pendingTimer = null;
        const ac = new AbortController();
        this.currentAbort = ac;

        try {
          const wsCtx = await gatherWorkspaceContext(
            this.readFile, currentFile, neighbours,
            { maxNeighbours: this.maxNeighbours, byteBudget: this.byteBudget },
          );
          const prompt = buildPrompt(prefix, suffix, wsCtx);
          const result = await streamCompletion(
            this.fetchFn,
            this.baseUrl + '/v1/completions',
            this.token,
            { model: this.model, prompt, stop: ['\n\n', '<|', '<|end|>'], signal: ac.signal, maxTokens: this.maxTokens },
          );
          for (const r of resolvers) {
          	r.resolve(result);
          }
        } catch (err) {
          for (const r of resolvers) {
            if (isAbortError(err)) {
              r.resolve('');
            } else {
              r.reject(err);
            }
          }
        } finally {
          if (this.currentAbort === ac) {
          	this.currentAbort = null;
          }
        }
      }, this.debounceMs);
    });
  }

  /**
   * Give up on whatever is in flight, resolving every waiting caller with "" —
   * the contract §3 states twice: a cancelled completion returns NOTHING.
   *
   * vscode's own cancellation token reaches this: without it, Escape only made
   * the caller ignore the answer, while the request kept streaming and the model
   * kept generating (and billing) for text nobody would ever insert.
   */
  cancel(): void {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
      for (const r of this.pendingResolvers.splice(0)) {
      	r.resolve('');
      }
    }
    this.currentAbort?.abort();
    this.currentAbort = null;
  }
}
