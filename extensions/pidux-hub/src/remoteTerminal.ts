/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * A terminal whose shell runs on the daemon, not here (requirements A7).
 *
 * The daemon owns the pty — it is the only process that can `exec` on the machine holding the
 * files — and this file draws what comes out of it. Everything with a decision in it
 * (which daemon, which directory, what a refusal means, which frames are control) lives in
 * `remoteTerminalCore.ts` where it can be tested; what is left here is plumbing: POST for a
 * shell, connect the io socket, forward keystrokes and geometry, print bytes, and say so when
 * any of that is refused.
 *
 * This deliberately does *not* go through `pidux._bridge.request`. That command signs whatever it
 * is given with the user's token and any extension can execute it, so a whitelisted
 * `POST /api/terminals` would hand every installed extension a shell on the daemon host. Reaching
 * for the token ourselves keeps the privilege where it belongs.
 */

import * as vscode from 'vscode';

import type { Server } from './types.js';
import {
  controlFrameFromText,
  ioTicketUrl,
  pickTerminalTarget,
  terminalFailure,
  terminalSocketUrl,
  type TerminalFolder,
} from './remoteTerminalCore.js';

/** The contributed profile id — package.json's `terminal.profiles[].id` must match this string. */
export const REMOTE_TERMINAL_PROFILE = 'pidux.remote';

export interface RemoteTerminalDeps {
  /** The configured daemons, read now rather than captured at activation. */
  readonly servers: () => readonly Server[];
  readonly log: (msg: string, err?: unknown) => void;
  /**
   * The session the person last clicked in the pidux panel, if any. Its shell is the one they are
   * looking at, so it beats a folder guess — the same discipline the Chat pane aims with.
   */
  readonly selectedSession?: () => Promise<{ serverId: string; cwd?: string; sessionId?: string } | undefined>;
}

export function registerRemoteTerminal(context: vscode.ExtensionContext, deps: RemoteTerminalDeps): void {
  context.subscriptions.push(
    // One palette entry, because a dropdown nobody scrolls to is how a feature stays unknown. The
    // profile below is the same shell for people who live in the terminal picker instead.
    vscode.commands.registerCommand('pidux.terminal.new', () => {
      const term = vscode.window.createTerminal({ name: 'pidux (remote)', pty: new RemotePty(deps) });
      term.show();
    }),
    vscode.window.registerTerminalProfileProvider(REMOTE_TERMINAL_PROFILE, {
      provideTerminalProfile: () => new vscode.TerminalProfile({ name: 'pidux (remote shell)', pty: new RemotePty(deps) }),
    }),
  );
}

