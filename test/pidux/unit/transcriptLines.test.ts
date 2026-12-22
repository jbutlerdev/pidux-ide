/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TRANSCRIPT_CAP, transcriptEmptyCause, transcriptLines } from '../../../src/vs/workbench/contrib/pidux/browser/missionControl/transcriptLines.js';
import type { TranscriptRow } from '../../../src/vs/workbench/contrib/pidux/browser/missionControl/reducer.js';

const row = (over: Partial<TranscriptRow> & Pick<TranscriptRow, 'kind' | 'text'>): TranscriptRow => ({
	key: over.text.slice(0, 8) + over.kind, ts: '2026-12-22T10:00:00Z', origin: 'message', ...over,
});

describe('transcriptLines — the agent record, rendered honestly', () => {
	it('keeps every kind a real transcript has, in order', () => {
		const lines = transcriptLines([
			row({ kind: 'user', text: 'fix the router' }),
			row({ kind: 'agent', text: 'looking at cmd/router.go' }),
			row({ kind: 'tool', text: 'read_file cmd/router.go' }),
			row({ kind: 'system', text: 'model changed to gpt-x' }),
		]);
		assert.deepEqual(lines.map(l => l.kind), ['user', 'agent', 'tool', 'system']);
		assert.deepEqual(lines.map(l => l.text), ['fix the router', 'looking at cmd/router.go', 'read_file cmd/router.go', 'model changed to gpt-x']);
	});

	it('trims from the front, and says it did', () => {
		// A pane that silently drops the oldest 1000 lines teaches the user that the
		// agent never said those things. The notice is the difference between a
		// window and a lie.
		const many = Array.from({ length: TRANSCRIPT_CAP + 7 }, (_, i) => row({ kind: 'agent', text: `line ${i}` }));
		const lines = transcriptLines(many);
		assert.equal(lines.length, TRANSCRIPT_CAP + 1, 'the cap plus one notice line');
		assert.equal(lines[0].kind, 'system');
		assert.match(lines[0].text, /older|trimmed|last/i);
		assert.equal(lines[lines.length - 1].text, `line ${TRANSCRIPT_CAP + 6}`, 'the newest turn is the one that must survive');
		assert.equal(lines.some(l => l.text === 'line 6'), false, 'the oldest are the ones that go');
	});

	it('collapses a tool dump to one readable line without inventing a summary', () => {
		// Tool output is the only kind that arrives as kilobytes. It is folded, not
		// paraphrased: the first line stays the first line, and the cut is visible.
		const long = row({ kind: 'tool', text: `rg: 4 matches\n${'x'.repeat(900)}` });
		const [line] = transcriptLines([long]);
		assert.ok(line);
		assert.equal(line.text.startsWith('rg: 4 matches'), true);
		assert.match(line.text, /\.\.\.$|…$/);
		assert.ok(line.text.length < 400, `a tool row must not be ${line.text.length} characters on screen`);
	});

	it('collapses the whitespace of a copied transcript without eating its line breaks', () => {
		// pi's rows are JSON strings; a stored "\r\n" and a padded one must render
		// the same, and a real two-line answer must still be two lines.
		const lines = transcriptLines([row({ kind: 'agent', text: 'first line\r\nsecond line   ' })]);
		assert.ok(lines[0]);
		assert.equal(lines[0].text, 'first line\nsecond line');
	});

	it('says where a stale picture came from rather than presenting it as now', () => {
		// `stale` means the fold is working from the pre-disconnect picture. A panel
		// that shows it silently is how a user ends up replying to a turn that
		// already moved on.
		const lines = transcriptLines([row({ kind: 'agent', text: 'before the drop' })], { stale: true });
		assert.equal(lines[0].kind, 'system');
		assert.match(lines[0].text, /disconnect|dropped|before/);
	});
});

describe('transcriptEmptyCause — three empties that are not the same empty', () => {
	it('names the missing file as the diagnosis it is', () => {
		// A session whose jsonl was never located answers prompts and reports no
		// messages. "Nothing said yet" there is not incomplete, it is wrong, and it
		// sends the user to the wrong thing to fix.
		assert.match(transcriptEmptyCause({ sessionFile: null, messageCount: 0, rows: 0 }), /file|jsonl/i);
	});

	it('admits that the daemon counted messages this panel could not read', () => {
		const cause = transcriptEmptyCause({ sessionFile: '/home/dev/.pi/…/s1.jsonl', messageCount: 12, rows: 0 });
		assert.match(cause, /12/, 'the number the daemon gave is the evidence');
		assert.match(cause, /could not|unread|no row/i);
	});

	it('calls a genuinely new session what it is', () => {
		assert.match(transcriptEmptyCause({ sessionFile: '/x/s1.jsonl', messageCount: 0, rows: 0 }), /nothing|yet|no turns/i);
	});

	it('says nothing is aimed, rather than describing a session that is not on screen', () => {
		assert.match(transcriptEmptyCause(undefined), /session/i);
	});
});
