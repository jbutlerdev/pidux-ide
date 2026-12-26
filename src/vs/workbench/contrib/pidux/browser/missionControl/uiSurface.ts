/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * What the declarative-UI surface looks like, decided away from the DOM.
 *
 * The daemon already relays a hosted agent's `ctx.ui` dialogs, its notifications
 * and its components; the Android app already draws all three; the reducer here
 * already folds all three into the store. What was missing is the drawing, which
 * meant a pi extension asking a question was heard on a phone and silently
 * ignored on the desktop — an agent blocked waiting for an answer nobody can see
 * is worse than one that errors.
 *
 * This module decides what to show and in what order, so the ordering rule that
 * matters — a blocked agent outranks everything — is a test case rather than an
 * accident of DOM order.
 */

import type { Component, ComponentNode } from '../protocol.js';
import type { PendingDialog, SessionNotification } from './reducer.js';

export interface UiSessionRef {
	serverId: string;
	sessionId: string;
	/** The session's own label, so the row says who is asking. */
	sessionName: string;
}

export type UiAction =
	| { readonly kind: 'value'; readonly value: string }
	| { readonly kind: 'confirm'; readonly confirmed: boolean }
	| { readonly kind: 'cancel' };

export interface UiButton {
	readonly label: string;
	readonly action: UiAction;
	/** True for the button that dismisses without answering. */
	readonly dismiss: boolean;
}

export interface DialogRow {
	readonly who: UiSessionRef;
	readonly dialog: PendingDialog;
	readonly buttons: readonly UiButton[];
	/** True when a free-text answer is expected, so the pane draws an input. */
	readonly wantsText: boolean;
}

export interface NotificationRow {
	readonly who: UiSessionRef;
	readonly note: SessionNotification;
}

export interface ComponentLine {
	readonly kind: 'text' | 'item' | 'pair' | 'progress' | 'button';
	readonly text: string;
	readonly depth: number;
	readonly tone?: string;
	readonly done?: boolean;
	readonly value?: number;
	readonly max?: number;
	readonly action?: UiAction;
	/** `button` lines: the agent's verb for this button, sent verbatim. */
	readonly actionName?: string;
}


export interface ComponentRow {
	readonly who: UiSessionRef;
	/** The component's own id — what POST …/component_action has to name. */
	readonly id: string;
	readonly title: string;
	readonly lines: readonly ComponentLine[];
}

/**
 * What a dialog can be answered with.
 *
 * `select` arrives as an `options` list, `confirm` as a yes/no question and
 * `input`/`editor` as free text with a placeholder — the three shapes pi's
 * `ctx.ui` offers, and the reason the pane needs three widgets rather than one
 * generic button. An unknown method still gets a Cancel: an agent that will not
 * stop waiting for a reply must always be defeatable, which is the whole point
 * of rendering dialogs before anything else.
 */
export function dialogButtons(dialog: PendingDialog): readonly UiButton[] {
	const buttons: UiButton[] = [];
	const options = dialog.options ?? [];
	if (options.length) {
		for (const option of options) {
			if (typeof option === 'string' && option) {
				buttons.push({ label: option, action: { kind: 'value', value: option }, dismiss: false });
			}
		}
	}
	const method = (dialog.method ?? '').toLowerCase();
	if (!options.length && (method.includes('confirm') || method.includes('approve') || method.includes('permission'))) {
		buttons.push({ label: 'Yes', action: { kind: 'confirm', confirmed: true }, dismiss: false });
		buttons.push({ label: 'No', action: { kind: 'confirm', confirmed: false }, dismiss: false });
	}
	buttons.push({ label: 'Cancel', action: { kind: 'cancel' }, dismiss: true });
	return buttons;
}

/** Whether the pane should offer a text box for this dialog. */
export function dialogWantsText(dialog: PendingDialog): boolean {
	if ((dialog.options ?? []).length) {
		return false;
	}
	const method = (dialog.method ?? '').toLowerCase();
	if (method.includes('confirm') || method.includes('approve') || method.includes('permission')) {
		return false;
	}
	return true;
}

/**
 * Rows in the order a human should meet them.
 *
 * Blocked agents first — a session waiting on a dialog is doing nothing else, and
 * the wait is invisible unless someone says so — then notifications (newest
 * first, urgency is pi's own hint), then components, which are decoration that
 * can wait its turn.
 */
export function pendingDialogs(sessions: readonly { who: UiSessionRef; dialog: PendingDialog | null }[]): readonly DialogRow[] {
	const rows: DialogRow[] = [];
	for (const s of sessions) {
		if (!s.dialog) {
			continue;
		}
		rows.push({
			who: s.who,
			dialog: s.dialog,
			buttons: dialogButtons(s.dialog),
			wantsText: dialogWantsText(s.dialog),
		});
	}
	// The agent that has been waiting longest is the one holding up work.
	return rows.sort((a, b) => a.dialog.requestedAt - b.dialog.requestedAt);
}

