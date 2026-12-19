/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Request builders for Mission Control.
 *
 * Every one is a pure `(args) → HttpRequest`: no fetch, no vscode, no
 * `window`. The contribution owns the socket/fetch, the token header and the
 * retry policy; these functions own the *shape*, so the shape is testable and
 * wrong payloads show up as red tests instead of 400s in the field.
 *
 * Paths are the ones the daemon registers (server.go `Handler()` plus
 * protocol-v2 §4); ids are encoded here because a malformed path is a bug the
 * caller cannot fix after the fact.
 */

import type { ExecutionMode, HttpRequest, InvolvedStrategy, MessageEntry, SlashCommand } from '../protocol.js';
import type { ServerRef } from '../piduxState.js';

export const EXECUTION_MODES: readonly ExecutionMode[] = ['auto', 'involved'];
export const INVOLVED_STRATEGIES: readonly InvolvedStrategy[] = ['virtual', 'worktree'];
export const PROMPT_DELIVER_AS: readonly ('steer' | 'followUp')[] = ['steer', 'followUp'];

function assertNonEmpty(value: string, what: string): string {
	if (typeof value !== 'string' || value.trim() === '') {
		throw new Error(`${what} is required`);
	}
	return value.trim();
}

function enc(id: string, what: string): string {
	return encodeURIComponent(assertNonEmpty(id, what));
}

/**
 * `POST /api/sessions` — start a session on the daemon.
 *
 * `cwd` is absolute **on the server**, like every path this client sends. An
 * empty or relative one would have the daemon start the agent wherever it
 * happens to be sitting, so it is refused rather than guessed at, and `..` is
 * refused here too — the daemon checks it as well, but failing in the code that
 * made the mistake is worth the duplicate.
 */
export function buildCreateSessionRequest(cwd: string, name?: string): HttpRequest {
	if (typeof cwd !== 'string' || !cwd.startsWith('/') || cwd.split('/').includes('..')) {
		throw new Error('a pidux session needs an absolute server-side cwd');
	}
	const body: Record<string, unknown> = { cwd };
	if (typeof name === 'string' && name.trim() !== '') {
		body.name = name.trim();
	}
	return { method: 'POST', path: '/api/sessions', body };
}

/**
 * `PUT /api/sessions/{id}/mode` — the mode toggle.
 *
 * Both fields are always sent: the daemon's `SetExecutionMode` takes the pair,
 * and sending a partial body would silently pin the other axis to whatever the
 * row already holds (which is not what the toggle means).
 */
export function buildModeToggleRequest(
	sessionId: string,
	executionMode: ExecutionMode,
	involvedStrategy: InvolvedStrategy
): HttpRequest {
	if (!EXECUTION_MODES.includes(executionMode)) {
		throw new Error(`execution_mode must be one of ${EXECUTION_MODES.join('|')}, got ${String(executionMode)}`);
	}
	if (!INVOLVED_STRATEGIES.includes(involvedStrategy)) {
		throw new Error(`involved_strategy must be one of ${INVOLVED_STRATEGIES.join('|')}, got ${String(involvedStrategy)}`);
	}
	return {
		method: 'PUT',
		path: `/api/sessions/${enc(sessionId, 'session id')}/mode`,
		body: { execution_mode: executionMode, involved_strategy: involvedStrategy },
	};
}

export interface PaletteEntry {
	/** stable id for the command palette (never the label — labels collide). */
	id: string;
	/** What the palette lists. */
	label: string;
	description: string;
	/** What lands in the input box when the entry is picked. */
	insertText: string;
	command: SlashCommand;
}

/**
 * Slash-command palette entries from `GET /api/sessions/{id}/commands`.
 *
 * pi's discovered commands and the daemon-mapped built-ins arrive in one list
 * and may repeat a name (a discovered command shadows a built-in of the same
 * name — the daemon already lets the discovered one win, and it is the first
 * occurrence in the response), so: first occurrence per name wins, then a
 * deterministic alphabetical order so the palette is stable across refreshes.
 */
