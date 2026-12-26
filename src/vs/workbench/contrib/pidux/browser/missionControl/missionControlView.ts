/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Mission Control strip: read model → flat render rows.
 *
 * The `ViewPane` in the fork does nothing but turn these rows into elements
 * (`ht()` + `DisposableStore`) and set the context keys; keeping the mapping
 * here is what makes the strip's ordering testable without the workbench.
 */
import { type MissionState, foldSubagents, orderServers, orderSessions, pendingChanges, serverBadge } from './reducer.js';
import type { ProposedChange } from '../protocol.js';
import type { StripRow } from './missionControlContribution.js';
import {
	approvalQueue, componentRows, dialogButtons, dialogWantsText, pendingDialogs, subagentLines, type QueueSubject, type UiSessionRef,
} from './uiSurface.js';

const LIFE_TONE: Record<string, StripRow['tone']> = {
	running: 'ok',
	compacting: 'ok',
	settled: 'muted',
	idle: 'muted',
	unknown: 'muted',
	exited: 'warn',
	detached: 'warn',
	closed: 'error',
};

const LIFE_WORD: Record<string, string> = {
	running: 'running',
	compacting: 'compacting',
	settled: 'settled',
	idle: 'idle',
	unknown: 'unknown',
	exited: 'exited',
	detached: 'detached',
	closed: 'closed',
};

/** The last path segment — what a person actually calls a repository. */
export function repoName(cwd: string): string {
	const parts = cwd.split('/').filter(Boolean);
	return parts.length ? parts[parts.length - 1] : cwd;
}

/**
 * "3m ago" in the coarse unit a reader wants. Undefined rather than "unknown":
 * a row that has never moved should not claim it moved just now.
 */
