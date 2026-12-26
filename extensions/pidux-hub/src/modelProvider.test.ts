/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { directTurnGuidance } from './modelProvider.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	approximateTokens,
	PIDUX_MODEL_ID,
	PIDUX_VENDOR,
	piduxModelInformation,
	providerResponseParts,
} from './modelProvider.ts';

test('the offered model satisfies every required field of the API', () => {
	const m = piduxModelInformation();
	// An empty id or name makes the entry invisible in the Models picker, which
	// puts the chat straight back to "Language model unavailable".
	const strings: Array<[string, string]> = [
		['id', m.id], ['name', m.name], ['family', m.family], ['version', m.version],
		['tooltip', m.tooltip], ['detail', m.detail],
	];
	for (const [field, value] of strings) {
		assert.ok(typeof value === 'string' && value.trim().length > 0, `${field} must be non-empty`);
	}
	assert.ok(m.maxInputTokens > 0 && m.maxOutputTokens > 0, 'token limits must be positive');
		assert.deepEqual(m.capabilities, { imageInput: true, toolCalling: true }, 'both capabilities are load-bearing; see the two tests below');
	assert.equal(m.id, PIDUX_MODEL_ID, 'the id is what the workbench remembers as the selection');
	assert.equal(PIDUX_VENDOR, 'pidux');
});

test('approximateTokens is a meter reading, never zero and never negative', () => {
	const cases: Array<[string | undefined, (n: number) => boolean, string]> = [
		[undefined, n => n === 1, 'no text'],
		['', n => n === 1, 'empty text'],
		['abcd', n => n === 1, 'four characters'],
		['abcde', n => n === 2, 'a partial block rounds up rather than down'],
		['x'.repeat(4000), n => n === 1000, 'a long prompt scales'],
	];
	for (const [input, check, why] of cases) {
		assert.ok(check(approximateTokens(input)), `${why}: got ${approximateTokens(input)}`);
	}
});

test('the provider generates nothing — the daemon session is the only agent', () => {
	// If anyone ever makes this return text, the UI gains a second "agent" that is
	// indistinguishable from the real one. This is the line that says otherwise.
	assert.deepEqual(providerResponseParts(), []);
	assert.equal(providerResponseParts().length, 0);
});

// A turn the model itself is asked to answer must never come back empty-handed:
// empty reads as a broken agent, and the daemon was never even called.
test('directTurnGuidance: an unaimed turn is told who actually answers', () => {
	const guidance = directTurnGuidance(false);
	assert.ok(guidance, 'an unaimed turn must get a message, not silence');
	assert.match(guidance, /pidux panel/);
});

test('directTurnGuidance: an aimed turn stays out of the way', () => {
	assert.strictEqual(directTurnGuidance(true), undefined);
});

test('the pidux model advertises toolCalling, or Agent mode silently refuses every turn', () => {
	// Agent mode filters candidate models by capabilities.toolCalling before it will
	// ask for a default model. With false, getDefaultLanguageModel returns nothing for
	// the pidux extension and every Agent-mode turn dies inside $invokeAgent as
	// "Language model unavailable" — the daemon never being called at all. Ask mode
	// has no such filter, which is how the identical flow worked in one mode and not
	// the other for as long as it took to find. Nothing is generated in this window
	// either way; the agent behind this entry does call tools, in the daemon.
	assert.strictEqual(piduxModelInformation().capabilities.toolCalling, true);
});

test('the pidux model accepts images, because the session behind it does', () => {
	// The daemon's prompt route takes an images[] array (validated, size-capped) and
	// the Android app already sends pictures to it. Claiming imageInput: false here
	// would make this window refuse an attachment the agent can actually handle, so
	// the two clients would disagree about what a session can be shown.
	assert.strictEqual(piduxModelInformation().capabilities.imageInput, true);
});
