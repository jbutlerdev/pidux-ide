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

export function renderMissionStrip(state: MissionState): StripRow[] {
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
			const bits: string[] = [];
			if (s.compacting) {
				bits.push('compacting');
			}
			if (pending) {
				bits.push(`${pending} change${pending === 1 ? '' : 's'} to review`);
			}
			if (cards.length) {
				bits.push(`${cards.length} subagent${cards.length === 1 ? '' : 's'}`);
			}
			if (s.stale) {
				bits.push('awaiting reconnect');
			}
			rows.push({
				kind: 'session',
				id: `${serverId}/${s.id}`,
				label: s.name,
				tone: s.stale ? 'muted' : LIFE_TONE[s.life] ?? 'muted',
				description: bits.join(' · ') || s.cwd,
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