export function pendingNotifications(sessions: readonly { who: UiSessionRef; notifications: readonly SessionNotification[] }[]): readonly NotificationRow[] {
	const rows: NotificationRow[] = [];
	for (const s of sessions) {
		for (const note of s.notifications) {
			rows.push({ who: s.who, note });
		}
	}
	const rank = (urgency: string) => (urgency === 'important' || urgency === 'high' ? 0 : urgency === 'low' ? 2 : 1);
	return rows.sort((a, b) => rank(a.note.urgency) - rank(b.note.urgency) || b.note.at - a.note.at);
}

/**
 * A component tree, flattened to lines a list pane can show.
 *
 * This is deliberately not a widget renderer: the pane is a list of rows, and a
 * second layout engine inside it would be a second UI toolkit to keep in step
 * with the Android one. Indentation carries the nesting, which is enough for a
 * person to read what the agent wanted to show — and a component nobody can read
 * at all is what this replaces.
 */
export function flattenComponent(node: ComponentNode | undefined, depth = 0): readonly ComponentLine[] {
	if (!node || typeof node !== 'object') {
		return [];
	}
	const out: ComponentLine[] = [];
	const type = (node.type ?? '').toLowerCase();
	const label = typeof node.label === 'string' ? node.label : typeof node.title === 'string' ? node.title : undefined;
	const text = typeof node.text === 'string' ? node.text : label ?? '';

	if (type === 'progress' || (typeof node.value === 'number' && typeof node.max === 'number')) {
		out.push({ kind: 'progress', text, depth, tone: node.tone, value: node.value, max: node.max });
	} else if (text) {
		// `style` is the field the agent actually writes ("title" / "muted" /
		// "mono") and what the Android renderer reads; `tone` is what our own
		// daemon-rendered cards use. A flatten that reads only one of them prints
		// the agent's heading in body type on one platform and not the other.
		const styled = node.style === 'title' ? 'heading' : node.style === 'muted' ? 'muted' : undefined;
		out.push({
			kind: 'text',
			text,
			depth,
			tone: node.tone ?? styled ?? (typeof node.title === 'string' ? 'heading' : undefined),
		});
	}

	for (const item of node.items ?? []) {
		const label = typeof item?.label === 'string' ? item.label.trim() : '';
		if (!label) {
			continue; // a null or blank entry from a malformed component is not a row
		}
		out.push({ kind: 'item', text: label, depth: depth + 1, done: !!item?.done, tone: item?.note ? 'muted' : undefined });
	}
	for (const [key, value] of node.rows ?? []) {
		out.push({ kind: 'pair', text: `${key}: ${value ?? ''}`, depth: depth + 1 });
	}
	for (const button of node.buttons ?? []) {
		const value = typeof button?.value === 'string' ? button.value : button?.label ?? '';
		out.push({
			kind: 'button',
			text: button?.label ?? value,
			depth: depth + 1,
			tone: button?.tone,
			action: button?.action === 'cancel' ? { kind: 'cancel' } : { kind: 'value', value },
			// The agent's own verb for this button ('approve', 'dismiss', a
			// command name). Dropping it here is what made a pressed button mean
			// nothing: there was no name left to send.
			actionName: typeof button?.action === 'string' ? button.action : undefined,
		});
	}
	for (const child of node.children ?? []) {
		out.push(...flattenComponent(child, depth + 1));
	}
	for (const tab of node.tabs ?? []) {
		if (tab?.label) {
			out.push({ kind: 'text', text: tab.label, depth: depth + 1, tone: 'heading' });
		}
		for (const child of tab?.children ?? []) {
			out.push(...flattenComponent(child, depth + 2));
		}
	}
	return out;
}

/** Components of one session, as rows. Empty title falls back to the id. */
export function componentRows(who: UiSessionRef, components: Record<string, Component>): readonly ComponentRow[] {
	return Object.entries(components ?? {}).map(([key, c]) => ({
		who,
		// The store key is the component's identity on the wire: component_action
		// names it, so the row that draws the card has to keep it. Deriving a name
		// from the title means a renamed component is answered under the wrong key.
		id: c?.id || key,
		// Trimmed: a component whose title is whitespace would render an
		// unlabelled block, which reads as broken rather than as untitled.
		title: (c?.title ?? '').trim() || c?.id || key || 'component',
		lines: flattenComponent(c?.tree),
	}));
}

