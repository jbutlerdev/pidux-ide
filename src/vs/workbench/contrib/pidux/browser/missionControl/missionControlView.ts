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
import { type MissionState, foldSubagents, getSession, orderServers, orderSessions, pendingChanges, serverBadge } from './reducer.js';
import type { StripRow } from './missionControlContribution.js';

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

/**
 * Why the composer cannot send, or undefined when it can. Kept out of the DOM on
 * purpose: the three "cannot" cases — no target chosen, a target the server no
 * longer lists, nothing connected — are then assertable without a workbench.
 */
export function composerHint(
	state: MissionState | undefined,
	selected: { serverId: string; sessionId: string } | undefined,
): string | undefined {
	if (!selected) {
		return 'Select a session to talk to';
	}
	if (!state) {
		return 'Still connecting…';
	}
	return getSession(state, selected.serverId, selected.sessionId) ? undefined : 'That session is gone';
}

/** `now` is injected so the same row can be asserted at a fixed instant in tests. */
export function renderMissionStrip(state: MissionState, now: number): StripRow[] {
	const rows: StripRow[] = [];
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
			const pending = pendingChanges(state, serverId, s.id).filter(c => c.status === 'pending').length;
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
			if (cards.length) {
				bits.push(`${plural(cards.length, 'subagent')} running`);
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
		}
	}
	return rows;
}
