/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * The pidux chat participant's turn logic — without vscode.
 *
 * The Chat view itself is vscode's own UI; what is ours is everything between
 * "the user pressed Enter" and "the agent's reply is on screen": which session
 * the words go to, what counts as the reply, and what to say when nothing ever
 * answers. That is the part worth testing, so it lives here and the only
 * vscode-touching code is the one call in register.ts that registers it.
 *
 * The daemon has no token-level stream: a `message` event carries a finished
 * message. So one chat turn is one message, and the wait is bounded rather than
 * optimistic — an agent that is wedged must produce a sentence in the chat, not
 * a spinner forever.
 */
import type { HubEvent } from './types.ts';

/** The subset of `vscode.ChatResponseStream` this module drives. */
export interface ChatStream {
  progress(value: string): void;
  markdown(value: string): void;
}

export interface ChatTarget {
  serverId: string;
  sessionId: string;
  name?: string;
}

export interface ChatTurnDeps {
  /** The session Mission Control is aimed at; null when the user has not picked one. */
  target(): ChatTarget | null | Promise<ChatTarget | null>;
  prompt(target: ChatTarget, text: string): Promise<{ status: number; body?: unknown } | undefined>;
  setMode(target: ChatTarget, mode: 'auto' | 'involved'): Promise<{ status: number } | undefined>;
  /** Resolve with the agent's next reply, or null when it never arrived. */
  awaitReply(target: ChatTarget, isCancelled: () => boolean): Promise<string | null>;
}

export type TurnOutcome = 'answered' | 'no-target' | 'prompt-failed' | 'timeout' | 'cancelled' | 'mode';

/** `/auto` and `/involved` as participant commands — see the note in register.ts. */
export const MODE_COMMANDS: ReadonlyArray<{ command: string; mode: 'auto' | 'involved' }> = [
  { command: 'auto', mode: 'auto' },
  { command: 'involved', mode: 'involved' },
];

export function modeForCommand(command: string | undefined): 'auto' | 'involved' | undefined {
  return MODE_COMMANDS.find(entry => entry.command === command)?.mode;
}

/**
 * What the participant says when the user typed into the chat but never picked a
 * session. A chat that silently talks to nothing is worse than one that refuses.
 */
export const NO_TARGET_REPLY = [
  'No session is selected, so there is nothing to ask.',
  '',
  'Open **pidux: Mission Control**, click the session you want to talk to, then come back here.',
  'To start a new one, click **+** in that panel\'s title bar.',
].join('\n');

/** How long to wait for the agent before giving the user a sentence instead of a spinner. */
export const REPLY_DEADLINE_MS = 120_000;
/**
 * The socket is the fast path; this is the safety net. A frame can be missed
 * (the socket reconnects mid-turn, the prompt is answered before the subscribe
 * lands), and the daemon's parsed transcript is the same bytes either way.
 */
export const TRANSCRIPT_POLL_MS = 3_000;

/**
 * One chat turn. Everything user-visible about a turn is decided here.
 */
export async function runChatTurn(
  deps: ChatTurnDeps,
  promptText: string,
  command: string | undefined,
  stream: ChatStream,
  isCancelled: () => boolean = () => false,
): Promise<TurnOutcome> {
  const target = await deps.target();

  // `/involved` and `/auto` are commands, not prompts: chat modes cannot carry
  // this because vscode never tells a participant which mode is active (modes
  // only filter the @-autocomplete), while `request.command` is delivered.
  const mode = modeForCommand(command);
  if (mode) {
    if (!target) {
      stream.markdown(NO_TARGET_REPLY);
      return 'no-target';
    }
    const res = await deps.setMode(target, mode);
    if (!res || res.status < 200 || res.status >= 300) {
      stream.markdown(`Could not switch that session to **${mode}** (daemon said \`${String(res?.status)}\`).`);
      return 'prompt-failed';
    }
    stream.markdown(mode === 'involved'
      ? 'That session is now in **involved** mode: pi proposes each edit and you approve them in the pidux review panel.'
      : 'That session is now in **auto** mode: pi edits files directly and nothing waits for you.');
    return 'mode';
  }

  if (!target) {
    stream.markdown(NO_TARGET_REPLY);
    return 'no-target';
  }

  const text = promptText.trim();
  if (!text) {
    // vscode will not call the handler with an empty prompt today, and if it
    // ever does, an empty turn must not reach the daemon as a prompt.
    return 'answered';
  }

  stream.progress(`Asking ${target.name ?? 'the agent'}…`);
  const sent = await deps.prompt(target, text);
  if (!sent || sent.status < 200 || sent.status >= 300) {
    // `performFor` answers 0 when the extension itself refused, so a >=400 test
    // would let "never sent" pass as success.
    stream.markdown(`The daemon refused that prompt (status \`${String(sent?.status)}\`).`);
    return 'prompt-failed';
  }

  if (isCancelled()) {
    return 'cancelled';
  }

  stream.progress('Waiting for the agent…');
  const reply = await deps.awaitReply(target, isCancelled);
  if (reply === null) {
    if (isCancelled()) {
      return 'cancelled';
    }
    stream.markdown(`The agent did not answer within ${Math.round(REPLY_DEADLINE_MS / 1000)}s. The session may be waiting for something — check the pidux panel.`);
    return 'timeout';
  }
  stream.markdown(reply);
  return 'answered';
}

