/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * vscodeFsProvider — the `pidux://` FileSystemProvider.
 *
 * Thin by design: every decision (URI shape, CAS, sensitive names, search)
 * lives in remoteFsProvider.ts and is covered by its node tests. What is here
 * is the translation between vscode's file model and the daemon's, plus the
 * few places where getting the translation wrong loses data.
 */
import * as vscode from 'vscode';
import type { Entry } from './types.js';
import {
	ConflictError,
	PermissionError,
	buildPiduxUri,
	listRoots,
	mkdir as fsMkdir,
	splitUnderRoot,
	parsePiduxUri,
	readFile as fsReadFile,
	readdir as fsReaddir,
	rename as fsRename,
	ensureGone,
	rm as fsRm,
	stat as fsStat,
	isMissingError,
	writeFile as fsWriteFile,
} from './remoteFsProvider.js';

/** One `/api/fs/watch` socket and everyone listening to it (see watch()). */
interface WatchGroup {
	ws: WatchSocket;
	listeners: Set<(raw: string) => void>;
}

/** The slice of WebSocket the watch uses, so tests can hand in a fake. */
export interface WatchSocket {
	onmessage?: ((ev: { data: string }) => void) | null;
	onclose?: ((ev?: unknown) => void) | null;
	onerror?: ((ev?: unknown) => void) | null;
	close(): void;
}

export interface PiduxServerRef {
	id: string;
	name: string;
	baseUrl: string;
	token: string;
	cfAccessClientId?: string;
	cfAccessClientSecret?: string;
}

export type ServerLookup = (serverId: string) => PiduxServerRef | undefined;

/**
 * Which absolute directories each server exports, cached. Asked once per
 * server and refreshed on the paths that prove it stale (a 403 naming a root,
 * an explicit refresh). A path outside every root is an error rather than a
 * guess — §1 says guessing is not a fallback.
 */
export class PiduxRoots {
	private readonly cache = new Map<string, string[]>();
	private readonly inflight = new Map<string, Promise<string[]>>();

	constructor(
		private readonly lookup: ServerLookup,
		private readonly fetchImpl: (url: string, opts?: unknown) => Promise<Response>,
		private readonly onUnavailable?: (serverId: string, err: unknown) => void,
	) {}

	async of(serverId: string): Promise<string[]> {
		const cached = this.cache.get(serverId);
		if (cached) {
			return cached;
		}
		const running = this.inflight.get(serverId);
		if (running) {
			return running;
		}
		const srv = this.lookup(serverId);
		if (!srv) {
			throw vscode.FileSystemError.Unavailable(`pidux: no server configured with id "${serverId}"`);
		}
		const p = listRoots(this.fetchImpl as never, srv.baseUrl, srv.token)
			.then((roots) => {
				this.cache.set(serverId, roots);
				return roots;
			})
			.catch((err) => {
				// A server without the route (older daemon) must not make the
				// filesystem unusable — say which one, and where it stopped.
				this.onUnavailable?.(serverId, err);
				throw err;
			})
			.finally(() => { this.inflight.delete(serverId); });
		this.inflight.set(serverId, p);
		return p;
	}

	/** Drop one server's cache (config changed, or a root appeared/disappeared). */
	forget(serverId?: string): void {
		if (serverId) {
			this.cache.delete(serverId);
		}
		else {
			this.cache.clear();
		}
	}
}

export interface FsProviderDeps {
	lookup: ServerLookup;
	roots: PiduxRoots;
	fetch: (url: string, opts?: unknown) => Promise<Response>;
	/** Injectable for the watch socket; defaults to the global WebSocket. */
	WebSocketCtor?: new (url: string) => WatchSocket;
	/** Non-fatal trouble worth showing the user (a watch that stopped). */
	onError?: (message: string, err?: unknown) => void;
}

function toFileType(entry: Entry): vscode.FileType {
	switch (entry.type) {
		case 'dir': return vscode.FileType.Directory;
		case 'symlink': return vscode.FileType.SymbolicLink;
		case 'file': return vscode.FileType.File;
		default: return vscode.FileType.Unknown;
	}
}

