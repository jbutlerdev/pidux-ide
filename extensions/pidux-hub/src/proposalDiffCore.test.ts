/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PROPOSAL_SCHEME, ProposalDocuments, proposalKeyOf, proposalUriText } from './proposalDiffCore.js';

test('the address round trips, even when the key is a path', () => {
  const cases = ['7', 'change-1:src/app.ts', 'a/b/c/../d'];
  for (const key of cases) {
    assert.equal(proposalKeyOf(proposalUriText(key)), key, `key ${key} must survive its own uri`);
  }
});

test('the buffer an editor reads is the one that was stored', () => {
  const docs = new ProposalDocuments();
  const uri = docs.set('7:src/app.ts', 'a first line\nthe first attempt\n');
  assert.ok(uri.startsWith(`${PROPOSAL_SCHEME}:/pidux/`), 'the address must be ours, or no provider will answer');
  assert.equal(docs.provide(uri), 'a first line\nthe first attempt\n');
});

test('revising a change shows the new text, not the cached one', () => {
  // The agent can be asked for changes and propose again under the same id; a
  // review that keeps showing the old buffer would be a quiet lie.
  const docs = new ProposalDocuments();
  const first = docs.set('7', 'the first attempt');
  docs.set('7', 'the second attempt');
  assert.equal(docs.provide(first), 'the second attempt');
  assert.equal(docs.size, 1, 'clicking the same change twice must not accumulate documents');
});

test('two changes touching the same path stay separate', () => {
  const docs = new ProposalDocuments();
  const a = docs.set('change-a:src/app.ts', 'from agent one');
  const b = docs.set('change-b:src/app.ts', 'from agent two');
  assert.notEqual(a, b, 'one path, two proposals: the addresses cannot collide');
  assert.equal(docs.provide(a), 'from agent one');
  assert.equal(docs.provide(b), 'from agent two');
});

test('an address that is not ours yields nothing instead of throwing', () => {
  const cases = [
    ['pidux://demo/src/app.ts', 'a foreign scheme'],
    ['pidux-proposal:/pidux/%zz', 'a mangled escape cannot be a key'],
    ['pidux-proposal:/pidux/never-set', 'an address nobody stored'],
  ] as const;
  const docs = new ProposalDocuments();
  for (const [uri, why] of cases) {
    assert.equal(docs.provide(uri), '', `${why} — an editor must get an empty document, not an exception`);
  }
});
