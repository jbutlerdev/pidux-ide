/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The shape of the presence overlay's host, and the list of what is still not
 * wired.
 *
 * `paintPresence()` used to have zero callers: the paint logic was complete and
 * green while nothing drew a peer, which no test could see. It has one now —
 * `planPresenceOverlay` in `./presencePlan.ts` calls it, and
 * `PiduxPresenceOverlayController` in `../pidux.contribution.ts` applies that
 * plan to an `IEditorDecorationsCollection` and publishes this window's own
 * beat. The pure chain is covered by `test/pidux/unit/presencePlan.test.ts`;
 * on-screen behaviour is not covered by anything yet (see the PR note on
 * `test/e2e/pidux.spec.ts`, which only asserts the presence *pane*).
 *
 * Still unwired, with the APIs each one needs:
 *   - follow mode: `editor.revealLineInCenter` / `IStandaloneEditorService`?
 *     use `ICodeEditorService.listCodeEditors()` + `editor.revealLineNearTop`
 *     / `editor.setScrollPosition({ scrollTop })`, gated by the result of
 *     `computeFollowScroll(...)`; bind mouse via `addStandardListener`
 *     (`DomEvent.addMouseWheelListener`, `addMouseMoveListener`) on
 *     `editor.getDomNode()` and keyboard via `addStandardKeyboardListener`
 *   - tab/explorer badges: `IEditorService.onDidActiveEditorChange` +
 *     `onDidChangeVisibleEditors` to refresh tab badges; `ITabHeader`/
 *     `IEditorGroupsService` groups' `title` overlays for the actor badges;
 *     `IExplorerService` + `registerFileDecorations` from
 *     vs/workbench/contrib/files/browser/fileActions.ts (or
 *     `IResourceContextProvider` for a context key per resource)
 *   - `IContextKeyService` keys `pidux.presence.following`,
 *     `pidux.presence.peerCount` for the status bar entry
 *     (`IStatusbarService.addEntry`, `StatusBarAlignment.LEFT`)
 *   - `IThemeService.onThemeChange` → repaint (colours come from the actor map,
 *     not the theme, so this only refreshes the label chip background)
 *
 * APIs the vendored `piduxPresence.contribution.ts` would need for those:
 *   - `registerEditorContribution(PiduxPresenceController, EditorContributionInstantiation.AfterFirstRender)`
 *     (vs/editor/browser/editorExtensions.js) — done for the paint, in
 *     `../pidux.contribution.ts`, including the `IModelDecorationOptions` (via
 *     `ModelDecorationOptions`) and the `stickiness: NEVER` the rects need
 *   - the socket is Mission Control's (`IMissionControlHost.connect`); presence
 *     frames are sent on the same hub connection, so the paint side reuses it
 *     through `IPiduxService.publishPresence` rather than opening a second `/ws`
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