export function buildCommandPalette(
	source: SlashCommand[] | { commands?: SlashCommand[] },
	opts?: { query?: string; sessionId?: string }
): PaletteEntry[] {
	const list = Array.isArray(source) ? source : source?.commands ?? [];
	const query = (opts?.query ?? '').trim().toLowerCase();
	const byName = new Map<string, PaletteEntry>();
	for (const cmd of list) {
		const name = typeof cmd?.name === 'string' ? cmd.name.trim().replace(/^\/+/, '') : '';
		if (!name) {
			continue; // unusable entry, not a palette row
		}
		const lower = name.toLowerCase();
		if (byName.has(lower)) {
			continue;
		}
		const description = typeof cmd.description === 'string' && cmd.description
			? cmd.description
			: typeof cmd.information === 'string' ? cmd.information : '';
		if (query && !lower.includes(query) && !description.toLowerCase().includes(query)) {
			continue;
		}
		byName.set(lower, {
			id: `pidux.slash.${lower}${opts?.sessionId ? '.' + opts.sessionId : ''}`,
			label: `/${name}`,
			description,
			insertText: `/${name} `,
			command: cmd,
		});
	}
	return [...byName.values()].sort((a, b) => {
		// alphabetical to the eye, so case-insensitive; the publisher's own
		// casing stays in the label (pi matches commands case-folded).
		const la = a.label.toLowerCase();
		const lb = b.label.toLowerCase();
		if (la !== lb) {
			return la < lb ? -1 : 1;
		}
		return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
	});
}

/** A palette entry is executed as a plain prompt; the daemon translates
 *  built-ins and forwards everything else to pi. */
export function buildCommandRequest(sessionId: string, entry: PaletteEntry | string): HttpRequest {
	const text = typeof entry === 'string' ? entry : entry.insertText;
	return buildPromptRequest(sessionId, text.trim());
}

/** How many transcript rows one hydrate pulls. The pane shows a glance, not a pager. */
export const MESSAGES_PAGE = 50;

/**
 * `GET /api/sessions/{id}/messages?limit=` — the transcript the daemon already
 * parsed out of pi's jsonl.
 *
 * The panels need this because a hub frame only carries what happened while this
 * window was open: without it, clicking a session that has been talking for an
 * hour opens an empty box and the product looks broken.
 */
export function buildMessagesRequest(sessionId: string, limit: number = MESSAGES_PAGE): HttpRequest {
	// The daemon clamps what it reads, but a caller asking for 10 million rows
	// would be asking for a frozen panel, and the mistake is ours to catch.
	if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
		throw new Error(`limit must be an integer between 1 and 200, got ${String(limit)}`);
	}
	return { method: 'GET', path: `/api/sessions/${enc(sessionId, 'session id')}/messages`, query: { limit } };
}

/**
 * Rows from `/messages` → the `message` entries the reducer already understands.
 *
 * The daemon stores pi's raw jsonl line and hands it back in `entry`, and feeding
 * that through unchanged is what makes dedupe work: the live hub frame carries
 * the same object with the same id, so hydrating and then hearing about it does
 * not print it twice. Rows that only carry entry_id/role/text still dedupe on
 * entry_id. A row with no id at all is dropped rather than given an invented one
 * — an invented id means the same message arriving live prints twice.
 */