function mtimeMillis(rfc3339: string): number {
	const t = Date.parse(rfc3339);
	// A garbage mtime must not become NaN and poison a sort or a dirty-check;
	// 0 ("unknown") is the least wrong answer and is visible as such.
	return Number.isFinite(t) ? t : 0;
}

/**
 * Map a REST failure onto the error type vscode understands. The workbench
 * shows the message we pass, so it names the server-side condition rather
 * than re-wording it into something vaguer.
 */
function toFsError(err: unknown, uri: vscode.Uri): vscode.FileSystemError {
	if (err instanceof ConflictError) {
		// A stale base sha is a precondition failure: the caller must re-read
		// and try again, which is what "unavailable" prompts the workbench to
		// offer. FileExists would be wrong (the file does exist; so does ours).
		return vscode.FileSystemError.Unavailable(
			`pidux: ${uri.toString(true)} changed on the server (now ${err.serverSha256.slice(0, 12)}…, ${err.serverMtime}). Reload and retry.`,
		);
	}
	const msg = err instanceof Error ? err.message : String(err);
	// "no such file or directory" is how Go spells ENOENT (os.Lstat,
	// EvalSymlinks), and it is the wording the daemon forwards verbatim. Matching
	// only "not found"/"does not exist" turned an ordinary missing file into
	// Unavailable, which vscode's createFolder/writeFile treat as "stop, the
	// server is down" instead of "it is not there yet, go ahead" — so creating a
	// directory failed on a healthy daemon.
	if (isMissingError(err)) {
		return vscode.FileSystemError.FileNotFound(uri.toString(true) + `: ${msg}`);
	}
	if (/already exists|exists/i.test(msg)) {
		return vscode.FileSystemError.FileExists(uri.toString(true) + `: ${msg}`);
	}
	if (/403|forbidden|permission|denied/i.test(msg)) {
		return vscode.FileSystemError.NoPermissions(uri.toString(true) + `: ${msg}`);
	}
	return vscode.FileSystemError.Unavailable(`pidux: ${uri.toString(true)}: ${msg}`);
}

export class PiduxFileSystemProvider implements vscode.FileSystemProvider {
	private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
	readonly onDidChangeFile: vscode.Event<vscode.FileChangeEvent[]> = this.emitter.event;

	/**
	 * uri → sha256 of the bytes we last saw for it. The write CAS needs a base
	 * and the workbench does not always stat before saving; without this cache
	 * every save would pay a round trip, and — worse — a provider that simply
	 * sent no sha would skip the check entirely (the daemon refuses that for
	 * files, but only because we made it).
	 */
	private readonly shaCache = new Map<string, string>();
	/**
	 * Files a save was refused on because the server had moved on. They stay here
	 * until something is read from them again, which is what makes the second Save
	 * fail instead of taking the server's current sha as its base.
	 */
	private readonly conflicted = new Set<string>();
	/** Live-change sockets, shared per (server, root) — see watch(). */
	private readonly watchGroups = new Map<string, WatchGroup>();
	private readonly dec = new TextDecoder('utf-8', { fatal: true });
	private readonly enc = new TextEncoder();

	constructor(private readonly deps: FsProviderDeps) {}

