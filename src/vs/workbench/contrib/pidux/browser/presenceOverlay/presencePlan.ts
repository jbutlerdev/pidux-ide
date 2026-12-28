/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The drawing half of the presence overlay: a folded presence book → the exact
 * decoration descriptors an `IEditorDecorationsCollection` takes, plus the CSS
 * class names those decorations are styled by.
 *
 * Why this file exists as a separate, vscode-free module: every piece of the
 * overlay was written and tested — `actorMap` folds peers, `presenceViewport`
 * guards the rect, `follow` does the scroll arithmetic, `presenceOverlayView`
 * decides what to paint — except the one call that put any of it on screen.
 * `paintPresence()` had NO caller, so a correct book and a correct paint still
 * produced an empty editor forever, with no failing test anywhere. A gap like
 * that only survives when the chain from "a peer frame arrived" to "a
 * decoration descriptor exists" lives on the untestable side of the vscode
 * boundary, so the whole chain lives here and
 * `test/pidux/unit/presencePlan.test.ts` drives frames → plan in one assertion.
 * The controller in `pidux.contribution.ts` is deliberately a mapper.
 */
import { PRESENCE_PALETTE, presenceFileSegments, type PresenceBook } from './actorMap.js';
import type { FollowTarget } from './follow.js';
import { paintPresence, type PaintInput } from './presenceOverlayView.js';

/** The class prefixes the theme participant styles, one rule per palette slot:
 *  `.pidux-presence-rect-3`, `.pidux-presence-caret-3`,
 *  `.pidux-presence-selection-3`. Kept here so the rules
 *  and the decorations cannot drift apart — a decoration whose class nobody
 *  registered is invisible, which is the same symptom as not drawing at all. */
export const PRESENCE_RECT_CLASS = 'pidux-presence-rect';
export const PRESENCE_CARET_CLASS = 'pidux-presence-caret';
/** The peer's selection band — deliberately its own class rather than a reuse
 *  of the rect's, so the e2e can count a band separately from the reading
 *  rect the same peer publishes. */
export const PRESENCE_SELECTION_CLASS = 'pidux-presence-selection';

/** One decoration, in Monaco's own vocabulary (1-based line, 1-based column),
 *  so the controller's only job is to wrap it in `IModelDeltaDecoration`. */
export interface PlannedDecoration {
	readonly startLineNumber: number;
	readonly startColumn: number;
	readonly endLineNumber: number;
	readonly endColumn: number;
	/** translucent block / caret colour */
	readonly className: string;
	/** who it belongs to, for a hover; the controller wraps it as a markdown string */
	readonly hoverText: string;
	readonly isWholeLine: boolean;
}

export interface PresencePlan {
	/** the file the plan describes, or '' when nothing may be drawn */
	readonly file: string;
	readonly decorations: readonly PlannedDecoration[];
	/** `follow.ts`'s untouched decision for where the camera belongs, handed to
	 *  the controller to apply (or refuse). Null when nobody is followed. The
	 *  planner does not clamp or second-guess it — that arithmetic is
	 *  follow.ts's, and a controller that redid it would be a second, untested
	 *  implementation of the camera. */
	readonly scroll: FollowTarget | null;
}

export interface PresencePlanInput extends PaintInput {
	/** `model.getLineCount()` of the model these decorations are going into.
	 *  Paint's own clamp uses `editor.maxLine`; this one is checked again here on
	 *  purpose — a rect applied to a model that has since shrunk is the leak that
	 *  reads as "my colleague is editing lines that do not exist". */
	readonly lineCount?: number;
}

const EMPTY_PLAN: PresencePlan = { file: '', decorations: [], scroll: null };

/**
 * Which palette slot a peer is drawn in.
 *
 * The pane can set `style.color` from the peer's advertised hex; a Monaco
 * decoration has no inline style, only a class, and this fork has no
 * `IStyleSheetService` to inject a rule for a colour seen at runtime. So the
 * drawn colour is always one of `PRESENCE_PALETTE`'s and the theme rules are
 * finite. An advertised colour snaps to the nearest one by channel distance;
 * a junk colour (or none) falls back to a hash of the actor id, which is at
 * least stable across a session.
 *
 * shortcut: the editor's colour is the nearest of 8, not the peer's exact hex
 * (the pane keeps the exact one). Upgrade by emitting a rule per observed
 * colour when a stylesheet service exists on this side.
 */
