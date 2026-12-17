/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * diffLinesFor is the only thing standing between a 4,000-line regeneration and
 * a frozen sidebar, and between a truncated diff and a user who believes they
 * read all of it. Both failure modes are silent, so they are pinned here.
 */
import * as assert from 'node:assert';
import { test } from 'node:test';
import { diffLinesFor } from '../../../src/vs/workbench/contrib/pidux/browser/diffWorkbench/diffWorkbenchView.js';

test('hunk body lines are classified by their git marker', () => {
	const got = diffLinesFor([' keep', '+added', '-dropped', ''], 100);
	assert.deepStrictEqual(got.lines.map(l => l.kind), ['ctx', 'add', 'del', 'ctx']);
	assert.deepStrictEqual(got.lines.map(l => l.text), [' keep', '+added', '-dropped', '']);
	assert.equal(got.hidden, 0);
});

test('a truncated hunk says how much it left out', () => {
	const body = Array.from({ length: 50 }, (_, i) => `+line ${i}`);
	const got = diffLinesFor(body, 10);
	assert.equal(got.lines.length, 10, 'the cap is a cap');
	assert.equal(got.hidden, 40, 'and the remainder is reported, not dropped in silence');
	assert.equal(got.lines[9].text, '+line 9', 'what is shown is the start of the hunk, in order');
});

test('a cap of zero shows nothing but still reports the whole hunk as hidden', () => {
	const got = diffLinesFor(['+a', '+b'], 0);
	assert.deepStrictEqual(got.lines, []);
	assert.equal(got.hidden, 2);
});

test('a missing hunk body is an empty diff, not a crash', () => {
	assert.deepStrictEqual(diffLinesFor(undefined, 100), { lines: [], hidden: 0 });
	assert.deepStrictEqual(diffLinesFor([], 100), { lines: [], hidden: 0 });
});

/**
 * The "\ No newline at end of file" marker starts with neither + nor - and must
 * be context; --- / +++ file headers keep the colour their marker implies,
 * because painting a file header as added text is noise, not a lie.
 */
test('odd diff markers are classified by their first character, not guessed at', () => {
	const got = diffLinesFor(['\\ No newline at end of file', '--- a/file.ts', '+++ b/file.ts'], 10);
	assert.deepStrictEqual(got.lines.map(l => l.kind), ['ctx', 'del', 'add']);
});
