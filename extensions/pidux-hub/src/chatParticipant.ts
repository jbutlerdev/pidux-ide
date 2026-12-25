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
  prompt(target: ChatTarget, text: string, images?: readonly DaemonImage[]): Promise<{ status: number; body?: unknown } | undefined>;
  setMode(target: ChatTarget, mode: 'auto' | 'involved'): Promise<{ status: number } | undefined>;
  /** Resolve with the agent's next reply, or null when it never arrived. */
  /**
   * Wait for this session's next assistant text. `baseline` is what the transcript
   * held *before* the prompt went out — see runChatTurn for why that matters.
   */
  awaitReply(target: ChatTarget, isCancelled: () => boolean, baseline: readonly TranscriptRow[]): Promise<string | null>;
  /** The assistant rows already in the transcript. Read before the prompt is sent. */
  readTranscriptRows(target: ChatTarget): Promise<TranscriptRow[]>;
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
  images?: readonly DaemonImage[],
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

  // The baseline has to come from before the prompt. An agent that answers within
  // the second the POST returns is already in the transcript when the wait starts,
  // so a baseline taken afterwards files their answer under "was already here" and
  // the chat sits at "Waiting for the agent…" for the full deadline on a session
  // that has plainly said the thing — which is exactly what this used to do.
  const baseline = await deps.readTranscriptRows(target).catch(() => [] as TranscriptRow[]);

  stream.progress(`Asking ${target.name ?? 'the agent'}…`);
  const sent = await deps.prompt(target, text, images);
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
  const reply = await deps.awaitReply(target, isCancelled, baseline);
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
  return assistantRowFrom(event, sessionId)?.text ?? null;
}

/**
 * The same, with the identity the frame carries.
 *
 * A `message` frame is pi's own jsonl line, so its `id` is the id the daemon later
 * files the row under — the same identity the transcript uses. Without it the socket
 * path cannot tell a new answer from an old one, and that is exactly what it got
 * wrong: the pane showed the *previous* turn's reply ("pong") for a question the
 * agent had answered differently ("hi back"), because a frame that was already in
 * the conversation was accepted as the answer.
 */
export function assistantRowFrom(event: HubEvent | undefined, sessionId: string): TranscriptRow | null {
  if (!event || event.type !== 'message' || event.session_id !== sessionId) {
    return null;
  }
  const data = event.data as Record<string, unknown> | undefined;
  const text = assistantTextOf(data);
  if (text === undefined) {
    return null;
  }
  const id = [data?.id, data?.entry_id, data?.rowid].find(v => v !== undefined && v !== null);
  return { id: id === undefined ? '' : String(id), text };
}

/**
 * The assistant text carried by one transcript row or `message` frame payload, or
 * undefined if this is not an assistant message with words in it.
 *
 * The daemon writes pi's jsonl record into `entry` *and* a flattened `role`/`text`
 * beside it, and the two do not agree about where the role lives: the row has it at
 * the top level, the entry has it at `entry.message.role`, and the words are one of
 * several `content` parts (`thinking` first, then `text`). Preferring `entry` and
 * then looking for `role` at its top level found nothing and dropped the row — which
 * is how the chat came to sit at "Waiting for the agent…" while the daemon had
 * already answered and the session list showed the reply.
 *
 * `thinking` parts are deliberately not returned: the agent's reasoning is not its
 * answer, and streaming it would put private scratch work in the chat.
 */
function assistantTextOf(row: Record<string, unknown> | undefined): string | undefined {
  if (!row) {
    return undefined;
  }
  const entry = parseMaybeJson(row.entry);
  const message = parseMaybeJson(entry?.message);
  // A row whose `text` is itself the jsonl line, which is how the daemon used to
  // store a transcript it had not parsed yet.
  const jsonl = parseMaybeJson(row.text);
  const role = [row.role, message?.role, entry?.role, jsonl?.role]
    .find(v => typeof v === 'string') as string | undefined;
  if (role !== 'assistant') {
    return undefined;
  }
  // The flattened `text` wins because that is what the session list shows, so the
  // chat and the list can never disagree; but when `text` is the raw jsonl line it
  // is not prose and must be unwrapped rather than printed.
  const nested = contentText(message?.content) ?? contentText(row.content) ?? contentText(jsonl?.content);
  const candidate = [jsonl === undefined ? row.text : undefined, nested, jsonl?.text, message?.text, entry?.text]
    .find(v => typeof v === 'string' && (v as string).trim().length > 0);
  return typeof candidate === 'string' ? candidate : undefined;
}

/**
 * The `text` parts of a pi message's `content`, in order — or the string itself when
 * the provider sent plain text instead of parts.
 */
function contentText(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const parts = content
    .map(part => (part && typeof part === 'object' ? (part as Record<string, unknown>) : undefined))
    .filter((part): part is Record<string, unknown> => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text as string);
  return parts.length > 0 ? parts.join('') : undefined;
}

