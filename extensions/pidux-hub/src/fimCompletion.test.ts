/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Tests for fimCompletion — debounce, abort, streaming, stop tokens, byte budget.
 * Run: node --experimental-strip-types --test pidux-ide/extensions/pidux-hub/src/fimCompletion.test.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractFimContext,
  gatherWorkspaceContext,
  buildPrompt,
  streamCompletion,
  FimProvider,
} from './fimCompletion.ts';

// --- extractFimContext ---

describe('extractFimContext', () => {
  it('splits prefix/suffix at cursor position', () => {
    const text = 'line1\nline2\nline3';
    const { prefix, suffix } = extractFimContext(text, 11);
    assert.equal(prefix, 'line1\nline2');
    assert.equal(suffix, '\nline3');
  });

  it('splits at start of a new line', () => {
    const text = 'line1\nline2\nline3';
    const { prefix, suffix } = extractFimContext(text, 12);
    assert.equal(prefix, 'line1\nline2\n');
    assert.equal(suffix, 'line3');
  });

  it('handles cursor at 0', () => {
    const { prefix, suffix } = extractFimContext('hello', 0);
    assert.equal(prefix, '');
    assert.equal(suffix, 'hello');
  });

  it('handles cursor at end', () => {
    const { prefix, suffix } = extractFimContext('hello', 5);
    assert.equal(prefix, 'hello');
    assert.equal(suffix, '');
  });

  it('handles empty text', () => {
    const { prefix, suffix } = extractFimContext('', 0);
    assert.equal(prefix, '');
    assert.equal(suffix, '');
  });
});

// --- gatherWorkspaceContext ---

describe('gatherWorkspaceContext', () => {
  function mkRead(contents: Record<string, string>) {
    return async (path: string): Promise<string> => contents[path] ?? '';
  }

  it('includes current file and N neighbours by recency', async () => {
    const read = mkRead({
      'a.ts': 'AAA',
      'b.ts': 'BBB',
      'c.ts': 'CCC',
      'd.ts': 'DDD',
    });
    const result = await gatherWorkspaceContext(read, 'a.ts', ['b.ts', 'c.ts', 'd.ts'], { maxNeighbours: 2, byteBudget: 1000 });
    assert.ok(result.includes('AAA'));
    assert.ok(result.includes('BBB'));
    assert.ok(result.includes('CCC'));
    assert.ok(!result.includes('DDD'));
  });

  it('respects byte budget - trims from the end', async () => {
    const read = mkRead({
      'a.ts': 'x'.repeat(100),
      'b.ts': 'y'.repeat(100),
      'c.ts': 'z'.repeat(100),
    });
    const result = await gatherWorkspaceContext(read, 'a.ts', ['b.ts', 'c.ts'], { maxNeighbours: 10, byteBudget: 250 });
    assert.ok(result.length <= 250);
    assert.ok(result.startsWith('x'.repeat(100)));
  });

  it('skips files that throw on read', async () => {
    const read = async (path: string): Promise<string> => {
      if (path === 'b.ts') {
      	throw new Error('ENOENT');
      }
      return 'content-' + path;
    };
    const result = await gatherWorkspaceContext(read, 'a.ts', ['b.ts', 'c.ts'], { maxNeighbours: 5, byteBudget: 1000 });
    assert.ok(result.includes('content-a.ts'));
    assert.ok(!result.includes('content-b.ts'));
    assert.ok(result.includes('content-c.ts'));
  });
});

// --- buildPrompt ---

describe('buildPrompt', () => {
  it('wraps prefix and suffix in FIM markers', () => {
    const prompt = buildPrompt('PREFIX', 'SUFFIX', 'workspace ctx');
    assert.ok(prompt.includes('PREFIX'));
    assert.ok(prompt.includes('SUFFIX'));
    assert.ok(prompt.includes('workspace ctx'));
  });
});

// --- streamCompletion ---

