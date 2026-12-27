/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The pidux panels: one sidebar container, three view panes.
 *
 * This is the only file in the contribution allowed to know the workbench
 * exists. What it draws comes from the pure read-models (renderMissionStrip,
 * buildReviewModel, groupByFile), which are unit-tested against hub frames;
 * what it sends comes from the pure builders (buildApplyRequest,
 * buildModeToggleRequest, …), which are contract-tested against protocol-v2.
 * What is left here is registration, DOM and click plumbing.
 *
 * The class names this file puts on elements are the e2e spec's selectors, so a
 * pane that stops rendering turns a test red instead of leaving a panel quietly
 * empty — which is the failure mode this feature has been built around.
 */
import { $, append, addDisposableListener } from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Color } from '../../../../base/common/color.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { EditorContributionInstantiation, registerEditorContribution } from '../../../../editor/browser/editorExtensions.js';
import { IEditorContribution, IEditorDecorationsCollection } from '../../../../editor/common/editorCommon.js';
import { IModelDeltaDecoration, TrackedRangeStickiness } from '../../../../editor/common/model.js';
import { ModelDecorationOptions } from '../../../../editor/common/model/textModel.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ITerminalService } from '../../terminal/browser/terminal.js';
import { terminalNeedsLocalWarning, isMachineLocalShell } from './terminalHonesty.js';
import { URI } from '../../../../base/common/uri.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, MenuRegistry, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { ContextKeyExpr, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IThemeService, registerThemingParticipant } from '../../../../platform/theme/common/themeService.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { buttonBackground, buttonForeground, contrastBorder, descriptionForeground, editorForeground, focusBorder, listHoverBackground } from '../../../../platform/theme/common/colorRegistry.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';