/**
 * One assistant row, with the identity the daemon gave it.
 *
 * "What is new since I asked" has to be answered by id. Comparing prose looks
 * harmless until an agent says the same words twice — and it will: asking a session
 * to "reply with exactly pong" a second time produced a reply that was already in
 * the baseline, was filed as history, and the chat waited out its deadline while
 * the session list showed the answer.
 */
export interface TranscriptRow {
  readonly id: string;
  readonly text: string;
}

export interface ReplyWaiter {
  /** Receive `message` frames for this session; returns an unsubscribe. */
  onMessage(emit: (row: TranscriptRow) => void): () => void;
  /** Assistant rows the daemon already has, oldest last (its parsed transcript). */
  readAssistantRows(): Promise<TranscriptRow[]>;
  /**
   * The texts that were there before the question was asked. When given, this is
   * the baseline — `readAssistantTexts` is only consulted for what is new. When it
   * is omitted the first read doubles as the baseline, which cannot tell an answer
   * from history if the agent was quick.
   */
  baselineRows?: readonly TranscriptRow[];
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
  const baseline = new Set((w.baselineRows ?? (await w.readAssistantRows().catch(() => [] as TranscriptRow[]))).map(r => r.id));
  let seen: string | undefined;
  const off = w.onMessage(row => {
    // The same freshness rule as the transcript path below, and for the same reason:
    // the frames and the rows both contain the *previous* turns. A frame whose id the
    // conversation already has is not an answer to this question — accepting it made
    // the pane print last turn's reply. Rows with no id at all are still believed, so
    // an older daemon that omits it keeps working.
    if (seen === undefined && row.text.trim().length > 0 && (row.id === '' || !baseline.has(row.id))) {
      seen = row.text;
    }
  });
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
      const rows = await w.readAssistantRows().catch(() => [] as TranscriptRow[]);
      const fresh = rows.find(r => !baseline.has(r.id) && r.text.trim().length > 0);
      if (fresh) {
        return fresh.text;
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

/**
 * The assistant rows of a `GET /api/sessions/{id}/messages` payload, with the
 * identity the daemon stores them under. `entry_id` is pi's own, `rowid` the
 * daemon's; both are stable, which is what makes "what appeared since I asked"
 * answerable at all — by text it is not, since an agent can say the same thing
 * twice and mean it both times.
 */
export function assistantRowsFromRows(body: unknown): TranscriptRow[] {
  if (!Array.isArray(body)) {
    return [];
  }
  const out: TranscriptRow[] = [];
  for (let i = 0; i < body.length; i++) {
    const raw = body[i] as Record<string, unknown> | undefined;
    const text = assistantTextOf(raw);
    if (text === undefined) {
      continue;
    }
    const row = (raw ?? {}) as Record<string, unknown>;
    const id = [row.entry_id, row.rowid, row.id, row.ts].find(v => v !== undefined && v !== null);
    out.push({ id: id === undefined ? `#${String(i)}` : String(id), text });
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

/** The conversation so far, as the daemon recorded it. */
export const HISTORY_COMMAND = 'history';

/** `/new`: this window's Chat pane goes to a different agent on its next message. */
export const NEW_COMMAND = 'new';

export interface HistoryLine {
	readonly who: 'you' | 'agent';
	readonly text: string;
}

/** How many messages to show before saying so rather than filling the pane. */
export const HISTORY_MAX_LINES = 60;

function rowsOf(body: unknown): readonly unknown[] {
	if (Array.isArray(body)) {
		return body;
	}
	if (body && typeof body === 'object') {
		const b = body as Record<string, unknown>;
		for (const key of ['messages', 'rows', 'entries', 'data']) {
			if (Array.isArray(b[key])) {
				return b[key] as readonly unknown[];
			}
		}
	}
	return [];
}

function roleAndText(row: Record<string, unknown>): { readonly role: string; readonly text: string } {
	// The daemon stores pi's own record, so the role and the words can live in three
	// places: nested at message.content[] (pi's shape), inside entry — which arrives
	// JSON-encoded — or flattened onto the row itself. A parser that reads one of
	// them reports an empty conversation, which is the difference between "the agent
	// has nothing to say" and "we could not read what it said".
	const candidates: readonly (Record<string, unknown> | undefined)[] = [
		parseMaybeJson(row.message),
		// an entry that arrived JSON-encoded still nests its record under message,
		// so that one is expanded a level too
		parseMaybeJson(parseMaybeJson(row.entry)?.message),
		parseMaybeJson(row.entry),
		row,
	];
	for (const c of candidates) {
		if (!c) {
			continue;
		}
		const role = typeof c.role === 'string' ? c.role.toLowerCase() : '';
		const content = c.content;
		let text = '';
		if (Array.isArray(content)) {
			// thinking and text parts sit side by side; only what the agent said out
			// loud belongs in a conversation.
			text = content
				.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
				.filter(x => x.type === 'text')
				.map(x => typeof x.text === 'string' ? x.text : '')
				.join(' ')
				.trim();
		}
		if (!text && typeof c.text === 'string') {
			text = c.text.trim();
		}
		if (role && text) {
			return { role, text };
		}
	}
	return { role: '', text: '' };
}

/** Parse a /api/sessions/{id}/messages body into the conversation, both roles. */
export function historyLinesFrom(body: unknown): readonly HistoryLine[] {
	const out: HistoryLine[] = [];
	for (const raw of rowsOf(body)) {
		if (!raw || typeof raw !== 'object') {
			continue;
		}
		const { role, text } = roleAndText(raw as Record<string, unknown>);
		if (text && (role === 'user' || role === 'assistant')) {
			out.push({ who: role === 'user' ? 'you' : 'agent', text });
		}
	}
	return out;
}

/** The recent tail of a long conversation, plus how much was left out — never silence. */
export function historyWindow(lines: readonly HistoryLine[], max: number = HISTORY_MAX_LINES): { readonly shown: readonly HistoryLine[]; readonly omitted: number } {
	return lines.length <= max
		? { shown: lines, omitted: 0 }
		: { shown: lines.slice(lines.length - max), omitted: lines.length - max };
}

/** What the daemon's prompt route expects in its images[] array. */
export interface DaemonImage {
	readonly type: 'image';
	readonly data: string;
	readonly mimeType: string;
}

/**
 * The daemon's own limits, mirrored rather than invented: accept 8 pictures at
 * ~8 MB each (server.go validateImages). A client that is stricter than the server
 * drops a picture the agent could have seen and says nothing about it; one that is
 * looser gets the whole prompt rejected, taking the human's words down with it.
 */
export const MAX_IMAGES = 8;
export const MAX_IMAGE_BASE64 = Math.floor((8 << 20) * 4 / 3);
export const MAX_IMAGE_BYTES = 8 << 20;

/** Again the daemon's list (server.go): anything else is refused there outright. */
export const SUPPORTED_IMAGE_MIME: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

function mimeOf(holder: Record<string, unknown>): string {
	for (const key of ['mimeType', 'mime', 'mediaType'] as const) {
		const value = holder[key];
		if (typeof value === 'string') {
			return value;
		}
	}
	return '';
}

function payloadOf(value: unknown, bareOk: boolean): { readonly data: string; readonly mimeType: string } | undefined {
	if (typeof value === 'string') {
		// A pasted picture arrives as a data: URI, which carries its own type.
		const m = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,(.*)$/i.exec(value.trim());
		if (!m) {
			// A base64 blob is only an image when something next to it says what it is;
			// a bare string in an ambiguous position is more likely a path or a word.
			if (!bareOk || !/^[A-Za-z0-9+/=\s]+$/.test(value)) {
				return undefined;
			}
			const data2 = value.trim();
			return data2.length > 0 && data2.length <= MAX_IMAGE_BASE64 ? { data: data2, mimeType: '' } : undefined;
		}
		const data = m[2].trim();
		return data.length > 0 && data.length <= MAX_IMAGE_BASE64 ? { data, mimeType: m[1] } : undefined;
	}
	if (value instanceof Uint8Array) {
		// Bound the bytes before encoding them: base64-ing a 200 MB paste to discover
		// it was too big is a memory incident caused by the guard meant to prevent one.
		if (value.byteLength > MAX_IMAGE_BYTES) {
			return undefined;
		}
		const data = Buffer.from(value).toString('base64');
		return data.length <= MAX_IMAGE_BASE64 ? { data, mimeType: '' } : undefined;
	}
	return undefined;
}

/**
 * Pictures the human attached to this turn, in the shape the daemon wants.
 *
 * vscode hands attachments over under several shapes depending on where they came
 * from (pasted, dragged, picked) — a data: URI that carries its own type, an object
 * with mimeType + data, or raw bytes — and an image nobody recognised is a picture
 * that silently never arrived, which is worse than one that failed loudly. Non-images
 * and oversized payloads are skipped rather than forwarded: the daemon would reject
 * them and the rest of the turn would be lost along with them.
 */
export function imagesFromRequest(references: readonly unknown[] | undefined): readonly DaemonImage[] {
	const out: DaemonImage[] = [];
	for (const ref of references ?? []) {
		if (out.length >= MAX_IMAGES) {
			break;
		}
		if (!ref || typeof ref !== 'object') {
			continue;
		}
		const r = ref as Record<string, unknown>;
		const holder = (r.value && typeof r.value === 'object' ? r.value : r) as Record<string, unknown>;
		let payload: { readonly data: string; readonly mimeType: string } | undefined;
		for (const [candidate, bareOk] of [[holder.data, true], [holder.value, false], [r.value, false]] as const) {
			payload = payloadOf(candidate, bareOk);
			if (payload) {
				break;
			}
		}
		const mimeType = mimeOf(holder) || payload?.mimeType || '';
		// The whitelist, not merely image/*: forwarding a type the daemon refuses would
		// fail the entire prompt, so one unsupported attachment would cost the human
		// their question too. It is dropped here, where the shape is known.
		if (!payload || !SUPPORTED_IMAGE_MIME.some(m => m.toLowerCase() === mimeType.toLowerCase())) {
			continue;
		}
		out.push({ type: 'image', data: payload.data, mimeType });
	}
	return out;
}