describe('streamCompletion', () => {
  function mockFetchSSE(chunks: string[]) {
    return async (_url: string, _opts: any) => {
      const body = chunks
        .map((c) => 'data: ' + JSON.stringify({ choices: [{ text: c }] }) + '\n\n')
        .join('') + 'data: [DONE]\n\n';
      return {
        ok: true,
        status: 200,
        body: {
          [Symbol.asyncIterator]: async function* () {
            const encoder = new TextEncoder();
            yield encoder.encode(body);
          },
        },
      };
    };
  }

  it('collects streamed text', async () => {
    const fetch = mockFetchSSE(['hel', 'lo']);
    const result = await streamCompletion(fetch as unknown as FetchFn, 'http://api/v1/completions', 'tok', {
      model: 'm', prompt: 'x', stop: ['\n'],
    });
    assert.equal(result, 'hello');
  });

  it('truncates at stop token', async () => {
    const fetch = mockFetchSSE(['hello', '\nworld', 'more']);
    const result = await streamCompletion(fetch as unknown as FetchFn, 'http://api/v1/completions', 'tok', {
      model: 'm', prompt: 'x', stop: ['\n'],
    });
    assert.equal(result, 'hello');
  });

  it('cancellation aborts mid-stream', async () => {
    let aborted = false;
    const fetch = async (_url: string, opts: any) => {
      const signal = opts.signal as AbortSignal;
      return {
        ok: true,
        status: 200,
        body: {
          [Symbol.asyncIterator]: async function* () {
            const encoder = new TextEncoder();
            yield encoder.encode('data: ' + JSON.stringify({ choices: [{ text: 'abc' }] }) + '\n\n');
            if (signal.aborted) { aborted = true; return; }
            await new Promise((r) => setTimeout(r, 50));
            if (signal.aborted) { aborted = true; return; }
            yield encoder.encode('data: ' + JSON.stringify({ choices: [{ text: 'def' }] }) + '\n\n');
            yield encoder.encode('data: [DONE]\n\n');
          },
        },
      };
    };
    const ac = new AbortController();
    const promise = streamCompletion(fetch as unknown as FetchFn, 'http://api/v1/completions', 'tok', {
      model: 'm', prompt: 'x', stop: [], signal: ac.signal,
    });
    // cancel after 10ms
    setTimeout(() => ac.abort(), 10);
    const result = await promise;
    // should be partial (just "abc") or empty
    assert.ok(!result.includes('def'), 'should not contain text after cancel');
  });
});

// --- FimProvider debounce ---

describe('FimProvider debounce', () => {
  it('collapses 20 rapid keystrokes into 1 request', async () => {
    let callCount = 0;
    const fetch = async () => {
      callCount++;
      return {
        ok: true,
        status: 200,
        body: {
          [Symbol.asyncIterator]: async function* () {
            const encoder = new TextEncoder();
            yield encoder.encode('data: ' + JSON.stringify({ choices: [{ text: 'x' }] }) + '\n\n');
            yield encoder.encode('data: [DONE]\n\n');
          },
        },
      } as unknown as Response;
    };
    let now = 0;
    const provider = new FimProvider({
      fetch: fetch as unknown as FetchFn,
      readFile: async () => '',
      baseUrl: 'http://api',
      token: 't',
      model: 'm',
      debounceMs: 90,
    });

    const results: string[] = [];
    // fire 20 keystrokes in rapid succession (all within debounce window)
    for (let i = 0; i < 20; i++) {
      const p = provider.complete('prefix', 'suffix', 'file.ts', []);
      p.then((r) => results.push(r));
      now += 1; // 1ms per keystroke, all within 90ms window
    }
    // wait for debounce to fire
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(callCount, 1, `expected 1 request, got ${callCount}`);
  });

  it('in-flight request is aborted when a new one starts', async () => {
    const signals: AbortSignal[] = [];
    let resolveFirst: (() => void) | undefined;
    const fetch = async (_url: string, opts: any) => {
      const sig = opts.signal as AbortSignal | undefined;
      signals.push(sig!);
      if (signals.length === 1 && sig) {
        // first request: hang until aborted
        await new Promise<void>((r) => {
          resolveFirst = r;
          sig.addEventListener('abort', r);
        });
      }
      return {
        ok: true,
        status: 200,
        body: {
          [Symbol.asyncIterator]: async function* () {
            const encoder = new TextEncoder();
            yield encoder.encode('data: ' + JSON.stringify({ choices: [{ text: 'result' }] }) + '\n\n');
            yield encoder.encode('data: [DONE]\n\n');
          },
        },
      } as unknown as Response;
    };
    const provider = new FimProvider({
      fetch: fetch as unknown as FetchFn,
      readFile: async () => '',
      baseUrl: 'http://api',
      token: 't',
      model: 'm',
      debounceMs: 0,
    });

    const p1 = provider.complete('a', 'b', 'f.ts', []);
    // small delay so the first request fires
    await new Promise((r) => setTimeout(r, 5));
    const p2 = provider.complete('a2', 'b2', 'f.ts', []);
    await new Promise((r) => setTimeout(r, 5));
    // first should be aborted
    if (resolveFirst) {
    	resolveFirst();
    }
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.ok(signals[0].aborted, 'first request should be aborted');
    assert.equal(r2, 'result');
  });
});

