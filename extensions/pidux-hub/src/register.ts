/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * register.ts — the extension's activation seam. The only file here that
 * imports "vscode" for wiring; every decision lives in the pure modules
 * (hubManager, remoteFsProvider, remoteLspBridge, lspChannel, fimCompletion)
 * and their node tests.
 *
 * What activation actually buys the user:
 *   pidux://   → a real FileSystemProvider (explorer, open, save with a CAS)
 *   language features for pidux:// documents, answered by a server the daemon owns
 *   inline completion against a configured OpenAI-compatible endpoint
 *   hub event subscriptions (presence/involved live in the workbench contrib)
 *   a status bar item that says which servers are up
 */
import * as vscode from 'vscode';
import { HubManager, type Server } from './hubManager.js';
import { registerProposalDiff } from './proposalDiff.js';
import { normalizeServerEntries, bridgeRequestError, querySuffix, readBulkReply } from './types.js';
import { ideUpdateRequest, updateBody } from './updateCheck.js';
import { PiduxFileSystemProvider, PiduxRoots, type PiduxServerRef } from './vscodeFsProvider.js';
import { registerPiduxSearch } from './remoteSearch.js';
import { registerRemoteTerminal } from './remoteTerminal.js';
import { PiduxLanguageFeatures, type LspServerSpec } from './vscodeLsp.js';
import { PiduxInlineCompletionProvider, type FimSettings } from './vscodeFim.js';
import {
  approximateTokens,
  piduxModelInformation,
  PIDUX_VENDOR,
  providerResponseParts,
} from './modelProvider.js';
import {
  assistantRowsFromRows, assistantRowFrom, historyLinesFrom, historyWindow, HISTORY_COMMAND, NEW_COMMAND, imagesFromRequest,
  runChatTurn,
  waitForReply,
  type ChatTarget,
  type TranscriptRow,
} from './chatParticipant.js';
import { chatFallbackTarget, conversationKey, freshApplies, type FreshAsk, keyFromText, fleetRows, newestChatSessionIn, promptableIds, pruneBindings, resolveBinding, shouldAskTheBox } from './chatSessions.js';
import { commandPickItems, commandsRequest, diffAgentCommands, parseDaemonCommands, planAgentCommands, type AgentCommand } from './daemonCommands.js';

const SCHEME = 'pidux';
const CONFIG_SECTION = 'pidux';

function readServers(cfg: vscode.WorkspaceConfiguration): PiduxServerRef[] {
  // The checking and the id folding live in types.ts, where they can be tested
  // without a workbench — and where the workbench's own parser matches them.
  return normalizeServerEntries(cfg.get<Partial<PiduxServerRef>[]>('servers', []));
}

function readLspServers(cfg: vscode.WorkspaceConfiguration): LspServerSpec[] {
  const raw = cfg.get<Record<string, Partial<LspServerSpec>>>('lsp.servers', {});
  const specs: LspServerSpec[] = [];
  for (const [language, spec] of Object.entries(raw ?? {})) {
    if (!spec || typeof spec.cmd !== 'string' || !spec.cmd.trim()) {
    	continue;
    }
    specs.push({
      cmd: spec.cmd.trim(),
      args: Array.isArray(spec.args) ? spec.args.filter((a): a is string => typeof a === 'string') : [],
      languages: Array.isArray(spec.languages) && spec.languages.length ? spec.languages : [language],
    });
  }
  return specs;
}