import { ViewPane, IViewPaneOptions } from '../../../browser/parts/views/viewPane.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { Extensions as ViewExtensions, IViewContainersRegistry, IViewDescriptorService, IViewsRegistry, ViewContainerLocation } from '../../../common/views.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { buildReviewModel } from './diffWorkbench/hunks.js';
import { openProposedChange, openReviewForPath, PIDUX_OPEN_REVIEW_COMMAND } from './diffWorkbench/openReview.js';
import { hunkArgsFrom, reviewChange, HUNK_TOOLBAR_ITEMS, isHunkDecline, type HunkActionArgs, type HunkDecline, type HunkDeclineReason } from './diffWorkbench/hunkActions.js';
import { diffInserted, editorErrorForeground, editorWarningForeground } from '../../../../platform/theme/common/colors/editorColors.js';
import { buildApplyRequest, buildRejectRequest, buildSteerRequest } from './diffWorkbench/steer.js';
import { buildPresenceFrame, groupByFile, PRESENCE_PALETTE } from './presenceOverlay/actorMap.js';
import { initialFollow, notePointerMove, startFollowing, stopFollowing, type FollowState } from './presenceOverlay/follow.js';
import { localCursorFields } from './presenceOverlay/presenceOverlayView.js';
import { planPresenceOverlay, PRESENCE_CARET_CLASS, PRESENCE_RECT_CLASS, PRESENCE_SELECTION_CLASS, wireFileForPath, type PlannedDecoration } from './presenceOverlay/presencePlan.js';
import { viewportFromVisibleLines } from './presenceOverlay/presenceViewport.js';
import { renderMissionStrip, repoName } from './missionControl/missionControlView.js';
import { workspaceTabs, workspaceTabKey } from './missionControl/workspaceTabs.js';
import { getSession, orderServers, orderSessions, pendingChanges, type MissionState, type ServerLink, type SessionState } from './missionControl/reducer.js';
import { connectionItem, modeItem, peersItem, type ClusterAimed, type ClusterItem, type ClusterServer } from './missionControl/statusCluster.js';
import { transcriptLines, transcriptEmptyCause } from './missionControl/transcriptLines.js';
import { IStatusbarEntry, IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { emptyCauseFor, type EmptyCause } from './missionControl/emptyState.js';
import { buildComponentActionRequest, buildCreateSessionRequest, buildDialogResponseRequest, buildModeToggleRequest, buildPromptRequest, buildServerEntry, appendServerEntry } from './missionControl/requests.js';
import type { UiAction } from './missionControl/uiSurface.js';
import { IPiduxService } from './piduxService.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { updateDecision, type IDEBuildInfo } from './missionControl/updateNotice.js';
import type { ExecutionMode, InvolvedStrategy, PresenceActor, ProposedChange } from './protocol.js';

export const PIDUX_CONTAINER_ID = 'pidux.container';
export const MISSION_CONTROL_ID = 'pidux.missionControl';

export const DIFF_REVIEW_ID = 'pidux.diffReview';
/** The daemon's own record of one session's turns, in the panel area. */
export const TRANSCRIPT_ID = 'pidux.transcript';
export const PIDUX_TRANSCRIPT_CONTAINER_ID = 'pidux.transcriptContainer';
/** Not `<viewId>.focus`: vscode registers that id itself for every view
 * (`ViewsService.registerFocusViewAction`), and registering an id twice takes the
 * window down at startup. This one is ours and only adds the palette entry. */
export const PIDUX_TRANSCRIPT_FOCUS_COMMAND = 'pidux.showTranscript';
export const PRESENCE_ID = 'pidux.presence';

export const PIDUX_REFRESH_COMMAND = 'pidux.panels.refresh';
export const PIDUX_FOCUS_COMMAND = 'pidux.focus';
export const PIDUX_ABORT_COMMAND = 'pidux.session.abort';
export const PIDUX_SET_MODE_COMMAND = 'pidux.session.setMode';
export const PIDUX_APPLY_COMMAND = 'pidux.change.apply';
export const PIDUX_REJECT_COMMAND = 'pidux.change.reject';
export const PIDUX_STEER_COMMAND = 'pidux.change.steer';
export const PIDUX_ASK_COMMAND = 'pidux.change.ask';
/** Click a peer's chip in the Who-is-here pane: lock this window's camera onto
 *  them, or let go. The decision is `follow.ts`'s; this is the door. */
export const PIDUX_FOLLOW_COMMAND = 'pidux.presence.follow';

/**
 * A sidebar row is not a diff viewer. Past this many lines the pane says how
 * many it left out and points at the file instead of pretending to be complete.
 */
export const PIDUX_NEW_SESSION_COMMAND = 'pidux.session.new';

const piduxIcon = registerIcon('pidux-view-icon', Codicon.rocket, localize('piduxViewIcon', 'View icon of the pidux panels.'));

const viewContainers = Registry.as<IViewContainersRegistry>(ViewExtensions.ViewContainersRegistry);
const viewsRegistry = Registry.as<IViewsRegistry>(ViewExtensions.ViewsRegistry);

const PIDUX_CONTAINER = viewContainers.registerViewContainer({
	id: PIDUX_CONTAINER_ID,
	title: localize2('piduxContainer', 'pidux'),
	icon: piduxIcon,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [PIDUX_CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
	storageId: PIDUX_CONTAINER_ID,
	hideIfEmpty: false,
	order: 4,
}, ViewContainerLocation.Sidebar);

// The transcript is the one pidux surface that belongs at the bottom rather than
// in the sidebar: it is what the agent produced while you were in the editor, and
// it reads best next to the file it was talking about, not next to the fleet.
const PIDUX_PANEL_CONTAINER = viewContainers.registerViewContainer({
	id: PIDUX_TRANSCRIPT_CONTAINER_ID,
	title: localize2('piduxPanelContainer', 'pidux agent'),
	icon: piduxIcon,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [PIDUX_TRANSCRIPT_CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
	storageId: PIDUX_TRANSCRIPT_CONTAINER_ID,
	hideIfEmpty: false,
	order: 5,
}, ViewContainerLocation.Panel);

// ─── shared pane plumbing ────────────────────────────────────────────────────

/**
 * The three panes differ only in what they build inside `.pidux-list`. The
 * subscription, the empty state and the repaint are identical, and having them
 * in one place is what stops "two panes work, the third is blank forever".
 */
abstract class PiduxPane extends ViewPane {
	protected list: HTMLElement | undefined;
	private empty: HTMLElement | undefined;

	constructor(
		options: IViewPaneOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@IPiduxService protected readonly pidux: IPiduxService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
	}

	/** Draw this pane's rows into `container` from the reduced state. */
	protected abstract renderRows(container: HTMLElement, state: MissionState): void;

	/** How many things this pane would draw; decides empty vs not. */
	protected abstract countOf(state: MissionState): number;

	/** What to say when the connection is up and this pane has nothing to draw. */
	protected abstract idleMessage(names: string): string;

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		container.classList.add('pidux-view');
		this.list = append(container, $('div.pidux-list'));
		this.empty = append(container, $('div.pidux-empty'));
		this.empty.style.display = 'none';

		const store = this._register(new DisposableStore());
		store.add(this.pidux.onDidChange(() => this.repaint()));
		// "3m ago" is only honest if something repaints it. Hub frames are not
		// periodic, so a session that went quiet would otherwise sit reading "just
		// now" for the rest of the afternoon.
		const tick = mainWindow.setInterval(() => this.repaint(), 30_000);
		store.add({ dispose: () => { mainWindow.clearInterval(tick); } });
		this.repaint();
	}

	/** Repaint from the current state. Called on hub frames and on local edits. */
	protected repaint(): void {
		const list = this.list;
		const empty = this.empty;
		if (!list || !empty) {
			return; // the pane is hidden: renderBody() repaints when it is shown
		}
		list.textContent = '';
		const store = this.pidux.getState();
		const count = store ? this.countOf(store.getState()) : 0;
		list.setAttribute('data-count', String(count));
		if (store) {
			this.renderRows(list, store.getState());
		}
		// An empty panel must never be a mystery. "No servers configured", "still
		// connecting" and "the daemon refused" all look the same otherwise, and the
		// first is a settings.json edit the user can make themselves.
		const servers = this.pidux.getServers();
		const problems = this.pidux.getProblems();
		if (count) {
			empty.textContent = '';
			empty.style.display = 'none';
			empty.removeAttribute('data-cause');
		} else {
			// The cause is decided from the link state as well as the settings, and
			// stamped on the element: a test can then tell a quiet server from a
			// pending one without matching prose, which is how "Connecting to demo…
			// forever, on a connected socket" got through a suite that only checked
			// that *something* was visible.
			const links: Record<string, ServerLink> = {};
			if (store) {
				for (const [id, srv] of Object.entries(store.getState().servers)) {
					links[id] = srv.link;
				}
			}
			const cause = emptyCauseFor({ serverIds: servers.map(s => s.id), problems, links, count });
			empty.style.display = 'block';
			empty.setAttribute('data-cause', cause);
			empty.textContent = emptyTextFor(cause, servers.map(s => s.name || s.id).join(', '), problems, this.idleMessage);
		}
	}
}

/**
 * The words for an empty pane, chosen by `emptyCauseFor`. Only the cause that
 * means "live socket, nothing to show" gets a pane's own idle text; everything
 * else names what is wrong, because an empty panel that cannot say why is the
 * failure mode this whole file is written around.
 */
function emptyTextFor(cause: EmptyCause, names: string, problems: readonly string[], idle: (names: string) => string): string {
	switch (cause) {
		case 'noServers':
			return localize('piduxEmptyNoServers', 'No pidux servers configured. Set "pidux.servers" in your settings.');
		case 'problems':
			return problems.slice(0, 2).join(' · ');
		case 'connectedIdle':
			return idle(names);
		case 'down':
			return localize('piduxEmptyDown', 'Not connected to {0} — is the daemon running?', names);
		case 'reconnecting':
			return localize('piduxEmptyReconnecting', 'Trying to reach {0}…', names);
		default:
			return localize('piduxEmptyConnecting', 'Connecting to {0}…', names);
	}
}

/** Every entry in a pidux list is a `.pidux-row` carrying what it stands for. */
function rowElement(kind: string, attrs: Record<string, string>): HTMLElement {
	const el = $('div.pidux-row');
	el.classList.add(`pidux-row-${kind}`);
	el.setAttribute('data-kind', kind);
	for (const [key, value] of Object.entries(attrs)) {
		el.setAttribute(`data-${key}`, value);
	}
	return el;
}

function text(parent: HTMLElement, cls: string, value: string): HTMLElement {
	const el = append(parent, $(`div.${cls}`));
	el.textContent = value;
	return el;
}

function button(parent: HTMLElement, cls: string, label: string, onClick: () => void): HTMLElement {
	const el = append(parent, $('button.' + cls)) as HTMLButtonElement;
	el.type = 'button';
	el.textContent = label;
	el.addEventListener('click', e => {
		e.preventDefault();
		e.stopPropagation();
		onClick();
	});
	return el;
}

/**
 * The panes' buttons go through the same commands the menus do — one code path
 * per action, so a button and a menu item cannot disagree about what "Accept"
 * means, and the e2e spec can drive either.
 */
interface RowActions {
	execute(command: string, args: unknown): void;
}

// ─── Mission Control ─────────────────────────────────────────────────────────

export class MissionControlPane extends PiduxPane {
	static readonly ID = MISSION_CONTROL_ID;
	static readonly TITLE = localize2('piduxMissionControl', 'Sessions');

	/**
	 * The session the Chat view talks to. Clicking a row chooses it, and the
	 * participant asks the service — never the view — which one that is.
	 */
	private get selected(): { readonly serverId: string; readonly sessionId: string } | undefined {
		return this.pidux.getSelectedSession();
	}

	/**
	 * A list, and nothing else. The conversation lives in the Chat view: this pane
	 * used to paint the transcript under the list, and with @pidux registered that
	 * was a second, lazier copy of the same thing in the window that is not for
	 * talking. Sessions are managed here; they are talked to there.
	 */
	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		this.repaint();
	}
	constructor(
		options: IViewPaneOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@IPiduxService pidux: IPiduxService,
		@ICommandService private readonly commandService: ICommandService,

	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService, pidux);
	}

	protected override countOf(state: MissionState): number {
		let n = 0;
		for (const serverId of orderServers(state)) {
			n += orderSessions(state, serverId).length;
		}
		return n;
	}

	protected override idleMessage(names: string): string {
		return localize('piduxIdleSessions', 'Connected to {0} — no sessions yet. Use the + in this panel\u2019s title, or the \u201cpidux: New session\u201d command.', names);
	}

	/**
	 * One tab per `<server, folder>` this window has sessions in.
	 *
	 * With a single workspace the strip is decoration, so it is not drawn — but once
	 * one is focused it stays visible even for a single tab, because the strip is also
	 * the only way back to "show everything".
	 */
	private renderWorkspaceTabs(container: HTMLElement, state: MissionState, aim: { readonly serverId: string; readonly cwd: string } | undefined): void {
		const tabs = workspaceTabs(state, aim ? workspaceTabKey(aim.serverId, aim.cwd) : undefined, Date.now());
		if (tabs.length < 2 && !aim) {
			return;
		}
		const strip = append(container, $('div.pidux-ws-tabs'));
		strip.setAttribute('role', 'tablist');
		for (const tab of tabs) {
			const el = append(strip, $('div.pidux-ws-tab'));
			el.setAttribute('role', 'tab');
			el.setAttribute('aria-selected', String(tab.active));
			if (tab.active) {
				el.classList.add('pidux-ws-active');
			}
			if (tab.running) {
				el.classList.add('pidux-ws-running');
			}
			el.title = `${tab.cwd} · ${tab.serverName} · ${tab.status}` +
				(tab.pendingChanges ? ` · ${tab.pendingChanges} to review` : '') +
				(tab.needsYou ? ' · waiting for you' : '');
			// The dot is the part readable without reading any text, so it carries the
			// link state — and an error beats a link that merely claims to be open.
			const dot = append(el, $('span.pidux-ws-dot'));
			dot.classList.add(`pidux-ws-${tab.status}`);
			if (tab.needsYou) {
				dot.classList.add('pidux-ws-attention');
			}
			text(el, 'pidux-ws-label', tab.label);
			if (tab.pendingChanges) {
				text(el, 'pidux-ws-badge', String(tab.pendingChanges));
			}
			el.tabIndex = 0;
			const pick = () => this.pidux.setActiveWorkspace(tab.active ? '' : tab.serverId, tab.active ? undefined : tab.cwd);
			el.addEventListener('click', pick);
			el.addEventListener('keydown', e => {
				if (e.key === 'Enter' || e.key === ' ') {
					e.preventDefault();
					pick();
				}
			});
		}
	}

	protected renderRows(container: HTMLElement, state: MissionState): void {
		const actions: RowActions = { execute: (command, args) => void this.commandService.executeCommand(command, args) };
		const aim = this.pidux.getActiveWorkspace();
		this.renderWorkspaceTabs(container, state, aim);
		for (const row of renderMissionStrip(state, Date.now())) {
			const [serverId, ...rest] = row.id.split('/');
			const sessionId = rest.join('/');
			if (row.kind === 'session' && aim) {
				// Focused on one workspace: the others' sessions are hidden, not dimmed.
				// A dimmed row is still a row you read past, and the strip's whole claim is
				// "I am working in this folder".
				const session = getSession(state, serverId, sessionId);
				if (!session || session.serverId !== aim.serverId || session.cwd !== aim.cwd) {
					continue;
				}
			}
			const el = rowElement(row.kind, { id: row.id, tone: row.tone });
			if (row.kind === 'session') {
				el.setAttribute('data-server-id', serverId);
				el.setAttribute('data-session-id', sessionId);
				// The absolute path is recovered on hover, which is where it belongs:
				// on the face of the row it was the loudest thing and the least useful.
				el.title = row.title ?? '';
				// Choosing the session is what aims the Chat view at it, so being the
				// obvious thing to click is one of the row's jobs.
				el.classList.add('pidux-row-clickable');
				el.tabIndex = 0;
				const choose = () => {
					// The selection is what the Chat view sends through: the participant asks
					// IPiduxService for the aimed session, so this click is the whole wiring.
					this.pidux.setSelectedSession(serverId, sessionId);
// pidux: picking a session aims the Chat view at it. The aim travels through
// IPiduxService — the participant asks it which session is selected — so the
// pane is opened and nothing is typed for the user. No mention is prefilled:
// an unmentioned prompt now reaches pidux.agent because ChatAgentService
// defaults to it (see chatAgents.ts), which is what the "@pidux " text was
// quietly compensating for.
// The Chat pane restores the last conversation it showed, and if that
					// conversation was a harness session its model id is harness-qualified
					// ("agent-host-copilotcli:…"), which our provider cannot resolve — every
					// turn then died as "Language model unavailable" with the daemon never
					// called, however the pane was configured. Talking to a pidux session
					// means a conversation this product owns, so start one: newLocalChat.
void this.commandService.executeCommand('workbench.action.chat.newLocalChat')
						.then(() => this.commandService.executeCommand('workbench.action.chat.open'))
						// Focus belongs where the human is about to type. Nothing is
						// submitted on their behalf: a click aims the session, and the
						// first thing they type is the first row of the conversation.
						.then(() => this.commandService.executeCommand('workbench.action.chat.focusInput'),
							error => onUnexpectedError(error));
					this.repaint();
				};
				el.addEventListener('click', choose);
				el.addEventListener('keydown', e => {
					if (e.key === 'Enter' || e.key === ' ') {
						e.preventDefault();
						choose();
					}
				});
				if (this.selected?.serverId === serverId && this.selected.sessionId === sessionId) {
					el.setAttribute('data-selected', 'true');
				}
			}
			if (row.kind === 'queueEntry' && row.queue) {
				// The queue is the fast path across servers: this row names a change on
				// some session that may not be the selected one, so the click has to aim
				// the session *and* open the diff. Anything less hands the user the hunt.
				el.classList.add('pidux-row-clickable');
				el.tabIndex = 0;
				const open = () => {
					const entry = row.queue!;
					this.pidux.setSelectedSession(entry.who.serverId, entry.who.sessionId);
					void this.commandService.executeCommand(PIDUX_OPEN_REVIEW_COMMAND, {
						serverId: entry.who.serverId, cwd: entry.cwd, change: entry.change,
					});
				};
				el.addEventListener('click', open);
				el.addEventListener('keydown', e => {
					if (e.key === 'Enter' || e.key === ' ') {
						e.preventDefault();
						open();
					}
				});
			}
			const head = append(el, $('div.pidux-row-head'));
			if (row.status) {
				const status = append(head, $('span.pidux-status'));
				status.textContent = row.status;
			}
			const label = append(head, $('span.pidux-label'));
			label.textContent = row.label;
			if (row.badge) {
				// "3" / "3 hunks": the number that answers "do I need to look at this now".
				const badge = append(head, $('span.pidux-badge'));
				badge.textContent = row.badge;
			}
			if (row.description) {
				text(el, 'pidux-desc', row.description);
			}
			if (row.meta) {
				text(el, 'pidux-meta', row.meta);
			}
			if (row.kind === 'dialog') {
				// The answer goes to the daemon, which writes it into the blocked
				// child's stdin and broadcasts ui_resolved so every window clears the
				// row — including this one, whether or not another window got there
				// first. A refused answer is said out loud: an agent left waiting
				// with no visible question is the exact failure this row exists to
				// prevent, so the row that failed to answer must not vanish silently.
				const hash = row.id.indexOf('#');
				const sessionIdPart = row.id.slice(serverId.length + 1, hash < 0 ? undefined : hash);
				const dialogId = row.dialogId ?? '';
				el.setAttribute('data-dialog-id', dialogId);
				const send = (action: UiAction) => {
					void this.pidux.perform(serverId, buildDialogResponseRequest(sessionIdPart, dialogId, action)).then(reply => {
						if (reply.status < 200 || reply.status >= 300) {
							onUnexpectedError(new Error(`pidux: the answer to “${row.label}” was refused (${reply.status}) — the agent is still waiting`));
						}
					}, err => onUnexpectedError(err));
				};
				const acts = append(el, $('div.pidux-actions'));
				let field: HTMLInputElement | undefined;
				if (row.wantsText) {
					field = $('input.pidux-ui-input') as HTMLInputElement;
					field.type = 'text';
					field.placeholder = row.context['pidux.dialog.method'] === 'editor' ? 'the file contents to hand back…' : 'type an answer…';
					field.setAttribute('aria-label', 'Your answer');
					append(acts, field);
				}
				for (const b of row.buttons ?? []) {
					button(acts, 'pidux-btn-ui', b.label, () => send(b.action));
				}
				if (field) {
					const submit = button(acts, 'pidux-btn-ui', 'Send', () => send({ kind: 'value', value: field.value }));
					submit.setAttribute('data-role', 'submit');
					field.addEventListener('keydown', e => {
						if (e.key === 'Enter') {
							e.preventDefault();
							e.stopPropagation();
							send({ kind: 'value', value: field.value });
						}
					});
				}
			}
			if (row.kind === 'component') {
				// A component tree, flattened: the pane is a list, and a second layout
				// engine inside it would be a second toolkit to keep in step with the
				// app. Indentation is enough for a person to read what the agent wanted
				// to show — which beats the alternative of not being able to read it.
				for (const line of row.lines ?? []) {
					const line_ = append(el, $('div.pidux-line'));
					line_.classList.add(`pidux-line-${line.kind}`);
					line_.style.paddingLeft = `${line.depth * 12}px`;
					if (line.tone) {
						line_.classList.add(`pidux-tone-${line.tone}`);
					}
					line_.textContent = line.kind === 'item' ? `${line.done ? '[x]' : '[ ]'} ${line.text}`
						: line.kind === 'progress' ? `${line.text} ${line.value ?? 0}/${line.max ?? '?'}`
							: line.text;
					if (line.kind === 'button' && line.action) {
						line_.classList.add('pidux-line-clickable');
						const action = line.action;
						line_.addEventListener('click', () => {
							// A button on an agent's own card is a component_action, not a
							// dialog answer. These were conflated — a card's button POSTed to
							// …/ui with the component id — so the daemon found no pending
							// dialog, the button visibly pressed, and the agent heard nothing.
							// `sessionId` comes from the row rather than being sliced out of
							// `id`, which a title containing '#' used to break.
							const request = (row.componentId && row.sessionId)
								? buildComponentActionRequest(
									row.sessionId,
									row.componentId,
									line.actionName ?? (action.kind === 'cancel' ? 'cancel' : 'select'),
									action.kind === 'value' ? action.value : undefined)
								: buildDialogResponseRequest(
									row.sessionId ?? row.id.slice(serverId.length + 1, row.id.indexOf('#') < 0 ? undefined : row.id.indexOf('#')),
									row.dialogId ?? row.id,
									action);
							void this.pidux.perform(serverId, request)
								.then(undefined, err => onUnexpectedError(err));
						});
					}
				}
			}
			if (row.kind === 'session') {
				const acts = append(el, $('div.pidux-actions'));
				if (row.context['pidux.session.canSteer']) {
					button(acts, 'pidux-btn-abort', localize('piduxAbort', 'Abort'), () => actions.execute(PIDUX_ABORT_COMMAND, { serverId, sessionId }));
				}
				const session = getSession(state, serverId, sessionId);
				if (session) {
					button(acts, 'pidux-btn-mode', session.executionMode === 'involved' ? 'involved' : 'auto',
						() => actions.execute(PIDUX_SET_MODE_COMMAND, { serverId, sessionId, executionMode: session.executionMode, involvedStrategy: session.involvedStrategy }));
				}
			}
			container.appendChild(el);
		}
	}
}

// ─── Diff review ─────────────────────────────────────────────────────────────

export class DiffReviewPane extends PiduxPane {
	static readonly ID = DIFF_REVIEW_ID;
	static readonly TITLE = localize2('piduxDiffReview', 'Changes to review');

	/** Per-change hunk selection, remembered while the pane is open. */
	private readonly selected = new Map<string, number[]>();

