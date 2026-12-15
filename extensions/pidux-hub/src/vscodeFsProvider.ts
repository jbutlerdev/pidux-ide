/**
 * vscodeFsProvider — the `pidux://` FileSystemProvider.
 *
 * Thin by design: every decision (URI shape, CAS, sensitive names, search)
 * lives in remoteFsProvider.ts and is covered by its node tests. What is here
 * is the translation between vscode's file model and the daemon's, plus the
 * few places where getting the translation wrong loses data.
 */
import * as vscode from "vscode";
import type { Entry } from "./types.js";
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
	rm as fsRm,
	stat as fsStat,
	isMissingError,
	writeFile as fsWriteFile,
} from "./remoteFsProvider.js";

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
		if (cached) return cached;
		const running = this.inflight.get(serverId);
		if (running) return running;
		const srv = this.lookup(serverId);
		if (!srv) throw vscode.FileSystemError.Unavailable(`pidux: no server configured with id "${serverId}"`);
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
		if (serverId) this.cache.delete(serverId);
		else this.cache.clear();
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
		case "dir": return vscode.FileType.Directory;
		case "symlink": return vscode.FileType.SymbolicLink;
		case "file": return vscode.FileType.File;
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
	private readonly dec = new TextDecoder("utf-8", { fatal: true });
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
			if (e.sha256) this.shaCache.set(uri.toString(), e.sha256);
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
			for (const e of entries) {
				if (e.sha256) {
					this.shaCache.set(this.childUri(uri, e.name).toString(), e.sha256);
				}
			}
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
						if (!isMissingError(err)) throw err;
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
			this.shaCache.set(uri.toString(), res.sha256);
		} catch (err) {
			this.shaCache.delete(uri.toString());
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
			throw vscode.FileSystemError.Unavailable("pidux: cannot move a file between servers or roots");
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
				notARegularFile = e.type !== "file";
			}
			if (options.overwrite) {
				// The daemon never replaces a destination (O_EXCL) — by design, so
				// a stale tree cannot clobber someone else's file. The user has
				// been asked "overwrite?" and said yes, so honour that intent as
				// an explicit remove-then-move rather than failing.
				await fsRm(this.deps.fetch, to.srv.baseUrl, to.srv.token, to.root, to.relpath, true);
				this.forgetTree(newUri);
			}
			await fsRename(this.deps.fetch, from.srv.baseUrl, from.srv.token, from.root, from.relpath, to.relpath, base, notARegularFile);
			this.shaCache.delete(oldUri.toString());
		} catch (err) {
			throw toFsError(err, newUri);
		}
	}

	/**
	 * One websocket per root: `/api/fs/watch?root=` watches the whole root
	 * (the daemon walks it and hands fsnotify to the whole tree). Frames are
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
		let socket: WatchSocket | undefined;
		let disposed = false;
		void this.server(uri).then(({ srv, root }) => {
			if (disposed) return;
			const Ctor = this.deps.WebSocketCtor
				?? (globalThis as { WebSocket?: unknown }).WebSocket as (new (url: string) => WatchSocket) | undefined;
			// No WebSocket in this host: no live events, but reads and writes
			// still work. Refusing to watch must never make the fs unusable.
			if (typeof Ctor !== "function") return;
			const wsUrl = `${srv.baseUrl.replace(/^http/, "ws")}/api/fs/watch?root=${encodeURIComponent(root)}&token=${encodeURIComponent(srv.token)}`;
			const ws = new Ctor(wsUrl);
			socket = ws;
			ws.onmessage = (ev) => this.emitFsEvent(root, uri, ev.data);
			// No reconnect here: the explorer refreshes on demand, and the hub
			// socket owns reconnection for everything that needs to be live. But a
			// socket that died (403 after the root went away, a daemon without the
			// route, Access in front of it) has to be SAID, because the only thing
			// it takes away is "someone else edited this file" — a silent absence
			// nobody can distinguish from a daemon that saw nothing.
			ws.onclose = () => {
				if (disposed) return; // our own dispose() closed it
				this.deps.onError?.(`pidux: live change notifications for ${root} stopped`);
			};
			ws.onerror = () => { /* onclose follows */ };
		}, () => { /* no roots reachable, nothing to watch */ });
		return new vscode.Disposable(() => {
			disposed = true;
			try { socket?.close(); } catch { /* already gone */ }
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
		if (!frame || frame.type !== "fs_event" || !Array.isArray(frame.events)) return;
		const changes: vscode.FileChangeEvent[] = [];
		for (const e of frame.events) {
			const child = this.childUriFromRoot(root, e.path, watched);
			if (!child) continue;
			this.shaCache.delete(child.toString());
			if (e.op === "remove") {
				this.forgetTree(child);
				changes.push({ type: vscode.FileChangeType.Deleted, uri: child });
			} else if (e.op === "create") {
				changes.push({ type: vscode.FileChangeType.Created, uri: child });
			} else {
				changes.push({ type: vscode.FileChangeType.Changed, uri: child });
			}
		}
		if (changes.length) this.emitter.fire(changes);
	}

	private childUri(parent: vscode.Uri, name: string): vscode.Uri {
		return vscode.Uri.joinPath(parent, name);
	}

	/**
	 * A watch frame reports paths relative to the *root*, so rebuild the URI
	 * from (root, path) rather than joining onto the watched uri — they are not
	 * the same thing when the explorer watches a directory above the file.
	 */
	private childUriFromRoot(root: string, relpath: string, watched: vscode.Uri): vscode.Uri | undefined {
		const clean = relpath.replace(/^\.\//, "").replace(/^\/+/, "");
		if (!clean || clean === ".") return watched;
		// A frame is network input: a path that walks up is dropped, not resolved.
		if (clean.split("/").includes("..")) return undefined;
		const parsed = parsePiduxUri(watched.toString());
		const abs = root.replace(/^\/+/, "").replace(/\/+$/, "");
		return vscode.Uri.parse(buildPiduxUri(parsed.serverId, `${abs}/${clean}`));
	}

	private forgetTree(uri: vscode.Uri): void {
		const prefix = uri.toString();
		for (const key of this.shaCache.keys()) {
			if (key === prefix || key.startsWith(prefix + "/")) this.shaCache.delete(key);
		}
	}

	dispose(): void {
		this.emitter.dispose();
		this.shaCache.clear();
	}
}
