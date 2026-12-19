/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Tests for remoteFsProvider — URI translation round-trips, REST helpers, ConflictError, PermissionError.
 * Run: node --experimental-strip-types --test pidux-ide/extensions/pidux-hub/src/remoteFsProvider.test.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePiduxUri,
  buildPiduxUri,
  makeLspUriMap,
  splitUnderRoot,
  ConflictError,
  PermissionError,
} from './remoteFsProvider.ts';

// --- URI translation round-trip table (>=12 cases) ---

describe('URI translation round-trip', () => {
  const cases: Array<[string, string, string]> = [
    // [uri_string, expected_serverId, expected_root] — root is the decoded path
    // as sent to the API. There is no relpath column: parsePiduxUri has no
    // relpath, because the one it used to have held this same string under a
    // name that promised otherwise, and the code that believed it doubled the
    // root in every file:// URI it sent to a language server.
    ['pidux://srv1/src/a.ts', 'srv1', 'src/a.ts'],
    ['pidux://srv1/', 'srv1', ''],
    ['pidux://srv1//', 'srv1', ''],  // trailing slash normalized
    ['pidux://srv1/a/b/c.txt', 'srv1', 'a/b/c.txt'],
    // spaces — %20 decodes to space
    ['pidux://srv1/my%20dir/file.ts', 'srv1', 'my dir/file.ts'],
    // unicode (raw utf8 in the URI)
    ['pidux://srv1/\u00e9\u00e8/caf\u00e9.ts', 'srv1', '\u00e9\u00e8/caf\u00e9.ts'],
    // %2F in a URI is semantically equivalent to "/" (RFC 3986)
    ['pidux://srv1/a%2Fb/c', 'srv1', 'a/b/c'],
    // .. (passed through; server rejects, client does not sanitize)
    ['pidux://srv1/../etc/passwd', 'srv1', '../etc/passwd'],
    // dot segments (passed through)
    ['pidux://srv1/./a/./b', 'srv1', './a/./b'],
    // trailing slash
    ['pidux://srv1/dir/', 'srv1', 'dir/'],
    // leading double-slash preserved (empty first segment = absolute-like)
    ['pidux://srv1//a', 'srv1', '/a'],
    // double-slash in the middle
    ['pidux://srv1/a//b', 'srv1', 'a//b'],
    // windows separator (passed through raw — not silently converted)
    ['pidux://srv1/a\\b\\c.ts', 'srv1', 'a\\b\\c.ts'],
    // query string — stripped
    ['pidux://srv1/file.ts?foo=bar', 'srv1', 'file.ts'],
    // fragment — stripped
    ['pidux://srv1/file.ts#section', 'srv1', 'file.ts'],
  ];

  for (const [uri, serverId, root] of cases) {
    it(`parse(${JSON.stringify(uri)})`, () => {
      const parsed = parsePiduxUri(uri);
      assert.equal(parsed.serverId, serverId);
      assert.equal(parsed.root, root);
    });
  }

  it('buildPiduxUri round-trips parse for all non-query/fragment cases', () => {
    for (const [uri, serverId, root] of cases) {
      if (uri.includes('?') || uri.includes('#')) {
      	continue;
      }
      // skip cases where %2F normalizes (semantically equivalent to /)
      if (uri.includes('%2F')) {
      	continue;
      }
      // skip the normalized double-slash (pidux://srv1// ≡ pidux://srv1/)
      if (uri === 'pidux://srv1//') {
      	continue;
      }
      // …and the leading-slash spelling: buildPiduxUri emits the canonical
      // single-slash form, so it does not reproduce this input verbatim. The
      // test below pins what it does emit and that both parse the same.
      if (uri === 'pidux://srv1//a') {
      	continue;
      }
      const built = buildPiduxUri(serverId, root);
      assert.equal(built, uri, `round-trip failed for ${uri}`);
    }
  });

  it('fuzz: generated paths survive round-trip', () => {
    const segments = [
      'a', 'b', 'file.ts', 'foo bar', '\u00fc', '\u00e9', 'a_b',
      'a-b', 'a.b', '123', '\u4e16\u754c', 'hello world',
    ];
    for (let i = 0; i < 200; i++) {
      const parts: string[] = [];
      const n = (i % 4) + 1;
      for (let j = 0; j < n; j++) {
        parts.push(segments[(i * 7 + j * 13) % segments.length]);
      }
      const root = parts.join('/');
      const uri = buildPiduxUri('srv1', root);
      const parsed = parsePiduxUri(uri);
      assert.equal(parsed.serverId, 'srv1');
      assert.equal(parsed.root, root, `round-trip failed: ${uri} → ${JSON.stringify(parsed)}`);
    }
  });

  it('parsePiduxUri rejects non-pidux scheme', () => {
    assert.throws(() => parsePiduxUri('http://x/y'), /pidux/);
  });
});