function readFim(cfg: vscode.WorkspaceConfiguration): FimSettings {
  return {
    enabled: cfg.get<boolean>('fim.enabled', false),
    endpoint: cfg.get<string>('fim.endpoint', '').replace(/\/+$/, ''),
    token: cfg.get<string>('fim.token', ''),
    model: cfg.get<string>('fim.model', ''),
    debounceMs: cfg.get<number>('fim.debounceMs', 90),
    maxTokens: cfg.get<number>('fim.maxTokens', 128),
    maxDocumentBytes: cfg.get<number>('fim.maxDocumentBytes', 1_000_000),
  };
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('pidux');
  context.subscriptions.push(output);
  const log = (msg: string, err?: unknown) => {
    const line = err ? `${msg}: ${err instanceof Error ? err.message : String(err)}` : msg;
    output.appendLine(line);
    // The output channel is invisible to a harness, a CI log and a bug report; the extension
    // host's console reaches all three, and a silent Chat pane is exactly the case where
    // "look in the Output panel" is not an answer.
    console.log(`pidux-hub: ${line}`);
  };

  // "View" on a change row: the proposal is shown here, because a text document
  // that exists only in memory is the extension host's to serve (proposalDiff.ts).
  registerProposalDiff(context);

  let servers = new Map<string, PiduxServerRef>();
  const lookup = (id: string) => servers.get(id);
  const cfg = () => vscode.workspace.getConfiguration(CONFIG_SECTION);

  const fetchImpl = (url: string, opts?: unknown) => fetch(url, opts as RequestInit);
  const webSocketCtor = (globalThis as { WebSocket?: unknown }).WebSocket as
    | (new (url: string, protocols?: string | string[]) => unknown)
    | undefined;

  const roots = new PiduxRoots(lookup, fetchImpl, (serverId, err) =>
    log(`server ${serverId} does not answer /api/fs/roots (piduxd too old?)`, err));

  const fsProvider = new PiduxFileSystemProvider({
    lookup,
    roots,
    fetch: fetchImpl,
    // A watch socket that dies takes exactly one feature with it — "someone else
    // edited this file" — and leaves no other trace, so say so.
    onError: (what, err) => log(what, err),
  });
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider(SCHEME, fsProvider, {
      // The daemon canonicalises and matches case on the server; treating the
      // tree as case-sensitive here is what stops the workbench merging
      // README.md with readme.md on a case-insensitive local volume.
      isCaseSensitive: true,
    }),
  );

  // Find in Files and Quick Open over the daemon's tree. Left unregistered, the
  // Search view answers "no results" for files that are plainly in the tree, and
  // "no results" is indistinguishable from the truth — which is why the provider
  // reports an unreachable daemon as a warning instead of an empty list.
  context.subscriptions.push(...registerPiduxSearch({
    lookup,
    roots,
    fetch: fetchImpl,
    onError: (what, err) => log(`search: ${what}`, err),
  }));

  // Built by a factory because pidux.lsp.servers is read live (see reload).
  const makeLanguageFeatures = () => new PiduxLanguageFeatures(
    {
      lookup,
      fetch: fetchImpl,
      WebSocketCtor: webSocketCtor,
      // The daemon says where its own roots are; a pidux:// path is absolute on
      // that machine, and the language server must be started in the exported
      // root that contains it — never a path invented from the URI alone.
      roots,
      onError: (what, err) => log(`language features: ${what}`, err),
    },
    readLspServers(cfg()),
  );
  let languageFeatures = makeLanguageFeatures();
  let languageFeaturesSub = languageFeatures.register();
  context.subscriptions.push(languageFeaturesSub);

  const fimProvider = new PiduxInlineCompletionProvider({
    fetch: fetchImpl,
    settings: () => readFim(cfg()),
    readFile: async (piduxUri: string) => {
      // From the buffer when the window already holds the file. Every sibling the
      // provider asks for is an open document by construction, and the current
      // file is too, so this path is what makes "free context, no extra round
      // trip" actually true — going through workspace.fs made one debounced burst
      // up to six HTTP reads, and it described the file as the daemon has it
      // rather than as the user is looking at it.
      const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === piduxUri);
      if (open) {
      	return open.getText();
      }
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.parse(piduxUri));
      return new TextDecoder().decode(bytes);
    },
    onError: (err) => log('inline completion failed (ignored)', err),
  });
  lastFimProvider = fimProvider;

  context.subscriptions.push(
    vscode.languages.registerInlineCompletionItemProvider(
      { scheme: SCHEME },
      fimProvider,
    ),
  );

  // ── the workbench bridge ─────────────────────────────────────────────────
  // The renderer cannot reach a daemon itself: its CSP is `default-src 'none'`
  // with no `connect-src`, so a WebSocket or fetch from that process is blocked
  // — which is why extensions own network access here. These command ids meet the
  // panels in src/vs/workbench/contrib/pidux/browser/piduxService.ts; none of
  // them is in package.json or the palette, they are an internal seam.
  const BRIDGE_FRAMES = 'pidux._bridge.frames';
  const BRIDGE_STATUS = 'pidux._bridge.status';
  const BRIDGE_REQUEST = 'pidux._bridge.request';
  const BRIDGE_HYDRATE = 'pidux._bridge.hydrate';
  const BRIDGE_SEND = 'pidux._bridge.send';
  const BRIDGE_UPDATE_CHECK = 'pidux._update.ideCheck';

  let bridgeWarned = false;
  const bridge = (command: string, ...args: unknown[]): Thenable<unknown> =>
    vscode.commands.executeCommand(command, ...args).then(undefined, (err) => {
      // The panels are a consumer, not a dependency. A workbench that has no
      // bridge (an older build, the contribution turned off) must not cost the
      // user the status bar, the explorer or saves — so one line, then silence.
      if (!bridgeWarned) {
        bridgeWarned = true;
        log(`panels are not listening on ${command}; hub continues anyway`, err);
      }
    });

  /**
   * A request against a configured server, signed with that server's bearer token, and only
   * for the routes the panels are allowed to ask for.
   *
   * The whitelist is not a courtesy: pidux._bridge.request hands this command's caller a
   * request signed with the user's token, and any extension can executeCommand. Creating a
   * session is on the list (the daemon owns what `cwd` means); reading one whole session row
   * is not, so the chat binding asks "is that session still here" of the fleet list instead.
   */
  const performFor = async (
    serverId: string,
    request: { method: string; path: string; query?: Record<string, string | number>; body?: unknown },
  ): Promise<{ status: number; body: unknown }> => {
    const srv = servers.get(serverId);
    if (!srv) {
      return { status: 0, body: { error: `unknown server ${serverId}` } };
    }
    const refused = bridgeRequestError(request);
    if (refused) {
      return { status: 0, body: { error: refused } };
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${srv.token}`,
      'Content-Type': 'application/json',
    };
    // Same headers rest() sends: without them the explorer works behind Cloudflare
    // Access while every panel request 403s, and a 403 here looks like an empty
    // server rather than a refused one.
    if (srv.cfAccessClientId) {
      headers['CF-Access-Client-Id'] = srv.cfAccessClientId;
    }
    if (srv.cfAccessClientSecret) {
      headers['CF-Access-Client-Secret'] = srv.cfAccessClientSecret;
    }
    let res: Response;
    try {
      // A daemon that accepts the TCP connection and never answers (half-open VPN,
      // asleep tunnel) would otherwise hang this await forever, and hydrate awaits
      // the servers in order — one zombie would keep every later server's panels
      // empty. A refused request and a timed-out one both come back as status 0 so
      // the panel can say so.
      res = await fetchImpl(srv.baseUrl + request.path + querySuffix(request.query), {
        method: request.method,
        headers,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      return { status: 0, body: { error: `${request.method} ${request.path}: ${String((err as Error)?.message ?? err)}` } };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    return { status: res.status, body };
  };

  /**
   * One of the daemon's fleet-wide list routes, as the array the panels fold, or
   * `undefined` when nobody answered. The two must stay distinguishable: an empty list is
   * the daemon saying it holds nothing, which closes whatever the pane was showing, while
   * `undefined` means nobody said anything and the screen must be left alone.
   *
   * A daemon older than these routes 404s them. That must not cost the person their review
   * queue, so this falls back to the per-session routes it replaced — the same answers at the
   * old price, which is what an app running ahead of its daemon deserves.
   */
  const bulkFor = async (serverId: string, path: string, key: string): Promise<unknown[] | undefined> => {
    const res = await performFor(serverId, { method: 'GET', path });
    const read = readBulkReply(key, res.status, res.body);
    if (read.kind === 'fallback') {
      return perSessionFor(serverId, key);
    }
    if (read.kind === 'unknown') {
      log(`${path}: said ${read.status}`, res.body);
      return undefined;
    }
    return read.items;
  };

  /**
   * The old way: ask every session on its own, only for a daemon with no fleet-wide route.
   * This is the loop that cost a real box over a thousand requests, so it stays off the fast
   * path and is never chosen when the daemon can answer in one call.
   */
  const perSessionFor = async (serverId: string, key: string): Promise<unknown[] | undefined> => {
    const listed = await performFor(serverId, { method: 'GET', path: '/api/sessions' });
    if (!Array.isArray(listed.body)) {
      return undefined;
    }
    const rows = listed.body as Array<{ id?: unknown; mode?: unknown }>;
    const out: unknown[] = [];
    for (const row of rows) {
      if (typeof row?.id !== 'string') {
        continue;
      }
      // Only a hosted session can be blocked on us; an attached one answers its own prompts
      // in the TUI it was started in.
      if (key === 'dialogs' && typeof row.mode === 'string' && row.mode !== 'hosted') {
        continue;
      }
      const one = await performFor(serverId, { method: 'GET', path: `/api/sessions/${encodeURIComponent(row.id)}/${key}` });
      if (one.status === 404) {
        // The daemon has neither the fleet-wide nor the per-session route for this, so
        // nobody has answered — and [] here would tell the pane to close a blocked agent's
        // question off the screen. Refuse to guess.
        return undefined;
      }
      if (one.status < 200 || one.status >= 300) {
        log(`session ${row.id}: /${key} said ${one.status}`, one.body);
        continue;
      }
      const items = Array.isArray(one.body) ? one.body : (one.body as { [k: string]: unknown } | undefined)?.[key];
      for (const item of Array.isArray(items) ? items : []) {
        if (item && typeof item === 'object') {
          // The per-session routes never had to name their owner; the pane needs it to put
          // the thing on the right session's strip.
          out.push({ ...(item as Record<string, unknown>), session_id: row.id });
        }
      }
    }
    return out;
  };

  /**
   * The hub's state in the words the workbench's link model accepts. One place
   * on purpose: the push and the hydrate reply used to word it separately, and
   * two paths that can disagree about "connected" is a panel that flickers.
   */
  const bridgeLink = (serverId: string): 'connected' | 'reconnecting' | 'down' => {
    const st = hub?.getState(serverId) ?? 'idle';
    return st === 'connected' ? 'connected' : st === 'disconnected' ? 'down' : 'reconnecting';
  };

  /**
   * Tell the panels what each socket claims, so a badge can say "reconnecting".
   * Edge-triggered: it fires when a state changes, which is why the hydrate
   * reply carries `link` as well — a window that registered its bridge handler
   * after this last fired would otherwise sit on "reconnecting" for its whole
   * life while the daemon counted the socket as connected.
   */
  const pushStatus = () => {
    for (const s of servers.values()) {
      void bridge(BRIDGE_STATUS, { serverId: s.id, link: bridgeLink(s.id) });
    }
  };

  // ── hub + status bar ──────────────────────────────────────────────────────
  let hub: HubManager | undefined;
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
  status.command = 'pidux.showStatus';
  context.subscriptions.push(status);

  const renderStatus = () => {
    const list = [...servers.values()];
    if (list.length === 0) {
      status.text = '$(cloud) pidux: no servers';
      status.tooltip = 'Add entries to the pidux.servers setting.';
      status.show();
      return;
    }
    const up = list.filter((s) => hub?.getState(s.id) === 'connected').length;
    status.text = `$(cloud) pidux ${up}/${list.length}`;
    status.tooltip = list
      .map((s) => `${s.name}: ${hub?.getState(s.id) ?? 'idle'}`)
      .join('\n');
    status.show();
  };

  const startHub = () => {
    hub?.stop();
    if (!webSocketCtor || servers.size === 0) {
      hub = undefined;
      renderStatus();
      return;
    }
    const entries: Server[] = [...servers.values()].map((s) => ({
      id: s.id,
      name: s.name,
      baseUrl: s.baseUrl,
      token: s.token,
      cfAccessClientId: s.cfAccessClientId,
      cfAccessClientSecret: s.cfAccessClientSecret,
    }));
    hub = new HubManager({
      // The daemon sends nothing while the hub is idle, so without this the
      // badge would keep whatever it said before the socket came up.
      onState: () => { renderStatus(); pushStatus(); },
      servers: entries,
      WebSocketCtor: webSocketCtor as never,
      fetch: fetchImpl,
    });
    // One subscriber, not one per server: subscribe() receives every server's
    // events, so subscribing per server re-rendered the bar N times per frame.
    hub.subscribe((event, serverId) => {
      if (event.type === 'ping' || event.type === 'pong') {
      	return;
      }
      renderStatus();
      // The same subscriber list serves both consumers: the status bar repaints
      // here and the panels get the frame, so one socket still means one fan-out.
      void bridge(BRIDGE_FRAMES, { serverId, event });
    });
    hub.start();
    renderStatus();
  };

  const reload = () => {
    servers = new Map(readServers(cfg()).map((s) => [s.id, s]));
    roots.forget();
    for (const id of servers.keys()) {
      // Warm the cache so the first click in the explorer does not pay for it,
      // and surface a bad URL now rather than on the first save.
      void roots.of(id).catch((err) => log(`roots for ${id}`, err));
    }
    // Which languages get a completion provider, and which command backs each
    // one, both come from pidux.lsp.servers — reading them only at activation
    // meant editing a server's cmd needed a window reload with no hint why.
    languageFeaturesSub.dispose();
    languageFeatures = makeLanguageFeatures();
    languageFeaturesSub = languageFeatures.register();
    context.subscriptions.push(languageFeaturesSub);
    startHub();
  };

  context.subscriptions.push(
    // workbench → extension: run a request the panels built but cannot send.
    vscode.commands.registerCommand(BRIDGE_REQUEST, (args: { serverId?: unknown; request?: unknown }) =>
      performFor(String(args?.serverId ?? ''), (args?.request ?? {}) as { method: string; path: string; body?: unknown })),
    // …and the session list, returned as rows the panels fold as `session`
    // frames: hydration goes through the same reducer as a live join, so the
    // two cannot disagree about what "running" means.
    vscode.commands.registerCommand(BRIDGE_HYDRATE, async (args: { serverId?: unknown }) => {
      const serverId = String(args?.serverId ?? '');
      const reply = await performFor(serverId, { method: 'GET', path: '/api/sessions' });
      // The row is the daemon's JSON, so the fields this file touches are named rather than
      // widened.
      const sessions = Array.isArray(reply.body) ? (reply.body as Array<{ id?: unknown }>) : [];
      // Changes, cards and blocked questions come too. The hub has no replay, so a window
      // opened after a turn happened would show no pending review at all — and "there is
      // nothing to review" is the most expensive wrong thing a review panel can say. A
      // component delta and a `session_ui` frame both reach only whoever is connected at that
      // instant, and a declarative UI that only exists if you happened to be watching is not
      // a UI.
      //
      // One request each rather than one per session, and the three at once. The per-session
      // loop was written for a daemon holding a handful of sessions; on a real person's box
      // the sweep has adopted every pi session in ~/.pi/agent/sessions as a history row, and
      // one window's first paint cost three sequential requests for each of 371 of them —
      // minutes of an empty panel, which is indistinguishable from a broken product.
      //
      // A reply can be `undefined` rather than an empty list, and that difference is the
      // point: a route that 404s because the daemon is older than the app must not be
      // reported to the person as "nothing is waiting". See dialogsFromReply.
      const [changes, components, pending] = await Promise.all([
        bulkFor(serverId, '/api/changes', 'changes'),
        bulkFor(serverId, '/api/components', 'components'),
        bulkFor(serverId, '/api/dialogs', 'dialogs'),
      ]);
      // Each record is the child's own, id included — that id is what an answer has to echo
      // back — and carries the session_id the daemon stamped on it, because a question or a
      // card with no owner cannot be put on the right strip.
      // `link` travels with the rows so the link state is level-triggered: the
      // window asks, so it cannot miss the one push that said "connected".
      //
      // And so does the reason a hydrate failed. Dropping the body here meant the
      // pane could only ever say "status no response" for a TLS handshake against a
      // plain-HTTP daemon, a rotated token and an unknown server alike — three
      // different faults wearing one message, none of them actionable.
      const failed = reply.status < 200 || reply.status >= 300;
      return {
        sessions,
        changes,
        components,
        dialogs: pending === undefined ? undefined : pending,
        status: reply.status,
        body: failed ? (reply.body ?? { error: 'the daemon did not answer' }) : undefined,
        link: bridgeLink(serverId),
      };
    }),
    // workbench → extension: say something back. Presence beats are the only frame
    // a window has to send — the other windows cannot draw this person's viewport
    // otherwise — and the socket is the hub's, never a second one the panels opened.
    // Configured-server-only, same rule as every other bridge command: the socket
    // carries that server's token, and any extension can executeCommand.
    vscode.commands.registerCommand(BRIDGE_SEND, (args: { serverId?: unknown; frame?: unknown }) => {
      const serverId = String(args?.serverId ?? '');
      const frame = args?.frame as { type?: unknown; session_id?: unknown } | undefined;
      // Only a presence beat, and only one that can be routed. Any extension can
      // executeCommand, and this command writes to a socket carrying the user's
      // bearer token, so the shape is checked rather than trusted — the same reason
      // pidux._bridge.request has a route whitelist instead of a proxy.
      if (!servers.has(serverId) || frame?.type !== 'presence' || typeof frame.session_id !== 'string') {
        return false;
      }
      return hub?.publish(serverId, frame) ?? false;
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(BRIDGE_UPDATE_CHECK, async (args?: { serverId?: unknown }) => {
      // The workbench owns the decision — it is the only thing that knows which
      // build it is running — and this is the transport, because the token and the
      // real platform both live on this side of the bridge.
      const serverId = String(args?.serverId ?? '');
      if (!servers.has(serverId)) {
        return { checkError: `no configured server named ${serverId || '(none)'}` };
      }
      const res = await performFor(serverId, ideUpdateRequest(process.platform, process.arch));
      return updateBody(res.status, res.body);
    }),
    vscode.commands.registerCommand('pidux.refresh', async () => {
      roots.forget();
      for (const id of servers.keys()) {
        try {
          log(`${id}: ${JSON.stringify(await roots.of(id))}`);
        } catch (err) {
          log(`${id}: roots unavailable`, err);
        }
      }
      renderStatus();
      // The one path that re-asks a daemon that answered nothing last time (see
      // refreshAgentCommands for why the tick alone does not).
      void refreshAgentCommands(true).catch((err) => log('agent commands could not be refreshed', err));
    }),
    vscode.commands.registerCommand('pidux.chat.newAgent', async () => {
      // "Talk to somebody else" has to be findable in F1. It exists as a Chat slash command as
      // well, and that route works — the four built-ins are declared in package.json's
      // chatParticipants, declared names do arrive as `request.command` in the packaged app, and
      // requirements 16/N7 records the closed investigation (the cause was a manifest, not the
      // send). This command exists anyway because a slash command is only discoverable by someone
      // who already knows it exists: a person stuck in a remembered conversation needs a way out
      // they can find by searching for "new", not one they have to be told about. The pane
      // otherwise keeps answering with the agent it already chose, however many messages they send.
      //
      // The nuance worth knowing before adding rows: an *undeclared* name is not a subcommand at
      // all. chatRequestParser leaves it in the prompt text with `request.command` undefined, so
      // the daemon's own commands reach the agent as typed text and are offered through the
      // pidux.commands.run QuickPick rather than the participant's "/" list (which only the static
      // manifest feeds).
      const key = lastConversationKey;
      if (key) {
        const store = { ...context.workspaceState.get<Record<string, ChatTarget>>(CHAT_BINDINGS_KEY, {}) };
        delete store[key];
        await context.workspaceState.update(CHAT_BINDINGS_KEY, store);
      }
      await context.workspaceState.update(CHAT_SLOT_KEY, undefined);
      freshAsk = { key: key ?? '', at: Date.now(), anyKey: true };
      log(`chat /new via the palette: forgot ${key ? 'this conversation and' : ''} the agent this window was having`);
      await vscode.commands.executeCommand('workbench.action.chat.focusInput');
      return key !== undefined;
    }),
    vscode.commands.registerCommand('pidux.showStatus', async () => {
      const picked = await vscode.window.showInformationMessage(
        `pidux: ${[...servers.values()].map((s) => `${s.name} (${hub?.getState(s.id) ?? 'idle'})`).join(', ') || 'no servers configured'}`,
        'Refresh roots',
        'Open settings',
      );
      if (picked === 'Refresh roots') {
      	await vscode.commands.executeCommand('pidux.refresh');
      }
      if (picked === 'Open settings') {
      	await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:pidux.pidux-hub');
      }
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration(CONFIG_SECTION)) {
      	return;
      }
      fimProvider.rebuild();
      reload();
    }),
  );

  reload();
  log(`activated: ${servers.size} server(s), ${readLspServers(cfg()).length} language server spec(s), fim ${fimProvider.active ? 'on' : 'off'}`);

  // Dev-only self-check: `PIDUX_SMOKE=1` runs this extension's own assertions
  // against the daemon in settings and writes the verdict to PIDUX_SMOKE_OUT.
  // It is deliberately not --extensionTestsPath: that route needs vscode's
  // smoke-driver payload, and this drives the identical paths — real
  // activation, real provider registrations, real daemon — from the inside.
  // ── chat participant ──────────────────────
  //
  // @pidux is the conversation surface: the Chat view is vscode's own, and this
  // is what makes it talk to a daemon session instead of to Copilot. Two things
  // are worth knowing about the shape of this:
  //
  //   * which session the words go to is the workbench's answer, not ours — the
  //     extension host has no view of what Mission Control has selected, so it
  //     asks (and gets null when nothing is picked, which the turn logic turns
  //     into a sentence rather than a silent no-op).
  //   * one turn is one message. The daemon has no token-level stream: a
  //     `message` event carries a finished message, and the transcript route
  //     carries the same bytes if the frame is missed while the socket is busy
  //     reconnecting.
  // ── chat model provider ──────────────────────
  //
  // The widget refuses to invoke a participant until a model is selected for that
  // mode, and a Copilot-free product has no model provider at all — so every turn
  // died at "Language model unavailable" before our handler was called. This is
  // the one entry the picker needs. It answers no tokens (./modelProvider.ts
  // explains why that is the whole point), so the daemon session stays the only
  // thing that can produce an answer.
  const modelsChanged = new vscode.EventEmitter<void>();
  const modelProvider: vscode.LanguageModelChatProvider = {
    provideLanguageModelChatInformation: () => [piduxModelInformation()],
    // The Chat widget asks for the list once and keeps the answer. A window whose Chat view
    // was built before this extension activated therefore holds an empty list forever, and a
    // pane with no model draws the person's request and never dispatches it — a chat that
    // silently ignores them, with nothing in the window to say why. Announcing the list after
    // registration is what closes that race; which side of it a given window lands on is why
    // the same build answered in one run and swallowed the message in the next.
    onDidChangeLanguageModelChatInformation: modelsChanged.event,
    provideLanguageModelChatResponse: async () => {
      // No tokens, on purpose — see ./modelProvider.ts: the daemon session is the
      // only thing in this product that answers. Must still be a Thenable<void>.
      //
      // An earlier version threw when no pidux session was aimed, intending to
      // replace a silent blank with a message. Measured, it did the opposite: the
      // workbench stopped trusting the provider and every turn — including aimed
      // ones — came back "Language model unavailable". A provider that refuses is
      // worse than one that yields nothing, because it takes the whole product
      // down with it. Keep this method total; guide the user from the participant.
      providerResponseParts();
    },    provideTokenCount: (_model, text) =>
      Promise.resolve(approximateTokens(typeof text === 'string' ? text : JSON.stringify(text))),
  };
  context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider(PIDUX_VENDOR, modelProvider), modelsChanged);
  modelsChanged.fire();

  /**
   * Which session a Chat conversation is talking to, remembered across window reloads.
   *
   * vscode gives a participant the conversation's history and nothing else — no id — so the
   * first sentence the person typed is its name (see chatSessions.ts). Come back to a
   * reloaded window and the same name finds the same daemon session, which is the difference
   * between a chat that resumes and a pane that restarts the conversation with an agent that
   * has never heard of you.
   */
  const CHAT_BINDINGS_KEY = 'pidux.chat.bindings';
  /**
   * What this window's Chat pane is having, remembered on its own. A conversation is usually
   * found by the sentence it opened with; after a window reload vscode hands the participant an
   * empty history, so there is no sentence to ask about and the slot is the only thing that can
   * return the person to the agent they were talking to.
   */
  const CHAT_SLOT_KEY = 'pidux.chat.slot';

  const chatSessionName = (said: string): string => {
    const text = said.replace(/\s+/g, ' ').trim();
    return text ? text.slice(0, 48) : 'chat';
  };

  /** The conversation as vscode sees it: the only handle a participant gets on its own past. */
  const historyOf = (c: unknown): readonly { readonly prompt?: unknown }[] => {
    const history = (c as { readonly history?: unknown } | undefined)?.history;
    return Array.isArray(history) ? history as readonly { readonly prompt?: unknown }[] : [];
  };

  const chatTarget = async (): Promise<ChatTarget | null> => {
    try {
      const got: unknown = await vscode.commands.executeCommand('pidux.chat.target');
      const t = got as ChatTarget | null;
      return t && typeof t.serverId === 'string' && typeof t.sessionId === 'string' ? t : null;
    } catch {
      // No workbench to ask (a unit test, or a window without the contribution).
      return null;
    }
  };

  // Set by `/new`, and owned by the conversation that asked for it. A bare boolean was spent by
  // whoever typed next: a second Chat tab's message could swallow the ask, and reading the
  // transcript (`/history`) could spend it, so `/new` followed by `/history` handed the person back
  // the very agent they had fled — permanently, because the read also re-persisted the binding.
  // It expires, because a `/new` typed in a tab that has not spoken yet has no key to match, and a
  // stale ask should die rather than ambush some later message with an agent it never chose.
  let freshAsk: FreshAsk | undefined;
  // The conversation this window's Chat pane last sent a message in. The palette's "New Chat Agent"
  // has to know which conversation to stop remembering, and a command invoked from F1 is given no
  // chat context to read — the participant is the only thing that ever sees one.
  let lastConversationKey: string | undefined;
  const resolveChatTarget = async (
    history: readonly { readonly prompt?: unknown }[],
    said: string,
    opts?: { readonly record?: boolean; readonly consumeFresh?: boolean },
  ): Promise<ChatTarget | null> => {
    const key = conversationKey(history) || keyFromText(said);
    if (opts?.record !== false) { lastConversationKey = key; }
    const fresh = opts?.consumeFresh !== false && freshApplies(freshAsk, key, Date.now());
    if (fresh) { freshAsk = undefined; }
    // `started` is asked of the turns *before* this one. vscode puts the turn being answered in
    // `context.history` too, and a first message counted as a conversation already under way is
    // a chat that can never join the session the person clicked — it gets a fresh agent, or none
    // at all, which is what the first run of this proof caught.
    const store = context.workspaceState.get<Record<string, ChatTarget>>(CHAT_BINDINGS_KEY, {});
    const remembered = key ? store[key] : undefined;
    const slot = context.workspaceState.get<ChatTarget | undefined>(CHAT_SLOT_KEY, undefined);

    // One fleet list per server, asked once per turn, answers "is that session still here"
    // for both records at once. The alternative — a request per session per keystroke — is how
    // the panels used to hydrate, and it is the price nobody should pay for a doubt.
    const fleets = new Map<string, Promise<Set<string> | undefined>>();
    const idsOn = (serverId: string): Promise<Set<string> | undefined> => {
      let known = fleets.get(serverId);
      if (!known) {
        known = (async () => {
          const listed = await performFor(serverId, { method: 'GET', path: '/api/sessions' });
          // The shape, the status and the mode all matter and all were ignored once. See
          // promptableIds: a reply read wrongly is a conversation whose agent is declared dead.
          return promptableIds(listed.body, listed.status);
        })();
        fleets.set(serverId, known);
      }
      return known;
    };

    // A pidux workspace folder is `pidux://<server>/<path>`, and its `fsPath` is `/beta/repo`
    // — a directory on nobody's machine. Asking the daemon there for a new session gets a
    // refusal, and the empty-state "ask about this workspace" answers with silence, so the
    // scheme's authority and path are read for what they are.
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    const fallback = folder
      ? chatFallbackTarget({ scheme: folder.scheme, authority: folder.authority, path: folder.path }, [...servers.keys()])
      : null;

    // `undefined` from the fleet list means nobody answered, and an unanswered question keeps the
    // binding rather than burying it.
    const knownForRemembered = remembered ? await idsOn(remembered.serverId) : undefined;
    const rememberedAlive = remembered && knownForRemembered ? knownForRemembered.has(remembered.sessionId) : undefined;
    const knownForSlot = slot ? await idsOn(slot.serverId) : undefined;
    const slotAlive = slot && knownForSlot ? knownForSlot.has(slot.sessionId) : undefined;

    const aim = await chatTarget();
    // A clicked rail row is an intention, not a guarantee that anybody is home to answer it: the
    // sweep adopts every transcript on the box as a `history` row, and a prompt to one is a 409
    // forever. Aimed at such a row, the chat would sit refusing every message the person types.
    // When the fleet list says the aimed-at session cannot be prompted, the chat starts its own
    // agent in the folder instead — which is the outcome the row was clicked to reach.
    const knownAim = aim ? await idsOn(aim.serverId) : undefined;
    const aimUsable = aim && knownAim && !knownAim.has(aim.sessionId) ? null : aim;
    if (aim && !aimUsable) {
      log(`chat ignores the aimed session ${aim.sessionId}: the daemon holds its record but no process behind it`);
    }
    const started = history.length === 0; // of the turns *before* this one — see the caller
    const r0 = resolveBinding({ binding: remembered, bindingAlive: rememberedAlive, slot: fresh ? undefined : slot, slotAlive, aim: aimUsable, started, fresh });

    // The window's own note of which agent its Chat pane was having lives in workspace storage,
    // which vscode writes lazily: a window that is reloaded — or killed, which is what a crash
    // does — comes back without it. Coming back without it meant starting a *fresh* agent, and the
    // person watched the conversation they were in stop knowing what they had said, with nothing on
    // screen saying so. The box already records which agents exist and the directory each was
    // started in, so that is the durable copy of the fact, and it is consulted only when the note
    // is missing AND nothing better has been decided: an aimed-at row that can answer is what the
    // person is looking at and outranks this, and `/new` is the exit, honoured once.
    let r = r0;
    const box = fallback; // narrowed once: the folder's box is the only one a chat may start an agent on
    if (box && shouldAskTheBox({ kind: r0.kind, fresh, hasSlot: !!slot, hasFolder: true })) {
      const listed = await performFor(box.serverId, { method: 'GET', path: '/api/sessions' });
      const rows = fleetRows(listed.body, listed.status);
      const durable = rows ? newestChatSessionIn(rows, box.cwd, box.serverId) : null;
      if (durable) {
        log(`chat returns to ${durable.sessionId}: the window had no note of its agent, the daemon does`);
        r = resolveBinding({ binding: remembered, bindingAlive: rememberedAlive, slot: durable, slotAlive: true, aim: aimUsable, started });
      }
    }
    const keep = async (binding: ChatTarget) => {
      // A read of the transcript is not a turn: it has no business rewriting who the conversation is
      // having, which is how a `/history` could put a fled agent back in the binding.
      if (opts?.record === false) { return; }
      if (key) {
        store[key] = binding;
        // Awaited rather than fired. A second message that arrives before the record lands reads
        // "no binding", starts a second agent for the same conversation, and leaves the first one
        // running with nobody left to reap it.
        await context.workspaceState.update(CHAT_BINDINGS_KEY, pruneBindings(store));
      }
      if (slot?.sessionId !== binding.sessionId || slot?.serverId !== binding.serverId) {
        // The slot is what a reloaded window comes back to, so it is written whenever the chat
        // moves — and only then, because a storage write on every message buys nothing.
        await context.workspaceState.update(CHAT_SLOT_KEY, binding);
      }
    };

    if (r.kind !== 'create') {
      if (key && !remembered) {
        log(`chat is having ${r.binding.sessionId} on ${r.binding.serverId} — ${r.why}`);
      }
      await keep(r.binding);
      return r.binding;
    }

    const cwd = fallback?.cwd;
    const serverId = fallback?.serverId ?? '';
    if (!cwd || !serverId) {
      log(`chat could not start a session: ${r.why} (${cwd ? 'folder ok' : 'no folder opened'}, server ${serverId || 'none'})`);
      void vscode.window.showWarningMessage(cwd
        ? 'pidux: no daemon is connected, so this chat has nowhere to run.'
        : 'pidux: open a folder before starting a chat — the agent needs a directory to work in.');
      // Not `aim`: that is the row the rail happens to be pointing at, and sending a chat's
      // half-finished question to an unrelated agent is the failure this file exists to prevent.
      return null;
    }
    const made = await performFor(serverId, {
      method: 'POST',
      path: '/api/sessions',
      body: { cwd, name: chatSessionName(said || (key.split('\u0000')[1] ?? 'chat')) },
    });
    const body = made.body as { id?: unknown; session?: { id?: unknown } } | undefined;
    const created = { serverId, sessionId: String(body?.id ?? body?.session?.id ?? '') };
    if (made.status < 200 || made.status >= 300 || !created.sessionId) {
      log(`chat could not start a session (status ${String(made.status)}) — ${r.why}`);
      void vscode.window.showWarningMessage(`pidux: the daemon would not start a session for this chat (status ${String(made.status)}).`);
      return null; // as above — an unrelated agent is worse than none
    }
    await keep(created);
    log(`chat started ${created.sessionId} in ${cwd} — ${r.why}`);
    return created;
  };
  // `vscode.chat` is missing entirely on a build whose Chat contribution did not
  // load, and a participant that fails to register leaves the user with an empty
  // auxiliary bar and no explanation. Both cases say so rather than going quiet.
  const chatApi: typeof vscode.chat | undefined = (vscode as unknown as { chat?: typeof vscode.chat }).chat;
  if (!chatApi) {
    log('vscode.chat is unavailable — no @pidux participant');
    void vscode.window.showWarningMessage('pidux: the Chat API is not available in this window, so @pidux is not registered.');
  } else {
    try {
  /**
   * The assistant texts already stored for a session, plus a progress line saying
   * what the read actually returned. The line matters: "Waiting for the agent…" on
   * its own could mean the agent is thinking, the daemon is unreachable, or the
   * transcript came back and every row was ignored — and those want different fixes.
   */
  let chatProgress: ((text: string) => void) | undefined;
  let transcriptReads = 0;
  const readTranscriptRows = async (t: ChatTarget): Promise<TranscriptRow[]> => {
    const res = await performFor(t.serverId, {
      method: 'GET',
      path: `/api/sessions/${encodeURIComponent(t.sessionId)}/messages`,
      query: { limit: 50 },
    });
    transcriptReads++;
    const texts = assistantRowsFromRows(res.body);
    chatProgress?.(`Waiting for the agent… (${String(transcriptReads)} transcript reads, last status ${String(res.status)}, ${String(Array.isArray(res.body) ? res.body.length : 0)} rows, ${String(texts.length)} answers)`);
    return texts;
  };

  const chatParticipant = chatApi?.createChatParticipant('pidux.agent', async (request, chatContext, stream, token) => {
      // First line of the handler. A Chat pane that swallows a message is silent about whether
      // the request ever arrived, and that distinction decides which of the causes it is.
      log(`chat request: ${request.command ?? 'prompt'}, ${String(request.prompt?.length ?? 0)} chars, ${String(request.references?.length ?? 0)} references`);
      if (request.command === HISTORY_COMMAND) {
        // pidux: "show me the conversation so far". The daemon holds the only
        // record of it — vscode chat sessions carry no pidux session id, and this
        // build declares the proposed chatSessionsProvider API without ever wiring
        // registerChatSessionProvider into the extension host, so an extension
        // cannot hand the Chat view a session of its own. The participant is the
        // supported way to put content in that pane, so the daemon's real rows are
        // rendered verbatim rather than a placeholder standing in for them.
        const target = await resolveChatTarget(historyOf(chatContext), '', { record: false, consumeFresh: false });
        if (!target) {
          stream.markdown('Pick a session in the pidux panel first, then ask for its history.');
          return;
        }
        const res = await performFor(target.serverId, {
          method: 'GET',
          path: `/api/sessions/${encodeURIComponent(target.sessionId)}/messages`,
          query: { limit: 200 },
        });
        const all = historyLinesFrom(res.body);
        if (!all.length) {
          stream.markdown('Nothing recorded for this session yet.');
          return;
        }
        const { shown, omitted } = historyWindow(all);
        if (omitted > 0) {
          stream.markdown(`_${String(omitted)} earlier messages not shown._`);
        }
        for (const line of shown) {
          stream.markdown(line.who === 'you' ? `**you** ${line.text}` : `**agent** ${line.text}`);
        }
        return;
      }
      if (request.command === NEW_COMMAND) {
        // The only way a person can say "not this agent", since a new Chat tab looks exactly
        // like a reloaded one from where the participant sits: both arrive with no history.
        const dropping = conversationKey(historyOf(chatContext)) || keyFromText(request.prompt ?? '');
        const kept: Record<string, ChatTarget> = {};
        for (const [existing, value] of Object.entries(context.workspaceState.get<Record<string, ChatTarget>>(CHAT_BINDINGS_KEY, {}))) {
          if (existing !== dropping) {
            kept[existing] = value;
          }
        }
        void context.workspaceState.update(CHAT_BINDINGS_KEY, kept);
        void context.workspaceState.update(CHAT_SLOT_KEY, undefined);
        freshAsk = { key: dropping ?? '', at: Date.now() }; // the next message must not be handed back the agent it just left
        log(`chat /new: forgot ${dropping ? 'this conversation and' : ''} the agent this window was having`);
        stream.markdown('Next message goes to a fresh agent in this folder.');
        return;
      }
      await runChatTurn(
        {
          target: () => {
            const said = request.prompt ?? '';
            // Everything except the turn being answered — see `started` in resolveChatTarget.
            const prior = historyOf(chatContext).filter((turn) => String(turn.prompt ?? '') !== said);
            return resolveChatTarget(prior, said);
          },
          prompt: (t, text, images) =>
            performFor(t.serverId, {
              method: 'POST',
              path: `/api/sessions/${encodeURIComponent(t.sessionId)}/prompt`,
              // images ride the same field the Android app uses, so a picture means
              // the same thing whichever client sent it.
              body: images && images.length ? { text, images } : { text },
            }),
          // `/involved` and `/auto` instead of chat modes: vscode never tells a
          // participant which mode is selected (modes only filter the @ list), but
          // it does deliver `request.command`.
          setMode: (t, mode) =>
            performFor(t.serverId, {
              method: 'PUT',
              path: `/api/sessions/${encodeURIComponent(t.sessionId)}/mode`,
              body: { execution_mode: mode, involved_strategy: 'virtual' },
            }),
          readTranscriptRows: (t) => readTranscriptRows(t),
          awaitReply: (t, isCancelled, baseline) =>
            waitForReply({
              // Captured before the prompt went out. Taking it here instead would
              // file a fast agent's answer under "already here" and wait forever on
              // a session that had answered.
              baselineRows: baseline,
              onMessage: (emit) =>
                hub?.subscribe((event, serverId) => {
                  if (serverId !== t.serverId) {
                    return;
                  }
                  const row = assistantRowFrom(event, t.sessionId);
                  if (row) {
                    emit(row);
                  }
                }) ?? (() => undefined),
              readAssistantRows: () => readTranscriptRows(t),
              isCancelled,
              now: () => Date.now(),
              sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
            }),
        },
        request.prompt,
        request.command,
        {
          progress: (value) => {
            chatProgress = (text) => stream.progress(text);
            stream.progress(value);
          },
          markdown: (value) => stream.markdown(value),
        },
        () => token.isCancellationRequested,
        imagesFromRequest(request.references));
    });
    chatParticipant.iconPath = new vscode.ThemeIcon('rocket');
  context.subscriptions.push(chatParticipant);
  log('@pidux participant registered');
  } catch (err) {
    log('chat participant could not be registered', err);
    void vscode.window.showWarningMessage(
      `pidux: the chat participant could not be registered (${err instanceof Error ? err.message : String(err)}).`,
    );
    }
  }


  // ── a shell on the daemon ───────────────────────────────
  //
  // The window's files are on another machine, so the shell that belongs beside them has to be
  // there too; a local one in that window is not a degraded terminal but a wrong one. The token is
  // used here rather than through the bridge on purpose — see remoteTerminal.ts.
  registerRemoteTerminal(context, {
    servers: () => [...servers.values()],
    log,
    // The row the person clicked, not the folder the window happens to hold: the daemon started
    // that session and knows which directory it lives in.
    selectedSession: async () => {
      const aim = await chatTarget();
      return aim ? { serverId: aim.serverId, sessionId: aim.sessionId } : undefined;
    },
  });

  // ── the agent's own slash commands ────────────────────────────────────────
  //
  // The session's agent advertises what it takes (`GET /api/sessions/{id}/commands`: pi's
  // discovered commands plus the built-ins the daemon maps), and until now nothing asked,
  // so a command the person did not already know to type was unreachable. Asking turns the
  // answer into commands that send exactly the bytes typing `/name` in the Chat pane sends —
  // the participant's own prompt route, so the agent cannot tell the two apart.
  //
  // shortcut: a palette *row* needs a contributed title (package.json `commands` or a
  // CommandPalette menu item) and this file can create neither, and extHost.api.impl.ts's
  // registerCommand drops the options argument, so what is registered here is invocable by
  // id and bindable today and becomes a listed entry the moment either gains the metadata.
  let agentCommands: AgentCommand[] = [];
  const agentCommandSubs = new Map<string, vscode.Disposable>();
  // Which session the registered set was read for, and which read is in flight. Both stop a
  // 4s tick turning into a request per tick.
  let agentCommandsAim: string | undefined;
  let agentCommandsFetch: string | undefined;
  // Whether the last ask was an *answer*. "This agent takes no slash commands" and "the daemon
  // said nothing" are different facts and the person acts on them differently — one means the
  // feature is empty, the other means their daemon is unreachable. parseDaemonCommands keeps them
  // apart; the message has to as well.
  let agentCommandsAnswered = false;

  const forgetAgentCommands = () => {
    for (const sub of agentCommandSubs.values()) {
      sub.dispose();
    }
    agentCommandSubs.clear();
    agentCommands = [];
    agentCommandsAnswered = false;
  };

  const runAgentCommand = (cmd: AgentCommand) => async (): Promise<void> => {
    // Asked again now rather than reused from the refresh that listed it: a palette entry
    // outlives the click that made it, and running `/compact` against the agent the person
    // has since clicked away from sends it to a session they are no longer looking at.
    const aim = await chatTarget();
    if (!aim) {
      void vscode.window.showWarningMessage('pidux: pick a session in the pidux panel first — its commands go to that session.');
      return;
    }
    // …and the listed set must belong to *that* session. A row from A's menu sent to B is not a
    // no-op: a command B does not offer reaches the model as a sentence beginning with a slash.
    if (`${aim.serverId}\u0000${aim.sessionId}` !== agentCommandsAim) {
      await refreshAgentCommands(true);
      if (!agentCommands.some(c => c.name === cmd.name)) {
        void vscode.window.showWarningMessage(`pidux: the session you are looking at does not offer /${cmd.name} — run it while looking at a session that does.`);
        return;
      }
    }
    const arg = await vscode.window.showInputBox({
      title: `pidux: /${cmd.name}`,
      prompt: `Argument for /${cmd.name} (optional)`,
    });
    if (arg === undefined) {
      return; // dismissed: nothing was asked for, so nothing is sent to the agent
    }
    const text = arg.trim() ? `/${cmd.name} ${arg.trim()}` : `/${cmd.name}`;
    const res = await performFor(aim.serverId, {
      method: 'POST',
      path: `/api/sessions/${encodeURIComponent(aim.sessionId)}/prompt`,
      body: { text },
    });
    if (res.status < 200 || res.status >= 300) {
      log(`agent command /${cmd.name} said ${res.status}`, res.body);
      void vscode.window.showWarningMessage(`pidux: the daemon would not take /${cmd.name} (status ${String(res.status)}).`);
      return;
    }
    log(`agent command /${cmd.name} sent to ${aim.sessionId}`);
  };

  const refreshAgentCommands = async (force: boolean): Promise<void> => {
    const aim = await chatTarget();
    const key = aim ? `${aim.serverId}\u0000${aim.sessionId}` : undefined;
    if (!aim || !key) {
      // The commands belong to a session and none is picked; the entries listed for the one
      // that was picked a moment ago are not an answer for nothing.
      forgetAgentCommands();
      agentCommandsAim = undefined;
      return;
    }
    // Same session and nothing forced: the tick's ask is an in-process command call, and the
    // daemon is only asked again when the aim has actually moved (or pidux.refresh says so). The
    // in-flight flag below is set after the await, so two overlapping ticks can both get through
    // and issue a duplicate GET — harmless, idempotent, and not worth a mutex; what this guard is
    // for is not re-asking a settled daemon 15 times a minute.
    if (!force && (key === agentCommandsAim || key === agentCommandsFetch)) {
      return;
    }
    agentCommandsFetch = key;
    agentCommandsAnswered = false;
    let res: { status: number; body: unknown };
    try {
      res = await performFor(aim.serverId, commandsRequest(aim.sessionId));
    } finally {
      agentCommandsFetch = undefined;
    }
    const listed = parseDaemonCommands(res.body, res.status);
    if (!listed) {
      // Nobody answered — a daemon older than the route 404s it, a rotated token 403s, a
      // tunnel says nothing at all. Silence, not a toast: an app running ahead of its daemon
      // is the normal state of a beta, and this is not the person's mistake. The key is
      // still recorded, so a daemon that is merely down is not re-asked every tick —
      // pidux.refresh is the way back.
      //
      // And silence is not an empty menu, which decides what happens to what is already on screen.
      // `daemonCommands.ts` documents this contract for its own tests: a dead socket leaves the
      // registered commands alone. Wiping here turned a network blip, or a daemon mid-restart, into
      // an empty palette that stayed empty until the person clicked another session row — a
      // regression they caused by nothing. The entries were a true answer for this session minutes
      // ago. Stale rows from a *different* session are the one case that must go: they were never
      // an answer for this one.
      if (key !== agentCommandsAim) {
        forgetAgentCommands();
        agentCommandsAim = key;
      }
      return;
    }
    const next = planAgentCommands(listed);
    const delta = diffAgentCommands(agentCommands, next);
    for (const gone of delta.removed) {
      agentCommandSubs.get(gone.id)?.dispose();
      agentCommandSubs.delete(gone.id);
    }
    for (const added of delta.added) {
      agentCommandSubs.get(added.id)?.dispose();
      agentCommandSubs.set(added.id, vscode.commands.registerCommand(added.id, runAgentCommand(added)));
    }
    agentCommands = next;
    agentCommandsAnswered = true;
    agentCommandsAim = key;
    if (delta.added.length || delta.removed.length) {
      log(`agent commands for ${aim.sessionId}: ${next.map((c) => `/${c.name}`).join(' ') || '(none)'}`);
    }
  };

  // "Refresh when the session selection changes": nothing pushes the panel's click into
  // this process — IPiduxService.setSelectedSession only fires a workbench-internal emitter,
  // and the four bridge commands carry frames, status, requests and hydrate — so the aim is
  // asked rather than waited for, and the ask costs no network (see above).
  // shortcut: 4s to notice a click; upgrade by firing a bridge command from
  // piduxService.setSelectedSession and calling refreshAgentCommands(false) from its handler.
  const agentCommandsTick = setInterval(() => {
    void refreshAgentCommands(false).catch((err) => log('agent commands could not be refreshed', err));
  }, 4000);
  context.subscriptions.push(new vscode.Disposable(() => {
    clearInterval(agentCommandsTick);
    forgetAgentCommands();
  }));
  void refreshAgentCommands(true).catch((err) => log('agent commands could not be refreshed', err));

  // …and the row that makes them findable. Each is registered by id, and the ext host's
  // registerCommand drops the options argument, so a runtime-discovered command cannot grow a
  // palette entry of its own. One static entry that asks the daemon and lists the answer is how
  // "Run Task…" solves the same problem upstream.
  context.subscriptions.push(vscode.commands.registerCommand('pidux.commands.run', async () => {
    await refreshAgentCommands(true);
    if (agentCommands.length === 0) {
      void vscode.window.showInformationMessage(agentCommandsAnswered
        ? 'pidux: this agent advertises no slash commands — the built-ins (/involved, /auto) work by typing them into Chat.'
        : 'pidux: the daemon did not answer what this agent takes — check that it is reachable (Output → pidux), then try again.');
      return;
    }
    type Row = vscode.QuickPickItem & { readonly name: string };
    const rows: Row[] = commandPickItems(agentCommands).map(r => ({ label: r.label, description: r.description, name: r.name }));
    const picked = await vscode.window.showQuickPick(rows, {
      title: 'pidux: a slash command from the agent',
      placeHolder: 'Which command should the agent run?',
      matchOnDescription: true,
    });
    if (!picked) {
      return; // dismissed: nobody asked for anything, so nothing goes to the agent
    }
    const chosen = agentCommands.find(c => c.name === picked.name);
    if (!chosen) {
      // The set changed while the picker was open. Sending a command we no longer hold would be a
      // guess about what the agent takes, and this person is about to watch it act on the answer.
      void vscode.window.showWarningMessage(`pidux: /${picked.name} is no longer on this agent's list — try again to see what it takes now.`);
      return;
    }
    await runAgentCommand(chosen)();
  }));

  if (process.env['PIDUX_SMOKE'] === '1') {
    void import('./smoke.js')
      .then((m) => m.run())
      .then((failed) => log(`smoke finished with ${failed} failure(s)`))
      .catch((err) => log(`smoke could not run`, err));
  }
}

let lastFimProvider: PiduxInlineCompletionProvider | undefined;

/**
 * The inline-completion provider the workbench was handed, for smoke.ts.
 * This vscode has no `vscode.executeInlineCompletionItemProvider` command, so
 * there is no way to ask the registry the question — and "the provider exists
 * and produces what the endpoint said" is the part worth asserting. It is the
 * same object register() handed to registerInlineCompletionItemProvider.
 */
export function fimProviderForSmoke(): PiduxInlineCompletionProvider | undefined {
  return lastFimProvider;
}

export function deactivate(): void {
  // Subscriptions own every disposable; nothing global is left behind.
}