	/**
	 * uri → (configured root, path under it). The URI carries one path and the
	 * API needs two, so the split comes from what the *daemon* says it exports.
	 */
	private async server(uri: vscode.Uri): Promise<{ srv: PiduxServerRef; root: string; relpath: string }> {
		const parsed = parsePiduxUri(uri.toString());
		const srv = this.deps.lookup(parsed.serverId);
		if (!srv) {
			throw vscode.FileSystemError.Unavailable(`pidux: no server configured with id "${parsed.serverId}"`);
		}
		let rooted;
		try {
			rooted = splitUnderRoot(parsed.root, await this.deps.roots.of(parsed.serverId));
		} catch (err) {
			// A refusal here almost always means the operator changed the export
			// list while the window was open. Dropping the cached answer makes the
			// NEXT call re-read it; keeping it meant "no configured root contains
			// …" until the user reloaded the window, with no hint that a refresh
			// command exists.
			if (err instanceof PermissionError || /403|forbidden/i.test(err instanceof Error ? err.message : String(err))) {
				this.deps.roots.forget(parsed.serverId);
			}
			const msg = err instanceof Error ? err.message : String(err);
			throw vscode.FileSystemError.Unavailable(`pidux: ${uri.toString(true)}: ${msg}`);
		}
		return { srv, ...rooted };
	}