export function messageRowsToEntries(body: unknown): MessageEntry[] {
	const wrapper = body as { messages?: unknown; rows?: unknown } | null;
	const rows = Array.isArray(body) ? body : wrapper?.messages ?? wrapper?.rows;
	if (!Array.isArray(rows)) {
		return [];
	}
	const out: MessageEntry[] = [];
	for (const raw of rows) {
		const row = raw as { entry_id?: unknown; entry?: unknown; role?: unknown; text?: unknown; ts?: unknown };
		let entry: MessageEntry | undefined;
		if (typeof row?.entry === 'string') {
			// Stored as the jsonl text it came in as, so it has to be read back.
			try {
				entry = JSON.parse(row.entry) as MessageEntry;
			} catch {
				entry = undefined;
			}
		} else if (row?.entry && typeof row.entry === 'object') {
			entry = row.entry as MessageEntry;
		}
		if (typeof entry?.id === 'string' && entry.id !== '') {
			out.push(entry);
			continue;
		}
		const id = typeof row?.entry_id === 'string' && row.entry_id.trim() !== '' ? row.entry_id : undefined;
		if (!id || typeof row?.text !== 'string') {
			continue;
		}
		out.push({
			type: 'message',
			id,
			timestamp: typeof row.ts === 'string' ? row.ts : '',
			message: { role: typeof row.role === 'string' ? row.role : 'assistant', content: row.text },
		});
	}
	return out;
}

/**
 * `POST /api/sessions/{id}/prompt`.
 *
 * `deliverAs:"steer"` is the mid-turn steer (arrives as a user message in the
 * running turn); `"followUp"` queues behind it. Neither is sent when unset —
 * the daemon's duplicate-submit guard only applies to the plain path, so
 * adding the field gratuitously would defeat it.
 */
export function buildPromptRequest(
	sessionId: string,
	text: string,
	opts?: { deliverAs?: string; images?: unknown[]; files?: unknown[] }
): HttpRequest {
	if (opts?.deliverAs !== undefined && !PROMPT_DELIVER_AS.includes(opts.deliverAs as 'steer')) {
		throw new Error(`deliverAs must be one of ${PROMPT_DELIVER_AS.join('|')}, got ${String(opts.deliverAs)}`);
	}
	const body: Record<string, unknown> = { text: assertNonEmpty(text, 'prompt text') };
	if (opts?.deliverAs) {
		body.deliverAs = opts.deliverAs;
	}
	if (opts?.images?.length) {
		body.images = opts.images;
	}
	if (opts?.files?.length) {
		body.files = opts.files;
	}
	return { method: 'POST', path: `/api/sessions/${enc(sessionId, 'session id')}/prompt`, body };
}

/** Steer the turn that is running right now. */
export function buildSteerRequest(sessionId: string, text: string): HttpRequest {
	return buildPromptRequest(sessionId, text, { deliverAs: 'steer' });
}

/** Queue a message for after the running turn settles. */
export function buildFollowUpRequest(sessionId: string, text: string): HttpRequest {
	return buildPromptRequest(sessionId, text, { deliverAs: 'followUp' });
}

/** `POST /api/sessions/{id}/abort` — no body. */
export function buildAbortRequest(sessionId: string): HttpRequest {
	return { method: 'POST', path: `/api/sessions/${enc(sessionId, 'session id')}/abort` };
}

export type DialogAnswer =
	| { kind: 'value'; value: string }
	| { kind: 'confirm'; confirmed: boolean }
	| { kind: 'cancel' };

/**
 * Derive the answer shape from the dialog's method + what the user typed.
 * `select`/`input`/`editor` answer with a value, `confirm` with a boolean;
 * anything unknown falls back to a value (the extension decides what to make
 * of it) rather than throwing the user's answer away.
 */
export function buildDialogAnswer(method: string, input: { value?: string; confirmed?: boolean; cancelled?: boolean }): DialogAnswer {
	if (input.cancelled) {
		return { kind: 'cancel' };
	}
	const m = (method ?? '').toLowerCase();
	if (m.includes('confirm')) {
		return { kind: 'confirm', confirmed: input.confirmed ?? !!input.value };
	}
	return { kind: 'value', value: input.value ?? '' };
}

/**
 * `POST /api/sessions/{id}/ui` — answer a blocked `ctx.ui` dialog.
 *
 * The child's stdin reader requires the dialog `id` plus **exactly one** of
 * `value` / `confirmed` / `cancelled` (see `Manager.UiResponse`); sending two
 * is rejected downstream in a way that looks like a hung extension, so it is
 * rejected here.
 */