class RemotePty implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  readonly onDidWrite: vscode.Event<string> = this.writeEmitter.event;
  private readonly closeEmitter = new vscode.EventEmitter<number | void>();
  readonly onDidClose: vscode.Event<number | void> = this.closeEmitter.event;

  private deps: RemoteTerminalDeps;
  private ws: any;
  // Which daemon this shell was created on. Kept from the launch rather than looked up again: the
  // person can edit `pidux.servers` while a terminal is open, and a DELETE aimed at the wrong box
  // would be answered by a daemon that never heard of the id.
  private srv: Server | undefined;
  private termId = '';
  private cols = 120;
  private rows = 30;
  private closed = false;
  // One decoder for the socket's life, used in streaming mode: a multi-byte character split across
  // two pty writes would otherwise arrive as mojibake, which is how a shell looks broken.
  private readonly decoder = new TextDecoder('utf-8');

  constructor(deps: RemoteTerminalDeps) {
    this.deps = deps;
  }

  open(initial: vscode.TerminalDimensions): void {
    this.cols = initial.columns;
    this.rows = initial.rows;
    // The rejection has to land in the tab. `void this.start()` sent any throw — a workbench
    // command that answered "not found", a daemon that refused the directory — into an unhandled
    // rejection, and the person was left staring at an empty terminal with nothing to quote to
    // anybody. An empty tab is not "quiet", it is the one state a shell must never be in.
    void this.start().catch((err: unknown) => {
      this.fail(terminalFailure(0, err instanceof Error ? err.message : String(err)));
    });
  }

  setDimensions(d: vscode.TerminalDimensions): void {
    this.cols = d.columns;
    this.rows = d.rows;
    // The ioctl is what `stty size` reads, so this is the line that makes a resized window a
    // resized shell — programs that reflow on width (less, vim, a compiler's caret) follow it.
    this.send({ type: 'resize', cols: d.columns, rows: d.rows });
  }

  handleInput(data: string): void {
    this.send({ type: 'input', data });
  }

  // Pseudoterminal's teardown is `close` — there is no `dispose` on that interface, and naming the
  // other one here would leave a pty running on the daemon when someone closed the panel.
  close(): void {
    const id = this.termId;
    try {
      this.ws?.close();
    } catch (err) {
      this.deps.log('terminal socket close threw', err);
    }
    this.ws = undefined;
    if (id !== '') {
      // Fire and forget: the daemon reaps a shell nobody has reattached to, and a slow DELETE must
      // not hold up closing a terminal panel.
      void this.deleteTerm(id).catch(err => this.deps.log('terminal delete failed', err));
    }
  }

  private async start(): Promise<void> {
    const folders: TerminalFolder[] = (vscode.workspace.workspaceFolders ?? []).map(f => ({
      scheme: f.uri.scheme,
      authority: f.uri.authority,
      path: f.uri.path,
    }));
    // Which row Mission Control has selected only decides WHICH directory to ask for; the folder
    // the window has open is a perfectly good answer on its own. So a pane that cannot answer —
    // not yet activated, command not registered yet, bridge still warming — must not cost the
    // person the shell. Without the catch this one await was the whole feature's single point of
    // failure, and it failed silently.
    const selected = this.deps.selectedSession
      ? await Promise.resolve(this.deps.selectedSession()).catch(() => undefined)
      : undefined;
    const all = this.deps.servers();
    const target = pickTerminalTarget({ servers: all, folders, selected });
    const srv = target ? all.find(s => s.id === target.serverId) : undefined;
    if (!target || !srv) {
      this.fail(terminalFailure(0, undefined, all.length > 0));
      return;
    }
    this.write(`pidux: a shell on ${srv.id}, not on this computer\r\n`);
    const body: { cols: number; rows: number; root?: string; session?: string } = { cols: this.cols, rows: this.rows };
    if (target.sessionId) {
      // The daemon started that session and knows its directory; asking it beats guessing from a
      // folder the window happens to have open.
      body.session = target.sessionId;
    } else if (target.cwd !== '') {
      body.root = target.cwd;
    }
    let res: Response;
    try {
      res = await fetch(`${srv.baseUrl}/api/terminals`, {
        method: 'POST',
        headers: authHeaders(srv),
        body: JSON.stringify(body),
        // A daemon that accepts the connection and then never answers would otherwise leave this
        // tab empty forever: no exit, no error, no timeout. Fifteen seconds is far longer than a
        // local shell spawn takes and short enough that the person gets a sentence instead of a
        // mystery while they wait for nothing.
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      this.deps.log('terminal create threw', err);
      this.fail(terminalFailure(0, undefined, true));
      return;
    }
    const created = (await res.json().catch(() => undefined)) as
      | { id?: unknown; cwd?: unknown; shell?: unknown; error?: unknown }
      | undefined;
    const daemonSaid = typeof created?.error === 'string' ? created.error : undefined;
    if (!res.ok || typeof created?.id !== 'string') {
      this.fail(terminalFailure(res.status, daemonSaid));
      return;
    }
    this.termId = created.id;
    this.srv = srv;
    const where = typeof created.cwd === 'string' ? created.cwd : target.cwd;
    const shell = typeof created.shell === 'string' ? created.shell : 'shell';
    this.write(`${shell} in ${where === '' ? '(the daemon chose the directory)' : where}\r\n`);
    // The io socket opens with a one-shot ticket, minted over plain HTTPS so the bearer token
    // travels in a header and never reaches a URL — and therefore never a proxy access log.
    // A refused mint lands in the tab with the daemon's own words, exactly like a refused create:
    // an opened terminal that says nothing is the bug #65 was about.
    let ticket: string;
    try {
      ticket = await this.fetchIOTicket(srv, created.id);
    } catch (err) {
      // The daemon answered the mint and said no, in words; terminalFailure(0, …) would overwrite
      // them with "the daemon did not answer", which would be a lie. Quote it instead.
      this.fail(err instanceof Error ? err.message : String(err));
      return;
    }
    this.connect(srv, created.id, ticket);
  }

  private async fetchIOTicket(srv: Server, id: string): Promise<string> {
    const res = await fetch(ioTicketUrl(srv.baseUrl, id), {
      method: 'POST',
      headers: authHeaders(srv),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => undefined)) as { ticket?: unknown; error?: unknown } | undefined;
    const said = typeof body?.error === 'string' ? body.error : undefined;
    if (!res.ok || typeof body?.ticket !== 'string') {
      throw new Error(said ?? `the daemon refused the io ticket (HTTP ${res.status}).`);
    }
    return body.ticket;
  }

  private connect(srv: Server, id: string, ticket: string): void {
    let ws: any;
    try {
      ws = new (globalThis as { WebSocket: any }).WebSocket(terminalSocketUrl(srv.baseUrl, id, ticket));
    } catch (err) {
      this.deps.log('terminal socket constructor threw', err);
      this.fail('the terminal could not open a socket to the daemon.');
      return;
    }
    this.ws = ws;
    if (typeof ws.binaryType === 'string') {
      ws.binaryType = 'arraybuffer';
    }
    ws.onmessage = (ev: { data?: unknown }) => {
      const data = ev.data;
      if (typeof data === 'string') {
        const ctl = controlFrameFromText(data);
        if (ctl?.kind === 'exit') {
          this.closed = true;
          this.closeEmitter.fire(ctl.code);
        } else if (ctl?.kind === 'error') {
          this.fail(terminalFailure(500, ctl.error));
        }
        return;
      }
      const bytes = asBytes(data);
      if (bytes) {
        this.writeEmitter.fire(this.decoder.decode(bytes, { stream: true }));
      }
    };
    ws.onerror = () => {
      // Only after a shell existed does this mean the stream broke; before that, start() already
      // explained the refusal. The distinction matters because the shell usually survives this:
      // saying "it died" would send someone to re-run a build that is still going.
      if (this.termId !== '' && !this.closed) {
        this.write('\r\npidux: the terminal stream closed. The shell is probably still running on the daemon — reopening this will show what it printed.\r\n');
        this.closed = true;
        this.closeEmitter.fire();
      }
    };
  }

  private send(msg: unknown): void {
    const ws = this.ws;
    // 1 is OPEN. The extension host's WebSocket has the static constants, but reading them through
    // `any` is not worth a DOM lib reference for one comparison.
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify(msg));
    }
  }

  private async deleteTerm(id: string): Promise<void> {
    const srv = this.srv;
    if (!srv) {
      return;
    }
    await fetch(`${srv.baseUrl}/api/terminals/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: authHeaders(srv),
    });
  }

  private write(text: string): void {
    this.writeEmitter.fire(text);
  }

  private fail(message: string): void {
    this.deps.log(`remote terminal refused: ${message}`);
    this.write(`\r\n${message}\r\n`);
    this.closed = true;
    this.closeEmitter.fire(1);
  }
}

function authHeaders(srv: Server): Record<string, string> {
  const headers: Record<string, string> = { Authorization: `Bearer ${srv.token}`, 'Content-Type': 'application/json' };
  // The same headers every other pidux request sends: behind Cloudflare Access a bare request 403s,
  // and a 403 on a terminal reads as "the daemon has no shells" rather than "you are not in".
  if (srv.cfAccessClientId) {
    headers['CF-Access-Client-Id'] = srv.cfAccessClientId;
  }
  if (srv.cfAccessClientSecret) {
    headers['CF-Access-Client-Secret'] = srv.cfAccessClientSecret;
  }
  return headers;
}

function asBytes(data: unknown): Uint8Array | undefined {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  return undefined;
}