	constructor(
		options: IViewPaneOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@IPiduxService pidux: IPiduxService,
		@ICommandService private readonly commandService: ICommandService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService, pidux);
	}

	protected override countOf(state: MissionState): number {
		let n = 0;
		for (const serverId of orderServers(state)) {
			for (const session of orderSessions(state, serverId)) {
				n += pendingChanges(state, serverId, session.id).filter(c => c.status === 'pending').length;
			}
		}
		return n;
	}

	protected override idleMessage(names: string): string {
		return localize('piduxIdleChanges', 'Connected to {0} — nothing is waiting to be reviewed.', names);
	}

	protected renderRows(container: HTMLElement, state: MissionState): void {
		for (const serverId of orderServers(state)) {
			for (const session of orderSessions(state, serverId)) {
				for (const change of pendingChanges(state, serverId, session.id)) {
					if (change.status !== 'pending') {
						continue;
					}
					container.appendChild(this.renderChange(serverId, session.id, session.cwd, change));
				}
			}
		}
	}

	private renderChange(serverId: string, sessionId: string, cwd: string, change: ProposedChange): HTMLElement {
		// buildReviewModel, not buildReview: the latter also runs the apply
		// preview, which needs the base buffer, and reading it here would put a
		// remote file read on every repaint. The daemon refuses a stale apply
		// regardless (protocol-v2 §4's compare-and-swap), so the preview is a
		// convenience here, not the safety net.
		const chosen = this.selected.get(change.id);
		const model = buildReviewModel(change, chosen);
		const card = rowElement('change', { changeId: change.id, path: change.path, op: change.op, sessionId, serverId });
		const added = model.hunks.reduce((n, h) => n + h.added, 0);
		const removed = model.hunks.reduce((n, h) => n + h.removed, 0);
		text(card, 'pidux-path', change.path);
		text(card, 'pidux-summary', `${change.op} · ${model.hunks.length} hunk${model.hunks.length === 1 ? '' : 's'} · +${added}/−${removed}`);
		for (const hunk of model.hunks) {
			const line = append(card, $('div.pidux-hunk'));
			line.setAttribute('data-hunk-id', String(hunk.id));
			line.setAttribute('data-accepted', String(hunk.selected));
			const head = append(line, $('div.pidux-hunk-head'));
			head.textContent = `${hunk.selected ? '✓' : '○'} ${hunk.label}`;
			// Name and counts, not the diff. The rail is a queue: what you need from it is
			// which file, how big, and whether you have decided yet. Reproducing the hunk
			// here stacked three screens of green per row, and a pane you scroll past is a
			// pane you stop reading. Reading is the editor's job — View opens it, and the
			// gutter there is where a hunk gets accepted.
			line.addEventListener('click', () => {
				// Clicking a hunk makes it the selection if it was the only one, or
				// toggles it into the set otherwise: accepting one hunk out of five is
				// the common case and needs no second control.
				const current = model.hunks.filter(h => h.selected).map(h => h.id);
				const next = current.length === 1 && current[0] === hunk.id
					? model.hunks.map(h => h.id)
					: current.includes(hunk.id) ? current.filter(id => id !== hunk.id) : [...current, hunk.id];
				this.selected.set(change.id, next);
				this.repaint();
			});
		}
		const actions = append(card, $('div.pidux-actions'));
		const selectedIds = model.hunks.filter(h => h.selected).map(h => h.id);
		// Reading a change belongs in the editor: Monaco brings side-by-side,
		// inline view, word wrap and scrolling, with the file the daemon serves on
		// the left and the buffer it would write on the right. The sidebar row is
		// the queue; this is the review.
		button(actions, 'pidux-view-diff', localize('piduxViewDiff', 'View'), () =>
			void this.commandService.executeCommand(PIDUX_OPEN_REVIEW_COMMAND, { serverId, cwd, change }));
		button(actions, 'pidux-apply', localize('piduxApply', 'Accept'), () =>
			void this.commandService.executeCommand(PIDUX_APPLY_COMMAND, { serverId, sessionId, changeId: change.id, hunkIds: selectedIds }));
		button(actions, 'pidux-reject', localize('piduxReject', 'Reject'), () =>
			void this.commandService.executeCommand(PIDUX_REJECT_COMMAND, { serverId, sessionId, changeId: change.id }));
		// "Request changes" is the third answer and the only one that keeps the
		// agent in the loop: the daemon marks the row steered and puts the note on
		// the session's prompt queue, so the agent can come back with a better
		// proposal instead of the user fixing it themselves. No hunk selected means
		// the whole change — and the builder refuses an empty selection rather than
		// silently steering nothing, so spell out "all" here.
		button(actions, 'pidux-steer', localize('piduxSteer', 'Request changes'), () =>
			void this.commandService.executeCommand(PIDUX_STEER_COMMAND, {
				serverId,
				sessionId,
				changeId: change.id,
				hunkIds: selectedIds.length ? selectedIds : model.hunks.map(h => h.id),
			}));
		// Asking is not requesting: a question leaves the proposal pending and the
		// agent answers in the chat, which is where the back-and-forth belongs.
		button(actions, 'pidux-ask', localize('piduxAsk', 'Ask about it'), () =>
			void this.commandService.executeCommand(PIDUX_ASK_COMMAND, {
				serverId,
				sessionId,
				path: change.path,
				op: change.op,
				hunkCount: model.hunks.length,
			}));
		return card;
	}
}

// ─── Presence ────────────────────────────────────────────────────────────────

export class PresencePane extends PiduxPane {
	static readonly ID = PRESENCE_ID;
	static readonly TITLE = localize2('piduxPresence', 'Who is here');

	constructor(
		options: IViewPaneOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@IPiduxService pidux: IPiduxService,
		@ICommandService private readonly commandService: ICommandService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService, pidux);
	}

	protected override countOf(state: MissionState): number {
		let n = 0;
		for (const serverId of orderServers(state)) {
			for (const session of orderSessions(state, serverId)) {
				n += groupByFile(session.presence).length;
			}
		}
		return n;
	}

	protected override idleMessage(names: string): string {
		return localize('piduxIdlePresence', 'Connected to {0} — no one is in a file right now.', names);
	}

	protected renderRows(container: HTMLElement, state: MissionState): void {
		for (const serverId of orderServers(state)) {
			for (const session of orderSessions(state, serverId)) {
				for (const group of groupByFile(session.presence)) {
					const el = rowElement('presence', { file: group.file, sessionId: session.id, serverId });
					text(el, 'pidux-file', group.file);
					for (const entry of group.actors) {
						const chip = text(el, 'pidux-actor', entry.actor.name);
						chip.setAttribute('data-actor-id', entry.actor.id);
						// The chip is the follow button: clicking it sends the same command the
						// camera listens on, so the pane stays a pure read-model and every
						// follow state lives in `follow.ts` behind the controller.
						chip.tabIndex = 0;
						chip.addEventListener('click', e => {
							e.stopPropagation();
							void this.commandService.executeCommand(PIDUX_FOLLOW_COMMAND, { actorId: entry.actor.id });
						});
						const color = session.presence.colorOf[entry.actor.id];
						if (color) {
							chip.style.color = color;
						}
					}
					container.appendChild(el);
				}
			}
		}
	}
}

// ─── Agent transcript ───────────────────────────────────────────────────────

/** Who a transcript row came from, in one word. `prompt` rather than `you`
 * because another client can have typed it. */
const TRANSCRIPT_WHO: Record<string, string> = {
	user: 'prompt',
	agent: 'agent',
	tool: 'tool',
	system: 'system',
};

export class TranscriptPane extends PiduxPane {
	static readonly ID = TRANSCRIPT_ID;
	static readonly TITLE = localize2('piduxTranscript', 'Agent transcript');

	/** The last session whose transcript was pulled, so a repaint does not re-fetch. */
	private loadedKey: string | undefined;

	constructor(
		options: IViewPaneOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@IPiduxService pidux: IPiduxService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService, pidux);
	}

	private aimed(state: MissionState): { readonly serverId: string; readonly sessionId: string } | undefined {
		const aim = this.pidux.getSelectedSession();
		return aim && getSession(state, aim.serverId, aim.sessionId) ? aim : undefined;
	}

	protected override countOf(state: MissionState): number {
		const aim = this.aimed(state);
		if (!aim) {
			return 0;
		}
		// One is added whenever a session is aimed: the pane always has something
		// true to say about the session on screen, even when that something is "the
		// daemon never found the file". The generic idle text is only for no aim.
		return getSession(state, aim.serverId, aim.sessionId)!.transcript.length + 1;
	}

	protected override idleMessage(_names: string): string {
		return transcriptEmptyCause(undefined);
	}

	protected override renderRows(container: HTMLElement, state: MissionState): void {
		const aim = this.aimed(state);
		if (!aim) {
			return; // the idle line above is the honest answer
		}
		const session = getSession(state, aim.serverId, aim.sessionId)!;
		void this.ensureLoaded(aim.serverId, aim.sessionId);
		const lines = transcriptLines(session.transcript, { stale: session.stale });
		if (!lines.length) {
			const el = rowElement('transcript-cause', { sessionId: session.id, serverId: aim.serverId });
			text(el, 'pidux-cause', transcriptEmptyCause({
				sessionFile: session.sessionFile,
				messageCount: session.messageCount,
				rows: session.transcript.length,
			}));
			container.appendChild(el);
			return;
		}
		for (const line of lines) {
			const el = rowElement(`transcript-${line.kind}`, { sessionId: session.id, serverId: aim.serverId });
			text(el, 'pidux-who', TRANSCRIPT_WHO[line.kind] ?? line.kind);
			// pre-wrap rather than one line each: a stack trace or a diff pasted into a
			// turn is unreadable flattened, and this pane is the record of what the
			// agent said, not a preview of it.
			text(el, 'pidux-body', line.text).style.whiteSpace = 'pre-wrap';
			container.appendChild(el);
		}
	}

	private async ensureLoaded(serverId: string, sessionId: string): Promise<void> {
		const key = `${serverId}/${sessionId}`;
		if (this.loadedKey === key) {
			return;
		}
		this.loadedKey = key;
		await this.pidux.hydrateTranscript(serverId, sessionId);
	}
}

// ─── descriptors ─────────────────────────────────────────────────────────────

viewsRegistry.registerViews([
	{
		id: MISSION_CONTROL_ID,
		name: MissionControlPane.TITLE,
		containerIcon: piduxIcon,
		ctorDescriptor: new SyncDescriptor(MissionControlPane),
		canToggleVisibility: true,
		canMoveView: true,
		order: 1,
	},
	{
		id: DIFF_REVIEW_ID,
		name: DiffReviewPane.TITLE,
		containerIcon: piduxIcon,
		ctorDescriptor: new SyncDescriptor(DiffReviewPane),
		canToggleVisibility: true,
		canMoveView: true,
		order: 2,
	},
	{
		id: PRESENCE_ID,
		name: PresencePane.TITLE,
		containerIcon: piduxIcon,
		ctorDescriptor: new SyncDescriptor(PresencePane),
		canToggleVisibility: true,
		canMoveView: true,
		order: 3,
	},
], PIDUX_CONTAINER);

viewsRegistry.registerViews([
	{
		id: TRANSCRIPT_ID,
		name: TranscriptPane.TITLE,
		containerIcon: piduxIcon,
		ctorDescriptor: new SyncDescriptor(TranscriptPane),
		canToggleVisibility: true,
		canMoveView: true,
		order: 1,
	},
], PIDUX_PANEL_CONTAINER);

// ─── commands ────────────────────────────────────────────────────────────────

/**
 * A refused action has to be visible where the user was working. The status is
 * all the commands get back from perform(), so say that, and say which server —
 * a bare "request failed" is what makes people restart the window instead of
 * reading the panel.
 */
/**
 * A failure reporter bound synchronously.
 *
 * A ServicesAccessor is only valid until run() first yields, and every one of
 * these actions reports *after* an await — reaching for a service there is the
 * "Illegal access: accessor has been disposed" crash sitting in the error path,
 * which is precisely the path nobody exercises by hand. Pull the service out
 * while the accessor is still alive.
 */
function failureReporter(accessor: ServicesAccessor): (what: string, serverId: string, status: number | undefined, body: unknown) => void {
	const notifications = accessor.get(INotificationService);
	return (what, serverId, status, body) => {
		if (status === undefined || status < 400) {
			return;
		}
		const error = (body as { error?: unknown } | undefined)?.error;
		notifications.notify({
			severity: Severity.Error,
			message: localize('piduxRefused', 'pidux ({0}): {1} was refused with {2}{3}', serverId, what, status, error ? ` — ${String(error)}` : ''),
		});
	};
}

