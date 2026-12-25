/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/**
 * vscode turns `@pidux` into a participant mention only when the composer's current mode is listed
 * in the participant's `modes` (chatRequestParser.ts:165), and a mention that fails to parse takes
 * the `/command` down with it: tryToSlashCommand refuses any subcommand with non-whitespace text
 * before it (chatRequestParser.ts:228), and the leftover `@pidux ` *is* that text. The line then
 * goes out as prose to the default agent — which is pidux anyway in this fork — so the pane answers
 * and the command silently does nothing. That is how `/history` and `/new` looked ignored.
 *
 * Declaring `isDefault` is what makes this fragile: vscode then honours `modes` instead of giving
 * the participant all three (chatParticipant.contribution.ts:337 falls back to `[Ask]`), and the
 * composer is routinely in Edit in this build because the picker reports Agent while no tools agent
 * exists (chatInputPart.ts currentModeKind). So every mode vscode can put the composer in has to be
 * named, and this test is the difference between that being a fact and being a memory.
 */
test('the participant is reachable in every mode vscode can put the composer in', () => {
	const pkg = JSON.parse(readFileSync(new URL('../../../extensions/pidux-hub/package.json', import.meta.url), 'utf8')) as {
		contributes: { chatParticipants: Array<{ id: string; isDefault?: boolean; modes?: string[]; commands?: Array<{ name: string }> }> };
	};
	const participant = pkg.contributes.chatParticipants[0];
	assert.equal(participant.id, 'pidux.agent');
	const modes = participant.modes ?? [];
	for (const mode of ['ask', 'agent', 'edit']) {
		assert.ok(modes.includes(mode), `pidux.agent declares modes ${JSON.stringify(modes)} — without "${mode}" a message typed while the composer is in that mode is prose, and its slash command is never parsed`);
	}
	const commands = (participant.commands ?? []).map(c => c.name);
	for (const name of ['history', 'new']) {
		assert.ok(commands.includes(name), `the ${name} command is not declared, so vscode has nothing to match a typed /${name} against`);
	}
});
