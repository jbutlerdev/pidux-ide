/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Find in Files and Quick Open for `pidux://` folders.
 *
 * Without these two registrations a `pidux://` window has no working search at
 * all: the workbench asks its own rippled file search, finds no local disk under
 * the scheme, and reports "no results" for files that are plainly in the tree.
 * "No results" is the dangerous failure, because it looks like an answer.
 *
 * The decisions (how a query becomes rg, where a highlight goes, which filename
 * sorts first) live in remoteSearchCore.ts and are unit-tested; this file only
 * moves bytes between vscode's provider interfaces and the daemon's two routes.
 */
import * as vscode from 'vscode';

import type { FetchFn } from './types.js';
import { buildPiduxUri, find as daemonFind, parsePiduxUri, search as daemonSearch, splitUnderRoot } from './remoteFsProvider.js';
import type { PiduxRoots, ServerLookup } from './vscodeFsProvider.js';
import {
  anchorIncludes, FIND_ASK, findGlobFor, findListingLooksFull, folderRelative, fuzzyFilterPaths, limitHitFor,
  matchGlobs, matchRangeFor, previewRangeFor, findParams, searchParams,
  type HitLike,
} from './remoteSearchCore.js';

export interface SearchDeps {
  lookup: ServerLookup;
  roots: PiduxRoots;
  fetch: FetchFn;
  /** A search that could not be run must not be shown as a search with no results. */
  onError?: (message: string, err?: unknown) => void;
}

interface FolderTarget {
  serverId: string;
  baseUrl: string;
  token: string;
  /** The configured root, exactly as the daemon listed it. */
  root: string;
  /** Folder being searched, relative to that root; '.' is the root itself. */
  relpath: string;
}

async function targetFor(folder: vscode.Uri | undefined, deps: SearchDeps): Promise<FolderTarget | undefined> {
  if (!folder) {
    return undefined;
  }
  const parsed = parsePiduxUri(folder.toString());
  const server = deps.lookup(parsed.serverId);
  if (!server) {
    return undefined;
  }
  const split = splitUnderRoot(parsed.root, await deps.roots.of(parsed.serverId));
  return {
    serverId: parsed.serverId,
    baseUrl: server.baseUrl,
    token: server.token,
    root: split.root,
    relpath: split.relpath,
  };
}

function joinUnder(root: string, relPath: string): string {
  return `${root.replace(/\/+$/, '')}/${relPath.replace(/^\/+/, '')}`;
}

/*
 * A failed search must reject, not return an empty answer with a message attached.
 *
 * The natural thing — `return { message: … }` — is dead code here: this provider is
 * the v1 API, and the workbench wraps it in `OldTextSearchProviderConverter`, whose
 * reduce keeps `limitHit` and drops `message` (searchExtConversionTypes.ts), so the
 * Search view sees a clean completion with zero results. Unreachable daemon, 401,
 * rg missing, rg timed out: all four would render as "nothing found", which is the
 * one outcome a search must never produce. Rejecting instead goes through the
 * manager's error path, where the user is told the search failed.
 */

export function createTextSearchProvider(deps: SearchDeps): vscode.TextSearchProvider {
  return {
    async provideTextSearchResults(query, options, progress, token) {
      let target: FolderTarget | undefined;
      try {
        target = await targetFor(options.folder, deps);
      }
      catch (err) {
        deps.onError?.(`search could not start for ${options.folder.toString(true)}`, err);
        throw err;
      }
      if (!target) {
        // "No server" is a failure of our configuration, not an empty result set.
        throw new Error(`pidux: no server is configured for ${options.folder.toString(true)}`);
      }
      const params = searchParams(query, {
        root: target.root,
        maxResults: options.maxResults,
        includes: anchorIncludes(target.relpath, options.includes),
      });
      if (!params.root) {
        return undefined; // no pattern: nothing to ask, and everything would match
      }
      let result: HitLike[];
      let limitReached: boolean;
      try {
        const res = await daemonSearch(deps.fetch, target.baseUrl, target.token, params);
        result = res.result;
        limitReached = res.limitReached;
      }
      catch (err) {
        deps.onError?.(`search for "${query.pattern}" failed`, err);
        throw err;
      }
      // Everything past the fetch is vscode's own contract: a malformed match
      // throws inside progress.report, and a Search view that shows a bare
      // "Cannot read properties of undefined" tells a user nothing and tells us
      // less. The stack goes where they can see it.
      const requested = Math.max(0, options.maxResults ?? 20000);
      // The daemon has no exclude flag (rg's --glob is include-only in this
      // route), so the user's excludes are applied here, after the answer.
      const kept = result.filter((hit) => !matchGlobs(folderRelative(hit.path, target.relpath), options.excludes ?? []));
      const shown = kept.slice(0, requested);
      try {
      for (const hit of shown) {
        if (token.isCancellationRequested) {
          break;
        }
        const range = matchRangeFor(hit, query);
        const source = new vscode.Range(range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn);
        const inPreview = previewRangeFor(hit, query);
        const preview = new vscode.Range(inPreview.startLineNumber, inPreview.startColumn,
          inPreview.endLineNumber, inPreview.endColumn);
        progress.report({
          uri: vscode.Uri.parse(buildPiduxUri(target.serverId, joinUnder(target.root, hit.path))),
          ranges: source,
          preview: { text: hit.text, matches: preview },
        });
      }
      }
      catch (err) {
        deps.onError?.(`search results for "${query.pattern}" could not be shown`, err);
        console.error(`pidux search results failed: ${err instanceof Error ? err.stack : err}`);
        throw err;
      }
      return { limitHit: limitHitFor({ result: shown, limitReached }, requested) || kept.length > shown.length };
    },
  };
}