export function presenceColorSlot(color: string | undefined, actorId: string): number {
	const rgb = parseHex(color);
	if (rgb) {
		let best = 0;
		let bestDistance = Number.POSITIVE_INFINITY;
		for (let i = 0; i < PRESENCE_PALETTE.length; i++) {
			const candidate = parseHex(PRESENCE_PALETTE[i]);
			if (!candidate) {
				continue;
			}
			const distance =
				(rgb[0] - candidate[0]) ** 2 + (rgb[1] - candidate[1]) ** 2 + (rgb[2] - candidate[2]) ** 2;
			if (distance < bestDistance) {
				bestDistance = distance;
				best = i;
			}
		}
		return best;
	}
	return hash32(actorId) % PRESENCE_PALETTE.length;
}

function parseHex(color: string | undefined): readonly [number, number, number] | undefined {
	if (!color) {
		return undefined;
	}
	const hex = color.trim().replace(/^#/, '');
	const full = hex.length === 3
		? hex.split('').map(c => c + c).join('')
		: hex;
	if (!/^[0-9a-fA-F]{6}$/.test(full)) {
		return undefined;
	}
	return [
		parseInt(full.slice(0, 2), 16),
		parseInt(full.slice(2, 4), 16),
		parseInt(full.slice(4, 6), 16),
	];
}

function hash32(s: string): number {
	let h = 2166136261;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

/**
 * The editor's document as the presence wire names it: the path relative to the
 * aimed session's working directory, `/`-joined, no leading slash.
 *
 * Both directions of presence key on this string — the daemon groups actors by
 * it, and the overlay only draws peers who are in the file being painted — so
 * an invented key is not a cosmetic bug: an absolute path here means every peer
 * rect silently misses, which is what "the overlay never shows anything" looks
 * like from the outside. Anything that cannot be named relative to the session
 * cwd returns '' (the caller then says nothing and draws nothing) rather than a
 * best guess.
 *
 * The separators and the case are not the problem they were: the cwd arrives from a
 * Windows daemon as `C:\Users\amy\code` while the document arrives as
 * `model.uri.path` `/C:/Users/amy/code/src/a.ts`, and comparing those two as text
 * says "not this session's file", which is the same empty editor as no wiring. Both
 * sides go through `presenceFileSegments` — the same normalizer the fold of an
 * incoming peer frame uses — so `\` and `/` and `C:` and `c:` are one file here and
 * nowhere else. A UNC cwd (`\\server\share`) still resolves to nothing: the URI puts
 * the share in its authority, not its path, and inventing a key is worse than saying
 * nothing.
 */
export function wireFileForPath(cwd: string | undefined, path: string | undefined): string {
	if (!cwd || !path) {
		return '';
	}
	const root = presenceFileSegments(cwd);
	const file = presenceFileSegments(path);
	if (!root.length || file.length < root.length) {
		return '';
	}
	for (let i = 0; i < root.length; i++) {
		if (root[i] !== file[i]) {
			return ''; // not a file of this session — nothing to publish, nothing to draw
		}
	}
	return file.slice(root.length).join('/');
}

/**
 * Turn the paint into decorations, with the file-scoped rule enforced *here* as
 * well as in `actorMap`: every item is re-checked against the book for the file
 * actually being painted before it becomes a range.
 *
 * That duplication is the point. `cursorDecorations`/`viewportRects` already
 * filter by file, but the overlay applies the result to a live model that can
 * have moved (tab switched, file renamed, buffer closed) between the paint and
 * the `set()`, and the daemon enforces the same rule on its edge because either
 * side can be the only one carrying the fact.
 */
export function planPresenceOverlay(input: PresencePlanInput): PresencePlan {
	const file = input.file;
	if (!file) {
		// No file means no claim about where anyone is reading. Drawing a rect here
		// would put a peer inside a document nobody named.
		return EMPTY_PLAN;
	}
	const paint = paintPresence(input);
	const lineCount = input.lineCount;
	const decorations: PlannedDecoration[] = [];

	for (const viewport of paint.viewports) {
		if (!isStillInFile(input.book, viewport.actorId, file)) {
			continue;
		}
		const startLineNumber = Math.max(1, Math.trunc(viewport.startLine));
		if (lineCount !== undefined && startLineNumber > lineCount) {
			continue; // entirely below a document that has since shrunk
		}
		const rawEnd = Math.max(startLineNumber, Math.trunc(viewport.endLine));
		const endLineNumber = lineCount === undefined ? rawEnd : Math.min(rawEnd, lineCount);
		decorations.push({
			startLineNumber,
			startColumn: 1,
			endLineNumber,
			endColumn: 1,
			className: `${PRESENCE_RECT_CLASS}-${presenceColorSlot(viewport.color, viewport.actorId)}`,
			hoverText: `${viewport.name} is reading here`,
			isWholeLine: true,
		});
	}

	for (const cursor of paint.decorations) {
		if (!isStillInFile(input.book, cursor.actorId, file)) {
			continue;
		}
		const lineNumber = Math.max(1, Math.trunc(cursor.line));
		// The wire's `character` is a 0-based UTF-16 offset (protocol.ts); Monaco's
		// column is 1-based, so this conversion belongs on this edge and nowhere else.
		const startColumn = Math.max(1, Math.trunc(cursor.character) + 1);
		if (lineCount === undefined || lineNumber <= lineCount) {
			decorations.push({
				startLineNumber: lineNumber,
				startColumn,
				endLineNumber: lineNumber,
				endColumn: startColumn + 1,
				className: `${PRESENCE_CARET_CLASS}-${presenceColorSlot(cursor.color, cursor.actorId)}`,
				hoverText: `${cursor.name}${cursor.isEmptySelection ? ' is here' : ' is selecting here'}`,
				isWholeLine: false,
			});
		}

		// The selection band. `isEmptySelection` is the whole decision, and this
		// is the line that reads it: a peer who put a caret down without dragging
		// paints a caret and nothing else, because a zero-width band would only
		// blur the line under it.
		if (!cursor.selection || cursor.isEmptySelection) {
			continue;
		}
		const bandStartLine = Math.max(1, Math.trunc(cursor.selection.start.line));
		if (lineCount !== undefined && bandStartLine > lineCount) {
			continue; // a selection entirely below a document that has since shrunk
		}
		const bandRawEnd = Math.max(bandStartLine, Math.trunc(cursor.selection.end.line));
		const bandEndLine = lineCount === undefined ? bandRawEnd : Math.min(bandRawEnd, lineCount);
		const bandStartColumn = Math.max(1, Math.trunc(cursor.selection.start.character) + 1);
		let bandEndColumn = Math.max(1, Math.trunc(cursor.selection.end.character) + 1);
		if (bandEndLine === bandStartLine) {
			// Same line (or clamped onto it): the range must stay forward and at
			// least one column wide, or Monaco refuses the decoration entirely.
			bandEndColumn = Math.max(bandStartColumn + 1, bandEndColumn);
		}
		decorations.push({
			startLineNumber: bandStartLine,
			startColumn: bandStartColumn,
			endLineNumber: bandEndLine,
			endColumn: bandEndColumn,
			className: `${PRESENCE_SELECTION_CLASS}-${presenceColorSlot(cursor.color, cursor.actorId)}`,
			hoverText: `${cursor.name} is selecting here`,
			isWholeLine: false,
		});
	}

	// The follow decision passes through untouched — see PresencePlan.scroll.
	return { file, decorations, scroll: paint.scroll };
}

function isStillInFile(book: PresenceBook, actorId: string, file: string): boolean {
	const actor = book.actors[actorId];
	// Both sides are canonical keys by the time they get here — `file` from
	// `wireFileForPath`, `actor.file` folded by `presenceFileKey` — so this is a
	// plain `===`. A caller that handed in something else can only ever miss (draw
	// nothing), never draw a peer who is somewhere else.
	return !!actor && actor.file === file;
}
