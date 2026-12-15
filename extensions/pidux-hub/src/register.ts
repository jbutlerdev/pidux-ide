/**
 * register.ts — thin vscode adapter. The ONLY file in this directory that
 * imports "vscode". All logic lives in the pure modules above.
 */
// shortcut: no vscode import here yet — this file is the integration seam for
// the workbench contributor (agent E) to wire FileSystemProvider,
// InlineCompletionItemProvider, and the LSP client to the pure logic.
// When the fork is assembled, uncomment and fill in:
//
// import * as vscode from "vscode";
// import { HubManager } from "./hubManager.js";
// import { parsePiduxUri, buildPiduxUri, readFile, writeFile, stat, readdir, rm, rename, find, search } from "./remoteFsProvider.js";
// import { translateOutgoing, translateIncoming, ensureAndAttach } from "./remoteLspBridge.js";
// import { FimProvider, extractFimContext } from "./fimCompletion.js";
//
// export function activate(context: vscode.ExtensionContext) { ... }

export { HubManager, type Server, type HubEvent, type Subscriber } from "./hubManager.js";
export {
  parsePiduxUri, buildPiduxUri,
  readFile, writeFile, stat, readdir, rm, rename, mkdir, find, search,
  ConflictError, PermissionError,
} from "./remoteFsProvider.js";
export {
  translateOutgoing, translateIncoming, ensureAndAttach,
  type UriMap, type LspSession, type LspBridgeOpts,
} from "./remoteLspBridge.js";
export {
  extractFimContext, gatherWorkspaceContext, buildPrompt, streamCompletion,
  FimProvider, type FimProviderOpts,
} from "./fimCompletion.js";
export type {
  Entry, FileBody, WriteReq, WriteRes, Hit, SearchRes, FindRes,
  LspEnsureReq, LspEnsureRes, FimContext, FimOptions,
} from "./types.js";