describe('rename', () => {
  const calls: any[] = [];
  const fetch = async (url: string, opts: any) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '' } as unknown as Response;
  };

  it('refuses to move a file it cannot conflict-check', async () => {
    const { rename } = await import('./remoteFsProvider.ts');
    await assert.rejects(
      () => rename(fetch as unknown as FetchFn, 'http://h', 't', '/r', 'a.ts', 'b.ts'),
      /without its sha256/,
    );
    await assert.rejects(
      () => rename(fetch as unknown as FetchFn, 'http://h', 't', '/r', 'a.ts', 'b.ts', ''),
      /without its sha256/,
    );
    assert.equal(calls.length, 0, 'the request must not go out at all');
  });

  it('sends no sha256 field for a directory (rather than an empty one)', async () => {
    const { rename } = await import('./remoteFsProvider.ts');
    await rename(fetch as unknown as FetchFn, 'http://h', 't', '/r', 'src', 'src2', undefined, true);
    const body = JSON.parse(calls.at(-1)!.opts.body);
    assert.equal(Object.hasOwn(body, 'sha256'), false, `empty sha would mean "skip the CAS": ${calls.at(-1)!.opts.body}`);
  });

  it('ensureGone swallows a path that is already gone but not a refusal', async () => {
    // The destination of an overwrite rename is usually deleted by vscode before
    // the provider is asked to move, so a 404 here must not fail the rename —
    // while a 403 must, or a move silently proceeds with the file still there.
    const { ensureGone } = await import('./remoteFsProvider.ts');
    const codes: number[] = [];
    const fetchFor = (status: number) => async (url: string, opts: any) => {
      codes.push(status);
      return { ok: status < 400, status, statusText: 'Not Found',
        json: async () => (status === 404 ? { error: 'lstat /r/x: no such file or directory' } : {}),
        text: async () => '' } as unknown as Response;
    };
    await ensureGone(fetchFor(404) as unknown as FetchFn, 'http://h', 't', '/r', 'gone.txt');
    assert.equal(codes.length, 1);
    await assert.rejects(() => ensureGone(fetchFor(403) as unknown as FetchFn, 'http://h', 't', '/r', 'mine.txt'), /403|forbidden/i);
  });

  it('passes the source hash through for a file', async () => {
    const { rename } = await import('./remoteFsProvider.ts');
    await rename(fetch as unknown as FetchFn, 'http://h', 't', '/r', 'a.ts', 'b.ts', 'abc');
    assert.equal(JSON.parse(calls.at(-1)!.opts.body).sha256, 'abc');
  });
});

// --- ConflictError / PermissionError ---

describe('ConflictError', () => {
  it('carries server sha256 and mtime from 409 response', () => {
    const err = new ConflictError('abc123', '2024-01-01T00:00:00Z');
    assert.equal(err.serverSha256, 'abc123');
    assert.equal(err.serverMtime, '2024-01-01T00:00:00Z');
    assert.equal(err.name, 'ConflictError');
    assert.ok(err instanceof Error);
  });
});

describe('PermissionError', () => {
  it('carries HTTP status', () => {
    const err = new PermissionError('root denied', 403);
    assert.equal(err.status, 403);
    assert.equal(err.name, 'PermissionError');
  });
});

// --- REST helpers (mocked fetch) ---