export function ago(iso: string | null, now: number): string | undefined {
	if (!iso) {
		return undefined;
	}
	const at = Date.parse(iso);
	if (!Number.isFinite(at)) {
		return undefined;
	}
	const s = Math.max(0, Math.round((now - at) / 1000));
	if (s < 45) {
		return 'just now';
	}
	if (s < 2700) {
		return `${Math.round(s / 60)}m ago`;
	}
	if (s < 86400) {
		return `${Math.round(s / 3600)}h ago`;
	}
	return `${Math.round(s / 86400)}d ago`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** `now` is injected so the same row can be asserted at a fixed instant in tests. */
export function renderMissionStrip(state: MissionState, now: number): StripRow[] {
	const rows: StripRow[] = [];
	// Sessions blocked on a question are lifted to the top of the whole pane,
	// oldest wait first. A session that cannot continue until someone answers is
	// the only thing in here that is doing nothing while looking like it is doing
	// something, and Android already puts it first.
	const waiting: { who: UiSessionRef; dialog: import('./reducer.js').PendingDialog | null }[] = [];
	// Typed with the change the review needs (op, base hash, content), not the
	// subset the label reads: a queue row has to be able to open the diff.
	const queueSubjects: QueueSubject<ProposedChange>[] = [];
	for (const serverId of orderServers(state)) {
		const badge = serverBadge(state, serverId)!;
		rows.push({
			kind: 'server',
			id: serverId,
			label: badge.label,
			tone: badge.tone,
			description: `${badge.sessionCount} session${badge.sessionCount === 1 ? '' : 's'}${badge.stale ? ' · state may be stale' : ''}`,
			context: { 'pidux.server.link': badge.link, 'pidux.server.attention': badge.attention, 'pidux.server.stale': badge.stale },
		});
		for (const s of orderSessions(state, serverId)) {
			const allChanges = pendingChanges(state, serverId, s.id);
			const pending = allChanges.filter(c => c.status === 'pending').length;
			const cards = foldSubagents(state, serverId).filter(c => c.sessionId === s.id);
			// What needs the user, first, in the description — this is the line that
			// should make someone look at the row at all.
			const bits: string[] = [];
			if (s.dialog) {
				bits.push('a question is waiting for an answer');
			}
			if (pending) {
				bits.push(`${plural(pending, 'change')} to review`);
			}
			if (s.compacting) {
				bits.push('compacting its context');
			}
			// Name first — it is what identifies the session. The repo belongs on the
			// quiet line only when the name is not already the repo: an unnamed session
			// otherwise read "repo · repo · 5 messages". The absolute path is on the
			// tooltip, where it says something a glance does not need.
			const label = s.name && s.name !== s.id ? s.name : repoName(s.cwd);
			const repo = repoName(s.cwd);
			const meta: string[] = label === repo ? [] : [repo];
			const messages = s.messageCount || s.transcript.length;
			if (messages) {
				meta.push(plural(messages, 'message'));
			}
			if (s.model) {
				meta.push(s.model);
			}
			const when = ago(s.lastActiveAt, now);
			if (when) {
				meta.push(when);
			}
			const who: UiSessionRef = { serverId, sessionId: s.id, sessionName: label };
			waiting.push({ who, dialog: s.dialog });
			rows.push({
				kind: 'session',
				id: `${serverId}/${s.id}`,
				// The fold uses the id as a placeholder until the daemon names the
				// session, and a UUID as the loudest word on a row is precisely the
				// unreadability this rewrite is about — the folder says more.
				label,
				tone: s.stale ? 'muted' : LIFE_TONE[s.life] ?? 'muted',
				status: s.dialog ? 'waiting for you' : s.stale ? 'awaiting reconnect' : LIFE_WORD[s.life] ?? s.life,
				description: bits.join(' · ') || undefined,
				meta: meta.join(' · '),
				title: `${label}\n${s.cwd}`,
				context: {
					'pidux.session.life': s.life,
					'pidux.session.executionMode': s.executionMode,
					'pidux.session.involvedStrategy': s.involvedStrategy,
					'pidux.session.hasBlockedDialog': s.dialog !== null,
					'pidux.session.pendingChanges': pending,
					// steering/abort are only meaningful while a turn owns the session
					'pidux.session.canSteer': s.life === 'running' || s.life === 'compacting',
				},
			});
			// The agent's own workers, as rows rather than as a count on the parent.
			// Where a subagent is editing is the best available hint about what is
			// about to change, and a count tells you nothing you can act on.
			for (const a of subagentLines(cards)) {
				rows.push({
					kind: 'subagent',
					id: `${serverId}/${s.id}#agent-${a.id}`,
					label: a.label,
					tone: a.tone,
					status: a.status,
					meta: a.meta,
					description: label,
					context: { 'pidux.subagent.status': a.status },
				});
			}
			// What the agent asked us to show, under the thing that asked. The
			// reducer has folded all of this for a long time; the desktop was the
			// surface that never drew any of it.
			for (const n of s.notifications) {
				rows.push({
					kind: 'notify',
					id: `${serverId}/${s.id}#notify-${n.id}`,
					label: n.text,
					tone: n.urgency === 'important' || n.urgency === 'high' ? 'warn' : 'muted',
					description: label,
					context: { 'pidux.notify.urgency': n.urgency },
				});
			}
			for (const row of componentRows(who, s.components)) {
				rows.push({
					kind: 'component',
					id: `${serverId}/${s.id}#cmp-${row.id}`,
					label: row.title,
					tone: 'muted',
					description: label,
					lines: row.lines,
					componentId: row.id,
					sessionId: s.id,
					context: { 'pidux.component.lines': row.lines.length },
				});
			}
			for (const c of allChanges) {
				queueSubjects.push({ who: { serverId, sessionId: s.id, sessionName: label }, cwd: s.cwd, change: c });
			}
		}
	}

	// One queue for every daemon, because "what is waiting on me" is a question a
	// human asks once, not once per server. Reaching it meant opening the changes
	// pane for whichever session happened to be selected.
	const queue = approvalQueue(queueSubjects);
	if (queue.length) {
		rows.push({
			kind: 'queue',
			id: 'approval-queue',
			label: 'Approval queue',
			tone: 'warn',
			badge: String(queue.length),
			context: { 'pidux.queue.count': queue.length },
		});
		for (const e of queue) {
			rows.push({
				kind: 'queueEntry',
				id: `queue/${e.id}`,
				label: e.label,
				tone: 'warn',
				badge: e.badge,
				meta: e.who.serverId,
				title: `${e.change.path}\n${e.cwd}`,
				queue: e,
				context: { 'pidux.queueEntry.hunks': (e.change.hunks ?? []).length },
			});
		}
	}

	const blocked: StripRow[] = [];
	for (const d of pendingDialogs(waiting)) {
		const asked = ago(new Date(d.dialog.requestedAt).toISOString(), now);
		blocked.push({
			kind: 'dialog',
			// The answer route needs the session; keeping it on the row beats slicing
			// it back out of the row id (which a title containing '#' used to break).
			sessionId: d.who.sessionId,
			id: `${d.who.serverId}/${d.who.sessionId}#dlg-${d.dialog.id}`,
			label: d.dialog.prompt || d.dialog.title || d.dialog.method,
			tone: 'warn',
			status: 'waiting for you',
			description: `${d.who.sessionName} · asked ${asked ?? 'just now'}`,
			dialogId: d.dialog.id,
			buttons: dialogButtons(d.dialog),
			wantsText: dialogWantsText(d.dialog),
			title: `${d.dialog.title ?? d.dialog.method}\n${d.who.serverId} / ${d.who.sessionId}`,
			context: { 'pidux.dialog.method': d.dialog.method, 'pidux.dialog.hasOptions': (d.dialog.options ?? []).length > 0 },
		});
	}
	return blocked.concat(rows);
}
