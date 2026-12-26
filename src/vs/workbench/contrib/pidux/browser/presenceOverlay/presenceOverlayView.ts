/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Presence overlay: actor map + follow state → what to paint and where to
 * scroll. This is the whole job of the controller; the `*Contribution.ts` side
 * only forwards the result to Monaco.
 */
import { type PresenceBook, cursorDecorations, groupByFile, viewportRects } from './actorMap.js';
import { type FollowState, computeFollowScroll } from './follow.js';
import type { EditorSnapshot, PresencePaint } from './presenceOverlayContribution.js';
import type { TextPos } from '../protocol.js';
import type { Viewport } from './presenceViewport.js';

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
		// Clamped to what this editor's model has; without maxLine the drawer
		// tolerates a peer's endLine running past the end.
		viewports: viewportRects(book, input.file, input.selfActorId, editor.maxLine),
		scroll,
		badges: groupByFile(book, input.selfActorId).map(g => ({
			file: g.file,
			actors: g.actors.map(a => ({ id: a.actor.id, name: a.actor.name, color: book.colorOf[a.actor.id] ?? '' })),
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
	/** the editor's visible lines (`getVisibleRanges()[0]`), or null when the
	 *  actor is not looking at this file — omit it to say nothing. */
	viewport?: Viewport | null;
}): { sessionId: string; file: string | null; cursor: TextPos | null; selection: { start: TextPos; end: TextPos } | null; following: string | null; viewport: Viewport | null } {
	return {
		sessionId: input.sessionId,
		file: input.file,
		cursor: input.cursor,
		selection: input.selection ?? null,
		following: input.following,
		viewport: input.viewport ?? null,
	};
}