describe('fs REST helpers', () => {
  function mockFetch(responses: Record<string, { status: number; body: unknown }>) {
    return async (url: string, _opts?: any) => {
      const key = Object.keys(responses).find((k) => url.includes(k));
      if (!key) {
      	throw new Error(`unmocked url: ${url}`);
      }
      const r = responses[key];
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        json: async () => r.body,
        text: async () => JSON.stringify(r.body),
      };
    };
  }

  it('readFile returns FileBody on 200', async () => {
    const { readFile } = await import('./remoteFsProvider.ts');
    const fetch = mockFetch({
      '/api/fs/read': {
        status: 200,
        body: { path: 'a.ts', text: 'hello', sha256: 'abc', mtime: '2024-01-01T00:00:00Z' },
      },
    });
    const body = await readFile(fetch as unknown as FetchFn, 'http://x', 'tok', '/root', 'a.ts');
    assert.equal(body.text, 'hello');
    assert.equal(body.sha256, 'abc');
  });

  it('writeFile throws ConflictError on 409', async () => {
    const { writeFile } = await import('./remoteFsProvider.ts');
    const fetch = mockFetch({
      '/api/fs/write': {
        status: 409,
        body: { error: 'conflict', sha256: 'new_hash', mtime: '2024-06-01T12:00:00Z' },
      },
    });
    await assert.rejects(
      () => writeFile(fetch as unknown as FetchFn, 'http://x', 'tok', { root: '/r', path: 'a.ts', text: 'x' }),
      (e: any) => {
        assert.ok(e instanceof ConflictError);
        assert.equal(e.serverSha256, 'new_hash');
        return true;
      },
    );
  });

  it('stat throws PermissionError on 403', async () => {
    const { stat } = await import('./remoteFsProvider.ts');
    const fetch = mockFetch({
      '/api/fs/stat': { status: 403, body: { error: 'root not allowed' } },
    });
    await assert.rejects(
      () => stat(fetch as unknown as FetchFn, 'http://x', 'tok', '/root', 'a.ts'),
      (e: any) => {
        assert.ok(e instanceof PermissionError);
        assert.equal(e.status, 403);
        return true;
      },
    );
  });

  it('readdir returns entries array', async () => {
    const { readdir } = await import('./remoteFsProvider.ts');
    const fetch = mockFetch({
      '/api/fs/readdir': {
        status: 200,
        body: { entries: [{ path: 'a', name: 'a', type: 'file', size: 1, mtime: 'x' }] },
      },
    });
    const entries = await readdir(fetch as unknown as FetchFn, 'http://x', 'tok', '/root', '.');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, 'a');
  });

  it('find returns paths', async () => {
    const { find } = await import('./remoteFsProvider.ts');
    const fetch = mockFetch({
      '/api/fs/find': { status: 200, body: { paths: ['a.ts', 'b.ts'] } },
    });
    const paths = await find(fetch as unknown as FetchFn, 'http://x', 'tok', { root: '/root', query: '*.ts', max: '2000' });
    assert.deepEqual(paths, ['a.ts', 'b.ts']);
  });

  it('search returns hits', async () => {
    const { search } = await import('./remoteFsProvider.ts');
    const fetch = mockFetch({
      '/api/fs/search': {
        status: 200,
        body: { result: [{ path: 'a.ts', line: 1, column: 0, text: 'foo' }], limitReached: false },
      },
    });
    const res = await search(fetch as unknown as FetchFn, 'http://x', 'tok', { root: '/root', query: 'foo', regex: 'false', max: '25' });
    assert.equal(res.result.length, 1);
    assert.equal(res.result[0].path, 'a.ts');
  });
});

// ─── root resolution (§1: "the URI carries one path, every request needs two")

describe('splitUnderRoot', () => {
  it('takes the longest configured root that contains the path', () => {
    const r = splitUnderRoot('home/me/repo/src/app.ts', ['/home/me', '/home/me/repo']);
    assert.deepEqual(r, { root: '/home/me/repo', relpath: 'src/app.ts' });
  });

  it('matches on a segment boundary, so /repo cannot claim /repo-evil', () => {
    // The classic prefix bug: string-prefix matching would happily serve
    // /repo-evil out of a tree the operator never exported.
    assert.throws(
      () => splitUnderRoot('repo-evil/secrets.env', ['/repo']),
      /no configured root/,
    );
  });

  it('the root itself is "."', () => {
    const r = splitUnderRoot('srv/repo', ['/srv/repo']);
    assert.deepEqual(r, { root: '/srv/repo', relpath: '.' });
  });

  it('tolerates a trailing slash in the configured root', () => {
    const r = splitUnderRoot('srv/repo/x.ts', ['/srv/repo/']);
    assert.deepEqual(r, { root: '/srv/repo', relpath: 'x.ts' });
  });

  it('a path outside every root is an error, not a guess', () => {
    assert.throws(() => splitUnderRoot('etc/passwd', ['/srv/repo']), /no configured root/);
    assert.throws(() => splitUnderRoot('srv/repo/../../etc/passwd', ['/srv/repo']), /outside/);
  });

  it('no roots configured cannot silently mean "everything"', () => {
    assert.throws(() => splitUnderRoot('srv/repo/x', []), /no configured root/);
  });
});

