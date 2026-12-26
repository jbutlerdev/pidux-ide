/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * NOT YET A CONTRIBUTION — nothing here registers anything.
 *
 * This file is a work list, not wiring: it exports three interfaces
 * (`IPresenceHost`, `EditorSnapshot`, `PresencePaint`) and no code, and nothing in
 * `src/vs` calls `paintPresence()` — the only caller of `cursorDecorations()` and
 * `viewportRects()`. So no remote cursor, selection or viewport rect reaches the screen
 * yet; the tested logic is in `actorMap.ts` / `presenceViewport.ts` / `presenceOverlayView.ts`
 * and the pane (mission control) is the only live presence surface. Requirements H2, H5
 * and H6 are blocked on exactly the API list below.
 *
 * APIs the vendored `piduxPresence.contribution.ts` must wire:
 *   - `registerEditorContribution(PiduxPresenceController, EditorContributionInstantiation.AfterFirstRender)`
 *     (vs/editor/browser/editorExtensions.js) — the controller owns the
 *     `IEditorDecorationsCollection` for remote cursors/selections and reads
 *     `onDidChangeCursorPosition` / `onDidChangeModel` to build the outbound
 *     `buildPresenceFrame(...)`
 *   - decoration options: `IModelDecorationOptions` via `ModelDecorationOptions`
 *     (vs/editor/common/models/textModelDecorationOptions.js) — `className`
 *     from a theme rule registered with `IStyleSheetService`/a css rule in the
 *     workbench theme, `beforeContentClassName` for the name label,
 *     `stickiness: NEVER` and `ZIndex` from `EditorOption`'s decoration z-index
 *   - `IEditorService.onDidActiveEditorChange` + `onDidChangeVisibleEditors` to
 *     refresh tab badges; `ITabHeader`/`IEditorGroupsService` groups'
 *     `title` overlays for the actor badges
 *   - explorer badges: `IExplorerService` + `registerFileDecorations` from
 *     vs/workbench/contrib/files/browser/fileActions.ts (or
 *     `IResourceContextProvider` for a context key per resource)
 *   - follow mode: `editor.revealLineInCenter` / `IStandaloneEditorService`?
 *     use `ICodeEditorService.listCodeEditors()` + `editor.revealLineNearTop`
 *     / `editor.setScrollPosition({ scrollTop })`, gated by the result of
 *     `computeFollowScroll(...)`; bind mouse via `addStandardListener`
 *     (`DomEvent.addMouseWheelListener`, `addMouseMoveListener`) on
 *     `editor.getDomNode()` and keyboard via `addStandardKeyboardListener`
 *   - `IContextKeyService` keys `pidux.presence.following`,
 *     `pidux.presence.peerCount` for the status bar entry
 *     (`IStatusbarService.addEntry`, `StatusBarAlignment.LEFT`)
 *   - the socket is Mission Control's (`IMissionControlHost.connect`); presence
 *     frames are sent on the same hub connection, so this contribution must
 *     reuse it rather than open a second `/ws`
 *   - `IThemeService.onThemeChange` → repaint (colours come from the actor map,
 *     not the theme, so this only refreshes the label chip background)
 */

import type { PeerViewport, RemoteCursor } from './actorMap.js';
import type { FollowTarget } from './follow.js';

export interface IPresenceHost {
	/** Replace all remote-cursor decorations for one visible editor. */
	setDecorations(editorId: string, cursors: readonly RemoteCursor[]): void;
	/** Scroll an editor so `topLine` is the viewport top (no animation). */
	scrollTo(editorId: string, topLine: number): void;
	/** Explorer/tab badges: one entry per file, already grouped and ordered. */
	setFileBadges(badges: readonly { file: string; actors: readonly { id: string; name: string; color: string }[] }[]): void;
	/** Status bar: "Following amy · 3 here". */
	setStatus(text: string): void;
	/** Send one `buildPresenceFrame(...)` payload on the shared hub socket. */
	send(sessionId: string, frame: unknown): void;
}

/**
 * What the controller must report per keystroke/mouse event so the pure
 * modules can decide; keep this object the only thing the glue computes.
 */
export interface EditorSnapshot {
	editorId: string;
	/** 1-based, inclusive, from `editor.getVisibleRanges()[0]`. */
	firstVisibleLine: number;
	lastVisibleLine: number;
	/** `model.getLineCount()`. */
	maxLine?: number;
	/** current viewport top (`editor.getScrollPosition().scrollTopInLines`). */
	topLine: number;
	/** ms; the controller passes `Date.now()` — the modules never read a clock. */
	now: number;
}

/** Result the controller applies: decorations + at most one scroll. */
export interface PresencePaint {
	decorations: readonly RemoteCursor[];
	/** the peers' visible line ranges for this file, already clamped to this
	 *  model when the editor reported its line count — draw as a translucent
	 *  block over [startLine, endLine] in `color` */
	viewports: readonly PeerViewport[];
	scroll: FollowTarget | null;
	badges: readonly { file: string; actors: readonly { id: string; name: string; color: string }[] }[];
}