	async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
		const { srv, root, relpath } = await this.server(uri);
		try {
			const e = await fsStat(this.deps.fetch, srv.baseUrl, srv.token, root, relpath);
			// Deliberately NOT this.shaCache.set(...): stat is metadata, and vscode
			// calls it on its own — explorer refresh, focus change, its dirty-check.
			// A cache filled here holds "whatever the server has now", not "the bytes
			// this buffer was loaded from", and a save that sends the former passes
			// the compare-and-swap while overwriting somebody else's edit.
			return {
				type: toFileType(e),
				// The daemon reports mtime only; ctime is not something fsnotify
				// or stat can give us across a daemon, so it mirrors mtime.
				ctime: mtimeMillis(e.mtime),
				mtime: mtimeMillis(e.mtime),
				size: e.size,
			};
		} catch (err) {
			throw toFsError(err, uri);
		}
	}

	async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
		const { srv, root, relpath } = await this.server(uri);
		try {
			const entries = await fsReaddir(this.deps.fetch, srv.baseUrl, srv.token, root, relpath, true);
			// No shaCache.fill here either (see stat): a listing is the server's
			// present state, and saving against it is exactly how a refused save
			// becomes a silent overwrite. The cost is one stat on a save that was
			// never preceded by a read in this window.
			return entries.map((e) => [e.name, toFileType(e)]);
		} catch (err) {
			throw toFsError(err, uri);
		}
	}

	async readFile(uri: vscode.Uri): Promise<Uint8Array> {
		const { srv, root, relpath } = await this.server(uri);
		try {
			const body = await fsReadFile(this.deps.fetch, srv.baseUrl, srv.token, root, relpath);
			this.shaCache.set(uri.toString(), body.sha256);
			// Whoever asked now holds the server's own bytes, so a refusal recorded
			// against an older buffer no longer applies.
			this.conflicted.delete(uri.toString());
			return this.enc.encode(body.text);
		} catch (err) {
			throw toFsError(err, uri);
		}
	}

	async writeFile(
		uri: vscode.Uri,
		content: Uint8Array,
		options: { readonly create: boolean; readonly overwrite: boolean },
	): Promise<void> {
		const { srv, root, relpath } = await this.server(uri);
		let text: string;
		try {
			// fatal:true: the daemon stores text only. Decoding a PNG "leniently"
			// would hand it replacement characters and silently destroy the file.
			text = this.dec.decode(content);
		} catch {
			throw vscode.FileSystemError.Unavailable(
				`pidux: ${uri.toString(true)} is not valid UTF-8; the pidux daemon stores text files only`,
			);
		}

		// vscode's two flags decide whether the file must/may/must-not exist.
		const mustBeNew = options.create && !options.overwrite;
		const key = uri.toString();
		if (this.conflicted.has(key)) {
			// See the ConflictError branch below: this buffer is known to be stale,
			// and nothing has been read since. Saving now would carry a base we did
			// not load these bytes from.
			throw vscode.FileSystemError.Unavailable(
				`pidux: ${uri.toString(true)} changed on the server and this buffer is still the old one; reload (File: Revert) before saving`,
			);
		}
		let base: string | undefined;
		try {
			if (!mustBeNew) {
				base = this.shaCache.get(uri.toString());
				if (base === undefined) {
					try {
						const e = await fsStat(this.deps.fetch, srv.baseUrl, srv.token, root, relpath);
						base = e.sha256;
					} catch (err) {
						// Save-as-new is the common case, not an error: the file has no
						// base to compare against, and the daemon's create path is what
						// refuses to clobber an existing file without one. Anything
						// else — auth, unreachable — must still stop the save rather
						// than turn a save into a blind create.
						if (!isMissingError(err)) {
							throw err;
						}
					}
				}
			}
			const res = await fsWriteFile(this.deps.fetch, srv.baseUrl, srv.token, {
				root,
				path: relpath,
				text,
				sha256: base,
				mkdir: true,
			});
			this.shaCache.set(key, res.sha256);
			this.conflicted.delete(key);
		} catch (err) {
			if (err instanceof ConflictError) {
				// The base we just sent is provably not what the server holds. Drop it
				// and remember the refusal: with only the delete, the NEXT Save — no
				// read in between, and vscode's own stat refilling a metadata-derived
				// cache — would take the winner's sha, pass the CAS, and quietly
				// replace the file the first save was refused from overwriting. That is
				// the whole point of §1's CAS being on the bytes the client read.
				this.shaCache.delete(key);
				this.conflicted.add(key);
			}
			// Any other failure (network, unreachable) leaves the cached base alone:
			// retrying must carry the same base, not go looking for a newer one.
			throw toFsError(err, uri);
		}
	}

	async createDirectory(uri: vscode.Uri): Promise<void> {
		const { srv, root, relpath } = await this.server(uri);
		try {
			await fsMkdir(this.deps.fetch, srv.baseUrl, srv.token, root, relpath);
		} catch (err) {
			throw toFsError(err, uri);
		}
	}

	async delete(uri: vscode.Uri, options: { readonly recursive: boolean }): Promise<void> {
		const { srv, root, relpath } = await this.server(uri);
		try {
			await fsRm(this.deps.fetch, srv.baseUrl, srv.token, root, relpath, options.recursive);
			this.forgetTree(uri);
		} catch (err) {
			throw toFsError(err, uri);
		}
	}

	async rename(
		oldUri: vscode.Uri,
		newUri: vscode.Uri,
		options: { readonly overwrite: boolean },
	): Promise<void> {
		const from = await this.server(oldUri);
		const to = await this.server(newUri);
		if (from.srv.id !== to.srv.id || from.root !== to.root) {
			throw vscode.FileSystemError.Unavailable('pidux: cannot move a file between servers or roots');
		}
		try {
			let base = this.shaCache.get(oldUri.toString());
			// Only regular files carry a sha256 in an Entry, so a cached base means
			// "regular file — move it under CAS". Anything else has to be looked at
			// before the call: the daemon demands a base only for regular files (it
			// stats the source itself), so a directory moves without one. Assuming
			// otherwise made renaming a FOLDER always fail, blaming the user for
			// skipping a conflict check the server never asks a directory for.
			let notARegularFile = false;
			if (base === undefined) {
				const e = await fsStat(this.deps.fetch, from.srv.baseUrl, from.srv.token, from.root, from.relpath);
				base = e.sha256;
				notARegularFile = e.type !== 'file';
			} else {
				// The cache only ever holds a regular file's hash (directories carry
				// none), so a hit means "this is a file, checked under CAS".
				notARegularFile = false;
			}
			// Who deletes the destination, and what the compare-and-swap can still
			// buy. vscode's fileService (doMoveCopy) deletes the target itself —
			// recursively — for a provider without the atomic-rename capability,
			// which is any provider whose daemon has no replace primitive (§1's
			// rename is O_EXCL on purpose). By the time this method is called with
			// overwrite, the destination is therefore usually gone already, and a
			// second delete must not turn that into a failed move: ensureGone is
			// idempotent. What the source check below still buys is that a move the
			// daemon WOULD refuse is refused here, with the server's hash in the
			// message, instead of the source sitting untouched while the user is
			// told the rename "failed" for reasons nobody can see.
			//
			// shortcut: no daemon-side atomic replace means this sequence
			// (check, delete, move) is not atomic; a concurrent writer can still
			// land in the window. Upgrading needs /api/fs/rename to take the base
			// and replace in one call — a protocol change, not client cleverness.
			if (options.overwrite && !notARegularFile) {
				const now = await fsStat(this.deps.fetch, from.srv.baseUrl, from.srv.token, from.root, from.relpath);
				if (now.sha256 !== base) {
					throw new ConflictError(now.sha256 ?? '', now.mtime ?? '');
				}
				await ensureGone(this.deps.fetch, to.srv.baseUrl, to.srv.token, to.root, to.relpath);
				this.forgetTree(newUri);
			}
			try {
				await fsRename(this.deps.fetch, from.srv.baseUrl, from.srv.token, from.root, from.relpath, to.relpath, base, notARegularFile);
			} catch (err) {
				const why = err instanceof Error ? err.message : String(err);
				// A destination that appeared between the remove above and this call,
				// or an overwrite of a directory (never removed above, because a
				// recursive delete on a "yes" would be a data loss of its own).
				if (!options.overwrite || !/exist/i.test(why) || err instanceof ConflictError) {
					throw err;
				}
				await ensureGone(this.deps.fetch, to.srv.baseUrl, to.srv.token, to.root, to.relpath);
				this.forgetTree(newUri);
				await fsRename(this.deps.fetch, from.srv.baseUrl, from.srv.token, from.root, from.relpath, to.relpath, base, notARegularFile);
			}
			this.shaCache.delete(oldUri.toString());
		} catch (err) {
			throw toFsError(err, newUri);
		}
	}

	/**
	 * One websocket per (server, root), shared by every watch() call underneath
	 * it. `/api/fs/watch?root=` watches the whole root — the daemon walks it and
	 * hands fsnotify to the entire tree — and vscode calls watch() once per
	 * watched parent, so twenty open editors used to mean twenty sockets and
	 * twenty recursive walks of the same tree. Frames are
	 * `{type:"fs_event", root, events:[{op,path}]}`.
	 *
	 * shortcut: no Cloudflare Access headers — a WebSocket cannot set them, the
	 * same limit hubManager.connect documents. Behind Access, edits made by
	 * someone else show up on refresh instead of live.
	 */
	watch(uri: vscode.Uri, _options: { readonly recursive: boolean }): vscode.Disposable {
		// watch() is synchronous by contract and the root lookup is not: start
		// the lookup and open the socket when it lands. A watch that begins a
		// round trip late is fine; blocking the caller is not available.
		let groupKey: string | undefined;
		let listener: ((raw: string) => void) | undefined;
		let disposed = false;
		void this.server(uri).then(({ srv, root }) => {
			if (disposed) {
				return;
			}
			const Ctor = this.deps.WebSocketCtor
				?? (globalThis as { WebSocket?: unknown }).WebSocket as (new (url: string) => WatchSocket) | undefined;
			// No WebSocket in this host: no live events, but reads and writes
			// still work. Refusing to watch must never make the fs unusable.
			if (typeof Ctor !== 'function') {
				return;
			}
			groupKey = `${srv.id}|${root}`;
			let group = this.watchGroups.get(groupKey);
			if (!group) {
				const wsUrl = `${srv.baseUrl.replace(/^http/, 'ws')}/api/fs/watch?root=${encodeURIComponent(root)}&token=${encodeURIComponent(srv.token)}`;
				const ws = new Ctor(wsUrl);
				const created: WatchGroup = { ws, listeners: new Set() };
				group = created;
				this.watchGroups.set(groupKey, created);
				ws.onmessage = (ev) => {
					for (const l of [...created.listeners]) {
						l(ev.data);
					}
				};
				// No reconnect here: the explorer refreshes on demand, and the hub
				// socket owns reconnection for everything that needs to be live. But a
				// socket that died (403 after the root went away, a daemon without the
				// route, Access in front of it) has to be SAID, because the only thing
				// it takes away is "someone else edited this file" — a silent absence
				// nobody can distinguish from a daemon that saw nothing.
				ws.onclose = () => {
					if (this.watchGroups.get(groupKey!) !== created) {
						return;
					} // closed by us
					this.watchGroups.delete(groupKey!);
					if (created.listeners.size > 0) {
						this.deps.onError?.(`pidux: live change notifications for ${root} stopped`);
					}
				};
				ws.onerror = () => { /* onclose follows */ };
			}
			listener = (raw: string) => this.emitFsEvent(root, uri, raw);
			group.listeners.add(listener);
		}, () => { /* no roots reachable, nothing to watch */ });
		return new vscode.Disposable(() => {
			disposed = true;
			if (groupKey === undefined || listener === undefined) {
				return;
			}
			const group = this.watchGroups.get(groupKey);
			if (!group) {
				return;
			}
			group.listeners.delete(listener);
			if (group.listeners.size === 0) {
				// Drop the map entry BEFORE closing: onclose must not report a
				// socket we retired ourselves as having stopped on its own.
				this.watchGroups.delete(groupKey);
				try { group.ws.close(); } catch { /* already gone */ }
			}
		});
	}

	/** One `{"type":"fs_event", …}` frame → the change events vscode wants. */
	private emitFsEvent(root: string, watched: vscode.Uri, raw: string): void {
		let frame: { type?: string; events?: { op: string; path: string }[] };
		try {
			frame = JSON.parse(raw);
		} catch {
			return;
		}
		if (!frame || frame.type !== 'fs_event' || !Array.isArray(frame.events)) {
			return;
		}
		const changes: vscode.FileChangeEvent[] = [];
		for (const e of frame.events) {
			const child = this.childUriFromRoot(root, e.path, watched);
			if (!child) {
				continue;
			}
			this.shaCache.delete(child.toString());
			if (e.op === 'remove') {
				this.forgetTree(child);
				changes.push({ type: vscode.FileChangeType.Deleted, uri: child });
			} else if (e.op === 'create') {
				changes.push({ type: vscode.FileChangeType.Created, uri: child });
			} else {
				changes.push({ type: vscode.FileChangeType.Changed, uri: child });
			}
		}
		if (changes.length) {
			this.emitter.fire(changes);
		}
	}

	/**
	 * A watch frame reports paths relative to the *root*, so rebuild the URI
	 * from (root, path) rather than joining onto the watched uri — they are not
	 * the same thing when the explorer watches a directory above the file.
	 */
	private childUriFromRoot(root: string, relpath: string, watched: vscode.Uri): vscode.Uri | undefined {
		const clean = relpath.replace(/^\.\//, '').replace(/^\/+/, '');
		if (!clean || clean === '.') {
			return watched;
		}
		// A frame is network input: a path that walks up is dropped, not resolved.
		if (clean.split('/').includes('..')) {
			return undefined;
		}
		const parsed = parsePiduxUri(watched.toString());
		const abs = root.replace(/^\/+/, '').replace(/\/+$/, '');
		return vscode.Uri.parse(buildPiduxUri(parsed.serverId, `${abs}/${clean}`));
	}

	private forgetTree(uri: vscode.Uri): void {
		const prefix = uri.toString();
		for (const key of this.shaCache.keys()) {
			if (key === prefix || key.startsWith(prefix + '/')) {
				this.shaCache.delete(key);
			}
		}
		// A path that has been deleted or moved away is no longer a stale buffer
		// the user must reload, and keeping the mark would block saving whatever
		// takes its name.
		for (const key of this.conflicted) {
			if (key === prefix || key.startsWith(prefix + '/')) {
				this.conflicted.delete(key);
			}
		}
	}

	dispose(): void {
		this.emitter.dispose();
		this.shaCache.clear();
		this.conflicted.clear();
	}
}