class RefreshCommand extends Action2 {
	constructor() {
		super({
			id: PIDUX_REFRESH_COMMAND,
			title: localize2('piduxRefresh', 'pidux: Refresh sessions'),
			icon: Codicon.refresh,
			f1: true,
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		await accessor.get(IPiduxService).hydrateAll();
	}
}

/**
 * Start a session on the daemon.
 *
 * Before this the client could only ever *list* sessions, which made the panels
 * a read-only viewer for work started somewhere else — and left the empty panel
 * with nothing honest to point at.
 *
 * The cwd comes from the window, not from a text box: the pidux folder this
 * window has open, or the first root the daemon reports for that server. Both
 * are server-side paths the daemon itself handed us, so there is no field to
 * type a hostile path into, and the daemon still checks it against its roots.
 */
class NewSessionCommand extends Action2 {
	constructor() {
		super({
			id: PIDUX_NEW_SESSION_COMMAND,
			title: localize2('piduxNewSession', 'pidux: New session'),
			icon: Codicon.add,
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		// All services are taken up front: a workbench accessor is only valid
		// synchronously during the command's invocation, and touching it after an
		// await throws "Illegal state: service accessor is only valid during the
		// invocation of its target method" — which is exactly what it did.
		const pidux = accessor.get(IPiduxService);
		const workspace = accessor.get(IWorkspaceContextService);
		const quick = accessor.get(IQuickInputService);
		const folders = workspace.getWorkspace().folders.filter(f => f.uri.scheme === 'pidux');
		const servers = await pidux.ensureServers();
		if (!servers.length) {
			throw new Error('no pidux server is configured (set "pidux.servers" in your settings)');
		}
		const server = servers.find(s => folders.some(f => f.uri.authority === s.id)) ?? servers[0];
		const label = server.name || server.id;
		// Which repository? The window's own pidux folder plus whatever the daemon
		// says it may serve — and if there is more than one, the user chooses. There
		// used to be no choice at all, which is how "it started in the wrong repo"
		// became the complaint. A cancelled pick is not a failure, so it returns.
		const rootsReply = await pidux.perform(server.id, { method: 'GET', path: '/api/fs/roots' });
		const rootPaths = ((rootsReply.body as { roots?: Array<{ path?: unknown }> } | undefined)?.roots ?? [])
			.map(r => (typeof r?.path === 'string' ? r.path : undefined))
			.filter((p): p is string => !!p);
		const candidates = [...new Set([
			...folders.filter(f => f.uri.authority === server.id).map(f => f.uri.path),
			...rootPaths,
		])];
		if (!candidates.length) {
			throw new Error(`${label}: nowhere to start — open a pidux folder or add an fs root to the daemon`);
		}
		let cwd = candidates[0];
		if (candidates.length > 1) {
			const picked = await quick.pick(
				candidates.map(p => ({ id: p, label: repoName(p), description: p })),
				{ placeHolder: `${label}: which repository should this session work in?` },
			);
			if (!picked) {
				return;
			}
			cwd = picked.id;
		}
		const res = await pidux.perform(server.id, buildCreateSessionRequest(cwd, cwd.split('/').filter(Boolean).pop()));
		// Not `>= 400`: perform() reports an extension that never answered as status
		// 0, and a creation that never reached the daemon is a failure the user has
		// to hear about, not a panel that quietly stays empty.
		if (res.status < 200 || res.status >= 300) {
			const why = (res.body as { error?: string } | undefined)?.error ?? `status ${res.status}`;
			throw new Error(`${label}: could not start a session (${why})`);
		}
		await pidux.hydrateAll();
	}
}

const PIDUX_ADD_SERVER_COMMAND = 'pidux.server.add';

/**
 * Add a daemon without editing JSON.
 *
 * The first wall in this product was the settings file: a beta tester is given an
 * address and a token, and told to hand-write `[{"id":…,"baseUrl":…,"token":…}]`
 * into `pidux.servers`. A missing comma produces a workbench with no pidux in it
 * and no message about why. Two prompts and a validation that names the problem is
 * the difference between trying the product and giving up on it.
 */
class AddServerCommand extends Action2 {
	constructor() {
		super({
			id: PIDUX_ADD_SERVER_COMMAND,
			title: localize2('piduxAddServer', 'pidux: Add a daemon…'),
			icon: Codicon.plug,
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		// Taken up front: the accessor dies at the first await.
		const pidux = accessor.get(IPiduxService);
		const configuration = accessor.get(IConfigurationService);
		const quick = accessor.get(IQuickInputService);
		const notifications = accessor.get(INotificationService);

		const address = await quick.input({
			placeHolder: 'https://daemon.internal:8891',
			prompt: 'The address of the pidux daemon',
		});
		if (!address) {
			return; // dismissed, not failed
		}
		const bearer = await quick.input({
			placeHolder: 'the daemon token',
			prompt: 'Its token (the PIDUX_TOKEN the daemon runs with)',
			password: true,
		});
		if (!bearer) {
			return;
		}
		const draft = buildServerEntry(pidux.getServers(), address, bearer);
		if (!draft.ok) {
			// The reason is the point: "invalid address" makes a person retype the
			// same thing, while "leave the username out" ends the argument.
			notifications.warn(`pidux: ${draft.why}`);
			return;
		}
		// Written onto the RAW value, not onto what the service parsed — see
		// appendServerEntry: the parsed list has no room for the Cloudflare Access
		// identity, and a helper that eats it is worse than no helper.
		const next = appendServerEntry(configuration.getValue<unknown>('pidux.servers'), draft.server);
		await configuration.updateValue('pidux.servers', next, ConfigurationTarget.APPLICATION);
		await pidux.hydrateAll();

		const link = pidux.getState()?.getState()?.servers?.[draft.server.id]?.link;
		const label = `${draft.server.name || draft.server.id} (${draft.server.baseUrl})`;
		if (link === 'connected') {
			notifications.info(`pidux: ${draft.note} — connected to ${label}.`);
		}
		else {
			// Saying "added" when it did not connect is how a five-minute debug
			// session starts. The address and the token are the only two things that
			// can be wrong here, so say which to look at.
			const problems = pidux.getProblems().filter(p => p.includes(draft.server.id));
			notifications.warn(`pidux: ${draft.note}, but it is not connected yet (${label}). Check the address, and that the token is the daemon's PIDUX_TOKEN.${problems.length ? ` The daemon config says: ${problems[0]}` : ''}`);
		}
	}
}


class FocusPiduxCommand extends Action2 {
	constructor() {
		super({
			id: PIDUX_FOCUS_COMMAND,
			title: localize2('piduxFocusCommand', 'pidux: Show sessions'),
			f1: true,
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		await accessor.get(IViewsService).openViewContainer(PIDUX_CONTAINER_ID, true);
	}
}


class FocusTranscriptCommand extends Action2 {
	constructor() {
		super({
			id: PIDUX_TRANSCRIPT_FOCUS_COMMAND,
			title: localize2('piduxFocusTranscript', 'pidux: Show agent transcript'),
			f1: true,
		});
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		// Open the container *and* the view: the panel area keeps one view visible at
		// a time, so a container left open on another tab would otherwise leave the
		// caller staring at the fleet while asking for the transcript.
		const views = accessor.get(IViewsService);
		await views.openViewContainer(PIDUX_TRANSCRIPT_CONTAINER_ID, true);
		await views.openView(TRANSCRIPT_ID, true);
	}
}

class AbortSessionCommand extends Action2 {
	constructor() {
		super({ id: PIDUX_ABORT_COMMAND, title: localize2('piduxAbortCommand', 'pidux: Abort the running turn') });
	}
	async run(accessor: ServicesAccessor, args?: { serverId?: string; sessionId?: string }): Promise<void> {
		if (!args?.serverId || !args.sessionId) {
			return;
		}
		const pidux = accessor.get(IPiduxService);
		const report = failureReporter(accessor);
		const res = await pidux.perform(args.serverId, {
			method: 'POST',
			path: `/api/sessions/${encodeURIComponent(args.sessionId)}/abort`,
		});
		report('abort', args.serverId, res?.status, res?.body);
	}
}

// The chat participant runs in the extension host, which has no view of what the
// panels have selected. "Which session do my words go to?" is the workbench's
// pidux: upstream registers this command to start GitHub Copilot sign-in, and this
// product unregisters that contribution. Without a replacement, any prompt the
// Chat pane routes down the Copilot path dies with
// "command 'workbench.action.chat.triggerSetup' not found" — an internal detail
// served to a human as if it were an answer. Say what is actually true instead:
// this product has no Copilot account, and the pidux agent answers from the
// daemon session. Returning false keeps upstream's own "sign-in did not happen"
// behaviour, which is the correct outcome here.
CommandsRegistry.registerCommand('workbench.action.chat.triggerSetup', accessor => {
	const notificationService = accessor.get(INotificationService);
	notificationService.notify({
		severity: Severity.Warning,
		source: 'pidux',
		message: localize('pidux.noCopilotSignIn', "pidux has no Copilot sign-in. The pidux agent answers from the daemon session."),
	});
	return false;
});

// answer to give, and null is a better answer than guessing.
CommandsRegistry.registerCommand('pidux.chat.target', (accessor: ServicesAccessor) => {
	const selected = accessor.get(IPiduxService).getSelectedSession();
	return selected ? { serverId: selected.serverId, sessionId: selected.sessionId, name: undefined } : null;
});

class SetModeCommand extends Action2 {
	constructor() {
		super({ id: PIDUX_SET_MODE_COMMAND, title: localize2('piduxSetMode', 'pidux: Switch a session between auto and involved'), icon: Codicon.splitVertical, f1: true });
	}
	async run(accessor: ServicesAccessor, args?: { serverId?: string; sessionId?: string; executionMode?: string; involvedStrategy?: string }): Promise<void> {
		// Every accessor.get before the first await: vscode's accessor is only
		// valid during the synchronous part of run().
		const pidux = accessor.get(IPiduxService);
		const quick = accessor.get(IQuickInputService);
		const notifications = accessor.get(INotificationService);
		const report = failureReporter(accessor);
		// This command used to require both ids and `return` silently without
		// them, so the one person who found it in the palette got nothing — and
		// it was in no menu either, which is how "switch to review mode" ended up
		// unreachable. The panel's selection is the only sensible subject
		// otherwise, and no selection deserves a message rather than a shrug.
		const target = args?.serverId && args?.sessionId
			? { serverId: args.serverId, sessionId: args.sessionId }
			: pidux.getSelectedSession();
		if (!target) {
			notifications.warn(localize('piduxSetModeNoTarget', 'Select a session in the pidux panel first.'));
			return;
		}
		let executionMode = args?.executionMode as ExecutionMode | undefined;
		if (executionMode !== 'auto' && executionMode !== 'involved') {
			const pick = await quick.pick([
				{ id: 'auto', label: localize('piduxModeAuto', 'auto'), description: localize('piduxModeAutoDesc', 'pi edits files itself; nothing waits for you') },
				{ id: 'involved', label: localize('piduxModeInvolved', 'involved'), description: localize('piduxModeInvolvedDesc', 'every edit is proposed, and you approve each one') },
			], { title: localize('piduxModeTitle', 'Execution mode for this session') });
			if (!pick) {
				return;
			}
			executionMode = (pick as unknown as { id: ExecutionMode }).id;
		}
		let strategy = args?.involvedStrategy as InvolvedStrategy | undefined;
		if (executionMode === 'involved' && strategy !== 'virtual' && strategy !== 'worktree') {
			const pick = await quick.pick([
				{ id: 'virtual', label: localize('piduxStrategyVirtual', 'virtual'), description: localize('piduxStrategyVirtualDesc', 'proposals are checked against the files on disk') },
				{ id: 'worktree', label: localize('piduxStrategyWorktree', 'worktree'), description: localize('piduxStrategyWorktreeDesc', 'pi works in a separate git worktree') },
			], { title: localize('piduxStrategyTitle', 'How involved mode works') });
			if (!pick) {
				return;
			}
			strategy = (pick as unknown as { id: InvolvedStrategy }).id;
		}
		// Both axes are always sent: the daemon's SetExecutionMode takes the pair
		// and a partial body would silently pin the strategy (see requests.ts).
		const res = await pidux.perform(target.serverId, buildModeToggleRequest(target.sessionId, executionMode, strategy ?? 'virtual'));
		report(`mode \u2192 ${executionMode}`, target.serverId, res?.status, res?.body);
	}
}

/**
 * The diff editor's hunk buttons hand over diff facts (`{mapping, originalUri,
 * modifiedUri}`); the pane's commands want pidux ones. One translation, used by all
 * three, so a click in the gutter and a click in the pane cannot mean different
 * things. `undefined` when this hunk is not ours to decide (a git diff, a change
 * someone already resolved), and the caller falls back to its own arguments.
 */
/**
 * What the two front doors hand a change command: the pane's own bag, or the
 * gutter's diff facts (which `hunkToolbarSubject` turns into the pane's bag).
 */
type HunkSubject = HunkActionArgs & { comment?: string };

// The five ways a decision cannot be made here, each in the user's terms. The
// messages are here rather than in the pure module because vscode's localisation lint
// needs a literal message, and the pane's own buttons never decline at all — they
// carry the change id with them.
const HUNK_DECLINE_TEXT: Record<HunkDeclineReason, string> = {
	'no-diff-context': localize('piduxHunkNoDiff', "pidux: read the change in the diff editor and use the buttons beside the hunk, or decide it from the pidux changes pane."),
	'not-a-proposal': localize('piduxHunkNotProposal', "pidux: this diff is not one of the agent's proposals, so there is nothing here to decide."),
	'already-decided': localize('piduxHunkAlreadyDecided', "pidux: that proposal has already been decided."),
	'no-pending-change': localize('piduxHunkNoPending', "pidux: the proposal this diff came from is no longer waiting — it was decided, replaced, or its session is gone."),
	'no-matching-hunk': localize('piduxHunkNoHunk', "pidux: this part of the diff does not line up with a hunk of the proposal; decide it from the changes pane instead."),
};

/**
 * True when `args` can be acted on — and if it cannot, says why out loud.
 *
 * The click already happened; a `return` that names nothing leaves the user pressing
 * a button twice, and the packaged build did exactly that on the way to the laptop.
 */
function usableHunkSubject(accessor: ServicesAccessor, args: HunkSubject | HunkDecline | undefined): args is HunkSubject {
	if (args && !isHunkDecline(args) && args.serverId && args.sessionId && args.changeId) {
		return true;
	}
	accessor.get(INotificationService).info(HUNK_DECLINE_TEXT[isHunkDecline(args) ? args.decline : 'no-diff-context']);
	return false;
}

function hunkToolbarSubject(pidux: IPiduxService, rest: readonly unknown[]): HunkSubject | HunkDecline | undefined {
	return hunkArgsFrom(rest, uriPath => {
		const review = openReviewForPath(uriPath);
		if (!review) {
			return undefined;
		}
		const change = reviewChange(pidux.getState(), review.serverId, review.sessionId, review.changeId);
		// The document is a review but the reducer has no pending copy of it — decided
		// elsewhere, replaced, or the session is gone. That is a different sentence from
		// "this is not a proposal", and the user needs the difference.
		return change ? { review, model: buildReviewModel(change) } : { decline: 'no-pending-change' };
	}) as HunkSubject | HunkDecline | undefined;
}

// 'primary', not a numbered group: the hunk toolbar renders only the primary group
// inline and drops what it treats as secondary, so a numbered group here produced a
// gutter item with no buttons in it at all.
const HUNK_MENU_GROUP = 'primary';
// The gutter strip is 34px wide, so these are icon-only buttons with tooltips.
// Gated on the modified side not being writable: that is exactly a proposal
// document's state, and the case where upstream's own "Revert Block" has nothing to
// say. It also shows on other read-only diffs (there are few here); on those the
// commands translate to nothing and decline, because only `openReview.ts`'s registry
// knows which documents are reviews. This fork has no regex context-key operator, so
// matching the `pidux-proposal:` scheme in a `when` clause is not available.
// `notEquals(…, true)` rather than `equals(…, false)`: an unset key matches neither
// `true` nor `false`, and the diff editor does not always publish this one — with the
// `equals` form the gutter item rendered empty, which looks like the feature is
// missing rather than gated.
const HUNK_MENU_WHEN = ContextKeyExpr.notEquals('diffEditorModifiedWritable', true);
/**
 * The three decisions in the diff editor's per-hunk gutter.
 *
 * Contributed with `appendMenuItem` rather than the commands' own `menu` field
 * because a menu entry in this fork carries no title of its own — it borrows the
 * command's — and the palette wants a sentence ("pidux: Accept a proposed change")
 * where a 34px gutter button wants a word ("Accept hunk"). The wording still lives
 * in one place: `HUNK_TOOLBAR_ITEMS`.
 */
const HUNK_TOOLBAR_ICONS = {
	check: Codicon.check,
	close: Codicon.close,
	'comment-discussion': Codicon.commentDiscussion,
};
const HUNK_TOOLBAR_TITLES: Record<string, string> = {
	accept: localize('piduxHunkAccept', 'Accept hunk'),
	reject: localize('piduxHunkReject', 'Reject change'),
	iterate: localize('piduxHunkIterate', 'Request changes'),
};
for (const item of HUNK_TOOLBAR_ITEMS) {
	MenuRegistry.appendMenuItem(MenuId.DiffEditorHunkToolbar, {
		command: {
			id: item.commandId,
			title: HUNK_TOOLBAR_TITLES[item.kind] ?? localize('piduxHunkDecideGeneric', 'Decide this hunk'),
			icon: HUNK_TOOLBAR_ICONS[item.icon as keyof typeof HUNK_TOOLBAR_ICONS] ?? Codicon.circle,
		},
		group: HUNK_MENU_GROUP,
		order: item.order,
		when: HUNK_MENU_WHEN,
	});
}

class ApplyChangeCommand extends Action2 {
	constructor() {
		super({
			id: PIDUX_APPLY_COMMAND,
			title: localize2('piduxApplyChange', 'pidux: Accept a proposed change'),
			icon: Codicon.check,
		});
	}
	async run(accessor: ServicesAccessor, ...rest: unknown[]): Promise<void> {
		const pidux = accessor.get(IPiduxService);
		const report = failureReporter(accessor);
		const args = hunkToolbarSubject(pidux, rest);
		if (!usableHunkSubject(accessor, args)) {
			return;
		}
		const res = await pidux.perform(args.serverId, buildApplyRequest(args.sessionId, args.changeId, args.hunkIds));
		report(`accept ${args.changeId}`, args.serverId, res?.status, res?.body);
	}
}

class RejectChangeCommand extends Action2 {
	constructor() {
		super({
			id: PIDUX_REJECT_COMMAND,
			title: localize2('piduxRejectChange', 'pidux: Reject a proposed change'),
			icon: Codicon.close,
		});
	}
	async run(accessor: ServicesAccessor, ...rest: unknown[]): Promise<void> {
		const pidux = accessor.get(IPiduxService);
		const report = failureReporter(accessor);
		const args = hunkToolbarSubject(pidux, rest);
		if (!usableHunkSubject(accessor, args)) {
			return;
		}
		const res = await pidux.perform(args.serverId, buildRejectRequest(args.sessionId, args.changeId));
		report(`reject ${args.changeId}`, args.serverId, res?.status, res?.body);
	}
}

class SteerChangeCommand extends Action2 {
	constructor() {
		super({
			id: PIDUX_STEER_COMMAND,
			title: localize2('piduxSteerChange', 'pidux: Ask the agent to redo a proposed change'),
			icon: Codicon.commentDiscussion,
		});
	}

	async run(accessor: ServicesAccessor, ...rest: unknown[]): Promise<void> {
		// All accessor.get() calls precede the first await: vscode's accessor is
		// only valid during the synchronous part of run().
		const pidux = accessor.get(IPiduxService);
		const quick = accessor.get(IQuickInputService);
		const report = failureReporter(accessor);
		const args = hunkToolbarSubject(pidux, rest);
		if (!usableHunkSubject(accessor, args)) {
			return;
		}
		const comment = args.comment ?? await quick.input({
			prompt: localize('piduxSteerPrompt', 'What should the agent change about this proposal?'),
			placeHolder: localize('piduxSteerPlaceHolder', 'Use UPPERCASE for the new line…'),
		});
		if (!comment || !comment.trim()) {
			return; // dismissed or blank — an empty note would steer nothing
		}
		const res = await pidux.perform(args.serverId, buildSteerRequest(args.sessionId, args.changeId, args.hunkIds ?? [], comment));
		report(`steer ${args.changeId}`, args.serverId, res?.status, res?.body);
	}
}

registerAction2(NewSessionCommand);
registerAction2(AddServerCommand);
registerAction2(RefreshCommand);
registerAction2(FocusPiduxCommand);
registerAction2(FocusTranscriptCommand);
registerAction2(AbortSessionCommand);
registerAction2(SetModeCommand);
registerAction2(ApplyChangeCommand);
registerAction2(RejectChangeCommand);
registerAction2(SteerChangeCommand);

/**
 * "Ask about it" — a question about a proposal, put on the session's prompt
 * queue with enough context that the agent knows which change is meant. It
 * changes nothing: no status moves, no file is touched, and the answer arrives
 * in the Chat view like any other reply.
 */
/**
 * "View" — hand the proposal to the hub extension, which opens it in the
 * workbench's diff editor. The pane owns what the proposal says; the editor
 * area owns reading it, because 40 lines in a sidebar is not a review.
 */
class ViewProposedChangeCommand extends Action2 {
	constructor() {
		super({ id: PIDUX_OPEN_REVIEW_COMMAND, title: localize2('piduxViewChange', 'pidux: View a proposed change in the diff editor') });
	}

	async run(accessor: ServicesAccessor, args?: { serverId?: string; cwd?: string; change?: ProposedChange }): Promise<boolean> {
		const change = args?.change;
		if (!args?.serverId || !change) {
			return false;
		}
		// All accessor.get() before the first await: vscode's accessor is only
		// valid during the synchronous part of run().
		const fileService = accessor.get(IFileService);
		return openProposedChange({
			readFileText: async (uriText: string) => (await fileService.readFile(URI.parse(uriText))).value.toString(),
			notificationService: accessor.get(INotificationService),
			commandService: accessor.get(ICommandService),
		}, args.serverId, args.cwd ?? '', change);
	}
}

registerAction2(ViewProposedChangeCommand);

class AskChangeCommand extends Action2 {
	constructor() {
		super({ id: PIDUX_ASK_COMMAND, title: localize2('piduxAskChange', 'pidux: Ask the agent about a proposed change') });
	}

	async run(accessor: ServicesAccessor, args?: { serverId?: string; sessionId?: string; path?: string; op?: string; hunkCount?: number; question?: string }): Promise<void> {
		if (!args?.serverId || !args.sessionId || !args.path) {
			return;
		}
		const pidux = accessor.get(IPiduxService);
		const quick = accessor.get(IQuickInputService);
		const report = failureReporter(accessor);
		const question = args.question ?? await quick.input({
			prompt: localize('piduxAskPrompt', 'Ask the agent about this change'),
			placeHolder: localize('piduxAskPlaceHolder', 'Why is the old branch needed here?'),
		});
		if (!question || !question.trim()) {
			return; // dismissed or blank — a context line alone would only confuse the agent
		}
		const hunks = args.hunkCount ?? 0;
		const framed = `About the proposed change to ${args.path} (${args.op ?? 'edit'}, ${hunks} hunk${hunks === 1 ? '' : 's'}):\n\n${question.trim()}`;
		const res = await pidux.perform(args.serverId, buildPromptRequest(args.sessionId, framed));
		report(`ask about ${args.path}`, args.serverId, res?.status, res?.body);
	}
}

registerAction2(AskChangeCommand);

// pidux actions live in the container header, not in each pane's title: a
// `MenuId.ViewTitle` entry gated on `view == <id>` renders permanently hidden for
// these stacked panes (three copies in the DOM, none visible), so it looked
// registered and was never reachable. `viewContainer == pidux.container` is what
// the header actually keys on.
MenuRegistry.appendMenuItem(MenuId.ViewContainerTitle, {
	command: { id: PIDUX_NEW_SESSION_COMMAND, title: localize('piduxNewSessionContainer', 'New session'), icon: Codicon.add },
	when: ContextKeyExpr.equals('viewContainer', PIDUX_CONTAINER_ID),
	group: 'navigation',
	order: 0,
});

MenuRegistry.appendMenuItem(MenuId.ViewContainerTitle, {
	command: { id: PIDUX_REFRESH_COMMAND, title: localize('piduxRefreshContainer', 'Refresh sessions'), icon: Codicon.refresh },
	when: ContextKeyExpr.equals('viewContainer', PIDUX_CONTAINER_ID),
	group: 'navigation',
	order: 1,
});

// The mode switch has to be somewhere a person can see, not only in the palette
// behind two required arguments.
MenuRegistry.appendMenuItem(MenuId.ViewContainerTitle, {
	command: { id: PIDUX_SET_MODE_COMMAND, title: localize('piduxSetModeContainer', 'Switch session mode'), icon: Codicon.splitVertical },
	when: ContextKeyExpr.equals('viewContainer', PIDUX_CONTAINER_ID),
	group: 'navigation',
	order: 2,
});

// ─── startup ─────────────────────────────────────────────────────────────────

/**
 * Opens the sockets and pulls the session list. AfterRestored rather than a
 * blocking phase: the panels are not needed to draw the window, and a daemon
 * that is slow to answer must not delay it.
 */
class PiduxStartup implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.pidux';

	constructor(@IPiduxService piduxService: IPiduxService) {
		void piduxService.start().then(() => piduxService.hydrateAll());
	}
}


/**
 * Tell a person their terminal is local, once per window.
 *
 * There is no transport to the daemon's shell yet, so a terminal opened in a
 * `pidux://` window is a shell on this computer sitting next to files that are not.
 * The failure this prevents is the expensive kind: `git status` reads clean in the
 * window where the agent just said it changed three files, and the person concludes
 * the agent lied. It is not disabled — a local shell is still useful for scp, for
 * `piduxd`, for reading logs — it just does not get to impersonate the remote one.
 */
class HonestTerminalContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.pidux.honestTerminal';

	constructor(
		@ITerminalService terminalService: ITerminalService,
		@IWorkspaceContextService workspace: IWorkspaceContextService,
		@INotificationService notifications: INotificationService,
	) {
		super();
		let warned = false;
		this._register(terminalService.onDidCreateInstance(instance => {
			if (warned) {
				return; // once per window; a per-tab nag teaches people to dismiss it
			}
			// pidux's remote shell is pty-backed, so it has no executable: calling it local would lie
			// about the one terminal in the window that really is the daemon's, and it would use up the
			// notice the local shell still needs.
			if (instance && !isMachineLocalShell(instance.shellLaunchConfig)) {
				return;
			}
			const schemes = workspace.getWorkspace().folders.map(f => f.uri.scheme);
			if (!terminalNeedsLocalWarning(schemes)) {
				return;
			}
			warned = true;
			notifications.notify({
				severity: Severity.Info,
				message: localize('piduxTerminalIsLocal', "This terminal runs on this computer, not on the pidux daemon. Nothing you run here touches the daemon's files."),
			});
		}));
	}
}

registerWorkbenchContribution2(PiduxStartup.ID, PiduxStartup, WorkbenchPhase.AfterRestored);
registerWorkbenchContribution2(HonestTerminalContribution.ID, HonestTerminalContribution, WorkbenchPhase.AfterRestored);

/**
 * Keep the AI chrome out of a fork that deleted the AI.
 *
 * Deleting `extensions/copilot` does not remove the in-tree title-bar agent
 * widget, its Copilot sparkle or the command-centre chat control — those live in
 * `contrib/chat`, which 344 files import and cannot be peeled off. Upstream
 * already gates them on one pair of settings: both consumers render only unless
 * `chat.disableAIFeatures` *and* `workbench.disableAICustomizations` are true.
 *
 * Setting that pair is therefore both smaller and more durable than patching
 * upstream's widget files: an upstream merge cannot resurrect the sparkle, and
 * because these are memory values a user who genuinely wants the chat UI back
 * can still turn it on. The e2e asserts the title bar stays free of it, so if
 * upstream renames the switch the chrome comes back red rather than quietly.
 */
class PiduxAIDefaults implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.pidux.aiDefaults';

	// `chat.disableAIFeatures` is NOT in this list, and that is load-bearing: the
	// setting does not merely hide Copilot's chrome, it takes the Chat view away
	// with it — and the Chat view is the only way to talk to a pidux session, so
	// forcing it on looked like "chat is broken" (auxiliary bar: "Drag a view
	// here to display") while every pidux component was healthy. Upstream AI
	// furniture is removed by unregistering its contributions, which
	// scripts/pidux-no-microsoft-junk.sh guards, not by this switch.
	private static readonly OFF: readonly string[] = ['workbench.disableAICustomizations'];

	// Do NOT reach for `chat.disableAIFeatures` or the `chatSetupHidden` context
	// key to hide upstream AI furniture. The first deletes the Chat view — the
	// only way to talk to a pidux session — and the second hides it too, which is
	// how "chat is broken" was reported twice while every pidux component was
	// healthy. Both pieces of furniture are removed at source instead: the editor
	// watermark's "Open Chat" entry (editorGroupWatermark.ts) and the Chat view's
	// "Generate Agent Instructions" onboarding (chatWidget.ts
	// SHOW_AGENT_INSTRUCTIONS_ONBOARDING), plus the unregistered contributions
	// guarded by scripts/pidux-no-microsoft-junk.sh.

	private static readonly VALUES: ReadonlyArray<[string, string]> = [
		// The chat widget's empty state takes its title from the *selected mode*,
		// and a fresh session opened in Agent — the mode that paints "Build with
		// Agent", "AI responses may be inaccurate" and the Generate Agent
		// Instructions onboarding link. That is agent-mode furniture this gate
		// cannot unregister, and asking is what a pidux session actually does.
		['chat.newSession.defaultMode', 'ask'],
		// A fresh conversation has no model, and without one the workbench refuses
		// to invoke the participant at all — the request reaches pidux.agent and
		// dies as "Language model unavailable", which looks exactly like a broken
		// agent. This product has one model, the daemon session, so it is selected
		// rather than left for the user to discover in the Models picker.
		// The model identifier is vendor/qualified: the pidux LM provider registers
// vendor 'pidux' with model id 'pidux-session', and the workbench matches
// 'pidux/pidux-session'. The bare id looked right and silently produced
// "Language model unavailable" — a refusal indistinguishable from a broken agent.
		['chat.defaultModel', 'pidux-session'], // the model's own id; the qualified "vendor/id" form matches nothing and every turn then dies as "Language model unavailable", which is indistinguishable from a dead agent
	];

	constructor(@IConfigurationService configurationService: IConfigurationService) {
		for (const key of PiduxAIDefaults.OFF) {
			if (configurationService.getValue<boolean>(key) !== true) {
				void configurationService.updateValue(key, true, ConfigurationTarget.MEMORY);
			}
		}
		for (const [key, value] of PiduxAIDefaults.VALUES) {
			if (configurationService.getValue<string>(key) !== value) {
				void configurationService.updateValue(key, value, ConfigurationTarget.MEMORY);
			}
		}
	}
}

registerWorkbenchContribution2(PiduxAIDefaults.ID, PiduxAIDefaults, WorkbenchPhase.BlockRestore);

/**
 * pidux talks to daemon sessions, not to Copilot providers, so the upstream Chat
 * view has nothing to talk to — yet leaving it registered means it fills the
 * auxiliary bar with "Build with Agent", a Models picker and sign-in nags. Its
 * own `when` clause already knows how to disappear: it hides when `chatSetupHidden`
 * is set. The contribution that used to set it is unregistered (this product has no
 * Copilot to install), and an unset context key reads as "not hidden", so the key
 * is set here instead of forking the ~1800 files of chat UI out of the tree.
 */
class HideCopilotChatContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.pidux.hideCopilotChat';

	// No services: everything this class used to do is now done at source, and
	// injecting a service it no longer touches would only make the reader look
	// for the effect.
	constructor() {
		super();
		// Deliberately NOT forcing `chatSetupHidden` any more. It was the answer to
		// "the Copilot pane greets me with sign-in nags", and those nags are gone for
		// a better reason now: their contributions are unregistered at source (see
		// the chat.shared.contribution list, enforced by
		// scripts/pidux-no-microsoft-junk.sh). Forcing the key hid the Chat view too,
		// because that same key is one of the two OR branches the view's `when`
		// clause reads — so a product with a real @pidux participant could not show
		// it. Hiding the wrong thing to fix a symptom is still hiding the wrong thing.
		// The container is deliberately left registered. It used to be deregistered
		// here because a Copilot-free product looks like a broken install to that
		// `when` clause, and the pane drew with nothing behind it. @pidux (the
		// pidux-hub chat participant) is the thing that was missing: registering it
		// sets `panelParticipantRegistered`, the OR branch that makes the clause
		// honest — so the Chat view comes back with something real on the other
		// side, and the sign-in nags stay suppressed by the two lines above.
	}
}
registerWorkbenchContribution2(HideCopilotChatContribution.ID, HideCopilotChatContribution, WorkbenchPhase.BlockStartup);

// ─── styling ────────────────────────────────────────────────────────────────

/**
 * The panes are plain DOM, so they are styled from here rather than a .css file:
 * an inline participant can use the active theme's own colours instead of
 * guessing at them, and it needs no build wiring. Before this the rows had no
 * styling at all — same size, same colour, absolute path the loudest thing on
 * the row — which is the reason "the session information is unreadable".
 */
registerThemingParticipant((theme, collector) => {
	const fg = theme.getColor(editorForeground);
	const muted = theme.getColor(descriptionForeground);
	const hover = theme.getColor(listHoverBackground);
	const border = theme.getColor(contrastBorder);
	const btnBg = theme.getColor(buttonBackground);
	const btnFg = theme.getColor(buttonForeground);
	const focus = theme.getColor(focusBorder);
	// The tab strip's dot is read from across the room, so it borrows the three
	// colours the rest of the workbench already means: inserted green for a live
	// link, the warning amber for a link still coming up, the error red for a
	// daemon that is down or answering badly.
	const ok = theme.getColor(diffInserted);
	const warn = theme.getColor(editorWarningForeground);
	const bad = theme.getColor(editorErrorForeground);
	const rules = [
		`.pidux-hunk-head { font-family: var(--monaco-monospace-font); font-size: 12px; opacity: .85; }`,
								`.pidux-view { font-size: 13px; line-height: 1.35; }`,
		`.pidux-list { display: flex; flex-direction: column; }`,
		`.pidux-row { padding: 7px 10px; border-left: 2px solid transparent; }`,
		hover ? `.pidux-row:hover { background-color: ${hover}; }` : ``,
		border ? `.pidux-row + .pidux-row { border-top: 1px solid ${border}; }` : ``,
		`.pidux-row-head { display: flex; align-items: baseline; gap: 6px; }`,
		fg
			? `.pidux-label { color: ${fg}; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }`
			: `.pidux-label { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }`,
		`.pidux-status { font-size: 10px; text-transform: uppercase; letter-spacing: .05em; flex: none; opacity: .8; }`,
		muted
			? `.pidux-meta, .pidux-desc { color: ${muted}; font-size: 11px; }`
			: `.pidux-meta, .pidux-desc { font-size: 11px; }`,
		`.pidux-desc { margin-top: 2px; }`,
		// A question the agent is blocked on is the loudest thing in the pane, on
		// purpose: it is the only row where doing nothing means work is stopped.
		border ? `.pidux-row-dialog { border-left: 3px solid ${border}; }` : `.pidux-row-dialog { border-left: 3px solid currentColor; }`,
		`.pidux-row-dialog .pidux-label { white-space: normal; }`,
		muted ? `.pidux-line { color: ${muted}; font-size: 11px; white-space: pre-wrap; }` : `.pidux-line { font-size: 11px; white-space: pre-wrap; }`,
		`.pidux-line-heading, .pidux-tone-heading { font-weight: 600; }`,
		`.pidux-line-clickable { cursor: pointer; text-decoration: underline; }`,
		`.pidux-btn-ui { margin-right: 4px; }`,
		focus ? `.pidux-ui-input { border: 1px solid ${focus}; }` : `.pidux-ui-input { border: 1px solid currentColor; }`,
		`.pidux-ui-input { margin-right: 4px; min-width: 120px; }`,
		// The status word is the reason to glance at a row, so it must not read as
		// part of the name.
		`.pidux-row[data-tone="ok"] .pidux-status, .pidux-row[data-tone="warn"] .pidux-status, .pidux-row[data-tone="error"] .pidux-status { opacity: 1; font-weight: 600; }`,
		`.pidux-actions { display: flex; gap: 5px; margin-top: 5px; }`,
		btnBg && btnFg
			? `.pidux-row button { background: ${btnBg}; color: ${btnFg}; border: none; border-radius: 3px; font-size: 11px; padding: 2px 7px; cursor: pointer; }`
			: `.pidux-row button { font-size: 11px; padding: 2px 7px; }`,
		focus ? `.pidux-row button:hover { outline: 1px solid ${focus}; }` : ``,
		muted ? `.pidux-empty { color: ${muted}; padding: 8px 10px; font-size: 12px; }` : `.pidux-empty { padding: 8px 10px; font-size: 12px; }`,
		border ? `.pidux-hunk { border-left: 2px solid ${border}; padding-left: 6px; margin: 4px 0; }` : `.pidux-hunk { margin: 4px 0; }`,
		`.pidux-row-clickable { cursor: pointer; }`,
		// The fleet reads as an indented tree without a tree widget: a subagent
		// belongs under its session, and a queue entry under its header. A second
		// layout engine inside the pane would be a second toolkit.
		`.pidux-row-subagent, .pidux-row-queueEntry { padding-left: 24px; }`,
		// The transcript reads as a record, not a chat: who spoke is a gutter, the
		// text keeps its own line breaks, and the four kinds are distinguishable
		// without reading a word.
		`.pidux-row-transcript-agent, .pidux-row-transcript-user, .pidux-row-transcript-tool, .pidux-row-transcript-system { display: flex; gap: 8px; align-items: baseline; }`,
		`.pidux-row-transcript-tool .pidux-who, .pidux-row-transcript-system .pidux-who, .pidux-row-transcript-tool .pidux-body, .pidux-row-transcript-system .pidux-body { opacity: 0.75; }`,
		`.pidux-row-transcript-user .pidux-who { font-weight: 600; }`,
		`.pidux-view .pidux-who { flex: 0 0 auto; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.7; }`,
		`.pidux-view .pidux-body { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }`,
		`.pidux-row-transcript-cause .pidux-cause { font-style: italic; opacity: 0.8; }`,
		`.pidux-row-queue { font-weight: 600; text-transform: uppercase; font-size: 11px; letter-spacing: .05em; }`,
		muted ? `.pidux-badge { color: ${muted}; font-size: 11px; margin-left: 6px; }` : `.pidux-badge { font-size: 11px; margin-left: 6px; }`,
		// The workspace tab strip: the dot is the only part readable without reading
		// text, so the link state lives there, and the badge is the count that should
		// make a tab look different from across the room.
		`.pidux-ws-tabs { display: flex; flex-wrap: wrap; gap: 6px; padding: 6px 8px 2px 8px; }`,
		`.pidux-ws-tab { display: inline-flex; align-items: center; gap: 5px; padding: 1px 8px; border: 1px solid transparent; border-radius: 10px; font-size: 12px; cursor: pointer; }`,
		hover ? `.pidux-ws-tab:hover { background: ${hover}; }` : ``,
		`.pidux-ws-active { font-weight: 600; }`,
		focus ? `.pidux-ws-active { border-color: ${focus}; }` : ``,
		`.pidux-ws-dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; }`,
		ok ? `.pidux-ws-dot.pidux-ws-connected { background: ${ok}; }` : ``,
		warn ? `.pidux-ws-dot.pidux-ws-connecting { background: ${warn}; }` : ``,
		bad ? `.pidux-ws-dot.pidux-ws-error { background: ${bad}; }` : ``,
		`.pidux-ws-dot.pidux-ws-attention { box-shadow: 0 0 0 2px currentColor; }`,
		`.pidux-ws-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }`,
		muted ? `.pidux-ws-badge { color: ${muted}; font-size: 11px; }` : `.pidux-ws-badge { font-size: 11px; }`,
		focus ? `.pidux-row[data-selected="true"] { border-left-color: ${focus}; }` : ``,
	];
	for (const rule of rules) {
		if (rule) {
			collector.addRule(rule);
		}
	}
});

// ─── the update notice ───────────────────────────────────────────────────────
//
// A beta tester who installed 1.152.0 by hand has no way to learn that a fix
// shipped, and a beta programme whose members quietly diverge produces bug
// reports about builds nobody still has. The check goes through the daemon (see
// GET /api/update/ide) so the app phones no host the user did not configure, and
// the decision — never "available" unless a newer build is *proven* — lives in
// updateNotice.ts where it can be tested against a table.

const UPDATE_DISMISSED_KEY = 'pidux.update.dismissedCommit';

interface UpdateCheckServices {
	readonly pidux: IPiduxService;
	readonly commands: ICommandService;
	readonly notifications: INotificationService;
	readonly opener: IOpenerService;
	readonly storage: IStorageService;
	readonly product: IProductService;
}

async function runUpdateCheck(services: UpdateCheckServices, force: boolean): Promise<void> {
	const servers = await services.pidux.ensureServers();
	const target = servers[0];
	if (!target) {
		if (force) {
			services.notifications.info(localize('piduxUpdateNoServer',
				'pidux: no daemon is configured, so there is nothing to ask about a newer build.'));
		}
		return;
	}
	// A hub extension that never activated answers this with a rejection, not with
	// an empty body: without the catch the window would log an unhandled rejection
	// and the person who asked would be told nothing at all.
	let body: IDEBuildInfo | undefined;
	try {
		body = await services.commands.executeCommand<IDEBuildInfo>('pidux._update.ideCheck', { serverId: target.id });
	} catch (err) {
		body = { checkError: err instanceof Error ? err.message : String(err) };
	}
	const verdict = updateDecision(
		{ version: services.product.version, commit: services.product.commit },
		body,
		{
			dismissedCommit: services.storage.get(UPDATE_DISMISSED_KEY, StorageScope.PROFILE),
			force,
		},
	);
	if (verdict.kind === 'available') {
		// Wording matters here: this app cannot update itself, and a notice that
		// implies otherwise leaves someone hunting for a button that does not
		// exist. What it can do is name the build and open the download.
		services.notifications.prompt(
			Severity.Info,
			localize('piduxUpdateAvailable', "A newer pidux-ide build is published ({0}). This app cannot update itself; the download is on the release page.", verdict.label),
			// Both answers in one array: this version's prompt() takes a list of
			// choices, and the fourth argument is options — passing the dismissal
			// there compiled to nothing at all.
			[
				{
					label: localize('piduxUpdateDownload', 'Download'),
					run: () => { void services.opener.open(URI.parse(verdict.url), { openExternal: true }); },
				},
				{
					label: localize('piduxUpdateDismiss', 'Don’t tell me about this build again'),
					run: () => services.storage.store(UPDATE_DISMISSED_KEY, verdict.commit ?? '', StorageScope.PROFILE, StorageTarget.USER),
				},
			],
		);
		return;
	}
	if (force) {
		// The person who asked is owed the reason, including "the published build
		// carries nothing to compare against" — the reply that turns into a fix to
		// the publish step rather than a shrug.
		services.notifications.info(localize('piduxUpdateChecked', "pidux: no newer build to offer ({0}).", verdict.why));
	}
}

class PiduxStatusCluster extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.pidux.statusCluster';

	private connection: IStatusbarEntryAccessor | undefined;
	private mode: IStatusbarEntryAccessor | undefined;
	private peers: IStatusbarEntryAccessor | undefined;

	constructor(
		@IPiduxService pidux: IPiduxService,
		@IStatusbarService statusbar: IStatusbarService,
	) {
		super();
		// Redrawn on every folded change rather than polled: the bar is the same
		// state the panes read, and an entry that lagged would be a second, slightly
		// different answer to the same question.
		this._register(pidux.onDidChange(() => this.draw(pidux, statusbar)));
		this.draw(pidux, statusbar);
	}

	private draw(pidux: IPiduxService, statusbar: IStatusbarService): void {
		const state = pidux.getState();
		const mission = state?.getState();
		const servers: ClusterServer[] = (state?.getServers() ?? []).map(s => {
			const fold = mission?.servers[s.id];
			return {
				name: s.name ?? s.id,
				// A server with no fold has never been reached. Showing it as anything
				// kinder is the bar lying about a daemon it has not met.
				link: fold?.link ?? 'down',
				latencyMs: fold?.latencyMs ?? null,
				lastError: fold?.lastError ?? null,
			};
		});
		const aim = pidux.getSelectedSession();
				const session = aim && mission ? getSession(mission, aim.serverId, aim.sessionId) : undefined;
		const aimed: ClusterAimed | undefined = session ? {
			sessionName: session.name || session.id,
			executionMode: session.executionMode === 'involved' ? 'involved' : 'auto',
			// `presence` can be missing on a session that arrived from the REST
			// hydrate rather than from a presence frame; Object.values(undefined) would
			// take the whole window down with it, since a contribution that throws
			// during its phase aborts the phase.
			peers: Object.values(session.presence?.actors ?? {}).map(a => ({
				name: a.actor.name,
				file: a.file,
				following: a.following,
			})),
		} : undefined;

		this.connection = syncEntry(statusbar, this.connection, 'pidux.status.connection', 0,
			connectionItem(servers), { command: PIDUX_FOCUS_COMMAND });
		// The same command the rail's button uses, with the mode it should become —
		// a bar that toggled by itself would be a second code path for one decision.
		// `command` carries them as a Command object — this fork's IStatusbarEntry
		// has no commandArgs field — and `arguments` is the array the command's run()
		// is spread with, so the args bag is its first element.
		this.mode = syncEntry(statusbar, this.mode, 'pidux.status.mode', 1,
			modeItem(aimed), aim && session ? {
				command: {
					id: PIDUX_SET_MODE_COMMAND,
					// Required by this fork's Command type; it is what the accessible
					// name and the tooltip's command row show.
					title: 'pidux: Switch this session’s mode',
					arguments: [{
						serverId: aim.serverId,
						sessionId: session.id,
						executionMode: session.executionMode === 'involved' ? 'auto' : 'involved',
					}],
				},
			} : {});
		this.peers = syncEntry(statusbar, this.peers, 'pidux.status.peers', 2, peersItem(aimed), {});
	}
}

/**
 * Add, update or drop one entry. The status bar has no "hide", so an entry whose
 * item does not apply right now is disposed and re-added when it does — which is
 * why "no session aimed" leaves no `auto` behind on the bar.
 */
function syncEntry(
	statusbar: IStatusbarService,
	accessor: IStatusbarEntryAccessor | undefined,
	id: string,
	priority: number,
	item: ClusterItem | undefined,
	extra: Partial<IStatusbarEntry>,
): IStatusbarEntryAccessor | undefined {
	if (!item) {
		accessor?.dispose();
		return undefined;
	}
	const entry: IStatusbarEntry = {
		name: item.name,
		text: item.text,
		ariaLabel: item.ariaLabel,
		// A markdown tooltip: the plain string collapses the per-daemon lines into
		// one run-on sentence, and one line per daemon is the whole point of it.
		tooltip: { value: item.tooltip.replace(/\n/g, '  \n') },
		...extra,
	};
	if (accessor) {
		accessor.update(entry);
		return accessor;
	}
	return statusbar.addEntry(entry, id, StatusbarAlignment.LEFT, priority);
}

registerWorkbenchContribution2(PiduxStatusCluster.ID, PiduxStatusCluster, WorkbenchPhase.AfterRestored);

class IDEUpdateContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.pidux.ideUpdateNotice';

	private asked = false;

	constructor(
		@IPiduxService pidux: IPiduxService,
		@ICommandService commands: ICommandService,
		@INotificationService notifications: INotificationService,
		@IOpenerService opener: IOpenerService,
		@IStorageService storage: IStorageService,
		@IProductService product: IProductService,
	) {
		super();
		const services: UpdateCheckServices = { pidux, commands, notifications, opener, storage, product };
		// Once per window, and not during startup: the user opened this app to work,
		// and a notice about a build they must install by hand can wait. A window
		// still restoring would drop the notification anyway.
		mainWindow.setTimeout(() => {
			if (!this.asked) {
				this.asked = true;
				void runUpdateCheck(services, false);
			}
		}, 15_000);
	}
}

registerWorkbenchContribution2(IDEUpdateContribution.ID, IDEUpdateContribution, WorkbenchPhase.AfterRestored);

class CheckForUpdatesCommand extends Action2 {
	constructor() {
		super({
			id: 'pidux.checkForUpdates',
			title: localize2('piduxCheckForUpdates', 'pidux: Check for a newer build'),
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		// All accessor.get() before the first await: the accessor is only valid
		// during the synchronous part of run().
		const services: UpdateCheckServices = {
			pidux: accessor.get(IPiduxService),
			commands: accessor.get(ICommandService),
			notifications: accessor.get(INotificationService),
			opener: accessor.get(IOpenerService),
			storage: accessor.get(IStorageService),
			product: accessor.get(IProductService),
		};
		await runUpdateCheck(services, true);
	}
}

registerAction2(CheckForUpdatesCommand);

// ─── Per-hunk decisions inside the review ───────────────────────────────────


// ─── the presence overlay ───────────────────────────────────────────────────

/**
 * Other people's viewports, in the editor.
 *
 * Everything the overlay does — folding peers, clamping their rects to this
 * document, deciding what to paint — was written, reviewed and green. What it
 * never had was a caller: `paintPresence()` was imported by nobody, so peers
 * named in the presence pane had no cursor, no selection and no reading rect in
 * the file everyone was looking at, and no test noticed, because every test
 * that existed stopped at the pure functions. This class is that caller.
 *
 * It is deliberately a mapper — it reads the editor, asks `presencePlan.ts` for
 * decorations, hands them to one `IEditorDecorationsCollection`, and publishes
 * this window's own beat with `localCursorFields`. Any decision added here is a
 * decision no test reaches, which is exactly how the feature stayed invisible;
 * the chain from a peer frame to a decoration descriptor lives in
 * `presencePlan.ts` with a test that fails when it is cut
 * (`test/pidux/unit/presencePlan.test.ts`).
 *
 * Decorations rather than DOM overlays, so a peer's rect scrolls, wraps and
 * folds with the text it is describing instead of floating over whatever happens
 * to be under it.
 */
class PiduxPresenceOverlayController extends Disposable implements IEditorContribution {
	static readonly ID = 'pidux.presenceOverlay';

	/** How often one editor may publish a beat while the person scrolls. Presence
	 *  is level-triggered state — the last beat is the whole truth — so dropping
	 *  the intermediate scroll positions loses nothing. */
	private static readonly BEAT_COALESCE_MS = 150;

	private collection: IEditorDecorationsCollection | undefined;
	private readonly beatScheduler: RunOnceScheduler;
	/** Whose camera this window is locked onto, and when the person last moved
	 *  the mouse. All decisions over this state are `follow.ts`'s — this class
	 *  only holds it and applies the answer. */
	private follow: FollowState = initialFollow();
	/** State-driven repaints coalesce. The fold fires `onDidChange` per hub frame —
	 *  a streaming agent turn is dozens a second — and repainting the same
	 *  decorations that many times per editor is work nobody sees. */
	private readonly repaintScheduler: RunOnceScheduler;
	/**
	 * This window's actor. Per window, not persisted: two windows of one person
	 * are two actors, and an id from profile storage would have them overwrite
	 * each other's cursor on the daemon.
	 *
	 * shortcut: the name is the product, not the person, because nothing on this
	 * side has a display name to offer and the daemon takes whatever a client
	 * claims. Upgrade when `pidux.servers` (or the daemon) supplies an identity.
	 */
	private readonly actor: PresenceActor;

	constructor(
		// The editor is the contribution's first positional argument (see
		// `registerEditorContribution`); only the services after it come from the
		// instantiation service, so this one carries no decorator.
		private readonly editor: ICodeEditor,
		@IPiduxService private readonly pidux: IPiduxService,
		@IEditorService private readonly editorService: IEditorService,
		@IProductService product: IProductService,
		@ICommandService commands: ICommandService,
	) {
		super();
		this.actor = { id: `ide:${generateUuid()}`, name: product.nameShort || 'pidux-ide', kind: 'human' };
		this.beatScheduler = this._register(new RunOnceScheduler(() => this.publishBeat(), PiduxPresenceOverlayController.BEAT_COALESCE_MS));
		this.repaintScheduler = this._register(new RunOnceScheduler(() => this.repaint(), 50));

		const repaint = () => this.repaint();
		const repaintSoon = () => this.repaintScheduler.schedule();
		this._register(this.editor.onDidChangeModel(() => {
			// A new document is a different file. Clear before anything can be painted
			// over it, so a peer cannot survive a tab switch by one frame.
			this.clear();
			repaint();
		}));
		this._register(this.editor.onDidChangeCursorPosition(() => { repaint(); this.beatScheduler.schedule(); }));
		this._register(this.editor.onDidChangeCursorSelection(() => this.beatScheduler.schedule()));
		this._register(this.editor.onDidScrollChange(() => this.beatScheduler.schedule()));
		this._register(this.editor.onDidFocusEditorText(() => this.publishBeat()));
		// The same event the panes repaint on: a peer arriving, moving or leaving
		// reaches the editor on the tick it reaches the strip, or the two surfaces
		// tell the user different things about who is in the room.
		this._register(this.pidux.onDidChange(repaintSoon));
		// The editor service, not only the editor: focusing another tab changes which
		// document is *the* active one without this editor's model changing at all.
		this._register(this.editorService.onDidActiveEditorChange(repaintSoon));
		// Closing an editor takes its paint with it. Repaint rather than clear: when
		// the tab that closed was someone else's, this editor's peers must stay on
		// screen, and when it was this one, `repaint` finds no model and clears.
		this._register(this.editorService.onDidCloseEditor(() => this.repaint()));
		// The human always wins: clicking into, scrolling, moving the mouse over or
		// typing in this document suspends the camera for `follow.ts`'s breakMs (it
		// re-engages when the person stops touching things, which is that module's
		// design, not a second opinion here). Deliberately DOM input events and not
		// `onDidChangeModelContent` — an agent applying a hunk is an edit, but not
		// one the person made, and must not steal the camera from the peer they are
		// watching. The follow's own scroll only reaches onDidScrollChange, which
		// notes nothing — a camera that broke itself by moving would never come back.
		const breakFollow = () => { this.follow = notePointerMove(this.follow, Date.now()); };
		const domNode = this.editor.getDomNode();
		if (domNode) {
			for (const type of ['mousedown', 'wheel', 'mousemove', 'keydown'] as const) {
				this._register(addDisposableListener(domNode, type, breakFollow));
			}
		}
		// The Who-is-here chip runs this command; every visible editor's controller
		// hears it, so a split follows the same peer. Second click, same chip,
		// lets go.
		this._register(commands.onDidExecuteCommand(e => {
			if (e.commandId !== PIDUX_FOLLOW_COMMAND) {
				return;
			}
			// `ICommandEvent.args` is the argument *list* (`commandService.ts` fires
			// `{ commandId, args }` with the rest args), so the payload is args[0].
			// Reading it off `e.args` itself is undefined forever, which reads on
			// screen as a chip that does nothing and a camera that never moves.
			const actorId = (e.args?.[0] as { actorId?: unknown } | undefined)?.actorId;
			if (typeof actorId === 'string' && actorId) {
				this.follow = this.follow.following === actorId
					? stopFollowing(this.follow)
					: startFollowing(this.follow, actorId, Date.now());
				this.repaint();
				// Say it on the spot rather than through the focus-gated beat: the
				// click happened in a sidebar pane, so the editor has no focus to wait
				// for, and `following` is the window's own state — the one fact the
				// click just changed, and the one peers cannot infer any other way.
				this.publish();
			}
		}));
		repaint();
	}

	override dispose(): void {
		// The collection itself is owned by the editor, but its decorations are in the
		// shared text model: a model kept alive by another editor (a split, a diff
		// side, history) would otherwise keep showing peers who left with the tab.
		this.collection?.clear();
		this.collection = undefined;
		super.dispose();
	}

	private clear(): void {
		this.collection?.clear();
	}

	private repaint(): void {
		const model = this.editor.getModel();
		const aimed = this.aimed();
		if (!model || !aimed) {
			// Nothing to key on: no document, no session aimed, or the daemon behind the
			// session is not connected. Painting peers here would put people in a file
			// and on a machine nobody is talking to.
			this.clear();
			return;
		}
		const file = wireFileForPath(aimed.cwd, model.uri.path);
		if (!file) {
			// A document this session does not own (a chat input, a settings resource, a
			// file of another folder): drawing peers here would put them in a file nobody
			// named.
			this.clear();
			return;
		}
		const lineCount = model.getLineCount();
		const visible = this.editor.getVisibleRanges();
		const firstVisibleLine = visible[0]?.startLineNumber ?? 1;
		const lastVisibleLine = visible[visible.length - 1]?.endLineNumber ?? firstVisibleLine;
		const followed = this.follow.following
			? aimed.session.presence.actors[this.follow.following]
			: undefined;
		const plan = planPresenceOverlay({
			book: aimed.session.presence,
			// The camera is `follow.ts`'s decision; the controller's only input is
			// which cursor to hand it — the followed peer's, and only while that
			// peer is in this document. A peer reading another file has no line to
			// reveal here, so the camera holds rather than teleporting to a number
			// that means something else in this model.
			follow: this.follow,
			followedCursor: followed && followed.file === file ? followed.cursor : null,
			file,
			selfActorId: this.actor.id,
			editor: {
				editorId: this.editor.getId(),
				firstVisibleLine,
				lastVisibleLine,
				maxLine: lineCount,
				topLine: firstVisibleLine,
				now: Date.now(),
			},
			lineCount,
		});
		if (plan.file !== file) {
			// The plan says which file it was computed for. A repaint that raced a tab
			// switch or a close describes a document that is no longer here, and the
			// file-scoped rule holds on this edge too: nothing is applied.
			this.clear();
			return;
		}
		this.collection ??= this.editor.createDecorationsCollection();
		this.collection.set(plan.decorations.filter(d => !d.className.startsWith(`${PRESENCE_SELECTION_CLASS}-`)).map(toPresenceDecoration)); // TEMPORARY deliberately-red probe
		if (plan.scroll && plan.scroll.reason === 'follow') {
			// The one line that moves the camera. `computeFollowScroll` already held
			// the comfort band, the hysteresis and the pointer break; any other
			// reason ('keep', 'mouse-break', …) means hands off. Not `revealLine*`:
			// those no-op when the line is already visible, and the follow's whole
			// point can be "bring this line to the top" about a line that is visible
			// at the bottom of a tall window — the camera then does not move and the
			// peer is still half off screen.
			const target = this.editor.getScrolledVisiblePosition({ lineNumber: plan.scroll.topLine, column: 1 });
			if (target) {
				this.editor.setScrollPosition({ scrollTop: this.editor.getScrollTop() + target.top });
			}
		}
	}

	/**
	 * The session the panels are aimed at — and only while its daemon is actually
	 * connected. A presence book kept through a dropped socket is a photograph of a
	 * room people have left, and painting it tells the user colleagues are reading.
	 */
	private aimed(): { readonly session: SessionState; readonly serverId: string; readonly cwd: string } | undefined {
		const aim = this.pidux.getSelectedSession();
		if (!aim) {
			return undefined;
		}
		const mission = this.pidux.getState()?.getState();
		if (!mission || (mission.servers[aim.serverId]?.link ?? 'down') !== 'connected') {
			return undefined;
		}
		const session = getSession(mission, aim.serverId, aim.sessionId);
		return session ? { session, serverId: aim.serverId, cwd: session.cwd } : undefined;
	}

	/**
	 * Say where this window is looking. Reuses `localCursorFields` and
	 * `buildPresenceFrame` rather than shaping a frame here: the wire spelling of a
	 * viewport (snake_case, absent rather than zeroed) is decided in
	 * `presenceViewport.ts` and must not have a second definition.
	 */
	private publishBeat(): void {
		if (!this.editor.hasTextFocus()) {
			return; // only the document the person is actually in speaks for them
		}
		this.publish();
	}

	/** The beat body, focus gate left at the door — see the toggle above. */
	private publish(): void {
		const aimed = this.aimed();
		const model = this.editor.getModel();
		if (!aimed || !model || !aimed.session.id) {
			return; // `buildPresenceFrame` refuses a frame with no session to route on
		}
		const file = wireFileForPath(aimed.cwd, model.uri.path);
		if (!file) {
			return;
		}
		const position = this.editor.getPosition();
		const selection = this.editor.getSelection();
		const selected = selection && !selection.isEmpty() ? selection : undefined;
		const visible = this.editor.getVisibleRanges();
		const fields = localCursorFields({
			sessionId: aimed.session.id,
			file,
			cursor: position ? { line: position.lineNumber, character: Math.max(0, position.column - 1) } : null,
			selection: selected
				? {
					start: { line: selected.selectionStartLineNumber, character: Math.max(0, selected.selectionStartColumn - 1) },
					end: { line: selected.positionLineNumber, character: Math.max(0, selected.positionColumn - 1) },
				}
				: null,
			following: this.follow.following,
			viewport: viewportFromVisibleLines(
				visible[0]?.startLineNumber ?? 1,
				visible[visible.length - 1]?.endLineNumber ?? 1,
			),
		});
		this.pidux.publishPresence(aimed.serverId, buildPresenceFrame({
			sessionId: fields.sessionId,
			actor: this.actor,
			file: fields.file,
			cursor: fields.cursor,
			selection: fields.selection,
			following: fields.following,
			viewport: fields.viewport,
		}));
	}
}

/**
 * Options are interned per (class, whole-line, who): `ModelDecorationOptions`
 * allocates, and Monaco compares them by identity, so building one per
 * decoration per repaint would throw away that comparison every frame.
 *
 * shortcut: the cache is keyed by the hover text too, so it grows with the
 * number of distinct peer names this window has painted — one entry per person,
 * not per frame. Upgrade to a bounded LRU if a session ever shows thousands.
 */
const PRESENCE_DECORATION_OPTIONS = new Map<string, ModelDecorationOptions>();

function toPresenceDecoration(decoration: PlannedDecoration): IModelDeltaDecoration {
	const key = `${decoration.className}|${decoration.isWholeLine}|${decoration.hoverText}`;
	let options = PRESENCE_DECORATION_OPTIONS.get(key);
	if (!options) {
		options = ModelDecorationOptions.createDynamic({
			description: 'pidux presence',
			className: decoration.className,
			isWholeLine: decoration.isWholeLine,
			hoverMessage: { value: decoration.hoverText },
			// Somebody else typing must not stretch a rect we were handed, and the
			// rect has to die with the lines it was measured on.
			stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
		});
		PRESENCE_DECORATION_OPTIONS.set(key, options);
	}
	return {
		range: {
			startLineNumber: decoration.startLineNumber,
			startColumn: decoration.startColumn,
			endLineNumber: decoration.endLineNumber,
			endColumn: decoration.endColumn,
		},
		options,
	};
}

registerEditorContribution(PiduxPresenceOverlayController.ID, PiduxPresenceOverlayController, EditorContributionInstantiation.AfterFirstRender);

/**
 * The follow door. `run()` is deliberately empty: the camera lives in each
 * editor's `PiduxPresenceOverlayController`, which listens on the command
 * service, so the chip, the palette and any future keybinding are one code
 * path and every visible editor (splits included) follows the same peer.
 */
class FollowPeerCommand extends Action2 {
	constructor() {
		super({ id: PIDUX_FOLLOW_COMMAND, title: localize2('piduxFollowPeer', 'pidux: Follow or unfollow a peer') });
	}
	run(_accessor: ServicesAccessor, _args: { actorId?: string } | undefined): void {
		// The decision is `follow.ts`'s, the camera is the controller's; a
		// non-empty run() here would be a second place to decide either.
	}
}
registerAction2(FollowPeerCommand);

/**
 * The rules the overlay's decoration classes need.
 *
 * A decoration is styled by a class and nothing else — no inline style reaches
 * a Monaco decoration — so a colour with no rule here is an invisible peer,
 * which is the same symptom as the wiring that was missing. The classes are
 * generated from `PRESENCE_PALETTE` so the rules and the slots
 * `presencePlan.ts` picks cannot drift apart.
 */
registerThemingParticipant((_theme, collector) => {
	// The palette comes from the actors, not the theme, so the theme argument is
	// unused: a peer's colour is theirs, and the only theme-independent thing here
	// is how translucent a rect has to be to still read the code under it.
	for (let slot = 0; slot < PRESENCE_PALETTE.length; slot++) {
		const color = Color.fromHex(PRESENCE_PALETTE[slot]);
		// Whole-line blocks are see-through on purpose: the code under a colleague's
		// reading position is still the thing the user is trying to read.
		collector.addRule(`.monaco-editor .${PRESENCE_RECT_CLASS}-${slot} { background-color: ${color.transparent(0.14)}; }`);
		// A selection band is deliberate at 0.28 — denser than the see-through
		// reading rect, so "they dragged something" reads differently from
		// "they are looking at this region".
		collector.addRule(`.monaco-editor .${PRESENCE_SELECTION_CLASS}-${slot} { background-color: ${color.transparent(0.28)}; }`);
		collector.addRule(`.monaco-editor .${PRESENCE_CARET_CLASS}-${slot} { background-color: ${color.transparent(0.28)}; border-left: 2px solid ${color}; box-sizing: border-box; }`);
	}
});