describe('listRoots', () => {
  it(`returns the daemon's canonical roots`, async () => {
    const { listRoots } = await import('./remoteFsProvider.ts');
    const calls: string[] = [];
    const fetch = async (url: string, _opts?: any) => {
      calls.push(url);
      return {
        ok: true, status: 200,
        json: async () => ({ roots: [{ path: '/srv/repo', name: 'repo' }, { path: '/srv/other', name: 'other' }] }),
        text: async () => '',
      } as unknown as Response;
    };
    const roots = await listRoots(fetch as unknown as FetchFn, 'http://h', 't');
    assert.deepEqual(roots, ['/srv/repo', '/srv/other']);
    assert.ok(calls[0].endsWith('/api/fs/roots'), calls[0]);
  });

  it('a failed roots call throws rather than returning an empty allow-list', async () => {
    const { listRoots } = await import('./remoteFsProvider.ts');
    const fetch = async () => ({ ok: false, status: 403, json: async () => ({}), text: async () => 'denied' }) as unknown as Response;
    await assert.rejects(() => listRoots(fetch as unknown as FetchFn, 'http://h', 't'), /roots/);
  });
});

describe(`isMissingError — which refusals mean 'not there'`, () => {
  // Save-as-new depends on this predicate: the provider stats a file before
  // writing, and "the file is not there" must not stop the save. os.Lstat's
  // ENOENT text matches neither "not found" nor "does not exist", which is how
  // a first version could not save a new file at all (the extension-host smoke
  // caught it; no mock ever would).
  const cases: Array<[string, unknown, boolean]> = [
    ['Go lstat ENOENT', new Error('lstat /srv/repo/new.txt: no such file or directory'), true],
    ['Go EvalSymlinks ENOENT', new Error('lstat /srv/repo/missing/deep: no such file or directory'), true],
    ['does not exist', new Error('/srv/repo/x: does not exist'), true],
    ['ENOTDIR', new Error('not a directory'), true],
    // Go's mux answers an unknown route with exactly this body. A daemon older
    // than the fs routes, a proxy, or a wrong baseUrl prefix all produce it, and
    // a save that believed it would be sent with no base sha — a blind create.
    [`bare 'not found' is not the daemon's ENOENT`, new Error('path not found'), false],
    ['mux 404 page', Object.assign(new Error('404 page not found'), { status: 404 }), false],
    // The status is what a proxy cannot counterfeit: a 403 quoting ENOENT wording
    // is a refusal, not an absent file.
    ['a 403 that quotes ENOENT wording', Object.assign(new Error('lstat /srv/repo/x: no such file or directory'), { status: 403 }), false],
    ['auth refusal', new Error('403 forbidden by policy'), false],
    ['server down', new Error('fetch failed: ECONNREFUSED'), false],
    ['a real conflict', new Error('sha mismatch'), false],
    ['junk', 'boom', false],
  ];
  for (const [name, err, want] of cases) {
    it(`says ${want ? 'missing' : 'not missing'} for ${name}`, async () => {
      const { isMissingError } = await import('./remoteFsProvider.ts');
      assert.equal(isMissingError(err), want);
    });
  }

  it(`a ConflictError is never 'missing', whatever its text`, async () => {
    const { ConflictError } = await import('./types.ts');
    const { isMissingError } = await import('./remoteFsProvider.ts');
    assert.equal(isMissingError(new ConflictError('file went missing', 'abc', 'now')), false);
  });

  // These two classes are built from up to 200 chars of an arbitrary response
  // body (listRoots does), so a PermissionError really can read like ENOENT.
  // Deleting the instanceof guard from isMissingError used to leave this whole
  // suite green; these rows are what make that guard load-bearing.
  it('a PermissionError quoting ENOENT wording is still a refusal', async () => {
    const { PermissionError } = await import('./types.ts');
    const { isMissingError } = await import('./remoteFsProvider.ts');
    assert.equal(isMissingError(new PermissionError('lstat /srv/repo/x: no such file or directory', 403)), false);
  });

  it('a ConflictError quoting ENOENT wording is still a conflict', async () => {
    const { ConflictError } = await import('./types.ts');
    const { isMissingError } = await import('./remoteFsProvider.ts');
    assert.equal(isMissingError(new ConflictError('source does not exist', 'abc', 'now')), false);
  });
});

