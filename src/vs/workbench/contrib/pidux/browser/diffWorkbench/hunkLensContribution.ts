/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Accept / Reject / Request changes under each hunk of an open review.
 *
 * The changes pane already carries those three buttons for the selected hunks, and
 * `View` opens the diff — so you read the change in one place and decide it in
 * another. This puts the same three commands, with the same arguments, at the hunk
 * itself. One code path: the lens and the pane button reach the identical
 * `pidux.change.*` commands, so neither can drift from the other about what
 * "accept this hunk" sends to the daemon.
 *
 * The provider only answers for the proposed side of a review (`pidux-proposal:`),
 * and only while the change is still pending: a lens on the base side would sit at
 * base coordinates while acting on proposed lines, and a lens on a resolved change
 * would be a button for a decision someone already made.
 */

import type { CodeLens, CodeLensList, CodeLensProvider } from '../../../../../editor/common/languages.js';
import type { IRange } from '../../../../../editor/common/core/range.js';
import type { ITextModel } from '../../../../../editor/common/model.js';
import type { IModelService } from '../../../../../editor/common/services/model.js';
import { HUNK_LENS_COMMANDS, hunkLenses, type HunkLens, type HunkLensCommandIds } from './hunkLenses.js';
import { openReviewForPath } from './openReview.js';
import { buildReviewModel } from './hunks.js';
import { pendingChanges } from '../missionControl/reducer.js';
import type { IPiduxService } from '../piduxService.js';
import type { ProposedChange } from '../protocol.js';

/**
 * The change an open review is showing, while it is still pending.
 *
 * The store is read through the reducer's own `pendingChanges` rather than by
 * indexing the session by hand: the session key is the reducer's business, and a
 * lens that guessed at it would silently stop answering after a key-format change —
 * silently, that is, with the buttons simply not there and nothing to read.
 */
export function reviewChange(
	store: ReturnType<IPiduxService['getState']>,
	serverId: string,
	sessionId: string,
	changeId: string,
): ProposedChange | undefined {
	const state = store?.getState();
	if (!state) {
		return undefined;
	}
	const change = pendingChanges(state, serverId, sessionId).find(c => c.id === changeId);
	return change && change.status === 'pending' ? change : undefined;
}

/**
 * Lens → editor range. A lens is a whole-line affordance: its range starts and ends
 * at column 1 of the hunk's line, which is how vscode renders the command run at
 * the start of that line rather than selecting any text.
 */
export function codeLensesFor(lenses: readonly HunkLens[]): CodeLens[] {
	return lenses.map(lens => {
		const range: IRange = {
			startLineNumber: lens.line,
			startColumn: 1,
			endLineNumber: lens.line,
			endColumn: 1,
		};
		return {
			range,
			command: {
				id: lens.commandId,
				title: lens.label,
				// The commands take one args bag (`{serverId, sessionId, changeId,
				// hunkIds}`), the same shape the changes pane passes.
				arguments: [lens.args],
			},
		};
	});
}

export class PiduxHunkLensProvider implements CodeLensProvider {
	// Fields assigned by hand rather than as parameter properties: the unit tests
	// run this file through node's strip-types loader, which refuses those.
	private readonly pidux: IPiduxService;
	private readonly modelService: IModelService;
	private readonly commands: HunkLensCommandIds;

	constructor(pidux: IPiduxService, modelService: IModelService, commands: HunkLensCommandIds = HUNK_LENS_COMMANDS) {
		this.pidux = pidux;
		this.modelService = modelService;
		this.commands = commands;
	}

	provideCodeLenses(model: ITextModel): CodeLensList | null {
		const review = openReviewForPath(model.uri.path);
		if (!review) {
			return null;
		}
		const change = reviewChange(this.pidux.getState(), review.serverId, review.sessionId, review.changeId);
		if (!change) {
			return null;
		}
		// A hunk cannot be past the end of the document it is drawn on; if the model
		// is shorter than the proposal claims (the file changed under the review), the
		// lens is dropped rather than aimed at a line that does not exist.
		const lastLine = Math.max(1, this.modelService.getModel(model.uri)?.getLineCount() ?? model.getLineCount());
		const lenses = hunkLenses(
			{ serverId: review.serverId, sessionId: review.sessionId, changeId: review.changeId },
			buildReviewModel(change),
			{ isBaseSide: false, commands: this.commands },
		).filter(lens => lens.line <= lastLine);
		return lenses.length ? { lenses: codeLensesFor(lenses) } : null;
	}
}
