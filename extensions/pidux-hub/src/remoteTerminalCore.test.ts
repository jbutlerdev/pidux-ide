/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Which daemon a remote shell goes to, and what the terminal says when it cannot. Run:
//   cd extensions/pidux-hub && node --experimental-strip-types \
//     --import ../../test/pidux/registerTsHooks.mjs --test src/remoteTerminalCore.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  controlFrameFromText,
  ioTicketUrl,
  pickTerminalTarget,
  terminalFailure,
  terminalSocketUrl,
  type TerminalFolder,
  type TerminalServer,
} from './remoteTerminalCore.js';

const one: TerminalServer[] = [{ id: 'build', baseUrl: 'http://10.0.0.5:8790', token: 't' }];
const two: TerminalServer[] = [
  ...one,
  { id: 'home', baseUrl: 'https://home.example:8791', token: 'u' },
];
const folder = (scheme: string, authority: string, path: string): TerminalFolder => ({ scheme, authority, path });

test('the target is the machine the window says it is', () => {
  const cases: Array<{ name: string; input: Parameters<typeof pickTerminalTarget>[0]; want: ReturnType<typeof pickTerminalTarget> }> = [
    {
      name: 'a clicked session row beats the folder',
      input: { servers: two, folders: [folder('pidux', 'home', '/srv/other')], selected: { serverId: 'build', cwd: '/srv/that' } },
      want: { serverId: 'build', cwd: '/srv/that' },
    },
    {
      name: 'a pidux folder names its own daemon and directory',
      input: { servers: two, folders: [folder('file', '', '/home/me/local'), folder('pidux', 'home', '/srv/repo')] },
      want: { serverId: 'home', cwd: '/srv/repo' },
    },
    {
      // The selection decides WHICH directory the shell opens in, not whether the person gets a
      // shell. Mission Control may not have activated yet, or its command may not be registered
      // while the bridge warms; that is a missing preference, and the folder the window has open
      // is a perfectly good answer. This is the case that was costing the feature its laptop
      // proof: the await in front of the very first write had no failure path at all.
      name: 'no selection at all still yields the folder shell',
      input: { servers: two, folders: [folder('pidux', 'home', '/srv/repo')], selected: undefined },
      want: { serverId: 'home', cwd: '/srv/repo' },
    },
    {
      name: 'a row whose daemon is not configured is no target at all',
      input: { servers: one, folders: [], selected: { serverId: 'ghost', cwd: '/x' } },
      want: undefined,
    },
    {
      name: 'a pidux folder for a daemon that is not configured is no target',
      input: { servers: one, folders: [folder('pidux', 'ghost', '/x')] },
      want: undefined,
    },
    {
      name: 'one daemon and a local folder is not a guess',
      input: { servers: one, folders: [folder('file', '', '/home/me/src')] },
      want: { serverId: 'build', cwd: '' },
    },
    {
      name: 'two daemons and a local folder refuses rather than picking',
      input: { servers: two, folders: [folder('file', '', '/home/me/src')] },
      want: undefined,
    },
    {
      name: 'nothing configured is nothing to open',
      input: { servers: [], folders: [folder('pidux', 'build', '/x')] },
      want: undefined,
    },
    {
      name: 'a clicked row sends its session so the daemon answers the directory',
      input: { servers: two, folders: [folder('pidux', 'home', '/wrong/place')], selected: { serverId: 'home', sessionId: 'sess-9' } },
      want: { serverId: 'home', cwd: '', sessionId: 'sess-9' },
    },
    {
      name: 'a row with no cwd leaves the directory to the daemon',
      input: { servers: one, folders: [], selected: { serverId: 'build' } },
      want: { serverId: 'build', cwd: '' },
    },
  ];
  for (const c of cases) {
    assert.deepEqual(pickTerminalTarget(c.input), c.want, c.name);
  }
});

