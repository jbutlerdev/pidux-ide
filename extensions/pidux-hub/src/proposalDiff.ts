/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * proposalDiff.ts — the vscode seam for "View a proposed change".
 *
 * Displaying text that exists only in memory is the extension host's job:
 * `registerTextDocumentContentProvider` is the supported way, and `vscode.diff`
 * is the same command every diff-viewing extension uses. The workbench pane
 * decides what the proposal says (buildReview — the same buffer the daemon
 * compare-and-swaps on accept) and hands it over; the keying lives in
 * ./proposalDiffCore.ts where a node test can reach it.
 *
 * Doing this from the workbench instead means hand-rolling a file system
 * provider for the proposal, and the text file service will not resolve it: the
 * editor opened only to announce "could not be opened due to an unexpected
 * error". That attempt is why this file is in the extension host.
 */
import * as vscode from 'vscode';
import { PROPOSAL_DIFF_COMMAND, PROPOSAL_SCHEME, ProposalDocuments, type ProposalDiffRequest } from './proposalDiffCore.js';

export { PROPOSAL_DIFF_COMMAND, PROPOSAL_SCHEME, ProposalDocuments };
export type { ProposalDiffRequest };

export function registerProposalDiff(
  context: { subscriptions: { push(d: vscode.Disposable): void } },
  docs: ProposalDocuments = new ProposalDocuments(),
): ProposalDocuments {
  const onDidChange = new vscode.EventEmitter<vscode.Uri>();
  context.subscriptions.push(onDidChange);
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(PROPOSAL_SCHEME, {
    provideTextDocumentContent: (uri: vscode.Uri) => docs.provide(uri.toString()),
    // Without this the host caches the first answer: a second click after the
    // agent revised the change would show the previous buffer.
    onDidChange: onDidChange.event,
  }));
  context.subscriptions.push(vscode.commands.registerCommand(PROPOSAL_DIFF_COMMAND, async (req?: ProposalDiffRequest) => {
    if (!req || typeof req.text !== 'string' || typeof req.original !== 'string' || !req.original) {
      return false; // a malformed request is a caller bug: say nothing rather than open half an editor
    }
    const right = vscode.Uri.parse(docs.set(String(req.key ?? req.label ?? req.original), req.text));
    onDidChange.fire(right); // re-read the document: the same key can now hold a revised proposal
    await vscode.workspace.openTextDocument(right); // materialise the virtual document before diffing it
    await vscode.commands.executeCommand('vscode.diff', vscode.Uri.parse(req.original), right, req.label || 'pidux proposal');
    return true;
  }));
  return docs;
}