// --- the language-server URI map ------------------------------------------------
// Every fixture in the tree keyed on the URI string, so a map that prefixed the
// root on the way in and stripped it on the way out passed them all while real
// servers were handed documents that do not exist. These are the assertions that
// would have failed then.

describe('makeLspUriMap — pidux:// <-> file:// for a language server', () => {
  const ROOT = '/home/me/repo';
  const m = () => makeLspUriMap('srv1', ROOT);

  it(`maps a pidux document to the daemon's absolute path, once`, () => {
    assert.equal(
      m().toFile('pidux://srv1/home/me/repo/src/app.ts'),
      'file:///home/me/repo/src/app.ts',
    );
  });

  it('maps a file the server names back to the same pidux path', () => {
    // "go to definition" in another file: strip nothing, this is a whole path.
    assert.equal(
      m().toPidux('file:///home/me/repo/src/other.ts'),
      buildPiduxUri('srv1', '/home/me/repo/src/other.ts'),
    );
  });

  it('round-trips a sibling file to itself, not to a shorter path', () => {
    const uri = buildPiduxUri('srv1', '/home/me/repo/a/b/c.ts');
    const back = m().toPidux(m().toFile(uri)!);
    assert.equal(back, uri, 'a map that strips the root sends the user to /a/b/c.ts');
  });

  it('accepts both spellings of the same document', () => {
    // buildPiduxUri emits pidux://srv1//abs (authority + absolute path) while
    // hand-written and workbench URIs arrive as pidux://srv1/abs. The server
    // only understands one of them, so the map must recognise both.
    assert.equal(m().toFile('pidux://srv1//home/me/repo/x.ts'), 'file:///home/me/repo/x.ts');
    assert.equal(m().toFile('pidux://srv1/home/me/repo/x.ts'), 'file:///home/me/repo/x.ts');
  });

  it(`refuses another server's document and a path outside the root`, () => {
    assert.equal(m().toFile('pidux://srv2/home/me/repo/x.ts'), undefined);
    assert.equal(m().toFile('pidux://srv1/other/place/x.ts'), undefined);
    assert.equal(m().toPidux('file:///etc/passwd'), undefined);
    assert.equal(m().toPidux('vscode-file:///home/me/repo/x.ts'), undefined);
  });

  it('does not let /home/me/repo claim /home/me/repo-evil', () => {
    // The same segment-boundary rule splitUnderRoot enforces, on this side too.
    assert.equal(m().toFile('pidux://srv1/home/me/repo-evil/x.ts'), undefined);
    assert.equal(m().toPidux('file:///home/me/repo-evil/x.ts'), undefined);
    assert.ok(m().toFile('pidux://srv1/home/me/repo/x.ts'));
  });

  it('accepts the root itself, and a trailing-slash cwd means the same thing', () => {
    assert.equal(m().toPidux('file:///home/me/repo'), buildPiduxUri('srv1', '/home/me/repo'));
    assert.equal(makeLspUriMap('srv1', ROOT + '/').toFile('pidux://srv1/home/me/repo/x.ts'),
      'file:///home/me/repo/x.ts');
  });

  it('gives one document one uri, whichever spelling came in', () => {
    // Two URIs for one file is not a cosmetic problem: the workbench opens the
    // second as a separate, empty buffer, and a definition coming back from a
    // language server as pidux://srv//abs would not match the pidux://srv/abs
    // the user had open. buildPiduxUri emits the canonical single-slash form;
    // both spellings still resolve to the same server-side file.
    const built = buildPiduxUri('srv1', '/home/me/repo/src/a.ts');
    assert.equal(built, 'pidux://srv1/home/me/repo/src/a.ts');
    assert.equal(m().toFile('pidux://srv1//home/me/repo/src/a.ts'), m().toFile(built));
    assert.equal(m().toFile(built), 'file:///home/me/repo/src/a.ts');
  });
});