test('a refused shell is explained in the daemon\'s words, not ours', () => {
  const cases: Array<{ name: string; got: string; want: string }> = [
    { name: 'no server', got: terminalFailure(0, undefined, false), want: 'no pidux server is configured, so there is nowhere remote to open a shell. F1 → "pidux: Add a daemon…" first.' },
    { name: 'daemon unreachable', got: terminalFailure(0, undefined, true), want: 'the pidux daemon did not answer — it is not running, the address is wrong, or the network is down.' },
    { name: 'outside the roots', got: terminalFailure(403, '/etc is outside the configured roots'), want: '/etc is outside the configured roots' },
    { name: 'shell not on the allow-list', got: terminalFailure(400, 'shell "/bin/sh" must be one of sh, bash, zsh, fish'), want: 'the daemon refused that shell: shell "/bin/sh" must be one of sh, bash, zsh, fish' },
    { name: 'a box with no pty', got: terminalFailure(500, 'terminals are not supported on this platform'), want: 'terminals are not supported on this platform' },
    { name: 'a 500 with no message still says something', got: terminalFailure(500, '   '), want: 'this daemon cannot open a shell — its platform has no terminal support.' },
    { name: 'anything else quotes the status', got: terminalFailure(418, 'teapot'), want: 'the daemon said 418: teapot' },
  ];
  for (const c of cases) {
    assert.equal(c.got, c.want, c.name);
    // The rule the whole row exists for: never a bare "failed".
    assert.ok(c.got.length > 'failed'.length, `${c.name} printed a shrug instead of a reason`);
  }
});

test('output bytes are not confused with control frames', () => {
  const cases: Array<{ name: string; text: string; want: ReturnType<typeof controlFrameFromText> }> = [
    { name: 'exit with a code', text: '{"type":"exit","code":3}', want: { kind: 'exit', code: 3 } },
    { name: 'exit without one still leaves', text: '{"type":"exit"}', want: { kind: 'exit', code: 0 } },
    { name: 'error carries the daemon\'s words', text: '{"type":"error","error":"pty died"}', want: { kind: 'error', error: 'pty died' } },
    { name: 'a pong is not news', text: '{"type":"pong"}', want: undefined },
    { name: 'an unknown frame must not close a working shell', text: '{"type":"resize","cols":9}', want: undefined },
    { name: 'the shell can print JSON at us', text: 'not json at all', want: undefined },
    { name: 'a bare string is not a frame', text: '"exit"', want: undefined },
  ];
  for (const c of cases) {
    assert.deepEqual(controlFrameFromText(c.text), c.want, c.name);
  }
});

test('the io socket speaks the scheme the daemon is served over', () => {
  const cases: Array<{ name: string; base: string; want: string }> = [
    { name: 'plain http becomes ws', base: 'http://10.0.0.5:8790', want: 'ws://10.0.0.5:8790/api/terminals/abc/io?ticket=t%2B1' },
    { name: 'https becomes wss, and a ticket with + survives', base: 'https://build.example:8791', want: 'wss://build.example:8791/api/terminals/abc/io?ticket=t%2B1' },
  ];
  for (const c of cases) {
    assert.equal(terminalSocketUrl(c.base, 'abc', 't+1'), c.want, c.name);
  }
});

// The guard this whole shape exists for: the daemon's bearer token must never appear in a URL.
// Reintroducing `?token=` in terminalSocketUrl — or passing srv.token where the ticket goes —
// turns these red, which is the point: a secret in a query string lands in every intermediary
// access log between the window and the daemon.
test('the io URL carries the ticket and never the token', () => {
  const url = terminalSocketUrl('https://build.example:8791', 'abc/def', 'tick-et+2');
  assert.ok(url.includes('?ticket=tick-et%2B2'), `ticket missing from ${url}`);
  assert.ok(url.includes('/api/terminals/abc%2Fdef/io'), `id not encoded in ${url}`);
  assert.ok(!url.includes('token'), `a token param crept into the io URL: ${url}`);
});

test('the ticket is minted over https with the id encoded, and carries no secret in its query', () => {
  const url = ioTicketUrl('https://build.example:8791', 'abc/def');
  assert.equal(url, 'https://build.example:8791/api/terminals/abc%2Fdef/io-ticket');
  assert.ok(!url.includes('token'), `a token param crept into the mint URL: ${url}`);
  assert.ok(!url.includes('?'), `the mint URL should carry no query at all: ${url}`);
});