// An aborted stream has two exits and they must agree: the fetch throwing
// AbortError (→ "") and chunks already buffered when abort lands (the read
// loop breaks and fell through to `return accumulated`, i.e. a partial
// completion that is indistinguishable from a real one). A caller that does
// not independently honour the token would insert text computed against a
// prefix the user already extended.
it('an aborted stream resolves to empty even when chunks were buffered', async () => {
  const ac = new AbortController();
  const fetch = async () => ({
    ok: true,
    body: {
      [Symbol.asyncIterator]: async function* () {
        const enc = new TextEncoder();
        // one chunk lands BEFORE the abort and is accumulated; the next only
        // becomes available after it. The loop breaks on the abort and used to
        // fall through to `return accumulated` — handing back "ghost".
        yield enc.encode('data: ' + JSON.stringify({ choices: [{ text: 'ghost' }] }) + '\n\n');
        await new Promise((r) => setTimeout(r, 30));
        yield enc.encode('data: ' + JSON.stringify({ choices: [{ text: 'more' }] }) + '\n\n');
      },
    },
  });
  setTimeout(() => ac.abort(), 5);
  const result = await streamCompletion(fetch as unknown as FetchFn, 'http://api/v1/completions', 'tok', {
    model: 'm', prompt: 'x', stop: [], signal: ac.signal,
  });
  assert.equal(result, '', 'a cancelled request must not produce text');
});

// The other abort exit: the fetch itself rejecting. The reason is the engine's
// DOMException, which need not inherit Error — so the check is on `name`, and a
// narrowing to `instanceof Error` would turn "cancelled, insert nothing" into a
// rejected completion (the provider's catch re-throws anything it does not
// recognise as a cancellation).
it('a non-Error AbortError rejection still means cancelled, not failed', async () => {
  // rejected, not thrown: a throw of a non-Error is exactly what is under test
  // (the engine's abort reason is not an Error), and a rejection is what fetch
  // gives the code under test either way.
  const fetch = () => Promise.reject({ name: 'AbortError', message: 'the user typed again' });
  const provider = new FimProvider({
    fetch: fetch as unknown as FetchFn,
    readFile: async () => '',
    baseUrl: 'http://api',
    token: 't',
    model: 'm',
    debounceMs: 0,
  });
  const result = await provider.complete('prefix', 'suffix', 'file.ts', []);
  assert.equal(result, '', 'a cancelled completion resolves empty, it never rejects');
});

describe('FimProvider request body', () => {
  it('actually sends the configured token cap', async () => {
    // pidux.fim.maxTokens is a user-facing setting. It was stored on the
    // provider and never handed to streamCompletion, so the model answered
    // with its own default no matter what the user configured — the worst
    // kind of dead code, because the UI says it works.
    const bodies: any[] = [];
    const fetch = async (_url: string, opts: any) => {
      bodies.push(JSON.parse(opts.body));
      const encoder = new TextEncoder();
      return {
        ok: true,
        status: 200,
        body: {
          [Symbol.asyncIterator]: async function* () {
            yield encoder.encode('data: ' + JSON.stringify({ choices: [{ text: 'ok' }] }) + '\n\n');
            yield encoder.encode('data: [DONE]\n\n');
          },
        },
      } as unknown as Response;
    };
    const provider = new FimProvider({
      fetch: fetch as unknown as FetchFn,
      readFile: async () => '',
      baseUrl: 'http://api',
      token: 't',
      model: 'codellama',
      debounceMs: 0,
      maxTokens: 24,
    });
    assert.equal(await provider.complete('cons', ';', 'a.ts', []), 'ok');
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].model, 'codellama');
    assert.equal(bodies[0].max_tokens, 24, `max_tokens = ${bodies[0].max_tokens}`);
  });
});