export function buildDialogResponseRequest(sessionId: string, dialogId: string, answer: DialogAnswer): HttpRequest {
	const id = assertNonEmpty(dialogId, 'dialog id');
	const body: Record<string, unknown> = { id };
	switch (answer.kind) {
		case 'value':
			body.value = answer.value ?? '';
			break;
		case 'confirm':
			if (typeof answer.confirmed !== 'boolean') {
				throw new Error('confirm answer requires a boolean `confirmed`');
			}
			body.confirmed = answer.confirmed;
			break;
		case 'cancel':
			body.cancelled = true;
			break;
		default:
			throw new Error(`unknown dialog answer kind: ${String((answer as DialogAnswer).kind)}`);
	}
	return { method: 'POST', path: `/api/sessions/${enc(sessionId, 'session id')}/ui`, body };
}

/**
 * `GET /api/sessions/{id}/components` — the declarative cards an agent published.
 *
 * The hub keeps no backlog and replays nothing, so a window opened after the
 * publish — or reopened after an eviction — sees no cards at all unless a list
 * route can redraw them. That rule is in protocol-v2 precisely so a pane is never
 * stuck on whatever frames happened to arrive while it was looking.
 */
export function buildComponentsRequest(sessionId: string): HttpRequest {
	return { method: 'GET', path: `/api/sessions/${enc(assertNonEmpty(sessionId, 'session id'), 'session id')}/components` };
}

/**
 * `POST /api/sessions/{id}/component_action` — a button on an agent's own card.
 *
 * This is the route that was missing from the bridge whitelist, and the click
 * handler coped by POSTing to the dialog answer route with a component id in it:
 * the daemon never matched it to a pending dialog, so the button visibly pressed
 * and nothing anywhere heard about it. `action` is the agent's own verb, sent
 * verbatim (the daemon handles "dismiss" itself and relays everything else to
 * whoever published the card).
 */
export function buildComponentActionRequest(
	sessionId: string,
	componentId: string,
	action: string,
	value?: string,
): HttpRequest {
	const id = assertNonEmpty(componentId, 'component id');
	const verb = (action ?? '').trim();
	if (!verb) {
		throw new Error('a component action needs the agent\'s verb for the button');
	}
	const body: Record<string, unknown> = { id, action: verb };
	if (value !== undefined) {
		body.value = value;
	}
	return { method: 'POST', path: `/api/sessions/${enc(assertNonEmpty(sessionId, 'session id'), 'session id')}/component_action`, body };
}

// ─── Adding a daemon ─────────────────────────────────────────────────────────

export interface NewServerDraft {
	readonly ok: true;
	readonly server: ServerRef;
	/** What the user should be told happened, including anything assumed for them. */
	readonly note: string;
}

/**
 * The `pidux.servers` value to write after adding one daemon.
 *
 * It appends to the RAW setting and never rebuilds the list from what the service
 * parsed. That distinction is the whole function: `parseServers` yields
 * `{id,baseUrl,token,name}` only, while the setting also carries
 * `cfAccessClientId`/`cfAccessClientSecret` — which the extension host reads
 * straight out of the configuration and sends as Cloudflare Access headers. A
 * helper that writes back the parsed list therefore strips the service identity
 * from every existing daemon, and the one that was working stops authenticating
 * the moment you add a second one. Entries `parseServers` had to reject (a typo,
 * a duplicate id) survive too: they are the user's stated intent, and this
 * command exists to help someone who has not got the file right yet.
 */
export function appendServerEntry(raw: unknown, server: ServerRef): unknown[] {
	const list = Array.isArray(raw) ? raw.slice() : [];
	list.push({
		id: server.id,
		baseUrl: server.baseUrl,
		token: server.token,
		...(server.name ? { name: server.name } : {}),
	});
	return list;
}

export interface NewServerProblem {
	readonly ok: false;
	readonly why: string;
}

