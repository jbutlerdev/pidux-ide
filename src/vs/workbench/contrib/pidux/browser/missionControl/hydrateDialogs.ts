/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Folding the daemon's pending-dialog records into the same reducer case the live
 * `session_ui` frame uses.
 *
 * A frame reaches whoever is connected at the instant it is sent. A dialog is the one
 * event where that has a consequence beyond a missed pixel: the agent does not continue
 * until somebody answers it. So the daemon keeps the record (hosted.Manager) and the
 * hydrate carries it, and this is where the window turns those rows back into state —
 * through the reducer rather than a parallel path, so a hydrated question and a live one
 * cannot disagree about what is being asked.
 *
 * Absences are folded too. A question answered in another window, or in the TUI of an
 * attached session, has to come off here, or this pane keeps offering a button whose
 * answer the child already consumed — the same lie the review pane tells when it forgets
 * a decided change.
 */

/** One record from `GET /api/sessions/{id}/dialogs`, plus the session the hydrate tagged. */
export interface DialogRow {
	session_id?: string;
	id?: string;
	method?: string;
}

/** What the window currently holds for one session, keyed `serverId/sessionId`. */
export interface HeldSession {
	mode?: string;
	dialog?: { id?: string } | null;
}

export type DialogIngest = (event: { type: 'session_ui'; session_id: string; data: Record<string, unknown> }) => void;

/**
 * Apply the daemon's answer to "what is this session waiting on".
 *
 * `rows` is whatever the hydrate returned — untyped JSON from the daemon — so a record
 * without the three fields the pane needs is skipped rather than trusted: a question with
 * no id cannot be answered (the response has to echo that id) and one with no method has
 * no control to draw. A missing `rows` is not an empty list: undefined means the hydrate
 * never got an answer, and clearing the pane on that would leave a blocked agent with no
 * window offering the answer.
 */
export function foldDialogs(
	rows: readonly DialogRow[] | undefined,
	held: Readonly<Record<string, HeldSession | undefined>>,
	serverPrefix: string,
	ingest: DialogIngest,
): void {
	if (!Array.isArray(rows)) {
		return;
	}
	const asked = new Map<string, Set<string>>();
	for (const row of rows) {
		if (!row?.session_id || !row.id || !row.method) {
			continue;
		}
		let ids = asked.get(row.session_id);
		if (!ids) {
			ids = new Set();
			asked.set(row.session_id, ids);
		}
		ids.add(row.id);
		ingest({ type: 'session_ui', session_id: row.session_id, data: { ...row } });
	}
	for (const [key, session] of Object.entries(held)) {
		if (!key.startsWith(serverPrefix) || !session?.dialog || session.mode !== 'hosted') {
			continue;
		}
		const sessionId = key.slice(serverPrefix.length);
		if (!asked.has(sessionId)) {
			// `ui_resolved` is the frame pi itself sends when a dialog closes, so closing
			// one here goes through the door the reducer already has.
			ingest({ type: 'session_ui', session_id: sessionId, data: { method: 'ui_resolved', id: session.dialog.id } });
		}
	}
}
