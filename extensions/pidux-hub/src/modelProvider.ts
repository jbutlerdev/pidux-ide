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
	readonly tooltip: string;
	readonly detail: string;
	readonly capabilities: { readonly imageInput: false; readonly toolCalling: false };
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
		tooltip: 'Answers come from the selected pidux session, not from a model in this window.',
		detail: 'The daemon session is the agent. This entry exists so the chat can send it a turn.',
		capabilities: { imageInput: false, toolCalling: false },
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
