/*---------------------------------------------------------------------------------------------
 *  Copyright (c) pidux. Licensed under the Apache License, Version 2.0.
 *--------------------------------------------------------------------------------------------*/

/**
 * Presence overlay: actor map + follow state → what to paint and where to
 * scroll. This is the whole job of the controller; the `*Contribution.ts` side
 * only forwards the result to Monaco.
 */

import type { PresenceBook } from "./actorMap.ts";
import { cursorDecorations, groupByFile } from "./actorMap.ts";
import type { FollowState } from "./follow.ts";
import { computeFollowScroll } from "./follow.ts";
import type { EditorSnapshot, PresencePaint } from "./presenceOverlayContribution.ts";
import type { TextPos } from "../../protocol.ts";

export interface PaintInput {
	/** the session's folded presence book (from Mission Control's state) */
	book: PresenceBook;
	follow: FollowState;
	/** the followed actor's cursor, looked up by the caller (`actorFor`) */
	followedCursor: TextPos | null;
	/** file open in the editor being painted, root-relative as the wire speaks it */
	file: string;
	editor: EditorSnapshot;
	/** the local client's actor id — its own cursor is never decorated */
	selfActorId?: string;
	/** forwarded to `computeFollowScroll` (margin/hysteresis/breakMs) */
	followOptions?: { marginLines?: number; targetFraction?: number; hysteresisLines?: number; breakMs?: number };
}

export function paintPresence(input: PaintInput): PresencePaint {
	const { book, editor, follow } = input;
	const scroll = follow.following
		? computeFollowScroll(follow, input.followedCursor, {
			firstVisibleLine: editor.firstVisibleLine,
			lastVisibleLine: editor.lastVisibleLine,
			maxLine: editor.maxLine,
		}, editor.topLine, { now: editor.now, ...input.followOptions })
		: null;
	return {
		decorations: cursorDecorations(book, input.file, input.selfActorId),
		scroll,
		badges: groupByFile(book, input.selfActorId).map(g => ({
			file: g.file,
			actors: g.actors.map(a => ({ id: a.actor.id, name: a.actor.name, color: book.colorOf[a.actor.id] ?? "" })),
		})),
	};
}

/** Outbound frame fields for a local cursor move (the socket send is the host's). */
export function localCursorFields(input: {
	sessionId: string;
	file: string | null;
	cursor: TextPos | null;
	selection?: { start: TextPos; end: TextPos } | null;
	following: string | null;
}): { sessionId: string; file: string | null; cursor: TextPos | null; selection: { start: TextPos; end: TextPos } | null; following: string | null } {
	return {
		sessionId: input.sessionId,
		file: input.file,
		cursor: input.cursor,
		selection: input.selection ?? null,
		following: input.following,
	};
}
