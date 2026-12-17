/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * "View" — open a proposed change in the workbench's own diff editor.
 *
 * A sidebar row can tell you a change exists; it cannot show you 40 lines of
 * it. The review has to happen where code is read: Monaco's diff editor, with
 * its own side-by-side toggle, inline view, word wrap and scrolling, on the
 * left the file as the daemon serves it and on the right the buffer the daemon
 * would write if you accepted. Nothing here reimplements any of that — the
 * preview comes from ./diffWorkbenchView (which is also what the daemon's
 * compare-and-swap will check), and the editor is `vscode.diff`.
 */
import { URI } from '../../../../../base/common/uri.js';
import { localize2 } from '../../../../../nls.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { ILanguageService } from '../../../../../editor/common/languages/language.js';
import { IModelService } from '../../../../../editor/common/services/model.js';
import { Action2, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import type { ProposedChange } from '../protocol.js';
import { buildReview } from './diffWorkbenchView.js';

export const PIDUX_OPEN_REVIEW_COMMAND = 'pidux.change.view';

/** The scheme the hub extension's file system provider is registered for. */
const PIDUX_SCHEME = 'pidux';

/** The preview is a model, so it needs a resource nobody else will claim. */
function previewResource(changeId: string): URI {
	return URI.from({ scheme: 'inmemory', authority: 'pidux-review', path: `/${changeId}` });
}

/**
 * Join the session's working directory and the change's daemon-relative path
 * into a pidux:// URI. Done by hand rather than URI.joinPath because the
 * session cwd is text from the daemon and may or may not carry a leading slash.
 */
function proposedFileUri(serverId: string, cwd: string, path: string): URI {
	const segments = [...(cwd ?? '').split('/'), ...(path ?? '').split('/')].filter(s => s.length > 0 && s !== '.');
	return URI.from({ scheme: PIDUX_SCHEME, authority: serverId, path: `/${segments.join('/')}` });
}

export async function openProposedChange(
	deps: {
		fileService: IFileService;
		modelService: IModelService;
		languageService: ILanguageService;
		notificationService: INotificationService;
		commandService: ICommandService;
	},
	serverId: string,
	cwd: string,
	change: ProposedChange,
): Promise<boolean> {
	const original = proposedFileUri(serverId, cwd, change.path);
	let baseText = '';
	try {
		baseText = (await deps.fileService.readFile(original)).value.toString();
	} catch {
		baseText = ''; // op=create has no base; a real read failure shows up as an empty left side
	}
	const review = buildReview({ change, baseText });
	if (!review.result.ok) {
		// Say why rather than opening an editor that lies: the file moved under
		// the proposal, and the daemon would refuse this apply too.
		deps.notificationService.warn(`pidux: cannot preview ${change.path} — ${review.result.message}`);
		return false;
	}
	const resource = previewResource(change.id);
	deps.modelService.destroyModel(resource); // a stale preview of an earlier round must not survive
	// createById(null) is plaintext on purpose: the left side gets its language
	// from the real file's path, and inventing a path→language table here would
	// be a second one to keep in step with the extensions that already own it.
	deps.modelService.createModel(review.result.text, deps.languageService.createById(null), resource);
	await deps.commandService.executeCommand('vscode.diff', original, resource, `${change.path} (proposed ${change.op})`);
	return true;
}

class ViewProposedChangeCommand extends Action2 {
	constructor() {
		super({ id: PIDUX_OPEN_REVIEW_COMMAND, title: localize2('piduxViewChange', 'pidux: View a proposed change in the diff editor') });
	}

	async run(accessor: ServicesAccessor, args?: { serverId?: string; cwd?: string; change?: ProposedChange }): Promise<boolean> {
		const change = args?.change;
		if (!args?.serverId || !change) {
			return false;
		}
		// All accessor.get() before the first await: vscode's accessor is only
		// valid during the synchronous part of run().
		return openProposedChange({
			fileService: accessor.get(IFileService),
			modelService: accessor.get(IModelService),
			languageService: accessor.get(ILanguageService),
			notificationService: accessor.get(INotificationService),
			commandService: accessor.get(ICommandService),
		}, args.serverId, args.cwd ?? '', change);
	}
}

registerAction2(ViewProposedChangeCommand);
