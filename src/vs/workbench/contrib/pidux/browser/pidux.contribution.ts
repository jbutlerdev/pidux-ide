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
import { $, append } from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, MenuRegistry, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { ContextKeyExpr, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IThemeService, registerThemingParticipant } from '../../../../platform/theme/common/themeService.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { buttonBackground, buttonForeground, contrastBorder, descriptionForeground, editorForeground, focusBorder, inputBackground, inputBorder, inputForeground, listHoverBackground } from '../../../../platform/theme/common/colorRegistry.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';

import { ViewPane, IViewPaneOptions } from '../../../browser/parts/views/viewPane.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { ChatEntitlementContextKeys, IChatEntitlementService } from '../../../services/chat/common/chatEntitlementService.js';
import { ChatViewContainerId } from '../../chat/browser/chat.js';
import { Extensions as ViewExtensions, IViewContainersRegistry, IViewDescriptorService, IViewsRegistry, ViewContainerLocation } from '../../../common/views.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { buildReviewModel } from './diffWorkbench/hunks.js';
import { diffLinesFor } from './diffWorkbench/diffWorkbenchView.js';
import { diffInserted, diffRemoved } from '../../../../platform/theme/common/colors/editorColors.js';
import { buildApplyRequest, buildRejectRequest, buildSteerRequest } from './diffWorkbench/steer.js';
import { groupByFile } from './presenceOverlay/actorMap.js';
import { composerHint, renderMissionStrip, repoName } from './missionControl/missionControlView.js';
import { getSession, orderServers, orderSessions, pendingChanges, type MissionState, type ServerLink } from './missionControl/reducer.js';
import { emptyCauseFor, type EmptyCause } from './missionControl/emptyState.js';
import { buildCreateSessionRequest, buildMessagesRequest, buildModeToggleRequest, buildPromptRequest, messageRowsToEntries } from './missionControl/requests.js';
import { IPiduxService } from './piduxService.js';
import type { ProposedChange } from './protocol.js';

export const PIDUX_CONTAINER_ID = 'pidux.container';
export const MISSION_CONTROL_ID = 'pidux.missionControl';

export const DIFF_REVIEW_ID = 'pidux.diffReview';
export const PRESENCE_ID = 'pidux.presence';

export const PIDUX_REFRESH_COMMAND = 'pidux.panels.refresh';
export const PIDUX_FOCUS_COMMAND = 'pidux.focus';
export const PIDUX_ABORT_COMMAND = 'pidux.session.abort';
export const PIDUX_SET_MODE_COMMAND = 'pidux.session.setMode';
export const PIDUX_APPLY_COMMAND = 'pidux.change.apply';
export const PIDUX_REJECT_COMMAND = 'pidux.change.reject';
export const PIDUX_STEER_COMMAND = 'pidux.change.steer';
export const PIDUX_ASK_COMMAND = 'pidux.change.ask';

/**
 * A sidebar row is not a diff viewer. Past this many lines the pane says how
 * many it left out and points at the file instead of pretending to be complete.
 */
const DIFF_LINES_CAP = 400;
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

/** How much of the conversation the panel repaints. The history is pi's; this is a glance. */
const CONVERSATION_TAIL = 8;

export class MissionControlPane extends PiduxPane {
	static readonly ID = MISSION_CONTROL_ID;
	static readonly TITLE = localize2('piduxMissionControl', 'Sessions');

	/** The session the composer talks to. Clicking a row chooses it. */
	private selected: { serverId: string; sessionId: string } | undefined;
	private conversation: HTMLElement | undefined;
	private input: HTMLTextAreaElement | undefined;
	private sendButton: HTMLButtonElement | undefined;
	private note: HTMLElement | undefined;
	private sending = false;
	/** Where the conversation pane is at for the session aimed at; the daemon owns the rows. */
	private transcript: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';
	private transcriptWhy: string | undefined;