// ─── the fleet: subagents, and the queue of things waiting on you ───────────
//
// Both of these are already in the store — `foldSubagents` has merged presence
// actors and thread components for a long time, and every proposed change has
// been folded since the changes pane was built. What was missing is that the
// desktop showed neither as a *thing you could navigate to*: subagents were a
// count on a row, and proposed changes were only reachable by opening the
// changes pane for the one session already selected. A fleet you can only see
// one session at a time is not a fleet.

export interface SubagentSource {
	readonly id: string;
	readonly name: string;
	readonly status: 'running' | 'idle' | 'done';
	readonly file: string | null;
	readonly progress?: { readonly done: number; readonly total: number };
}

export interface SubagentLine {
	readonly id: string;
	readonly label: string;
	readonly status: string;
	readonly meta: string;
	readonly tone: 'ok' | 'warn' | 'error' | 'muted';
}

const AGENT_RANK: Record<SubagentSource['status'], number> = { running: 0, idle: 1, done: 2 };

/**
 * One row per subagent, working first. A card that has finished still belongs on
 * the screen — it just produced something — but it must not compete for
 * attention with the one currently editing a file, which is the row that tells
 * you where the next change is coming from.
 */
export function subagentLines(cards: readonly SubagentSource[]): readonly SubagentLine[] {
	return cards
		.map(c => {
			const name = (c?.name ?? '').trim();
			const meta: string[] = [];
			if (c?.file) {
				const parts = c.file.split('/').filter(Boolean);
				meta.push(parts[parts.length - 1] ?? c.file);
			}
			if (c?.progress && c.progress.total > 0) {
				meta.push(`${c.progress.done}/${c.progress.total}`);
			}
			return {
				id: c.id,
				label: name || 'agent',
				status: c.status === 'running' ? 'running' : c.status === 'done' ? 'done' : 'idle',
				meta: meta.join(' · '),
				tone: (c.status === 'running' ? 'ok' : c.status === 'done' ? 'muted' : 'muted') as SubagentLine['tone'],
			};
		})
		.sort((a, b) => {
			const rank = AGENT_RANK[a.status as SubagentSource['status']] ?? 3;
			const rankB = AGENT_RANK[b.status as SubagentSource['status']] ?? 3;
			if (rank !== rankB) {
				return rank - rankB;
			}
			return a.label < b.label ? -1 : a.label > b.label ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
		});
}

export interface QueueChange {
	readonly id: string;
	readonly path: string;
	readonly status: string;
	readonly created_at: string;
	readonly hunks: readonly { readonly id: number }[];
}

export interface QueueSubject<C extends QueueChange = QueueChange> {
	readonly who: UiSessionRef;
	readonly cwd: string;
	readonly change: C;
}

export interface QueueEntry<C extends QueueChange = QueueChange> {
	readonly id: string;
	readonly label: string;
	readonly badge: string;
	readonly who: UiSessionRef;
	readonly cwd: string;
	readonly change: C;
}

/**
 * Every proposed change across every server that a human still has to answer,
 * newest first, in one list.
 *
 * Only `pending` qualifies: a `steered` change is one the human already sent
 * back for another attempt, and listing it beside the untouched ones makes the
 * queue read like nothing is being worked on.
 *
 * shortcut: the badge counts hunks rather than pointing at the next unreviewed
 * one, because the change record has no per-hunk applied state — it is applied
 * as a set. When the daemon starts recording which hunk ids landed, this becomes
 * "Hunk k/n" and the row gains a "continue where you left off" affordance.
 */
export function approvalQueue<C extends QueueChange>(subjects: readonly QueueSubject<C>[]): readonly QueueEntry<C>[] {
	return subjects
		.filter(s => s?.change && s.change.status === 'pending')
		.map(s => {
			const parts = (s.change.path ?? '').split('/').filter(Boolean);
			const file = parts[parts.length - 1] ?? s.change.path ?? '';
			const n = (s.change.hunks ?? []).length;
			return {
				id: `${s.who.serverId}/${s.who.sessionId}/${s.change.id}`,
				label: `${s.who.sessionName}: ${file || s.change.id}`,
				badge: n === 0 ? 'Pending' : `${n} hunk${n === 1 ? '' : 's'}`,
				who: s.who,
				cwd: s.cwd,
				change: s.change,
			};
		})
		.sort((a, b) => {
			const ta = Date.parse(a.change.created_at);
			const tb = Date.parse(b.change.created_at);
			const va = Number.isFinite(ta) ? ta : 0;
			const vb = Number.isFinite(tb) ? tb : 0;
			if (va !== vb) {
				return vb - va;
			}
			if (a.label !== b.label) {
				return a.label < b.label ? -1 : 1;
			}
			return a.change.id < b.change.id ? -1 : a.change.id > b.change.id ? 1 : 0;
		});
}
