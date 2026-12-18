/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * The chat model provider that lets @pidux be invoked at all — and why it answers
 * with no tokens.
 *
 * vscode's chat widget refuses to run a participant until a model is selected for
 * the participant's mode. A Copilot-free product has no model provider, so the
 * turn stopped at "Language model unavailable" and our handler never ran. This
 * provider exists to make that one check pass.
 *
 * It must never answer a prompt itself. The agent is the daemon session; a model
 * that generated text here would be a second, fake agent that competes with the
 * real one and would look identical in the UI. So `provideLanguageModelChatResponse`
 * yields nothing on purpose, and every word the user reads comes from
 * ./chatParticipant.ts talking to the daemon.
 */

/** The vendor segment of the model's identifier — shows up as the Models picker entry. */
export const PIDUX_VENDOR = 'pidux';

/** Stable id: the workbench remembers the selected model by it across sessions. */
export const PIDUX_MODEL_ID = 'pidux-session';

export interface PiduxModelInformation {
	readonly id: string;
	readonly name: string;
	readonly family: string;
	readonly version: string;
	readonly maxInputTokens: number;
	readonly maxOutputTokens: number;
	// Only honoured when the extension is allowed the chatProvider proposal; without it a
	// brand-new profile has no model to pick and every turn dies as "Language model
	// unavailable" before the participant is reached.
	readonly isDefault: true;
	readonly tooltip: string;
	readonly detail: string;
	// Literal types on purpose: this entry must not claim an ability nothing backs.
	// toolCalling is true because the agent behind this entry does call tools — in the
	// daemon — and Agent mode will not route a turn to a model that lacks the flag.
	readonly capabilities: { readonly imageInput: true; readonly toolCalling: true };
}

/**
 * The one model on offer. `maxInputTokens` is generous because nothing here is
 * actually truncated by this number — the daemon and pi decide what fits, and a
 * small value here would make the widget refuse long transcripts.
 */
export function piduxModelInformation(): PiduxModelInformation {
	return {
		id: PIDUX_MODEL_ID,
		name: 'pidux session',
		family: 'pidux',
		version: '1',
		maxInputTokens: 200_000,
		maxOutputTokens: 32_000,
		isDefault: true,
		tooltip: 'Answers come from the selected pidux session, not from a model in this window.',
		detail: 'The daemon session is the agent. This entry exists so the chat can send it a turn.',
		// imageInput is true because the session behind this entry takes pictures: the
	// daemon's prompt route accepts an images[] array (validated, size-capped) and
	// the Android app already sends them. Claiming false here would refuse the
	// attachment in this window for a capability the agent has.
	//
	// toolCalling must be true. Agent mode filters candidate models by this
		// capability before it will send a turn at all: with false, getDefaultLanguageModel
		// returns nothing for the pidux extension and every Agent-mode turn dies inside
		// $invokeAgent as "Language model unavailable" without the daemon ever being
		// called (Ask mode has no such filter, which is why the identical flow worked
		// there and nowhere else). It is also the honest value: this entry stands for the
		// daemon session, and that agent does call tools — it edits files, runs commands
		// and proposes changes. No text is generated in this window either way.
		capabilities: { imageInput: true, toolCalling: true },
	};
}

/**
 * A rough token estimate, only ever used for the widget's context meters.
 *
 * A quarter of the characters is the usual stand-in and nothing here makes a
 * decision based on it; 1 for empty input so a meter never divides by zero.
 */
export function approximateTokens(text: string | undefined): number {
	if (!text) {
		return 1;
	}
	return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * What the provider streams when the widget asks *it* to generate: nothing.
 *
 * Returning text here would create a second agent that looks exactly like the
 * real one. The empty array is the assertion of that rule, and the reason the
 * chat participant (not this provider) is the only path to an answer.
 */
export function providerResponseParts(): readonly [] {
	return [];
}

/**
 * The answer to give when the widget asked *this provider* to speak and no
 * pidux session is aimed.
 *
 * Silence here was a genuine defect, found by measurement: a prompt with no
 * participant mention was accepted, handed to a provider that deliberately
 * yields no tokens, and rendered an empty assistant bubble about two seconds
 * later. Nothing reached the daemon and nothing said so — which reads to a human
 * as "the agent is broken", the very confusion the "@pidux " prefill had been
 * papering over. An unaimed turn has no agent to serve it, so it must fail
 * visibly and point at the gesture that works.
 */
export function directTurnGuidance(hasAimedSession: boolean): string | undefined {
	if (hasAimedSession) {
		return undefined;
	}
	return 'pidux does not answer through this model — the daemon session does. Pick a session in the pidux panel, then ask again.';
}
