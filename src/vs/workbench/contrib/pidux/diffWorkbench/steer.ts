/*---------------------------------------------------------------------------------------------
 *  Copyright (c) pidux. Licensed under the Apache License, Version 2.0.
 *--------------------------------------------------------------------------------------------*/

/**
 * The involved-mode review round trip: accept (subset of hunks), reject, and
 * Comment-to-Steer.
 *
 * `apply` / `reject` / `steer` are the §4 routes; the prompt *text* the
 * Comment-to-Steer flow composes is here too, because it is the piece the IDE
 * shows the user before sending and the piece a test can pin down. The daemon
 * composes the prompt it queues from the `comment` field, so `comment` carries
 * the user's raw critique — `buildSteerPrompt` is the fully composed sentence,
 * used for the review card and for the fallback path (send it as a steered
 * prompt with `buildPromptRequest(id, prompt, {deliverAs:"steer"})` when the
 * changes API is not available on that server).
 */

import type { HttpRequest, ProposedChange } from "../../protocol.ts";
import { hunksOverlappingRange } from "./hunks.ts";

function assertNonEmpty(value: string, what: string): string {
	if (typeof value !== "string" || value.trim() === "") {
		throw new Error(`${what} is required`);
	}
	return value.trim();
}

function enc(id: string, what: string): string {
	return encodeURIComponent(assertNonEmpty(id, what));
}

function checkedChangeId(changeId: string): string {
	return enc(changeId, "change id");
}

/**
 * `POST /api/sessions/{id}/changes/apply`.
 *
 * `hunkIds` omitted ⇒ the field is absent, which the daemon reads as "apply
 * the whole buffer" (it writes `content`). An **empty array is rejected here**:
 * in Go `[]` decodes to a non-nil empty slice, and a `len(hunks)==0` check
 * would then silently apply everything the user just unchecked. Nothing to
 * apply means reject — say so loudly.
 */
export function buildApplyRequest(sessionId: string, changeId: string, hunkIds?: number[]): HttpRequest {
	const body: Record<string, unknown> = { id: assertNonEmpty(changeId, "change id") };
	if (hunkIds !== undefined) {
		if (!Array.isArray(hunkIds) || hunkIds.length === 0) {
			throw new Error("empty hunk selection applies nothing — use reject");
		}
		body.hunks = checkedIds(hunkIds);
	}
	return { method: "POST", path: `/api/sessions/${enc(sessionId, "session id")}/changes/apply`, body };
}

/** `POST /api/sessions/{id}/changes/reject`. */
export function buildRejectRequest(sessionId: string, changeId: string): HttpRequest {
	const body = { id: assertNonEmpty(changeId, "change id") };
	return { method: "POST", path: `/api/sessions/${enc(sessionId, "session id")}/changes/reject`, body };
}

/**
 * `POST /api/sessions/{id}/changes/steer` — applies nothing, marks the row
 * `steered` and queues a prompt on the session.
 */
export function buildSteerRequest(
	sessionId: string,
	changeId: string,
	hunkIds: number[],
	comment: string
): HttpRequest {
	const body = {
		id: assertNonEmpty(changeId, "change id"),
		hunks: checkedIds(hunkIds),
		comment: assertNonEmpty(comment, "steer comment"),
	};
	return { method: "POST", path: `/api/sessions/${enc(sessionId, "session id")}/changes/steer`, body };
}

function checkedIds(ids: number[]): number[] {
	if (!Array.isArray(ids) || ids.length === 0) {
		throw new Error("at least one hunk id is required");
	}
	const out: number[] = [];
	for (const id of ids) {
		if (typeof id !== "number" || !Number.isInteger(id) || id < 0) {
			throw new Error(`hunk id must be a non-negative integer, got ${String(id)}`);
		}
		if (!out.includes(id)) {
			out.push(id);
		}
	}
	return out.sort((a, b) => a - b);
}

export interface SteerPromptInput {
	path: string;
	hunkIds: number[];
	comment: string;
	/** Inline critique anchored to a line range in the review editor. */
	lineRange?: { startLine: number; endLine: number };
}

/**
 * The Comment-to-Steer prompt, in the daemon's words (§4):
 *
 *   ``Change to `<path>` hunk #N rejected: <comment>. Please redo it.``
 *
 * More than one hunk becomes `hunk #1, #3`; a line-anchored comment adds
 * `(lines A-B)` after the hunk list so the agent knows where the critique
 * pointed. A single hunk with no range reproduces the template byte-for-byte.
 */
export function buildSteerPrompt(input: SteerPromptInput): string {
	const path = assertNonEmpty(input.path, "path");
	const comment = assertNonEmpty(input.comment, "steer comment");
	const ids = checkedIds(input.hunkIds);
	const where = ids.map(id => `hunk #${id}`).join(", ");
	const range = input.lineRange
		? ` (lines ${Math.min(input.lineRange.startLine, input.lineRange.endLine)}-${Math.max(input.lineRange.startLine, input.lineRange.endLine)})`
		: "";
	return `Change to \`${path}\` ${where}${range} rejected: ${comment}. Please redo it.`;
}

/**
 * Compose the steer for an inline comment on a line range: pick the hunks the
 * range actually covers, then build the request. Throws when the range hits no
 * hunk — an editor comment outside the change must not steer the whole file.
 */
export function buildLineCommentSteer(
	sessionId: string,
	change: ProposedChange,
	range: { startLine: number; endLine: number },
	comment: string,
	side: "old" | "new" = "old"
): { request: HttpRequest; prompt: string; hunkIds: number[] } {
	const covered = hunksOverlappingRange(change, range, side);
	if (!covered.length) {
		throw new Error(`lines ${range.startLine}-${range.endLine} do not overlap any hunk of change ${change.id}`);
	}
	const hunkIds = covered.map(h => h.id);
	return {
		hunkIds,
		prompt: buildSteerPrompt({ path: change.path, hunkIds, comment, lineRange: range }),
		request: buildSteerRequest(sessionId, change.id, hunkIds, assertNonEmpty(comment, "steer comment")),
	};
}