/**
 * Turn two things a person typed into an entry `parseServers` will accept.
 *
 * The alternative was telling beta testers to edit JSON, which is the first wall
 * in the product: a token in a settings file, with no completion, no validation,
 * and a config that the workbench silently ignores if one comma is missing. So the
 * checks that decide whether a connection can ever work live here, where they can
 * be tested, and each one names what to do about it.
 *
 * The URL is refused rather than mangled when it carries credentials, a query or a
 * fragment: those are how a pasted "share" link smuggles a second secret to a
 * third party, and the daemon takes the token in a header, never in the URL.
 */
/**
 * The scheme a bare `host:port` gets. It used to be a fixed https, which is wrong
 * for the commonest case by far: the daemon's own default is plain HTTP on
 * 0.0.0.0:8790, so the person typing `127.0.0.1:8791` into the palette — the
 * machine that runs piduxd, which is where most people start — was handed
 * `https://` and then a pane that could only say "could not list sessions".
 * Loopback, the private ranges and mDNS names are where a daemon actually lives;
 * anywhere else assume TLS, because a daemon on the public internet without TLS
 * is not something to encourage.
 */
export function schemeForBareAddress(authority0: string): 'http' | 'https' {
	const authority = (authority0.split('@').pop() ?? '').trim();
	// [::1]:8790 and 127.0.0.1:8790 split on ':' in different places, so the port
	// only comes off when there is exactly one colon to take it from.
	const bracketed = authority.match(/^\[([^\]]+)\]/);
	const host = (bracketed?.[1] ?? (authority.indexOf(':') === authority.lastIndexOf(':') ? authority.slice(0, authority.indexOf(':')) : authority)).toLowerCase();
	if (host === 'localhost' || host === '0.0.0.0' || host === '::1' || host.startsWith('127.')
		|| host.startsWith('10.') || host.startsWith('192.168.') || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
		|| host.endsWith('.local') || host.endsWith('.localhost')) {
		return 'http';
	}
	return 'https';
}

export function buildServerEntry(
	existing: readonly ServerRef[],
	url: string,
	token: string,
	name?: string,
): NewServerDraft | NewServerProblem {
	const raw = (url ?? '').trim();
	const bearer = (token ?? '').trim();
	if (!raw) {
		return { ok: false, why: 'a daemon address is needed, e.g. https://daemon.internal:8891' };
	}
	if (!bearer) {
		return { ok: false, why: 'the daemon token is needed (it is the PIDUX_TOKEN the daemon was started with)' };
	}
	let parsed: URL;
	try {
		parsed = new URL(/^\w+:\/\//.test(raw) ? raw : `${schemeForBareAddress(raw)}://${raw}`);
	}
	catch {
		return { ok: false, why: `"${raw}" is not an address — try https://host:port` };
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		return { ok: false, why: `"${parsed.protocol}" is not a protocol a daemon speaks — use http:// or https://` };
	}
	if (!parsed.hostname) {
		return { ok: false, why: `"${raw}" has no host in it` };
	}
	if (parsed.username || parsed.password) {
		return { ok: false, why: 'leave the username and password out — the daemon token goes in its own field' };
	}
	if (parsed.search || parsed.hash) {
		return { ok: false, why: 'use the address of the daemon itself, without a path, query or #fragment' };
	}
	const baseUrl = `${parsed.protocol}//${parsed.host}`;
	const clash = existing.find(s => s.baseUrl === baseUrl);
	if (clash) {
		return { ok: false, why: `${baseUrl} is already configured as "${clash.name || clash.id}"` };
	}
	// The id is what a pidux:// folder's authority names, so it must be stable and
	// URI-safe; the host is the only thing a user can recognise in it.
	const slug = `${parsed.hostname}${parsed.port ? `-${parsed.port}` : ''}`
		.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'pidux';
	let id = slug;
	for (let n = 2; existing.some(s => s.id === id); n++) {
		id = `${slug}-${n}`;
	}
	const label = (name ?? '').trim() || parsed.hostname;
	return {
		ok: true,
		server: { id, baseUrl, token: bearer, name: label },
		note: existing.some(s => s.id === slug) ? `added as "${id}" (the id was taken)` : `added as "${id}"`,
	};
}
