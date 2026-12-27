/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The workbench handle on the pidux daemons: the configured servers, the state
 * folded from the hub frames the extension host forwards, and the way back out
 * for actions (accept, reject, abort, mode).
 *
 * The renderer has no network — its CSP is `default-src 'none'` with no
 * `connect-src`, which is why extensions own I/O in this product — so the
 * connection lives in extensions/pidux-hub and the two sides meet at three
 * command ids:
 *
 *   pidux._bridge.frames   extension → workbench, one hub frame + its server id
 *   pidux._bridge.status   extension → workbench, the socket's link state
 *   pidux._bridge.request  workbench → extension, perform an HttpRequest (or
 *                          hydrate, for GET /api/sessions) and return the reply
 *
 * Those ids are contributed by neither package.json nor the command palette:
 * they are an internal seam, prefixed to keep a user's setting or another
 * extension from colliding with them by accident.
 */
import { Emitter, Event } from '../../../../base/common/event.js';

import { Disposable } from '../../../../base/common/lifecycle.js';
import { FAST_HYDRATE_HORIZON_MS, nextHydrateDelay, SLOW_HYDRATE_INTERVAL_MS } from './hydrateLadder.js';
import { ICommandService, CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { PiduxState, parseServers, type ServerRef } from './piduxState.js';
import { buildMessagesRequest, messageRowsToEntries } from './missionControl/requests.js';
import { foldDialogs, type DialogRow } from './missionControl/hydrateDialogs.js';
import { needsRehydrateOnLink } from './missionControl/reducer.js';
import type { HttpRequest, HubEvent, SessionRow } from './protocol.js';

/** extension → workbench: one hub frame that belongs to `serverId`. */
export const BRIDGE_FRAMES_COMMAND = 'pidux._bridge.frames';
/** extension → workbench: the socket's link state for a server. */
export const BRIDGE_STATUS_COMMAND = 'pidux._bridge.status';
/** workbench → extension: perform a request (or hydrate) against a server. */
export const BRIDGE_REQUEST_COMMAND = 'pidux._bridge.request';
/**
 * workbench → extension: put one frame on a server's hub socket.
 *
 * The renderer cannot open a WebSocket — its CSP is `default-src 'none'` with no
 * `connect-src` — so a client that wants to *say* something (a presence beat) has
 * to hand the frame to the extension that owns the socket. Nothing else may open a
 * second `/ws`: the daemon lists clients per connection, and a window with two
 * sockets shows up as two people.
 */
export const BRIDGE_SEND_COMMAND = 'pidux._bridge.send';
/** workbench → extension: GET /api/sessions, returning the rows. */
export const BRIDGE_HYDRATE_COMMAND = 'pidux._bridge.hydrate';

/** Contributes `pidux.servers`, so its package.json must be loaded before the
 *  workbench can resolve that key — see start()'s activateById. */
const PIDUX_EXTENSION_ID = 'pidux.pidux-hub';

export interface PiduxReply {
	readonly status: number;
	readonly body: unknown;
}

export const IPiduxService = createDecorator<IPiduxService>('piduxService');

export interface IPiduxService {
	readonly _serviceBrand: undefined;

	/** Undefined until the servers are configured. */
	getState(): PiduxState | undefined;

	/** The server list as accepted by parseServers (junk entries already dropped). */
	getServers(): readonly ServerRef[];

	/**
	 * The session the panels are aimed at: what "this session" means to the
	 * commands. It lives here rather than on the view because a command outside
	 * the pane has to be able to ask, and the chat participant will too.
	 */
	getSelectedSession(): { readonly serverId: string; readonly sessionId: string } | undefined;
	setSelectedSession(serverId: string, sessionId: string | undefined): void;
	/**
	 * The workspace the tab strip is focused on, if any. Sessions outside it are
	 * hidden rather than de-emphasised: the strip's whole claim is "I am working in
	 * this folder", and a dimmed row is still a row you read past.
	 */
	getActiveWorkspace(): { readonly serverId: string; readonly cwd: string } | undefined;
	setActiveWorkspace(serverId: string, cwd: string | undefined): void;

	/**
	 * `getServers()`, but re-reading `pidux.servers` first when the startup read
	 * found nothing. The settings file can be written a moment *after* the
	 * workbench starts (a script that launches the app and then writes the
	 * profile, a profile still being restored), and `onDidChangeConfiguration`
	 * only fires for a change after that first read — so a service that read an
	 * empty file once would report "no servers configured" forever with a good
	 * file sitting on disk. Asking again where the answer is actually needed is
	 * cheaper than a timer and cannot go stale.
	 */
	ensureServers(): Promise<readonly ServerRef[]>;

	/** Anything the panels should say out loud instead of silently being empty. */
	getProblems(): readonly string[];

	/** Fired when the folded state or the problem list changed. */
	readonly onDidChange: Event<void>;

	/** Activate the extension, read `pidux.servers`, take the bridge. */
	start(): Promise<void>;

	/** Pull each server's session list so the panels are not blank at startup. */
	hydrateAll(): Promise<void>;

	/**
	 * Pull the daemon's own record of one session's turns into the fold.
	 *
	 * A hub frame only carries what happened while this window was open, so without
	 * this a session that has been talking for an hour opens as an empty box and the
	 * product looks broken. It is idempotent by construction: the rows arrive as the
	 * same `message` entries the live frames carry, with the same ids, and the
	 * reducer dedupes on the id — so hydrating and then hearing about it live does
	 * not print it twice.
	 */
	hydrateTranscript(serverId: string, sessionId: string): Promise<void>;

	/** Perform one of the pure builders' requests through the extension host. */
	perform(serverId: string, request: HttpRequest): Promise<PiduxReply>;
	/**
	 * Put one frame on a server's hub socket, through the extension that owns it.
	 *
	 * Fire-and-forget by design: a presence beat is level-triggered state, so the
	 * next one repairs anything this one lost and a retry queue would only add a
	 * second definition of "where am I looking". Frames naming a server the user
	 * never configured are refused here, on the same rule the inbound bridge uses —
	 * `executeCommand` is open to any extension, and this one now writes to a
	 * socket carrying a real token.
	 */
	publishPresence(serverId: string, frame: unknown): void;
	/**
	 * Is this id one the user actually configured? Every inbound bridge payload
	 * is checked against it: `executeCommand` is open to any extension, and a
	 * forged frame would otherwise put invented sessions, changes or peers in
	 * front of the user under a real server's name.
	 */
	knowsServer(serverId: string): boolean;
	/**
	 * Re-read `pidux.servers` and adopt it. Called when the two halves of this
	 * feature disagree about what is configured — see the status handler.
	 */
	resyncServers(): Promise<void>;
}

export class PiduxService extends Disposable implements IPiduxService {
	declare readonly _serviceBrand: undefined;

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange = this._onDidChange.event;

	private state: PiduxState | undefined;
	private hydrating: Promise<void> | undefined;
	private readonly hydrateFailed = new Set<string>();
	private keepTryingStarted = false;
	private disposed = false;
	private resyncing: Promise<void> | undefined;
	private servers: readonly ServerRef[] = [];

	knowsServer(serverId: string): boolean {
		return this.servers.some(s => s.id === serverId);
	}

	resyncServers(): Promise<void> {
		// One re-read at a time: the extension pushes a status per server per state
		// change, and a burst of unknown ids is one re-read, not N.
		if (!this.resyncing) {
			this.resyncing = this.applyServers().finally(() => { this.resyncing = undefined; });
		}
		return this.resyncing;
	}
	private problems: string[] = [];
	private starting: Promise<void> | undefined;
	private bridgeTaken = false;

	constructor(
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IExtensionService private readonly extensionService: IExtensionService,
		@ICommandService private readonly commandService: ICommandService,
		@ILogService private readonly logService: ILogService,
	) {
		super();
	}

	getState(): PiduxState | undefined {
		return this.state;
	}

	private selected: { serverId: string; sessionId: string } | undefined;
	private activeWorkspace: { serverId: string; cwd: string } | undefined;

	getActiveWorkspace(): { readonly serverId: string; readonly cwd: string } | undefined {
		return this.activeWorkspace;
	}

	setActiveWorkspace(serverId: string, cwd: string | undefined): void {
		this.activeWorkspace = serverId && cwd ? { serverId, cwd } : undefined;
		// The same event as the session aim: the pane, the tab strip and anything else
		// that reads "where am I" repaint together, or they disagree on screen.
		this._onDidChange.fire();
	}

	getSelectedSession(): { readonly serverId: string; readonly sessionId: string } | undefined {
		return this.selected;
	}

	setSelectedSession(serverId: string, sessionId: string | undefined): void {
		this.selected = serverId && sessionId ? { serverId, sessionId } : undefined;
		// The aim is state, and things outside the pane read it — the status bar's
		// mode entry says what "this session" is in, so it has to be told when
		// "this session" changes. The pane used to repaint itself on the click and
		// nothing else did.
		this._onDidChange.fire();
	}

	getServers(): readonly ServerRef[] {
		return this.servers;
	}

	async ensureServers(): Promise<readonly ServerRef[]> {
		if (!this.servers.length) {
			await this.applyServers();
		}
		return this.servers;
	}

	getProblems(): readonly string[] {
		return this.problems;
	}

	async start(): Promise<void> {
		if (!this.starting) {
			this.starting = this.doStart();
		}
		return this.starting;
	}

	private async doStart(): Promise<void> {
		this.takeBridge();
		// `pidux.servers` is contributed by the extension's package.json, and an
		// unregistered key resolves to {} rather than to what settings.json says.
		// The extension activates on onStartupFinished anyway; waiting here is
		// what makes the panels readable the moment the window opens instead of
		// after an activation nobody knew was pending.
		try {
			await this.extensionService.activateById(new ExtensionIdentifier(PIDUX_EXTENSION_ID), {
				activationEvent: 'onPiduxPanels',
				extensionId: new ExtensionIdentifier(PIDUX_EXTENSION_ID),
				startup: false,
			});
		} catch (err) {
			// A missing extension (an unbranded build) is why the panels are empty,
			// not a reason to throw during startup.
			this.problem(`${PIDUX_EXTENSION_ID} did not activate: ${err instanceof Error ? err.message : String(err)}`);
		}

		const raw = this.configurationService.getValue<unknown>('pidux.servers');
		this.servers = parseServers(raw, msg => this.problem(msg));
		// Registered before the empty return, and not inside the branch that builds
		// the state: a user whose first setting is "no servers" and who adds one
		// later must see the panels fill without reloading the window.
		this._register(this.configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('pidux.servers')) {
				void this.applyServers();
			}
		}));
		if (!this.servers.length) {
			this.state?.dispose();
			this.state = undefined;
			this._onDidChange.fire();
			return;
		}
		this.ensureState();
		// Hydrate from here rather than only from start(): the window lifecycle can
		// reach start() before a single setting has been read, and a panel that
		// hydrated against an empty server list stays blank until something moves.
		void this.hydrateAll();
	}

	/** Build the read-model once; `start()` is memoised, so it cannot be re-run. */
	private ensureState(): void {
		if (this.state || !this.servers.length) {
			return;
		}
		this.state = this._register(new PiduxState(this.servers, {
			now: () => Date.now(),
			setTimeout: (fn, ms) => setTimeout(fn, ms),
			clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
		}, () => this._onDidChange.fire()));
		this.state.start();
		this._onDidChange.fire();
	}

	/** Re-read `pidux.servers` and adopt it, dropping what the user deleted. */
	private async applyServers(): Promise<void> {
		const raw = this.configurationService.getValue<unknown>('pidux.servers');
		this.servers = parseServers(raw, msg => this.problem(msg));
		if (!this.servers.length) {
			this.state?.dispose();
			this.state = undefined;
			this._onDidChange.fire();
			return;
		}
		if (this.state) {
			this.state.applyServers(this.servers);
			this._onDidChange.fire();
			await this.hydrateUntilReady();
			return;
		}
		this.ensureState();
		await this.hydrateUntilReady();
	}

	/**
	 * Take the inbound side of the bridge exactly once per window. Registered as
	 * ordinary commands so the extension host reaches them the same way it
	 * reaches any workbench command — no new protocol, no new channel.
	 */
	private takeBridge(): void {
		if (this.bridgeTaken) {
			return;
		}
		this.bridgeTaken = true;
		this._register(CommandsRegistry.registerCommand(BRIDGE_FRAMES_COMMAND, (accessor, args: { serverId?: unknown; event?: unknown }) => {
			const service = accessor.get<IPiduxService>(IPiduxService);
			if (typeof args?.serverId !== 'string' || !args.event || !service.knowsServer(args.serverId)) {
				// Not just tidiness: any extension can executeCommand, so a payload
				// naming a server the user never configured would otherwise be folded
				// into the panels — and an accept click on a fabricated card fires real
				// HTTP with the real token.
				return false;
			}
			service.getState()?.ingest(args.serverId, args.event as HubEvent);
			return true;
		}));
		this._register(CommandsRegistry.registerCommand(BRIDGE_STATUS_COMMAND, (accessor, args: { serverId?: unknown; link?: unknown; latencyMs?: unknown; error?: unknown }) => {
			const service = accessor.get<IPiduxService>(IPiduxService);
			if (typeof args?.serverId !== 'string') {
				return false;
			}
			if (!service.knowsServer(args.serverId)) {
				// The extension is dialling a server this window has never heard of.
				// The two halves each read `pidux.servers` and each get their own
				// config event, and an externally edited settings.json does not
				// reliably produce one for a contributed key — measured on a CI
				// runner, where the extension adopted a newly added daemon, pushed its
				// link state, and the panels went on saying "No pidux servers
				// configured" forever. The dial *is* the news: re-read rather than
				// drop it. (Frames stay refused for unknown ids — a link state costs
				// nothing to honour, invented session rows do not.)
				void service.resyncServers();
				return true;
			}
			const link = args.link === 'connected' || args.link === 'reconnecting' || args.link === 'down'
				? args.link
				: 'reconnecting';
			service.getState()?.link(args.serverId, link, {
				latencyMs: typeof args.latencyMs === 'number' ? args.latencyMs : null,
				error: typeof args.error === 'string' ? args.error : null,
			});
			// A socket that came back has to be re-filled, not resumed — see
			// needsRehydrateOnLink for why a reconnect is not a continuation. The
			// panels cannot ask for this themselves: from in here a dropped frame
			// looks exactly like a quiet afternoon.
			// The store is the one place link state lives; asking it what the server's
			// link *was* (before this update lands) is what makes a reconnect a news
			// event rather than a string that happens to say "connected".
			const was = service.getState()?.getState().servers[args.serverId]?.link;
			if (needsRehydrateOnLink(was, link)) {
				void service.hydrateAll();
			}
			return true;
		}));
	}

	async hydrateAll(): Promise<void> {
		// Single-flight: startup and the startup hook both ask, and a double
		// hydrate doubles an already N+1 request load per window.
		if (!this.hydrating) {
			this.hydrating = this.doHydrateAll().finally(() => { this.hydrating = undefined; });
		}
		return this.hydrating;
	}

	private async doHydrateAll(): Promise<void> {
		// A server list that landed after the startup read is still the user's list.
		await this.ensureServers();
		const state = this.state ?? (await this.start(), this.state);
		if (!state) {
			return;
		}
		// Every server at once. The bridge awaits a fetch with a 20 s timeout, so asking in
		// order meant one half-asleep daemon (a laptop lid, a VPN that accepts the socket and
		// never answers) cost every later server its panels for 20 s each — and the retry
		// ladder runs this whole method again every half minute while any server is failed.
		await Promise.all(state.getServers().map(async (srv) => {
			try {
				const reply = await this.commandService.executeCommand<{ sessions?: unknown; components?: unknown; changes?: unknown; dialogs?: unknown; status?: unknown; body?: unknown; link?: unknown }>(BRIDGE_HYDRATE_COMMAND, { serverId: srv.id });
				const rows = Array.isArray(reply?.sessions) ? reply.sessions as SessionRow[] : undefined;
				if (!rows) {
					this.hydrateFailed.add(srv.id);
					this.problem(`${srv.id}: the extension returned no session rows`);
					return;
				}
				// A 401 (rotated token), a 403 (Cloudflare Access) and a refused or
				// timed-out request all answer with zero rows, and an empty panel that
				// says "Connecting…" is the most expensive wrong thing this view can say.
				const status = typeof reply?.status === 'number' ? reply.status : 0;
				if (status === 0 || status >= 400) {
					// The extension's own reason when it has one. The fallback wording names
					// who failed rather than printing a bare number, because "status 0" is
					// meaningless to the person staring at an empty pane.
					const why = (reply?.body as { error?: string } | undefined)?.error
						?? (status === 0 ? 'the pidux extension gave no reason — is it running, and does it know this daemon?' : `HTTP status ${status}`);
					this.hydrateFailed.add(srv.id);
					this.problem(`${srv.id}: could not list sessions (${why})`);
					return;
				}
				// Success is the only thing that clears it: a server that answered is
				// a server the retry ladder must stop chasing.
				this.hydrateFailed.delete(srv.id);
				// One repaint for the whole snapshot. The folds below are dozens to hundreds of
				// events on a box that has adopted the person’s pi history, and each of them
				// used to ask the panes to repaint the entire strip — minutes of a blank pane
				// on a real ~/.pi/agent/sessions. See PiduxState.batch.
				state.batch(() => {
					state.ingestRows(srv.id, rows);
					// The link travels with the rows rather than only from the hub's own push.
					// That push is edge-triggered, so a window whose bridge handler came up
					// after the last transition never hears the news, and its panels said
					// "reconnecting" for their whole life over a socket the daemon counted as
					// connected. Asking is what makes the link level-triggered.
					const link = reply?.link === 'connected' || reply?.link === 'reconnecting' || reply?.link === 'down'
						? reply.link
						: undefined;
					if (link) {
						state.link(srv.id, link, { latencyMs: null, error: null });
					}
					// The component list is authoritative about absences as well as
					// presences: a card the agent removed while this window was closed has
					// to come off, or the pane keeps advertising a choice that no longer
					// exists — the same lie the review pane tells when it forgets a change.
					if (Array.isArray(reply?.components)) {
						const seen = new Map<string, Set<string>>();
						for (const card of reply!.components as Array<{ session_id?: string; id?: string }>) {
							if (!card?.session_id || !card.id) {
								continue;
							}
							if (!seen.has(card.session_id)) {
								seen.set(card.session_id, new Set());
							}
							seen.get(card.session_id)!.add(card.id);
							state.ingest(srv.id, { type: 'component', session_id: card.session_id, data: card } satisfies Partial<HubEvent> as never);
						}
						for (const [sessionId, ids] of seen) {
							const held = state.getState()?.sessions?.[`${srv.id}/${sessionId}`]?.components ?? {};
							for (const heldId of Object.keys(held)) {
								if (!ids.has(heldId)) {
									state.ingest(srv.id, { type: 'component_remove', session_id: sessionId, data: { id: heldId } } satisfies Partial<HubEvent> as never);
								}
							}
						}
					}
					if (Array.isArray(reply?.changes)) {
						for (const change of reply!.changes as Array<{ session_id?: string; id?: string }>) {
							if (!change?.session_id || !change.id) {
								continue;
							}
							state.ingest(srv.id, { type: 'proposed_change', session_id: change.session_id, data: change } satisfies Partial<HubEvent> as HubEvent);
						}
					}
					// Questions the agent is blocked on, folded through the same reducer case the
					// live `session_ui` frame uses — including the questions that are no longer
					// pending, which is how an answer given in another window reaches this one. See
					// missionControl/hydrateDialogs.ts for why this cannot be left to the hub.
					foldDialogs(
						Array.isArray(reply?.dialogs) ? reply!.dialogs as DialogRow[] : undefined,
						state.getState()?.sessions ?? {},
						`${srv.id}/`,
						(event) => state.ingest(srv.id, event as never),
					);
				});
			} catch (err) {
				this.hydrateFailed.add(srv.id);
				this.problem(`${srv.id}: could not list sessions (${err instanceof Error ? err.message : String(err)})`);
			}
		}));
	}

	/**
	 * Hydrate, retrying while any server is still failing, for as long as one
	 * backoff ladder fits.
	 *
	 * A server adopted from a settings edit is not immediately known to the
	 * extension host, which keeps its own server map and reloads it on the same
	 * event — so hydrate can answer "unknown server" once and nothing else would
	 * ever ask again. Pre-existing sessions are listed *only* by hydration, so the
	 * panel would sit empty until the user did something. Observed on a CI runner,
	 * where the extension loses that race; it passed locally, which is how a race
	 * ships.
	 *
	 * Ninety seconds, not twenty. The thing being waited for is another process:
	 * the extension host has to load the hub extension, read the same setting and
	 * open its hub socket, and on a loaded machine — a CI runner, or a laptop with
	 * a cold Electron — that legitimately takes longer than twenty seconds. When
	 * the ladder runs out the pane is left saying "could not list sessions" about
	 * a daemon that is fine, which is the one state this product must never sit in.
	 * Retrying costs a handful of GETs against a local daemon.
	 */
	private async hydrateUntilReady(): Promise<void> {
		const started = Date.now();
		for (let attempt = 0; !this.disposed; attempt++) {
			await this.hydrateAll();
			if (!this.servers.some(s => this.hydrateFailed.has(s.id))) {
				return;
			}
			const wait = nextHydrateDelay(attempt, Date.now() - started);
			if (Date.now() - started + wait > FAST_HYDRATE_HORIZON_MS) {
				// Handing the rest to a slow background try rather than stopping. Giving up
				// at ninety seconds was the release-blocking defect: the pane sat saying
				// "could not list sessions" about a daemon that was fine, and an idle hosted
				// session sends no frames, so nothing else ever repainted it — the only way
				// out was reloading the window. Detached, because a caller of applyServers
				// must not be held hostage by a daemon that has already refused that long.
				this.keepHydratingSlowly();
				return;
			}
			await new Promise<void>(r => setTimeout(r, wait));
		}
	}

	override dispose(): void {
		// The slow ladder holds a timer; without this it would outlive the window it was
		// started for and hydrate a disposed service.
		this.disposed = true;
		super.dispose();
	}

	/**
	 * Keep asking the daemon for the list, every half minute, until it answers or the window
	 * goes away. One loop per window (`keepTryingStarted`), and it stops itself the moment no
	 * server is in `hydrateFailed` — this is patience, not polling.
	 */
	private keepHydratingSlowly(): void {
		if (this.keepTryingStarted) {
			return;
		}
		this.keepTryingStarted = true;
		const tick = async () => {
			if (this.disposed) {
				return;
			}
			await this.hydrateAll();
			if (this.disposed) {
				return;
			}
			if (this.servers.some(s => this.hydrateFailed.has(s.id))) {
				setTimeout(tick, SLOW_HYDRATE_INTERVAL_MS);
			}
		};
		setTimeout(tick, SLOW_HYDRATE_INTERVAL_MS);
	}

	async perform(serverId: string, request: HttpRequest): Promise<PiduxReply> {
		try {
			const reply = await this.commandService.executeCommand<PiduxReply>(BRIDGE_REQUEST_COMMAND, { serverId, request });
			if (!reply || typeof reply.status !== 'number') {
				return { status: 0, body: { error: 'the pidux extension did not answer' } };
			}
			return reply;
		} catch (err) {
			return { status: 0, body: { error: err instanceof Error ? err.message : String(err) } };
		}
	}

	publishPresence(serverId: string, frame: unknown): void {
		if (!this.knowsServer(serverId) || !frame) {
			return; // see the interface note: any extension can reach this command
		}
		// Not awaited and not surfaced: a beat nobody heard is corrected by the next
		// one, and a window whose daemon is down would otherwise log a rejection per
		// keystroke. The extension says whether the socket took it.
		void this.commandService.executeCommand<boolean>(BRIDGE_SEND_COMMAND, { serverId, frame })
			.then(taken => {
				if (taken === false) {
					this.logService.debug(`pidux: ${serverId} did not take a presence frame (no open socket)`);
				}
			}, err => this.logService.debug(`pidux: presence frame not sent to ${serverId}: ${err instanceof Error ? err.message : String(err)}`));
	}

	async hydrateTranscript(serverId: string, sessionId: string): Promise<void> {
		const state = this.getState();
		if (!state || !serverId || !sessionId) {
			return;
		}
		const reply = await this.perform(serverId, buildMessagesRequest(sessionId));
		const status = typeof reply?.status === 'number' ? reply.status : 0;
		if (status === 0 || status >= 400) {
			// Said out loud rather than left as a blank pane: the empty cause can only
			// tell "nothing said" from "the file is missing" if the read that failed is
			// on the record somewhere.
			const why = (reply?.body as { error?: string } | undefined)?.error ?? `HTTP status ${status}`;
			this.problem(`${serverId}: could not read the transcript of ${sessionId} (${why})`);
			return;
		}
		for (const entry of messageRowsToEntries(reply?.body)) {
			state.ingest(serverId, { type: 'message', session_id: sessionId, data: entry } satisfies Partial<HubEvent> as never);
		}
	}

	private problem(msg: string): void {
		this.problems.push(msg);
		this.logService.warn(`[pidux] ${msg}`);
		this._onDidChange.fire();
	}
}

registerSingleton(IPiduxService, PiduxService, InstantiationType.Delayed);
