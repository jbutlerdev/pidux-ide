/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * proposalDiffCore.ts — the vscode-free half of "View a proposed change".
 *
 * The buffer on the right-hand side of the review exists only in memory, and it
 * has to be addressable so an editor can open it. Keying those buffers is the
 * only real decision in this feature, so it lives here where a node test can
 * reach it; ./proposalDiff.ts is the thin vscode wrapper.
 */

export const PROPOSAL_SCHEME = 'pidux-proposal';
export const PROPOSAL_DIFF_COMMAND = 'pidux._review.open';

export interface ProposalDiffRequest {
  /** The pidux:// file on the left, as a string (it crosses a process boundary). */
  readonly original: string;
  /** The buffer the daemon would write on accept. */
  readonly text: string;
  readonly label: string;
  /** Keys the virtual document so two reviews of the same path do not collide. */
  readonly key: string;
}

/** `pidux-proposal:/pidux/<key>`, with the key escaped: paths contain slashes. */
export function proposalUriText(key: string): string {
  return `${PROPOSAL_SCHEME}:/pidux/${encodeURIComponent(key)}`;
}

/** The key a uri text was built from, or undefined if it is not one of ours. */
export function proposalKeyOf(uriText: string): string | undefined {
  const prefix = `${PROPOSAL_SCHEME}:/pidux/`;
  if (!uriText.startsWith(prefix)) {
    return undefined;
  }
  try {
    return decodeURIComponent(uriText.slice(prefix.length));
  } catch {
    return undefined; // a mangled escape is not one of ours; serve nothing rather than throw at the editor
  }
}

/** The virtual documents on screen. */
export class ProposalDocuments {
  private readonly docs = new Map<string, string>();

  /** Remember one proposal and return the address an editor should open. */
  set(key: string, text: string): string {
    this.docs.set(key, text);
    return proposalUriText(key);
  }

  /** What the editor sees when it opens that address. */
  provide(uriText: string): string {
    const key = proposalKeyOf(uriText);
    return key === undefined ? '' : this.docs.get(key) ?? '';
  }

  /** Exposed for the test: repeated clicks on one change must not accumulate. */
  get size(): number {
    return this.docs.size;
  }
}
