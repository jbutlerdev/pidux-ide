/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * What the agent transcript looks like, decided away from the DOM.
 *
 * The Chat view is where a user talks; this pane is the record of what the hosted
 * agent actually did — its turns and its tool calls, as the daemon read them out
 * of pi's jsonl. That distinction is the whole feature: the Chat view shows a
 * conversation this window took part in, and cannot show the tool traffic or the
 * turns that happened before the window was open.
 *
 * The rules that matter are the ones about *emptiness*. A transcript can be empty
 * because nothing was said, because the daemon never found pi's file, or because
 * the daemon found twelve messages and this panel read none of them. Those are
 * three different faults with three different fixes, and the earlier habit of
 * showing one blank box for all three is what made a broken box look like an
 * idle agent.
 */

import type { TranscriptRow } from './reducer.js';

/** Rows drawn per session. Beyond this the pane is a scroll to nowhere. */
export const TRANSCRIPT_CAP = 200;

/** A tool row is folded rather than paraphrased — the first line stays the first line. */
const TOOL_FOLD = 240;

export interface TranscriptLine {
	readonly kind: TranscriptRow['kind'];
	readonly text: string;
}

/**
 * One screen of the transcript: the newest `cap` rows, plus a line saying what is
 * not on screen. A truncated pane that says nothing teaches the user that the
 * agent never said the trimmed things, which is worse than a scroll bar.
 */
export function transcriptLines(
	rows: readonly TranscriptRow[],
	opts?: { readonly stale?: boolean; readonly cap?: number },
): TranscriptLine[] {
	const cap = opts?.cap ?? TRANSCRIPT_CAP;
	const out: TranscriptLine[] = [];
	if (opts?.stale) {
		// `stale` is the fold saying "this is the pre-disconnect picture". Showing it
		// as now is how a user answers a turn that already moved on.
		out.push({ kind: 'system', text: 'these turns are from before the link dropped — the agent may have said more since' });
	}
	const kept = rows.length > cap ? rows.slice(rows.length - cap) : rows;
	if (rows.length > cap) {
		out.push({ kind: 'system', text: `older turns trimmed — showing the last ${cap} of ${rows.length}` });
	}
	for (const row of kept) {
		const text = row.kind === 'tool' ? foldTool(row.text) : foldText(row.text);
		if (text) {
			out.push({ kind: row.kind, text });
		}
	}
	return out;
}

/** Collapse a tool dump to one readable line, with the cut visible. */
function foldTool(text: string): string {
	const one = text.replace(/\s+/g, ' ').trim();
	return one.length > TOOL_FOLD ? `${one.slice(0, TOOL_FOLD).trimEnd()}…` : one;
}

/**
 * Normalise what pi stored without touching what it meant: CRLF becomes LF and
 * trailing padding goes, but a two-line answer stays two lines — a diff or a
 * stack trace pasted into a turn is unreadable as one run-on line.
 */
function foldText(text: string): string {
	return text.replace(/\r\n?/g, '\n').split('\n').map(l => l.replace(/\s+$/, '')).join('\n').trim();
}

/** What the pane knows about a session when it has nothing to draw. */
export interface TranscriptEmptiness {
	readonly sessionFile: string | null;
	readonly messageCount: number;
	readonly rows: number;
}

/**
 * Why the pane is empty, in as many words as the difference is worth.
 *
 * `sessionFile === null` is a diagnosis the daemon already reports: a session can
 * answer prompts while its jsonl is nowhere to be found (the harness that deleted
 * a scratch cwd proved that). "Nothing said yet" in that state is not an
 * incompleteness, it is a lie, and it points the user at the agent instead of at
 * the path. And a session the daemon counted twelve messages for, which this panel
 * shows none of, is our bug — said as ours, with the number.
 */
export function transcriptEmptyCause(emptiness: TranscriptEmptiness | undefined): string {
	if (!emptiness) {
		return 'Pick a session in the pidux Sessions pane to read its agent transcript.';
	}
	if (emptiness.rows > 0) {
		return '';
	}
	if (!emptiness.sessionFile) {
		return 'the daemon has not found this session’s transcript file — a session can answer prompts and still have no readable jsonl, so the agent may well have said more than this';
	}
	if (emptiness.messageCount > 0) {
		return `the daemon counted ${emptiness.messageCount} messages for this session and this pane could not read a single one of them — that is a pidux bug, not an idle agent`;
	}
	return 'nothing said yet — this session has no turns the daemon can read.';
}
