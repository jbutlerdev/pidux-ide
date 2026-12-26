/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * What "View" hands the extension, and therefore what the review shows.
 *
 * Two silent failures live here. If the left-hand resource cannot be read the
 * editor refuses to open at all — which is how every op=create proposal, the
 * common case, became unreviewable. And if the right-hand text is not the
 * buffer the daemon would write, the user reads one thing and accepts another.
 * Both are pinned, plus the path joining that turns a session cwd and a
 * daemon-relative path into the resource the pidux provider has to recognise.
 */
import * as assert from 'node:assert';
import { test } from 'node:test';
import { openProposedChange, openReviewForPath, proposalDiffRequest, proposedFileUriText, virtualBaseUriText } from '../../../src/vs/workbench/contrib/pidux/browser/diffWorkbench/openReview.js';
import type { ProposedChange } from '../../../src/vs/workbench/contrib/pidux/browser/protocol.js';

const BASE = 'one\ntwo\nthree\n';

function change(partial: Record<string, unknown>): ProposedChange {
	// Cast through unknown, not any: these are wire fixtures, deliberately
	// partial, and the ban on `any` should still mean something here.
	return {
		id: 'c1', session_id: 's1', path: 'a.txt', op: 'edit',
		base_sha256: null, content: null, status: 'pending', created_at: '2026-01-01T00:00:00.000Z',
		...partial,
	} as unknown as ProposedChange;
}

const EDIT = change({
	id: 'c2', path: 'src/app.ts',
	hunks: [{ id: 0, old_start: 2, old_lines: 1, new_start: 2, new_lines: 1, lines: ['-two', '+the first attempt'] }],
});

const CREATE = change({
	id: 'c3', path: 'src/new.ts', op: 'create',
	hunks: [{ id: 0, old_start: 0, old_lines: 0, new_start: 1, new_lines: 1, lines: ['+written by the agent'] }],
});

test('an existing file is diffed against the file the daemon serves', () => {
	const got = proposalDiffRequest('demo', '/srv/repo', EDIT, BASE, true);
	assert.equal(got.ok, true, 'the request must be built');
	assert.equal(got.original, 'pidux://demo/srv/repo/src/app.ts', 'the left side is the real remote file');
	assert.ok(got.text.includes('the first attempt'), 'the right side is the buffer that would be written');
	assert.ok(!got.text.includes('\ntwo\n'), 'and it is the applied result, not the proposal text verbatim');
	// The key both keys the virtual document and becomes its basename — and that basename is
	// what the chat input's chip prints. A bare id made a review of src/app.ts announce
	// itself to the user as a uuid. The id still leads, so two changes touching the same path
	// can never share one document.
	assert.equal(got.key, 'app.ts-c2', 'the key names the file and identifies the change');
});

test('a file that does not exist yet still gets a review', () => {
	// The bug this pins: vscode refuses a diff whose original cannot be read, so
	// an op=create proposal opened nothing at all — no editor, no explanation.
	const got = proposalDiffRequest('demo', '/srv/repo', CREATE, '', false);
	assert.equal(got.ok, true);
	assert.ok(got.original.startsWith('pidux-proposal:/'), `a missing base needs a readable empty side, got ${got.original}`);
	assert.ok(got.text.includes('written by the agent'));
});

test('a base that moved under the proposal is reported, not papered over', () => {
	// The daemon compare-and-swaps on accept. A preview that quietly showed
	// something else would have the user approve a change that cannot be applied.
	const got = proposalDiffRequest('demo', '/srv/repo', EDIT, 'one\nUNRELATED\nthree\n', true);
	assert.equal(got.ok, false, 'a base the hunks do not fit must produce a reason');
	assert.ok((got as unknown as { failure: string }).failure.length > 0, 'and the reason has to be readable');
});