export function createFileSearchProvider(deps: SearchDeps): vscode.FileSearchProvider {
  return {
    async provideFileSearchResults(query, options, token) {
      const target = await targetFor(options.folder, deps);
      if (!target) {
        return [];
      }
      const pattern = query.pattern ?? '';
      // Real glob syntax is the user's own filter and rg's answer is the answer;
      // anything else is a fuzzy query, which rg can only PRE-filter (see
      // findGlobFor) and which we rank here.
      const isGlob = /[*?{[]/.test(pattern);
      const glob = findGlobFor(pattern);
      const ask = (asGlob: string) => findParams({
        root: target.root,
        query: asGlob && target.relpath !== '.' ? anchorIncludes(target.relpath, [asGlob])[0] : asGlob,
      });
      let paths: string[];
      try {
        paths = glob ? await daemonFind(deps.fetch, target.baseUrl, target.token, ask(glob)) : [];
        // An empty pre-filter cannot tell "the file is not there" from "the
        // pre-filter was too strict, or the listing was cut off", so the listing
        // itself is asked for. One extra round trip on a miss; correctness is
        // worth it when the answer a user gets is "nothing here". A glob the user
        // typed is not that case — an empty answer to `src/**/*.gen` is the truth.
        if (!isGlob && (!glob || paths.length === 0)) {
          const listed = await daemonFind(deps.fetch, target.baseUrl, target.token, ask(''));
          if (findListingLooksFull(listed, FIND_ASK)) {
            deps.onError?.(`only the first ${FIND_ASK} files of ${target.root} could be listed — `
              + 'a file may be missing from these results');
          }
          paths = listed;
        }
      }
      catch (err) {
        // Quick Open has no channel for "the search failed", so an empty list here
        // is the least bad answer — but say where it came from, in the one place a
        // person who wonders why a file is missing will not think to look.
        deps.onError?.(`file list for ${target.root} failed`, err);
        throw err;
      }
      if (target.relpath !== '.') {
        const prefix = `${target.relpath}/`;
        paths = paths.filter((p) => p.startsWith(prefix));
      }
      const kept = paths.filter((p) => !matchGlobs(folderRelative(p, target.relpath), options.excludes ?? []));
      const cap = Math.max(0, options.maxResults ?? 10000);
      // rg cannot fuzzy, so a typed word is matched here — see fuzzyFilterPaths.
      const ranked = isGlob ? kept.slice(0, cap) : fuzzyFilterPaths(kept, pattern, cap);
      if (token.isCancellationRequested) {
        return [];
      }
      return ranked.map((rel) => vscode.Uri.parse(buildPiduxUri(target.serverId, joinUnder(target.root, rel))));
    },
  };
}

/**
 * Register both providers. Each is guarded because they come from two proposed
 * APIs: a host that does not honour them must still get a working editor, a
 * working file system and a working agent — search is an enhancement, not a
 * dependency, and a missing registration is the kind of thing that would
 * otherwise take the whole extension down at activation.
 */
export function registerPiduxSearch(deps: SearchDeps): vscode.Disposable[] {
  const disposables: vscode.Disposable[] = [];
  const workspace = vscode.workspace as unknown as {
    registerTextSearchProvider?: (scheme: string, provider: vscode.TextSearchProvider) => vscode.Disposable;
    registerFileSearchProvider?: (scheme: string, provider: vscode.FileSearchProvider) => vscode.Disposable;
  };
  // Written out twice rather than looped: the two providers take different
  // argument types, and a loop that type-checks at all is a loop that stopped
  // checking.
  try {
    if (workspace.registerTextSearchProvider) {
      disposables.push(workspace.registerTextSearchProvider('pidux', createTextSearchProvider(deps)));
    }
    else {
      deps.onError?.('pidux text search is unavailable (the host did not honour the search provider API)');
    }
  }
  catch (err) {
    deps.onError?.('pidux text search could not be registered', err);
  }
  try {
    if (workspace.registerFileSearchProvider) {
      disposables.push(workspace.registerFileSearchProvider('pidux', createFileSearchProvider(deps)));
    }
    else {
      deps.onError?.('pidux Quick Open is unavailable (the host did not honour the search provider API)');
    }
  }
  catch (err) {
    deps.onError?.('pidux file search could not be registered', err);
  }
  return disposables;
}
