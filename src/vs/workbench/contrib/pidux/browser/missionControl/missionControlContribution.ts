/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Workbench registration for the Mission Control strip.
 *
 * The fork-side file that imports this one does the vscode work; everything
 * here is a structural host interface plus the call order, so the whole
 * contribution is reviewable (and eventually testable) without a fork build.
 *
 * APIs the vendored `piduxMissionControl.contribution.ts` must wire:
 *   - `registerWorkbenchContribution2(PiduxMissionControlContribution.ID, …, WorkbenchPhase.BlockRestore)`
 *     (vs/workbench/common/contributions.js)
 *   - a `ViewContainer` + `registerViewContainer` / `registerView` via
 *     `Registry.as(Extensions.ViewContainersRegistry)` and
 *     `Registry.as(Extensions.ViewsRegistry)`
 *     (vs/workbench/services/views/common/viewContainerModel.js) — the strip's
 *     `ViewPane` renders `renderMissionStrip()` from ./missionControlView.ts
 *   - `IViewsService.openViewContainer('pidux.missionControl')` for the
 *     command that reveals it; `MenuId.ViewContainerTitle` for the mode toggle
 *   - `registerAction2` for: `pidux.session.steer`, `pidux.session.abort`,
 *     `pidux.session.setMode`, `pidux.server.reconnect`
 *   - `IContextKeyService` keys `pidux.server.link`, `pidux.session.life`,
 *     `pidux.session.hasBlockedDialog` for menu enablement
 *   - `IStorageService` to persist the server list (ids, base URLs; the token
 *     belongs in `ISecretStorageService`, never in IStorageService)
 *   - `IRequestService` (vs/platform/request/common/request.js) to perform the
 *     `HttpRequest`s from ./requests.ts — those builders never fetch
 *   - `IWebSocketService`? there is none: use the browser `WebSocket` behind an
 *     injected `connect()` (that is what `IRemoteConnectionService`-free hub
 *     clients in this repo do, see extensions/pidux-hub/src/hubManager.ts)
 *   - `IHoverService`/`IOpenerService` for the badge tooltip and the latency
 *     probe's "open server log" link
 */

import type { ServerLink } from './reducer.js';
import type { HttpRequest, ProposedChange } from '../protocol.js';
import type { ComponentLine, QueueEntry, UiButton } from './uiSurface.js';

/** Minimum surface the contribution needs from the workbench. Everything the
 *  pure fold requires is passed in; nothing here touches `vscode`. */
export interface IMissionControlHost {
	/** Perform a builder's result against a server's base URL + bearer token. */
	perform(serverId: string, request: HttpRequest): Promise<{ status: number; body: unknown }>;
	/** Open (or reuse) the hub socket for a server and hand frames to `onFrame`. */
	connect(serverId: string, onFrame: (frame: unknown) => void, onLink: (link: ServerLink, latencyMs: number | null, error?: string) => void): () => void;
	/** Render the strip; called whenever the reduced state's revision changes. */
	render(rows: readonly StripRow[]): void;
	/** Ask the user a question the reducer cannot answer (mode switch confirm…). */
	pick<T>(title: string, options: readonly { id: T; label: string; detail?: string }[]): Promise<T | undefined>;
	/** Persist the reduced state's presentation-only bits. */
	save(key: string, value: unknown): void;
}

/** One row of the strip: a server badge, a session row, or something the agent
 *  asked this window to show. Already ordered, already worded. */
export interface StripRow {
	kind: 'server' | 'session' | 'subagent' | 'queue' | 'queueEntry' | 'dialog' | 'notify' | 'component';
	id: string;
	label: string;
	tone: 'ok' | 'warn' | 'error' | 'muted';
	description?: string;
	/** One word for what the session is doing — "running", "waiting for you". */
	status?: string;
	/** The small quiet line: repo, size, model, how long since it moved. */
	meta?: string;
	/** Tooltip. Carries what the compact lines leave out (the full cwd). */
	title?: string;
	/** context keys the menus read (see the header's IContextKeyService list). */
	context: Record<string, string | boolean | number>;
	/** `dialog` rows: the answers the agent will accept. Always ends in a Cancel —
	 *  an agent waiting forever for a reply must always be defeatable. */
	buttons?: readonly UiButton[];
	/** `dialog` rows: pi's ctx.ui input/editor, so a text box is drawn. */
	wantsText?: boolean;
	/** `dialog` rows: the correlation token for POST …/ui. */
	dialogId?: string;
	/** `component` rows: the flattened tree, indentation already decided. */
	lines?: readonly ComponentLine[];
	/** `queue` / `queueEntry` rows: how many, or how many hunks. Rendered at the
	 *  end of the row where a glance lands, because it is the "do I need to look
	 *  now" number. */
	badge?: string;
	/** `queueEntry` rows: the change, the server it is on and the cwd it belongs
	 *  to — everything opening the diff needs, so the click does not go looking. */
	queue?: QueueEntry<ProposedChange>;
	/** `component` rows: what a button press names in POST …/component_action. */
	componentId?: string;
	/** `component` rows: the session the card belongs to, kept rather than parsed
	 *  back out of `id` — a component whose title contains `#` used to lose its
	 *  session that way, and the press went to the wrong session entirely. */
	sessionId?: string;
}

/**
 * Call order the vendored contribution must follow (the reducer is total, so
 * order only affects what the user sees first):
 *  1. restore saved servers → `upsertServer` for each, at `now = Date.now()`
 *  2. `host.connect()` per server; every frame → `reduce(state, frame, {serverId, now})`
 *  3. socket events → `applyServerLink(state, id, link, now, {latencyMs, error})`
 *  4. `setInterval(() => evictPresence(state, Date.now()), 5000)` so peer
 *     cursors do not linger between snapshots
 *  5. on revision change: `render(renderMissionStrip(state))`
 */
