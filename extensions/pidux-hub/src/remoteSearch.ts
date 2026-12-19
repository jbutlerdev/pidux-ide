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
  fuzzyFilterPaths, limitHitFor, matchGlobs, matchRangeFor, previewRangeFor, findParams, searchParams,
} from './remoteSearchCore.js';
import type { HitLike } from './remoteSearchCore.js';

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

/** Restrict a search to the folder vscode asked about — the daemon searches whole roots. */
function includesFor(relpath: string, includes: string[] | undefined): string[] {
  const patterns = (includes ?? []).filter(Boolean);
  const base = patterns.length ? patterns : ['**/*'];
  if (relpath === '.') {
    return base;
  }
  return base.map((pattern) => `${relpath}/${pattern}`);
}

function joinUnder(root: string, relPath: string): string {
  return `${root.replace(/\/+$/, '')}/${relPath.replace(/^\/+/, '')}`;
}

/** A message the Search view can show, rather than an empty list that looks like an answer. */
function completionMessage(err: unknown, what: string): {
  message: { text: string; type: vscode.TextSearchCompleteMessageType };
} {
  const detail = err instanceof Error ? err.message : String(err);
  return {
    message: {
      text: `pidux: ${what} — ${detail}`,
      type: vscode.TextSearchCompleteMessageType.Warning,
    },
  };
}

export function createTextSearchProvider(deps: SearchDeps): vscode.TextSearchProvider {
  return {
    async provideTextSearchResults(query, options, progress, token) {
      let target: FolderTarget | undefined;
      try {
        target = await targetFor(options.folder, deps);
      }
      catch (err) {
        deps.onError?.(`search could not start for ${options.folder.toString(true)}`, err);
        return completionMessage(err, 'search could not start');
      }
      if (!target) {
        return completionMessage(new Error(`no server configured for ${options.folder.toString(true)}`),
          'search could not start');
      }
      const params = searchParams(query, {
        root: target.root,
        maxResults: options.maxResults,
        includes: includesFor(target.relpath, options.includes),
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
        return completionMessage(err, `search for "${query.pattern}" failed`);
      }
      // Everything past the fetch is vscode's own contract: a malformed match
      // throws inside progress.report, and a Search view that shows a bare
      // "Cannot read properties of undefined" tells a user nothing and tells us
      // less. The stack goes where they can see it.
      const requested = Math.max(0, options.maxResults ?? 20000);
      // The daemon has no exclude flag (rg's --glob is include-only in this
      // route), so the user's excludes are applied here, after the answer.
      const kept = result.filter((hit) => !matchGlobs(hit.path, options.excludes ?? []));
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
        const detail = err instanceof Error ? `${err.message} | ${err.stack?.split('\n').slice(1, 4).join(' << ')}` : String(err);
        console.error(`pidux search results failed: ${err instanceof Error ? err.stack : err}`);
        return completionMessage(new Error(detail), `search results for "${query.pattern}" could not be shown`);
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
      const isGlob = /[*?{[]/.test(pattern);
      const params = findParams({
        root: target.root,
        query: isGlob ? (target.relpath === '.' ? pattern : `${target.relpath}/${pattern}`) : '',
      });
      let paths: string[];
      try {
        paths = await daemonFind(deps.fetch, target.baseUrl, target.token, params);
      }
      catch (err) {
        deps.onError?.(`file list for ${target.root} failed`, err);
        return [];
      }
      if (target.relpath !== '.') {
        const prefix = `${target.relpath}/`;
        paths = paths.filter((p) => p.startsWith(prefix));
      }
      const kept = paths.filter((p) => !matchGlobs(p, options.excludes ?? []));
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