test('a proposal whose base has vanished from disk says so, blaming the disk', () => {
	// What actually happened on a real session: the file was deleted after the
	// agent read it, and the preview failure was reported as a hunk that started
	// "past the end of a 0-line base" — true of the arithmetic, useless as an
	// explanation, and it pointed at the agent's diff instead of the missing file.
	const gone = change({
		id: 'c4', path: 'REVIEW_ME.txt', op: 'edit',
		base_sha256: 'b6a817d8050641ed720d231ce3abd17e6f6e1333f9284a51491b948272161874',
		hunks: [{ id: 0, old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, lines: ['-hello', '+proposed v2'] }],
	});
	const got = proposalDiffRequest('demo', '/srv/repo', gone, '', false);
	assert.equal(got.ok, false);
	const why = (got as unknown as { failure: string }).failure;
	assert.ok(why.includes('REVIEW_ME.txt'), 'name the file: ' + why);
	assert.ok(why.includes('not on the daemon'), 'blame the disk, not the hunk: ' + why);
	assert.ok(!why.includes('0-line base'), 'do not repeat the arithmetic: ' + why);
});

test('the empty base is addressable and cannot collide with a proposal', () => {
	const a = virtualBaseUriText('7');
	const b = virtualBaseUriText('7/base');
	assert.notEqual(a, b);
	assert.ok(a.startsWith('pidux-proposal:/'), a);
});

test('paths are joined without doubling or dropping a slash', () => {
	const cases: ReadonlyArray<readonly [string, string, string]> = [
		['/srv/repo', 'src/app.ts', 'pidux://demo/srv/repo/src/app.ts'],
		['srv/repo/', '/src/app.ts', 'pidux://demo/srv/repo/src/app.ts'],
		['/srv/repo/./sub', 'a/../b.ts', 'pidux://demo/srv/repo/sub/b.ts'],
		['', 'b.ts', 'pidux://demo/b.ts'],
	];
	for (const [cwd, path, want] of cases) {
		assert.equal(proposedFileUriText('demo', cwd, path), want, `cwd ${cwd} + ${path}`);
	}
});

test('the review is recorded while the editor is being shown, not after', async () => {
	// The gutter buttons arrive with the editor, and `executeCommand` resolves once it
	// is on screen. Recording after that left a window — a fast hand on the laptop, a
	// loaded CI suite — where the buttons were visible and clickable but the document
	// still resolved to nothing, and the decision declined. This is the ordering the
	// click depends on, so it is pinned at the moment the editor is being opened.
	let changeIdWhileOpening: string | undefined;
	const deps = {
		readFileText: async () => BASE,
		notificationService: { warn() { }, error() { }, info() { }, notify() { } },
		commandService: {
			executeCommand: async () => {
				changeIdWhileOpening = openReviewForPath('/pidux/app.ts-c2')?.changeId;
				return undefined;
			},
		},
	} as unknown as Parameters<typeof openProposedChange>[0];

	const opened = await openProposedChange(deps, 'demo', '/srv/repo', EDIT);
	assert.equal(opened, true, 'the review opened');
	assert.equal(changeIdWhileOpening, 'c2',
		'while the editor was opening, the proposal document already had to know which change it is');
});

test('a change to a file whose own name ends in -base is still a review target', () => {
	// The empty left side of a create is recognised by the `-base` suffix on its document
	// name, and openReviewForPath refuses such a path. Naming the key after the file means a
	// file called ops/firewall-base must not hand the product a key that reads as a base.
	const got = proposalDiffRequest('demo', '/srv/repo',
		change({ id: 'c9', path: 'ops/firewall-base', op: 'create', hunks: [{ id: 0, old_start: 0, old_lines: 0, new_start: 1, new_lines: 1, lines: ['+drop it'] }] }),
		'', false) as { ok: true; key: string; original: string };
	assert.ok(got.key.endsWith('-base') === false, `the key must not read as a base document: ${got.key}`);
	assert.ok(got.original.endsWith('-base'), 'the left side still is one: ' + got.original);
});