/**
 * Pull the assistant text out of a hub `message` frame, or null when this frame
 * is not the agent finishing a message for `sessionId`.
 *
 * Tolerant on purpose: the daemon has marshalled this payload three ways over
 * (a raw jsonl line, a parsed object, and a flat row) and the client must not
 * drop a reply because of which one arrived.
 */
export function assistantTextFrom(event: HubEvent | undefined, sessionId: string): string | null {
  if (!event || event.type !== 'message' || event.session_id !== sessionId) {
    return null;
  }
  const data = event.data as Record<string, unknown> | undefined;
  if (!data) {
    return null;
  }
  const role = typeof data.role === 'string' ? data.role : typeof (data.entry as Record<string, unknown> | undefined)?.role === 'string'
    ? String((data.entry as Record<string, unknown>).role)
    : undefined;
  if (role !== 'assistant') {
    return null;
  }
  const candidate = [data.text, (data.entry as Record<string, unknown> | undefined)?.text, data.content]
    .find(v => typeof v === 'string' && (v as string).trim().length > 0);
  return typeof candidate === 'string' ? candidate : null;
}

export interface ReplyWaiter {
  /** Receive `message` frames for this session; returns an unsubscribe. */
  onMessage(emit: (text: string) => void): () => void;
  /** Assistant texts the daemon already has, oldest last (its parsed transcript). */
  readAssistantTexts(): Promise<string[]>;
  isCancelled(): boolean;
  now(): number;
  sleep(ms: number): Promise<void>;
  deadlineMs?: number;
  pollMs?: number;
}

/**
 * Wait for the agent's next reply: the socket first, the daemon's transcript as
 * a backstop, and a bounded wait either way.
 *
 * The baseline matters: the transcript already contains the *previous* replies,
 * so "a new assistant text appeared" is the event, not "an assistant text
 * exists". Without that, the second turn of a session would answer itself with
 * the first turn's reply.
 */
export async function waitForReply(w: ReplyWaiter): Promise<string | null> {
  const deadlineMs = w.deadlineMs ?? REPLY_DEADLINE_MS;
  const pollMs = w.pollMs ?? TRANSCRIPT_POLL_MS;
  const baseline = new Set((await w.readAssistantTexts().catch(() => [] as string[])).map(t => t.trim()));
  let seen: string | undefined;
  const off = w.onMessage(text => { seen ??= text; });
  try {
    const until = w.now() + deadlineMs;
    while (w.now() < until) {
      if (w.isCancelled()) {
        return null;
      }
      if (seen !== undefined) {
        return seen;
      }
      await w.sleep(pollMs);
      if (seen !== undefined) {
        return seen;
      }
      const texts = await w.readAssistantTexts().catch(() => [] as string[]);
      const fresh = texts.map(t => t.trim()).find(t => t.length > 0 && !baseline.has(t));
      if (fresh) {
        return fresh;
      }
    }
    return seen ?? null;
  } finally {
    off();
  }
}

/**
 * The assistant texts in a `GET /api/sessions/{id}/messages` payload, oldest
 * last, or [] for anything that is not a list of rows.
 *
 * The daemon hands back what it parsed out of pi's jsonl, and that has arrived
 * three ways: a row whose `text` is a raw jsonl line, a row that already holds a
 * parsed `entry`, and a flat row. A reply dropped because of which shape came
 * back looks to the user exactly like an agent that never answered.
 */
export function assistantTextsFromRows(body: unknown): string[] {
  if (!Array.isArray(body)) {
    return [];
  }
  const out: string[] = [];
  for (const raw of body) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const row = raw as Record<string, unknown>;
    const entry = parseMaybeJson(row.entry) ?? parseMaybeJson(row.text);
    const source = entry ?? row;
    const role = typeof source.role === 'string' ? source.role : undefined;
    if (role !== 'assistant') {
      continue;
    }
    const text = [source.text, source.content, (entry?.entry as Record<string, unknown> | undefined)?.text]
      .find(v => typeof v === 'string' && (v as string).trim().length > 0);
    if (typeof text === 'string') {
      out.push(text);
    }
  }
  return out;
}

function parseMaybeJson(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object') {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string' && value.trim().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}
