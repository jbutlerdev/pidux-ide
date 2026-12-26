/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Presence viewports (protocol-v2 §3): the visible line range of an actor's
 * active editor, which says what they are reading, not just where the caret is.
 *
 * Pure and vscode-free: the rules below must be testable without an editor,
 * because the same three decisions made wrong are either a peer "reading the
 * whole file" (a zeroed rect) or a peer who vanished (an absent frame treated
 * as a rect at line 0).
 *
 * Conversion lives here, on both edges: the wire is snake_case
 * (`start_line`/`end_line`, §3's convention for every multi-word presence
 * field) and the workbench is camelCase, so `normalizeViewport` converts
 * inbound and `toWireViewport` outbound. Nothing else may read the snake_case
 * names.
 */

/** 1-based and inclusive on both ends: a one-line window is {1,1}. */
export interface Viewport {
	startLine: number;
	endLine: number;
}

/** The `viewport` field exactly as the daemon marshals it. */
export interface WireViewport {
	start_line?: number | null;
	end_line?: number | null;
}

/**
 * Wire → model. Anything that is not a usable rect — missing keys, non-numbers,
 * a start before line 1, a rect whose end is above its start — becomes null,
 * which the caller treats as "this frame says nothing".
 *
 * Refused, never clamped: inventing {9,9} out of a sender's {9,8} would draw a
 * peer somewhere they were not, and the bug would be invisible.
 */
export function normalizeViewport(raw: WireViewport | null | undefined): Viewport | null {
	if (!raw || typeof raw.start_line !== 'number' || typeof raw.end_line !== 'number') {
		return null;
	}
	const startLine = Math.trunc(raw.start_line);
	const endLine = Math.trunc(raw.end_line);
	if (!Number.isFinite(startLine) || !Number.isFinite(endLine) || startLine < 1 || endLine < startLine) {
		return null;
	}
	return { startLine, endLine };
}

/**
 * Fold one inbound frame onto what is already known about an actor.
 *
 * `undefined` (the key was absent) and a refused rect both leave `prev` alone:
 * presence is level-triggered state, and a cursor beat that omits the viewport
 * is not a claim that the actor stopped looking at it.
 *
 * An explicit `null` clears here, on the receiving side. Through the daemon it never arrives as a
 * clear: `validViewport` maps null to "absent", so the previous rect is inherited within the same
 * file. That asymmetry is deliberate — the overlay sends null whenever it has nothing to measure
 * (no active editor), and blanking every colleague's rect on each such beat is the bug this
 * function exists to avoid. So read a wire null as "this client meant to clear", not as "the actor
 * stopped reading".
 */
export function mergeViewport(prev: Viewport | null | undefined, incoming: WireViewport | null | undefined): Viewport | null {
	if (incoming === undefined) {
		return prev ?? null;
	}
	if (incoming === null) {
		return null;
	}
	return normalizeViewport(incoming) ?? (prev ?? null);
}

/** Model → wire. `null` when there is nothing to say. */
export function toWireViewport(viewport: Viewport | null | undefined): WireViewport | null {
	if (!viewport) {
		return null;
	}
	return { start_line: viewport.startLine, end_line: viewport.endLine };
}

/**
 * Fit a rect to a document. `lineCount` is Monaco's `model.getLineCount()`;
 * without it the rect is returned untouched, which the drawer tolerates — an
 * `endLine` past the end simply paints to the bottom of the file.
 *
 * Clamped rather than refused, because the actor really is looking at something:
 * the number is stale (a peer mid-undo, or a different revision open), not the
 * rect.
 */
export function clampViewportToLines(viewport: Viewport | null | undefined, lineCount: number | undefined): Viewport | null {
	if (!viewport) {
		return null;
	}
	if (lineCount === undefined) {
		return viewport;
	}
	if (!Number.isFinite(lineCount) || lineCount < 1) {
		return null; // an empty model has nothing to draw
	}
	const max = Math.trunc(lineCount);
	const startLine = Math.min(Math.max(1, viewport.startLine), max);
	return { startLine, endLine: Math.max(startLine, Math.min(viewport.endLine, max)) };
}

/** Outbound rect from the editor snapshot the controller already collects. */
export function viewportFromVisibleLines(firstVisibleLine: number, lastVisibleLine: number): Viewport | null {
	return normalizeViewport({ start_line: firstVisibleLine, end_line: lastVisibleLine });
}
