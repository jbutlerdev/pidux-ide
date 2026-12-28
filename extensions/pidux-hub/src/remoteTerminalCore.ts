/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The decisions behind a terminal that runs on the daemon rather than here
 * (requirements A7), kept free of `vscode` so they can be tested at all.
 *
 * The reason this half exists at all: a `pidux://` folder lives on another machine, and a shell
 * from the machine you are sitting at — in a window whose files are not — is not a degraded
 * terminal, it is a wrong one. `git status` reads clean and the person concludes the agent lied.
 * So the daemon owns the pty and we draw it; these functions decide which daemon, which directory,
 * and what to say when it says no.
 */

export interface TerminalServer {
  readonly id: string;
  readonly baseUrl: string;
  readonly token: string;
}

/** The shape of a workspace folder after stripping everything the decision does not read. */
export interface TerminalFolder {
  readonly scheme: string;
  readonly authority: string;
  readonly path: string;
}

export interface TerminalTarget {
  readonly serverId: string;
  readonly cwd: string;
  /** A session row was clicked: ask the daemon for *that* shell's directory rather than guessing. */
  readonly sessionId?: string;
}

/** The pidux scheme, spelled once: `pidux://<serverId>/<path>` names a daemon and a directory. */
export const PIDUX_SCHEME = 'pidux';

/**
 * Where a shell for this window should run.
 *
 * A clicked session row outranks a folder guess, because that is what the person is looking at;
 * a `pidux://` folder is next, since its authority *is* a server id; a plain local folder may fall
 * back to the single configured daemon, but never to one of several — guessing between two
 * machines means one of them gets a shell nobody meant to open. A server that is not configured is
 * not a server, and a window with nothing configured gets an explanation rather than a shell.
 */
export function pickTerminalTarget(input: {
  readonly servers: readonly TerminalServer[];
  readonly folders: readonly TerminalFolder[];
  readonly selected?: { readonly serverId: string; readonly cwd?: string; readonly sessionId?: string };
}): TerminalTarget | undefined {
  const known = (id: string) => input.servers.some(s => s.id === id);
  if (input.selected) {
    if (!known(input.selected.serverId)) {
      return undefined;
    }
    // No cwd on the row is not a licence to invent one: the daemon decides what an empty cwd means,
    // and it answers with the directory the session was actually started in.
    return input.selected.sessionId
      ? { serverId: input.selected.serverId, cwd: input.selected.cwd ?? '', sessionId: input.selected.sessionId }
      : { serverId: input.selected.serverId, cwd: input.selected.cwd ?? '' };
  }
  const remote = input.folders.find(f => f.scheme === PIDUX_SCHEME);
  if (remote) {
    return known(remote.authority) ? { serverId: remote.authority, cwd: remote.path } : undefined;
  }
  if (input.servers.length === 1 && input.folders.some(f => f.scheme === 'file')) {
    // One daemon is not a guess. The directory may still be outside what it serves, and it says so
    // itself — an honest refusal in the terminal beats a local shell that looks right.
    return { serverId: input.servers[0].id, cwd: '' };
  }
  return undefined;
}

/**
 * The sentence the terminal prints when no shell came.
 *
 * The daemon's own words lead wherever it has any: it is the one that knows whether the directory
 * was outside its roots or the box simply has no pty support, and a person can act on that. A
 * generic "failed" here is the failure mode the requirement names as worse than absent.
 */
export function terminalFailure(status: number, daemonError?: string, hasServer = true): string {
  const said = typeof daemonError === 'string' && daemonError.trim() !== '' ? daemonError.trim() : '';
  if (!hasServer) {
    return 'no pidux server is configured, so there is nowhere remote to open a shell. F1 → "pidux: Add a daemon…" first.';
  }
  if (status === 0) {
    return 'the pidux daemon did not answer — it is not running, the address is wrong, or the network is down.';
  }
  if (status === 401) {
    return said !== '' ? said : 'the daemon refused this token.';
  }
  if (status === 403) {
    return said !== '' ? said : 'that directory is outside the roots this daemon serves.';
  }
  if (status === 400) {
    return said !== '' ? `the daemon refused that shell: ${said}` : 'the daemon refused that shell.';
  }
  if (status === 500) {
    return said !== '' ? said : 'this daemon cannot open a shell — its platform has no terminal support.';
  }
  return said !== '' ? `the daemon said ${String(status)}: ${said}` : `the daemon said ${String(status)}.`;
}

export type TerminalControl =
  | { readonly kind: 'exit'; readonly code: number }
  | { readonly kind: 'error'; readonly error: string };

/**
 * A control frame from the daemon, or nothing worth acting on.
 *
 * Output arrives as binary and control as text, and text also carries `pong` and anything a future
 * daemon adds; unknown shapes must not close a working shell, so they return undefined rather than
 * a guess. A malformed exit code becomes 0 — a shell that said it left but not with what did leave,
 * and a terminal that never closes is the worse bug of the two.
 */
export function controlFrameFromText(text: string): TerminalControl | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return undefined;
  }
  const frame = parsed as { type?: unknown; code?: unknown; error?: unknown };
  if (frame.type === 'exit') {
    return { kind: 'exit', code: typeof frame.code === 'number' ? frame.code : 0 };
  }
  if (frame.type === 'error') {
    return { kind: 'error', error: typeof frame.error === 'string' ? frame.error : 'the daemon reported a terminal error' };
  }
  return undefined;
}

/**
 * The io socket for a terminal, opened with a one-shot ticket — never the bearer token.
 *
 * Browser WebSockets cannot set an Authorization header, which is how the token ended up in the
 * query in the first place, sitting in the request line that every intermediary (nginx on NPM,
 * Cloudflare Access) writes to its access log. The token's journey now ends at
 * `POST /api/terminals/{id}/io-ticket`, a normal authenticated fetch that carries it in the
 * header; this URL carries a random ticket that is scoped to one terminal, expires in seconds,
 * and works once. A logged io URL therefore buys a reader nothing. (`/ws?token=…` still takes the
 * token — see hubManager and the note on `authWS` in the daemon: packaged apps in the field dial
 * it and cannot migrate in this change.)
 *
 * http→ws and https→wss, because a daemon behind a reverse proxy is the normal deployment and
 * getting this wrong costs a shell that hangs instead of failing.
 */
export function terminalSocketUrl(baseUrl: string, id: string, ticket: string): string {
  const wsBase = baseUrl.startsWith('https://')
    ? `wss://${baseUrl.slice('https://'.length)}`
    : baseUrl.startsWith('http://')
      ? `ws://${baseUrl.slice('http://'.length)}`
      : baseUrl;
  return `${wsBase}/api/terminals/${encodeURIComponent(id)}/io?ticket=${encodeURIComponent(ticket)}`;
}

/** Where the one-shot io ticket is minted — a plain fetch, so the bearer goes in the header. */
export function ioTicketUrl(baseUrl: string, id: string): string {
  return `${baseUrl}/api/terminals/${encodeURIComponent(id)}/io-ticket`;
}
