/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Workbench registration for involved-mode diff review.
 *
 * APIs the vendored `piduxDiffWorkbench.contribution.ts` must wire:
 *   - `IEditorResolverService.registerEditor('code-pidux-review:*', …)` (or a
 *     plain `DiffEditorInput` opened with `IEditorService.openEditor`) whose
 *     modified side is the `preview` string from `applyHunks` and whose base is
 *     the file the daemon served (`GET /api/fs/read`)
 *   - an `IDiffEditorWidget` (`IEditorService.activeTextEditorControl` →
 *     `isDiffEditor` → `getModifiedEditor()`); hunk affordances are
 *     `IEditorDecorationsCollection` on the modified editor plus
 *     `registerEditorContribution` for the per-hunk gutter actions
 *   - `MenuId.EditorLineContent` / `MenuId.EditorContext` for the
 *     "steer this hunk" context-menu entry, gated on `pidux.review.pending`
 *   - `IQuickInputService.pick` for the accept/reject hunk subset
 *   - `ICommentsService` (vs/workbench/contrib/comments/browser/...) or
 *     `CommentsController` for the inline Comment-to-Steer box; its
 *     "comment on lines A-B" is `buildLineCommentSteer`
 *   - `INotificationService` for the `stale-base` / `context-mismatch` result
 *     (the user must be told the review was rebuilt, never silently applied)
 *   - `ITextModelService` / the pidux file system provider from
 *     extensions/pidux-hub for reading the base buffer
 *   - `IClipboardService` is not needed; the preview is a real model
 */
import { type HunkReviewModel, type HunkViewModel, type ApplyFailure } from './hunks.js';
import type { HttpRequest } from '../protocol.js';

export interface IDiffWorkbenchHost {
	/** Show the base buffer (left) and the preview (right); returns once shown. */
	openReview(input: { path: string; base: string; preview: string; model: HunkReviewModel }): Promise<void>;
	/** Toggle decoration for one hunk: accepted = normal, rejected = struck/greyed. */
	paintHunks(paints: readonly HunkPaint[]): void;
	/** Ask for the hunk subset to accept (quick pick, multi-select). */
	chooseHunks(model: HunkReviewModel): Promise<number[] | undefined>;
	/** Report a refusal to apply (`stale-base`, `context-mismatch`, …). */
	reportFailure(failure: ApplyFailure, path: string): void;
	/** POST a builder's result (same performer as Mission Control's). */
	perform(sessionId: string, request: HttpRequest): Promise<{ status: number; body: unknown }>;
}

/** One hunk's decoration, in the coordinates the modified editor understands. */
export interface HunkPaint {
	hunkId: number;
	accepted: boolean;
	/** 1-based, inclusive, in the *preview/modified* buffer. `startLine > endLine`
	 *  means an insertion at `startLine` (render as a zero-height glyph margin). */
	startLine: number;
	endLine: number;
	added: number;
	removed: number;
}

export function hunkLabel(h: HunkViewModel): string {
	return `${h.selected ? '✓' : '○'} ${h.label}`;
}