	/**
	 * A panel that can start a session but not talk to one is what "I'm also not
	 * able to chat with the session that we started" meant, so the chosen session's
	 * conversation and the box that adds to it live under the list.
	 */
	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		this.conversation = append(container, $('div.pidux-conversation'));
		const box = append(container, $('div.pidux-composer'));
		const input = append(box, $('textarea.pidux-input')) as HTMLTextAreaElement;
		this.input = input;
		input.rows = 2;
		input.addEventListener('keydown', e => {
			// Enter sends, Shift+Enter makes a newline: the two bindings a person
			// guesses without reading a tooltip.
			if (e.key === 'Enter' && !e.shiftKey) {
				e.preventDefault();
				void this.send();
			}
		});
		const send = append(box, $('button.pidux-btn-send')) as HTMLButtonElement;
		this.sendButton = send;
		send.type = 'button';
		send.textContent = localize('piduxSend', 'Send');
		send.addEventListener('click', () => void this.send());
		this.note = append(box, $('div.pidux-composer-note'));
		this.repaint();
	}

	protected override repaint(): void {
		super.repaint();
		this.renderConversation();
	}

	private renderConversation(): void {
	const box = this.conversation;
		const input = this.input;
		const send = this.sendButton;
		if (!box || !input || !send) {
			return; // the pane is hidden
		}
		box.textContent = '';
		// Stamped for the e2e and for anyone poking at the DOM: an empty box means
		// something different depending on whether the ask is still out.
		box.setAttribute('data-transcript', this.transcript);
		// getState() is the store; the fold's read model is one call deeper.
		const state = this.pidux.getState()?.getState();
		const hint = composerHint(state, this.selected);
		input.disabled = hint !== undefined || this.sending;
		send.disabled = input.disabled;
		input.placeholder = hint ?? localize('piduxComposerPlaceholder', 'Ask this session to do something — Enter sends');
		if (!this.selected || !state) {
			box.style.display = 'none';
			return;
		}
		box.style.display = 'block';
		const session = getSession(state, this.selected.serverId, this.selected.sessionId);
		if (!session) {
			return;
		}
		if (!session.transcript.length) {
			// An empty conversation has four different reasons and they need four
			// different sentences — including the one where the daemon never located
			// pi's transcript file, which otherwise reads as "this session said nothing"
			// while it happily takes prompts.
			const why = this.transcript === 'loading'
				? localize('piduxTranscriptLoading', 'Reading the transcript…')
				: this.transcript === 'failed'
					? localize('piduxTranscriptFailed', 'The transcript could not be read: {0}', this.transcriptWhy ?? 'no response')
					: session.sessionFile === null
						? localize('piduxTranscriptUnfound', 'The daemon has not found this session’s transcript file yet — it still takes prompts.')
						: localize('piduxTranscriptEmpty', 'Nothing said yet.');
			const note = append(box, $('div.pidux-msg'));
			note.classList.add('pidux-msg-note'); // the pane's own voice, not a row
			const noteWho = append(note, $('span.pidux-msg-who'));
			noteWho.textContent = 'pidux';
			const noteText = append(note, $('span.pidux-msg-text'));
			noteText.textContent = why;
			return;
		}
		for (const entry of session.transcript.slice(-CONVERSATION_TAIL)) {
			const el = append(box, $('div.pidux-msg'));
			el.classList.add(`pidux-msg-${entry.kind}`);
			const who = append(el, $('span.pidux-msg-who'));
			who.textContent = entry.kind === 'user' ? 'you' : entry.kind;
			const body = append(el, $('span.pidux-msg-text'));
			body.textContent = entry.text.length > 600 ? `${entry.text.slice(0, 600)}…` : entry.text;
		}
	}

	/**
	 * Pull the rows the daemon already parsed out of pi's jsonl. Hub frames only
	 * carry what happened while this window was open, so without this a session
	 * that has been talking for an hour opens as an empty box.
	 */
	private async readTranscript(): Promise<void> {
		const target = this.selected;
		if (!target) {
			return;
		}
		this.transcript = 'loading';
		this.transcriptWhy = undefined;
		this.renderConversation();
		const reply = await this.pidux.perform(target.serverId, buildMessagesRequest(target.sessionId));
		// The person may have aimed at another session while this was in flight,
		// and their answer must not be painted into this one.
		if (!this.selected || this.selected.serverId !== target.serverId || this.selected.sessionId !== target.sessionId) {
			return;
		}
		if (reply.status < 200 || reply.status >= 300) {
			this.transcript = 'failed';
			this.transcriptWhy = (reply.body as { error?: string } | undefined)?.error ?? `status ${reply.status}`;
		} else {
			const state = this.pidux.getState();
			for (const entry of messageRowsToEntries(reply.body)) {
				// The same object and the same id the live frame carries, so the
				// reducer's seen-message set is what stops a hydrated row printing
				// again when the tailer gets to it.
				state?.ingest(target.serverId, { type: 'message', session_id: target.sessionId, data: entry });
			}
			this.transcript = 'ready';
		}
		this.renderConversation();
	}

	private async send(): Promise<void> {
		const target = this.selected;
		const input = this.input;
		if (!target || !input || this.sending) {
			return;
		}
		const text = input.value.trim();
		if (!text) {
			return;
		}
		this.sending = true;
		this.renderConversation();
		try {
			const reply = await this.pidux.perform(target.serverId, buildPromptRequest(target.sessionId, text));
			if (reply.status < 200 || reply.status >= 300) {
				const why = (reply.body as { error?: string } | undefined)?.error ?? `status ${reply.status}`;
				if (this.note) {
					this.note.textContent = localize('piduxSendFailed', 'The prompt was not accepted: {0}', why);
				}
				return; // the text stays put so it can be fixed and retried
			}
			// No local echo. The daemon broadcasts a `user_prompt` frame for what we
			// just posted, and the reducer can only collapse duplicates that carry the
			// same fingerprint — echoing here ourselves printed the line twice. The box
			// stays disabled while the request is in flight, which is the half that had
			// to feel immediate.
			input.value = '';
			if (this.note) {
				this.note.textContent = '';
			}
			await this.pidux.hydrateAll();
			// Pull the rows rather than trusting that we were listening when the
			// daemon broadcast them: the hub socket connects a moment after the window
			// opens, and a prompt sent in that gap would otherwise never appear at all
			// — the hub has no replay. Cheap, and it is what makes the first prompt of
			// a freshly opened window show up.
			await this.readTranscript();
		} finally {
			this.sending = false;
			this.renderConversation();
		}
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

	protected renderRows(container: HTMLElement, state: MissionState): void {
		const actions: RowActions = { execute: (command, args) => void this.commandService.executeCommand(command, args) };
		for (const row of renderMissionStrip(state, Date.now())) {
			const [serverId, ...rest] = row.id.split('/');
			const sessionId = rest.join('/');
			const el = rowElement(row.kind, { id: row.id, tone: row.tone });
			if (row.kind === 'session') {
				el.setAttribute('data-server-id', serverId);
				el.setAttribute('data-session-id', sessionId);
				// The absolute path is recovered on hover, which is where it belongs:
				// on the face of the row it was the loudest thing and the least useful.
				el.title = row.title ?? '';
				// Choosing the session is what makes the composer able to send at all,
				// so being the obvious thing to click has to be one of its jobs.
				el.classList.add('pidux-row-clickable');
				el.tabIndex = 0;
				const choose = () => {
					this.selected = { serverId, sessionId };
					this.transcript = 'idle';
					this.transcriptWhy = undefined;
					this.repaint();
					void this.readTranscript();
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
			const head = append(el, $('div.pidux-row-head'));
			if (row.status) {
				const status = append(head, $('span.pidux-status'));
				status.textContent = row.status;
			}
			const label = append(head, $('span.pidux-label'));
			label.textContent = row.label;
			if (row.description) {
				text(el, 'pidux-desc', row.description);
			}
			if (row.meta) {
				text(el, 'pidux-meta', row.meta);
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
					container.appendChild(this.renderChange(serverId, session.id, change));
				}
			}
		}
	}

	private renderChange(serverId: string, sessionId: string, change: ProposedChange): HTMLElement {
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
			// The label only says "something changes here". Accepting a change you
			// cannot read is a coin flip, and the request-for-changes flow needs the
			// lines on screen too — you comment on a diff, not on a hunk count. The
			// daemon already computed them, so the frame carries them.
			const raw = change.hunks[hunk.id] ?? change.hunks[model.hunks.indexOf(hunk)];
			const shown = diffLinesFor(raw?.lines, DIFF_LINES_CAP);
			for (const dl of shown.lines) {
				const row = append(line, $('div.pidux-diff-line'));
				row.classList.add(`pidux-diff-${dl.kind}`);
				row.textContent = dl.text;
			}
			if (shown.hidden > 0) {
				const more = append(line, $('div.pidux-diff-more'));
				more.textContent = `… ${shown.hidden} more line${shown.hidden === 1 ? '' : 's'} — open ${change.path} to read it all`;
			}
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

class SetModeCommand extends Action2 {
	constructor() {
		super({ id: PIDUX_SET_MODE_COMMAND, title: localize2('piduxSetMode', 'pidux: Switch a session between auto and involved') });
	}
	async run(accessor: ServicesAccessor, args?: { serverId?: string; sessionId?: string; executionMode?: string; involvedStrategy?: string }): Promise<void> {
		if (!args?.serverId || !args.sessionId) {
			return;
		}
		const next = args.executionMode === 'involved' ? 'auto' : 'involved';
		const strategy = args.involvedStrategy === 'worktree' ? 'worktree' : 'virtual';
		// Both axes are always sent: the daemon's SetExecutionMode takes the pair
		// and a partial body would silently pin the strategy (see requests.ts).
		const pidux = accessor.get(IPiduxService);
		const report = failureReporter(accessor);
		const res = await pidux.perform(args.serverId, buildModeToggleRequest(args.sessionId, next, strategy));
		report(`mode → ${next}`, args.serverId, res?.status, res?.body);
	}
}

class ApplyChangeCommand extends Action2 {
	constructor() {
		super({ id: PIDUX_APPLY_COMMAND, title: localize2('piduxApplyChange', 'pidux: Accept a proposed change') });
	}
	async run(accessor: ServicesAccessor, args?: { serverId?: string; sessionId?: string; changeId?: string; hunkIds?: number[] }): Promise<void> {
		if (!args?.serverId || !args.sessionId || !args.changeId) {
			return;
		}
		const pidux = accessor.get(IPiduxService);
		const report = failureReporter(accessor);
		const res = await pidux.perform(args.serverId, buildApplyRequest(args.sessionId, args.changeId, args.hunkIds));
		report(`accept ${args.changeId}`, args.serverId, res?.status, res?.body);
	}
}

class RejectChangeCommand extends Action2 {
	constructor() {
		super({ id: PIDUX_REJECT_COMMAND, title: localize2('piduxRejectChange', 'pidux: Reject a proposed change') });
	}
	async run(accessor: ServicesAccessor, args?: { serverId?: string; sessionId?: string; changeId?: string }): Promise<void> {
		if (!args?.serverId || !args.sessionId || !args.changeId) {
			return;
		}
		const pidux = accessor.get(IPiduxService);
		const report = failureReporter(accessor);
		const res = await pidux.perform(args.serverId, buildRejectRequest(args.sessionId, args.changeId));
		report(`reject ${args.changeId}`, args.serverId, res?.status, res?.body);
	}
}

class SteerChangeCommand extends Action2 {
	constructor() {
		super({ id: PIDUX_STEER_COMMAND, title: localize2('piduxSteerChange', 'pidux: Ask the agent to redo a proposed change') });
	}

	async run(accessor: ServicesAccessor, args?: { serverId?: string; sessionId?: string; changeId?: string; hunkIds?: number[]; comment?: string }): Promise<void> {
		if (!args?.serverId || !args.sessionId || !args.changeId) {
			return;
		}
		// All accessor.get() calls precede the first await: vscode's accessor is
		// only valid during the synchronous part of run().
		const pidux = accessor.get(IPiduxService);
		const quick = accessor.get(IQuickInputService);
		const report = failureReporter(accessor);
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
registerAction2(RefreshCommand);
registerAction2(FocusPiduxCommand);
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

registerWorkbenchContribution2(PiduxStartup.ID, PiduxStartup, WorkbenchPhase.AfterRestored);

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

	private static readonly OFF: readonly string[] = ['chat.disableAIFeatures', 'workbench.disableAICustomizations'];

	constructor(@IConfigurationService configurationService: IConfigurationService) {
		for (const key of PiduxAIDefaults.OFF) {
			if (configurationService.getValue<boolean>(key) !== true) {
				void configurationService.updateValue(key, true, ConfigurationTarget.MEMORY);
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

	constructor(
		@IContextKeyService contextKeyService: IContextKeyService,
		@IChatEntitlementService chatEntitlementService: IChatEntitlementService,
	) {
		super();
		// setForceHidden is the switch upstream provides for exactly this (the account
		// policy gate uses it too) and it survives the entitlement service's own
		// context-key updates; the raw key is the documented fallback for a product
		// with no defaultChatAgent, which is closer to what pidux is.
		chatEntitlementService.setForceHidden(true);
		ChatEntitlementContextKeys.Setup.hidden.bindTo(contextKeyService).set(true);
		// …and the key is not enough on its own: the view also shows when the Copilot
		// extension is missing or no participant is registered, which is exactly what a
		// Copilot-free product looks like to that `when` clause. Deregistering the
		// container is the same thing that happens when an extension is disabled, so
		// the auxiliary bar drops it — and any restored layout that named it — instead
		// of rendering a pane with nothing behind it.
		const chatContainer = viewContainers.get(ChatViewContainerId);
		if (chatContainer) {
			viewsRegistry.deregisterViews(viewsRegistry.getViews(chatContainer), chatContainer);
			viewContainers.deregisterViewContainer(chatContainer);
		}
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
	const inputBg = theme.getColor(inputBackground);
	const inputFg = theme.getColor(inputForeground);
	const inputEdge = theme.getColor(inputBorder);
	const rules = [
		// A review you cannot read is a coin flip, so the diff lines get the
		// editor's own add/remove colours rather than invented ones.
		`.pidux-diff-line { font-family: var(--monaco-monospace-font); font-size: 12px; white-space: pre-wrap; word-break: break-all; padding: 0 4px; }`,
		`.pidux-hunk-head { font-family: var(--monaco-monospace-font); font-size: 12px; opacity: .85; }`,
		`.pidux-diff-add { background: ${theme.getColor(diffInserted)?.toString() ?? 'rgba(78,161,72,.25)'}; }`,
		`.pidux-diff-del { opacity: .8; background: ${theme.getColor(diffRemoved)?.toString() ?? 'rgba(220,60,60,.22)'}; }`,
		`.pidux-diff-more { font-size: 11px; opacity: .7; padding: 0 4px; }`,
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
		focus ? `.pidux-row[data-selected="true"] { border-left-color: ${focus}; }` : ``,
		`.pidux-conversation { display: flex; flex-direction: column; gap: 4px; padding: 4px 10px; }`,
		`.pidux-msg { display: flex; gap: 6px; align-items: baseline; }`,
		`.pidux-msg-who { font-size: 10px; text-transform: uppercase; letter-spacing: .05em; flex: none; min-width: 46px; opacity: .75; }`,
		`.pidux-msg-text { white-space: pre-wrap; word-break: break-word; font-size: 12px; }`,
		`.pidux-composer { display: flex; flex-wrap: wrap; gap: 5px; padding: 8px 10px; }`,
		inputBg && inputFg
			? `.pidux-input { flex: 1 1 100%; min-height: 44px; resize: vertical; background: ${inputBg}; color: ${inputFg}; border: 1px solid ${inputEdge ?? 'transparent'}; border-radius: 3px; padding: 4px 6px; font-family: inherit; font-size: 12px; }`
			: `.pidux-input { flex: 1 1 100%; min-height: 44px; resize: vertical; font-size: 12px; }`,
		`.pidux-composer button { align-self: flex-start; }`,
		muted ? `.pidux-composer-note { flex: 1 1 100%; color: ${muted}; font-size: 11px; }` : `.pidux-composer-note { flex: 1 1 100%; font-size: 11px; }`,
	];
	for (const rule of rules) {
		if (rule) {
			collector.addRule(rule);
		}
	}
});
