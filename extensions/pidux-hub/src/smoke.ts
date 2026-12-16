/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * smoke — the extension's own test, run INSIDE the extension host by
 *
 *   code.sh --extensionTestsPath=<…>/extensions/pidux-hub/out/smoke.js
 *
 * The node suites cover the pure half; they cannot import "vscode", which means
 * they cannot tell whether a FileSystemProvider is registered, whether a save
 * goes through the compare-and-swap, or whether a wrong API signature was
 * silently tolerated by a mock. This file drives the real thing against a real
 * daemon and prints one line per check; the exit code is the failure count.
 *
 * It expects a user settings.json containing:
 *   {"pidux.servers":[{"id":"test","baseUrl":"…","token":"…"}]}
 * and a workspace whose root is exported by that daemon. Which daemon, which
 * token and which root are the runner's, handed down by test/pidux/smoke.sh as
 * PIDUX_SMOKE_URL / PIDUX_SMOKE_TOKEN / PIDUX_SMOKE_ROOT — a check that talks to
 * a different server than the provider does tests nothing.
 */
import * as vscode from 'vscode';
import { HubManager } from './hubManager';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as http from 'node:http';

/** The two globals this harness compares: the extension host swaps in its own WebSocket. */
function hostGlobals(): { WebSocket?: unknown; __vscodeOriginalWebSocket?: unknown } {
	return globalThis as { WebSocket?: unknown; __vscodeOriginalWebSocket?: unknown };
}

const TAG = 'PIDUX-SMOKE';
// Read from the runner rather than hardcoded: `smoke.sh --daemon X --token Y`
// used to change only the settings.json, so the provider saved to X while every
// seeding call and every "someone else changed it" write hit localhost — the
// CAS check then contended against a different server than it tested.
const DAEMON_URL = (process.env['PIDUX_SMOKE_URL'] ?? 'http://127.0.0.1:8899').replace(/\/+$/, '');
const DAEMON_TOKEN = process.env['PIDUX_SMOKE_TOKEN'] ?? 'testtoken123';
const EXPECT_ROOT = process.env['PIDUX_SMOKE_ROOT'] ?? '';
let failures = 0;
const results: string[] = [];

function ok(name: string, detail?: string): void {
	results.push(`${TAG} ok   ${name}${detail ? ` — ${detail}` : ''}`);
}

function fail(name: string, err: unknown): void {
	failures++;
	// The frame, not just the message: a check that says "UriError" from
	// somewhere inside a provider tells you nothing about which call did it.
	const where = err instanceof Error && err.stack
		? ` @ ${err.stack.split('\n').slice(1, 9).filter((l) => !l.includes('/out/vs/base/common/uri')).join(' <- ').trim().slice(0, 200)}`
		: '';
	results.push(`${TAG} FAIL ${name} — ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}${where}`);
}

async function check(name: string, fn: () => Promise<string | void>): Promise<void> {
	try {
		const detail = await fn();
		ok(name, typeof detail === 'string' ? detail : undefined);
	} catch (err) {
		fail(name, err);
	}
}

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) {
		throw new Error(message);
	}
}

function piduxUri(path: string): vscode.Uri {
	return vscode.Uri.parse(`pidux://test/${path.replace(/^\/+/, '')}`);
}

interface SeenFim { prompt?: string; model?: string }
let fimEndpoint: { server: http.Server; seen: SeenFim[] } | undefined;

/**
 * The inline-completion endpoint, started on demand at the port the runner's
 * settings.json points pidux.fim.endpoint at. Only a server can say what the
 * provider actually sent: whether the model was handed the document's prefix
 * (a provider that sent only the cursor's line would still "work" and produce
 * nonsense) and whether the model name from settings reached the wire.
 */
async function startFimEndpoint(port = Number(process.env.PIDUX_SMOKE_FIM_PORT) || 8891): Promise<{ server: http.Server; seen: SeenFim[] }> {
	if (fimEndpoint) {
		return fimEndpoint;
	}
	const seen: SeenFim[] = [];
	const server = http.createServer((req, res) => {
		let raw = '';
		req.on('data', (c) => { raw += c; });
		req.on('end', () => {
			try { seen.push(JSON.parse(raw || '{}')); } catch { seen.push({}); }
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.write(`data: ${JSON.stringify({ choices: [{ text: 'pidux-fim-says hello' }] })}\n\n`);
			res.write('data: [DONE]\n\n');
			res.end();
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, '127.0.0.1', resolve);
	});
	fimEndpoint = { server, seen };
	return fimEndpoint;
}

/** Raw REST against the daemon — the "someone else changed the file" actor. */
async function daemon(p: string, body?: unknown): Promise<any> {
	const res = await fetch(`${DAEMON_URL}${p}`, {
		method: body === undefined ? 'GET' : 'POST',
		headers: { Authorization: `Bearer ${DAEMON_TOKEN}`, 'Content-Type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	return { status: res.status, json: text ? JSON.parse(text) : {} };
}

export async function run(): Promise<number> {
	// Which directory to drive is the daemon's answer, not this file's guess, and
	// it is asked for the way the provider asks: through listRoots, so a
	// regression in the client's own roots path fails here instead of in the
	// field. The first root is the fixture the checks below assume (notes.txt,
	// src/, and the seeded secrets at its top level).
	const { listRoots } = await import('./remoteFsProvider.js');
	const roots = await listRoots(fetch as never, DAEMON_URL, DAEMON_TOKEN);
	const ROOT_ABS = roots[0] ?? '';
	const ROOT_URI_PATH = ROOT_ABS.replace(/^\/+/, '');
	// One stamp per run: the daemon pools a language server per (cmd, cwd) for
	// five minutes, so a second run inside that window talks to a process that
	// already saw the first run's document (see the completion check).
	const STAMP = Date.now();
	const LANG_NAME = `smoke-lang-${STAMP}.sh`;
	const LANG_REL = `${ROOT_URI_PATH}/${LANG_NAME}`;

	if (!ROOT_ABS) {
		fail('daemon exports a root', new Error('/api/fs/roots returned no root — nothing to test'));
		const summary0 = `${TAG} FAIL 0/1 checks`;
		console.log(results.join('\n'));
		console.log(summary0);
		return 1;
	}

	// ── activation ───────────────────────────────────────────────────────────
	// Stated up front because three features (presence, fs watch, language
	// server channels) ride a WebSocket and a host without one fails them all
	// in silence — the extension host is not a browser, and Electron's node has
	// not always exposed the global.
	ok(`host globals: WebSocket=${typeof hostGlobals().WebSocket}, fetch=${typeof fetch}`);

	await check('extension is active', async () => {
		const ext = vscode.extensions.getExtension('pidux.pidux-hub');
		assert(ext, 'extension pidux.pidux-hub is not installed in this host');
		if (!ext.isActive) {
			await ext.activate();
		}
		assert(ext.isActive, 'activate() did not complete');
	});

	await check('commands are contributed', async () => {
		const commands = await vscode.commands.getCommands(true);
		assert(commands.includes('pidux.refresh'), 'pidux.refresh missing');
		assert(commands.includes('pidux.showStatus'), 'pidux.showStatus missing');
	});

	// ── the pidux:// filesystem ──────────────────────────────────────────────
	await check('roots resolve through /api/fs/roots', async () => {
		assert(roots.length > 0, 'the daemon exports nothing, so there is nothing to test');
		// Compared against something the runner owns. Reading a value out of the
		// list and then asserting the list contains it can only fail when the list
		// is empty, which is not a check of anything.
		if (EXPECT_ROOT) {
			assert(roots.includes(EXPECT_ROOT),
				`the daemon does not export the root this run was handed (${EXPECT_ROOT}); it says ${roots.join(', ')}`);
		}
		return roots.join(', ');
	});

	await check('stat on the root says Directory', async () => {
		const stat = await vscode.workspace.fs.stat(piduxUri(ROOT_URI_PATH));
		assert(stat.type === vscode.FileType.Directory, `type = ${stat.type}`);
		assert(stat.mtime > 0, 'mtime must be a real timestamp, not NaN/0');
		return `mtime ${new Date(stat.mtime).toISOString()}`;
	});

	await check('readDirectory lists the workspace', async () => {
		const entries = await vscode.workspace.fs.readDirectory(piduxUri(ROOT_URI_PATH));
		const names = entries.map(([n]) => n);
		assert(names.includes('notes.txt'), `notes.txt missing from ${names.join(', ')}`);
		assert(names.includes('src'), `src missing from ${names.join(', ')}`);
		return names.join(', ');
	});

	await check('a sensitive name is not offered by the explorer', async () => {
		// smoke.sh puts these on disk on purpose. Without them this check is
		// vacuous — "the listing has no .env" is trivially true when nobody ever
		// made one, and deleting the daemon's sensitive-name filter would keep it
		// green — so the seed is verified first with node's fs, which the daemon
		// cannot filter. That also means this runner must sit on the box the root
		// is on; smoke.sh writes the fixture itself.
		const seeds = ['.env', 'id_rsa', '.ssh', 'sub/.git-credentials'];
		for (const s of seeds) {
			// node's fs, because the claim is "the file is there and the daemon hid
			// it". Promises, not the sync API: this runs in the extension host, where a
			// blocking stat stalls every other extension in the process.
			const seeded = await fs.promises.access(path.join(ROOT_ABS, s)).then(() => true, () => false);
			assert(seeded,
				`fixture is missing ${s}: this check would pass without it (smoke.sh seeds it)`);
		}
		// The daemon never lists .env; the provider must not invent it either,
		// because a FileProvider that guessed would let the user "open" a
		// credential the daemon deliberately keeps out of sight.
		const names = (await vscode.workspace.fs.readDirectory(piduxUri(ROOT_URI_PATH))).map(([n]) => n);
		for (const leak of ['.env', 'id_rsa', '.ssh']) {
			assert(!names.includes(leak), `${leak} leaked into the listing: ${names.join(', ')}`);
		}
		const subNames = (await vscode.workspace.fs.readDirectory(piduxUri(`${ROOT_URI_PATH}/sub`))).map(([n]) => n);
		assert(!subNames.includes('.git-credentials'),
			`.git-credentials leaked from a nested directory: ${subNames.join(', ')}`);
		let threw = false;
		try {
			await vscode.workspace.fs.readFile(piduxUri(`${ROOT_URI_PATH}/.env`));
		} catch {
			threw = true;
		}
		assert(threw, 'reading .env directly must not succeed');
		return `${seeds.length} secrets on disk, none listed`;
	});

	await check(`readFile returns the daemon's bytes`, async () => {
		const bytes = await vscode.workspace.fs.readFile(piduxUri(`${ROOT_URI_PATH}/notes.txt`));
		const text = new TextDecoder().decode(bytes);
		assert(text.startsWith('line1'), `got ${JSON.stringify(text.slice(0, 20))}`);
	});

	await check('readDirectory on a file fails instead of returning []', async () => {
		let threw = false;
		try {
			await vscode.workspace.fs.readDirectory(piduxUri(`${ROOT_URI_PATH}/notes.txt`));
		} catch {
			threw = true;
		}
		assert(threw, 'a directory listing of a file must be an error');
	});

	await check('write + delete round-trips through the provider', async () => {
		const target = piduxUri(`${ROOT_URI_PATH}/pidux-smoke-tmp/hello.txt`);
		await vscode.workspace.fs.createDirectory(piduxUri(`${ROOT_URI_PATH}/pidux-smoke-tmp`));
		await vscode.workspace.fs.writeFile(target, new TextEncoder().encode('written by smoke\n'));
		const back = new TextDecoder().decode(await vscode.workspace.fs.readFile(target));
		assert(back === 'written by smoke\n', `read back ${JSON.stringify(back)}`);
		await vscode.workspace.fs.delete(piduxUri(`${ROOT_URI_PATH}/pidux-smoke-tmp`), { recursive: true });
		let gone = false;
		try {
			await vscode.workspace.fs.stat(target);
		} catch {
			gone = true;
		}
		assert(gone, 'the tree is still there after delete(recursive)');
	});

	await check('names that need encoding work: space, unicode, percent, hash, question mark', async () => {
		// Nothing else in any suite has ever written a filename that is not
		// [a-z0-9./-]. Three independent things have to agree on the encoding of
		// one name: the query parameter the daemon is sent (encodeURIPath), the
		// path parsed back out of a pidux:// URI, and the string the sha cache is
		// keyed by — which the caller builds (vscode's own serializer) while the
		// file watcher rebuilds it from (root, relpath) through encodeSegment. A
		// mismatch does not merely look wrong: the second save below would find no
		// cached base, go out on the create path, and be refused for clobbering a
		// file the provider itself just wrote.
		const stamp = Date.now();
		const dir = `odd-${stamp}`;
		const name = 'sp ace/üñï—x/we%ird #1?.txt';
		// ROOT_URI_PATH carries no leading slash (piduxUri() supplies it) and Uri.from
		// demands one when an authority is present.
		const made = (p: string) => vscode.Uri.from({ scheme: 'pidux', authority: 'test', path: `/${ROOT_URI_PATH}/${dir}/${p}` });
		const file = made(name);
		const text = `unicode ${stamp}\n`;
		await vscode.workspace.fs.createDirectory(made('sp ace/üñï—x'));
		await vscode.workspace.fs.writeFile(file, new TextEncoder().encode(text));
		const back = new TextDecoder().decode(await vscode.workspace.fs.readFile(file));
		assert(back === text, `the bytes that came back are not the bytes written: ${JSON.stringify(back)}`);
		// Through the provider again: same URI, so this save must find the base the
		// read cached under its toString(). Divergent encoders make this throw.
		await vscode.workspace.fs.writeFile(file, new TextEncoder().encode(`edited ${stamp}\n`));
		const listed = await vscode.workspace.fs.readDirectory(made('sp ace'));
		assert(listed.some(([n]) => n === 'üñï—x'), `the unicode directory is not listed: ${JSON.stringify(listed)}`);
		const moved = made('sp ace/üñï—x/renamed %25 #2.txt');
		await vscode.workspace.fs.rename(file, moved, { overwrite: false });
		const movedBack = new TextDecoder().decode(await vscode.workspace.fs.readFile(moved));
		assert(movedBack === `edited ${stamp}\n`, `the move changed the contents: ${JSON.stringify(movedBack)}`);
		await vscode.workspace.fs.delete(made(dir), { recursive: true, useTrash: false });
		return `wrote, saved, listed and moved ${JSON.stringify(name)}`;
	});

	await check(`a save with a stale base is refused (the CAS is the provider's job)`, async () => {
		const rel = `${ROOT_URI_PATH}/cas-target.txt`;
		const target = piduxUri(rel);
		// Seed the file and let the provider cache its sha. Unique content per
		// run: a rerun must not find last run's "winner" still on disk, or the
		// conflict below would not be a conflict.
		const seed = `v1 ${Date.now()}\n`;
		await daemon('/api/fs/write', { root: ROOT_ABS, path: 'cas-target.txt', text: seed });
		await vscode.workspace.fs.readFile(target); // populates the sha cache
		// …then change it behind the provider's back, the way another editor
		// or a `git checkout` would.
		const current = await daemon(`/api/fs/stat?root=${encodeURIComponent(ROOT_ABS)}&path=cas-target.txt`);
		const winner = `changed by someone else ${Date.now()}\n`;
		await daemon('/api/fs/write', {
			root: ROOT_ABS, path: 'cas-target.txt', text: winner,
			sha256: current.json.sha256,
		});
		let conflicted: unknown;
		try {
			await vscode.workspace.fs.writeFile(target, new TextEncoder().encode('my stale save\n'));
		} catch (err) {
			conflicted = err;
		}
		assert(conflicted, 'the stale save was accepted — that is silent data loss');
		// …and the RETRY. This is where a client that asks "what does the server
		// have now?" instead of "what did I load?" quietly lets the loser win:
		// nothing has been read since the refusal, so this buffer is still
		// provably the old one, and a stat from the explorer or vscode's own
		// dirty-check would have handed the save the winner's sha.
		let retry: unknown;
		try {
			await vscode.workspace.fs.writeFile(target, new TextEncoder().encode('my retry\n'));
		} catch (err) {
			retry = err;
		}
		assert(retry, 'the save after a refused save went through — it used a base it never read');
		const onDisk = new TextDecoder().decode(await vscode.workspace.fs.readFile(piduxUri(rel)));
		assert(onDisk === winner, `the loser's save overwrote the winner: ${JSON.stringify(onDisk)}`);
		// Reading the file is what clears the refusal: the user has the current
		// bytes now, and a save from here is honest.
		await vscode.workspace.fs.writeFile(target, new TextEncoder().encode('edited after reload\n'));
		const after = new TextDecoder().decode(await vscode.workspace.fs.readFile(piduxUri(rel)));
		assert(after === 'edited after reload\n', `saving after a fresh read was blocked: ${JSON.stringify(after)}`);
	});

	await check('non-UTF-8 content is refused, not mangled', async () => {
		const target = piduxUri(`${ROOT_URI_PATH}/binary-smoke.bin`);
		let threw = false;
		try {
			// 0xFF 0xFE is invalid UTF-8: a lenient decode would hand the daemon
			// replacement characters and quietly destroy the file.
			await vscode.workspace.fs.writeFile(target, new Uint8Array([0xff, 0xfe, 0x00, 0x41]));
		} catch {
			threw = true;
		}
		assert(threw, 'invalid UTF-8 was written anyway');
	});

	await check('a path outside every exported root is refused', async () => {
		let threw = false;
		try {
			await vscode.workspace.fs.readFile(vscode.Uri.parse('pidux://test/etc/passwd'));
		} catch {
			threw = true;
		}
		assert(threw, 'the provider read a file nobody exported');
	});

	await check('rename keeps the source hash and never overwrites', async () => {
		const from = piduxUri(`${ROOT_URI_PATH}/rename-src.txt`);
		const to = piduxUri(`${ROOT_URI_PATH}/rename-dst.txt`);
		await daemon('/api/fs/write', { root: ROOT_ABS, path: 'rename-src.txt', text: 'src\n' });
		await daemon('/api/fs/write', { root: ROOT_ABS, path: 'rename-dst.txt', text: 'dst\n' });
		let threw = false;
		try {
			await vscode.workspace.fs.rename(from, to, { overwrite: false });
		} catch {
			threw = true;
		}
		assert(threw, 'rename silently replaced an existing file');
		await vscode.workspace.fs.rename(from, to, { overwrite: true });
		const listing = (await vscode.workspace.fs.readDirectory(piduxUri(ROOT_URI_PATH))).map(([n]) => n).join(', ');
		let moved: string;
		try {
			moved = new TextDecoder().decode(await vscode.workspace.fs.readFile(to));
		} catch (err) {
			throw new Error(`${err instanceof Error ? err.message : String(err)} — the root holds: ${listing}`);
		}
		assert(moved === 'src\n', `destination holds ${JSON.stringify(moved)} after overwrite`);
	});

	await check('renaming a directory moves it (a directory has no hash to carry)', async () => {
		// Only regular files get a sha256 in an Entry, so a folder arrives unhashed
		// and the client-side guard that refuses to move what it cannot conflict-
		// check used to refuse folders as well: renaming one failed every time,
		// with a message blaming the user for skipping a check the server never
		// asks a directory for. Nothing but a real folder rename can see this.
		const a = piduxUri(`${ROOT_URI_PATH}/smoke-dir-A`);
		const b = piduxUri(`${ROOT_URI_PATH}/smoke-dir-B`);
		for (const u of [a, b]) {
			try { await vscode.workspace.fs.delete(u, { recursive: true }); } catch { /* starting clean */ }
		}
		await vscode.workspace.fs.createDirectory(a);
		await vscode.workspace.fs.writeFile(piduxUri(`${ROOT_URI_PATH}/smoke-dir-A/inside.txt`), new TextEncoder().encode('inside\n'));
		await vscode.workspace.fs.rename(a, b, { overwrite: false });
		const names = (await vscode.workspace.fs.readDirectory(piduxUri(ROOT_URI_PATH))).map(([n]) => n);
		assert(names.includes('smoke-dir-B'), `the folder did not move: ${names.join(', ')}`);
		assert(!names.includes('smoke-dir-A'), `the old folder is still listed after the move: ${names.join(', ')}`);
		const inner = (await vscode.workspace.fs.readDirectory(b)).map(([n]) => n);
		assert(inner.includes('inside.txt'), `the moved folder lost its contents: ${inner.join(', ')}`);
	});

	await check('an overwrite move with a stale source is refused, and the source stays put', async () => {
		// vscode deletes the destination itself before asking a provider without
		// the atomic-rename capability to move (fileService.doMoveCopy), so the
		// destination is usually gone before this code runs. What the provider
		// still owns, and what this pins: a move the daemon would refuse must not
		// move the source, and must arrive saying it was a conflict — the
		// alternative is a rename that "just failed" with a stale file still
		// sitting in front of the user.
		const src = piduxUri(`${ROOT_URI_PATH}/ovsrc.txt`);
		const dst = piduxUri(`${ROOT_URI_PATH}/ovdst.txt`);
		const stamp = Date.now();
		await daemon('/api/fs/write', { root: ROOT_ABS, path: 'ovsrc.txt', text: `source ${stamp}\n` });
		await daemon('/api/fs/write', { root: ROOT_ABS, path: 'ovdst.txt', text: `destination ${stamp}\n` });
		await vscode.workspace.fs.readFile(src); // cache the source's base…
		// …then move it behind the provider's back, so that base is provably wrong.
		const cur = await daemon(`/api/fs/stat?root=${encodeURIComponent(ROOT_ABS)}&path=ovsrc.txt`);
		await daemon('/api/fs/write', {
			root: ROOT_ABS, path: 'ovsrc.txt', text: `source moved on ${stamp}\n`, sha256: cur.json.sha256,
		});
		let why: unknown;
		try {
			await vscode.workspace.fs.rename(src, dst, { overwrite: true });
		} catch (err) {
			why = err;
		}
		assert(why, 'a move of a provably stale source was accepted — the compare-and-swap is not applied');
		assert(/changed on the server|conflict|reload/i.test(String(why)),
			`the refusal did not say it was a conflict: ${String(why).slice(0, 120)}`);
		const srcStillThere = new TextDecoder().decode(await vscode.workspace.fs.readFile(src));
		assert(srcStillThere === `source moved on ${stamp}\n`,
			`the refused move moved the source: ${JSON.stringify(srcStillThere)}`);
		return String(why).slice(0, 60);
	});

	await check('a remote file opens in the real editor', async () => {
		const uri = piduxUri(`${ROOT_URI_PATH}/notes.txt`);
		const ed = await vscode.window.showTextDocument(uri, { preview: false });
		assert(vscode.window.activeTextEditor?.document.uri.toString() === uri.toString(),
			'the active editor is not the remote file');
		const text = ed.document.getText();
		const onDisk = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
		assert(text === onDisk, 'the buffer and the daemon disagree about the bytes');
		assert(text.split('\n')[0].startsWith('line1'), `buffer starts ${JSON.stringify(text.slice(0, 12))}`);
		return `${ed.document.lineCount} lines, model ${ed.document.uri.scheme}`;
	});

	// ── language features: extension host → daemon /api/lsp → spawned server ─
	await check('completions come from a server the daemon spawned', async () => {
		// The document name and its content are unique to this run, and that is
		// load-bearing: the daemon pools a server per (cmd, cwd) for five minutes,
		// so a rerun inside that window reuses a process that already holds last
		// run's document. With a fixed name the cached opens and the cached text
		// answer these assertions for a didOpen that never happened.
		await daemon('/api/fs/write', {
			root: ROOT_ABS,
			path: LANG_NAME,
			text: `#!/bin/sh\nalpha_word=${STAMP}\necho alpha_word\n`,
		});
		const uri = piduxUri(LANG_REL);
		await vscode.workspace.openTextDocument(uri);
		const list: vscode.CompletionList = await vscode.commands.executeCommand(
			'vscode.executeCompletionItemProvider', uri, new vscode.Position(2, 12));
		const labels = (list?.items ?? []).map((i) => (typeof i.label === 'string' ? i.label : i.label.label));
		// These items exist only if the request travelled the whole way: didOpen
		// delivered, and the document named by its daemon-side path.
		const opens = Number(labels.find((l) => l.startsWith('opened:'))?.slice(7) ?? -1);
		assert(opens === 1, `expected exactly one didOpen for this run's document, saw ${opens} `
			+ `(labels: ${labels.join(', ') || 'none'}; a hub/lsp socket needs a WebSocket, this host has ${typeof hostGlobals().WebSocket})`);
		assert(labels.includes('uri:file'), `the server was handed a non-daemon URI (labels: ${labels.join(', ')})`);
		// The exact document URI, not merely its scheme. A map that got the path
		// wrong in BOTH directions — prefixing the root going in, stripping it
		// coming out — round-trips against itself, so a scheme-only assertion
		// stays green while every real server is handed a file that does not exist.
		const wantDoc = `file://${ROOT_ABS}/${LANG_NAME}`;
		const sawDoc = labels.find((l) => l.startsWith('doc:'))?.slice(4) ?? '';
		assert(sawDoc === wantDoc, `the server was told the document lives at ${JSON.stringify(sawDoc)}, expected ${wantDoc}`);
		// The one thing a wrong ensure cwd breaks, and the only place it is visible:
		// a real server started anywhere but the exported root finds no project and
		// answers nothing, forever, without an error.
		const cwd = labels.find((l) => l.startsWith('cwd:'))?.slice(4) ?? '';
		assert(cwd === ROOT_ABS, `the daemon started the server in ${JSON.stringify(cwd)}, not the exported root ${ROOT_ABS}`);
		assert(labels.includes(`rootUri:file://${ROOT_ABS}`),
			`initialize claimed ${labels.find((l) => l.startsWith('rootUri:')) ?? 'no workspace root'}, expected file://${ROOT_ABS}`);
		assert(labels.includes('alpha_word'), `no completions came back: ${labels.join(', ')}`);
		return `${labels.length} items, didOpen x${opens}, cwd ${cwd}`;
	});

	await check('hover is answered by that same server', async () => {
		const uri = piduxUri(LANG_REL);
		const hovers: vscode.Hover[] = await vscode.commands.executeCommand(
			'vscode.executeHoverProvider', uri, new vscode.Position(2, 12));
		const text = (hovers ?? [])
			.map((h) => h.contents.map((c) => (typeof c === 'string' ? c : (c as { value?: string }).value ?? '')).join(''))
			.join('');
		assert(text.includes('fakels hover: alpha'), `hover said ${JSON.stringify(text.slice(0, 80))}`);
		return text.slice(0, 40);
	});

	await check('go to definition lands back on a pidux path the workbench can open', async () => {
		// The other direction of the same map: the server names a file:// path and
		// the client must hand the workbench the pidux:// path it came from. A map
		// that strips the root on the way out lands the user on /smoke-lang-N.sh —
		// a file that does not exist — and only this round trip says so.
		const uri = piduxUri(LANG_REL);
		const defs: vscode.Location[] = await vscode.commands.executeCommand(
			'vscode.executeDefinitionProvider', uri, new vscode.Position(1, 6));
		assert(Array.isArray(defs) && defs.length === 1,
			`expected one definition location, got ${JSON.stringify((defs ?? []).map((d) => String(d?.uri)))}`);
		assert(defs[0].uri.toString() === uri.toString(),
			`definition landed on ${defs[0].uri.toString(true)}, expected ${uri.toString(true)}`);
		return defs[0].uri.toString(true);
	});

	// ── inline completion ────────────────────────────────────────────────────
	await check('inline completion streams from the configured endpoint', async () => {
		const { seen } = await startFimEndpoint();
		const uri = piduxUri(`${ROOT_URI_PATH}/notes.txt`);
		const doc = await vscode.workspace.openTextDocument(uri);
		const at = new vscode.Position(0, doc.lineAt(0).text.length);
		// No vscode.executeInlineCompletionItemProvider command exists, so this
		// asks the very object activate() registered (see fimProviderForSmoke).
		const provider = (await import('./register.js')).fimProviderForSmoke();
		assert(provider, 'no inline completion provider was registered');
		const items = (await provider!.provideInlineCompletionItems(
			doc, at, {
				triggerKind: vscode.InlineCompletionTriggerKind.Invoke,
				selectedCompletionInfo: { range: new vscode.Range(0, 0, 0, 0), text: '' },
			},
			new vscode.CancellationTokenSource().token,
		)) ?? [];
		assert(items.length === 1, `expected one completion, got ${items.length} (fim off? endpoint wrong?)`);
		const ins = items[0].insertText;
		const inserted = typeof ins === 'string' ? ins : (ins as { value?: string } | undefined)?.value ?? '';
		assert(inserted.startsWith('pidux-fim-says'), `inserted ${JSON.stringify(inserted)}`);
		const last = seen[seen.length - 1] ?? {};
		assert(typeof last.prompt === 'string' && last.prompt.includes('line1'),
			`the model was not given the document prefix: ${JSON.stringify(String(last.prompt).slice(0, 60))}`);
		assert(last.model === 'fake-model', `settings' model never reached the wire: ${JSON.stringify(last.model)}`);
		return `prompt ${String(last.prompt).length} chars, ${seen.length} request(s)`;
	});


	// ── the hub socket, in the process that really runs it ───────────────────
	// Every other check here talks over fetch, which the extension host is free
	// to do. The panels' frames arrive over a WebSocket opened *in this process*,
	// where vscode has replaced globalThis.WebSocket with its proxy-aware wrapper
	// — a socket that reports itself connected and then receives nothing keeps
	// presence and change review empty with no error anywhere. So the smoke opens
	// one for real and requires a frame back.
	await check('the hub socket receives frames from a real daemon', async () => {
		const patched = hostGlobals().WebSocket;
		const original = hostGlobals().__vscodeOriginalWebSocket ?? patched;
		const flavour = `patched=${typeof patched} original=${typeof original}`;
		const mkSession = async () => {
			const r = await fetch(`${DAEMON_URL}/api/sessions`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${DAEMON_TOKEN}`, 'Content-Type': 'application/json' },
				body: JSON.stringify({ cwd: EXPECT_ROOT || '.', name: `smoke-hub-${Date.now()}` }),
			});
			assert(r.ok, `could not create a session to publish presence into: ${r.status}`);
			return String((await r.json() as { id?: string }).id);
		};
		const openPeer = async (ctor: any, url: string) => {
			const peer = new ctor(url);
			await new Promise<void>((resolve, reject) => {
				const boom = (e: unknown) => reject(new Error(`peer socket failed: ${String(e)}`));
				if (typeof peer.addEventListener === 'function') {
					peer.addEventListener('open', () => resolve(), { once: true });
					peer.addEventListener('error', boom, { once: true });
				} else {
					peer.onopen = () => resolve();
					peer.onerror = boom;
				}
			});
			return peer;
		};
		const wsUrl = `${DAEMON_URL.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(DAEMON_TOKEN)}`;
		const notes: string[] = [];

		// "Both flavours" only means both when the host actually kept the original:
		// __vscodeOriginalWebSocket appears when the proxy wrapper is installed, so if
		// the network stack has not initialised yet they are the same object — and
		// reporting two green passes there would claim coverage that does not exist.
		const flavours: Array<['patched' | 'original', any]> = [['patched', patched]];
		if (original !== patched) {
			flavours.push(['original', original]);
		} else {
			notes.push('original: not covered (same object as patched)');
		}

		for (const [label, ctor] of flavours) {
			const hub = new HubManager({
				servers: [{ id: 'test', name: 'test', baseUrl: DAEMON_URL, token: DAEMON_TOKEN }],
				WebSocketCtor: ctor,
				fetch: (u: string, o?: unknown) => fetch(u, o as RequestInit),
			});
			const got: string[] = [];
			hub.subscribe(e => got.push(e.type));
			hub.start();
			let peer: any;
			try {
				// A daemon-originated frame: the hub must see events it did not ask for.
				const sid = await mkSession();
				for (let i = 0; i < 40 && got.length === 0; i++) { await new Promise(r => setTimeout(r, 100)); }
				// A peer-originated frame, which is what presence is.
				peer = await openPeer(ctor, wsUrl);
				peer.send(JSON.stringify({
					type: 'presence', session_id: sid,
					actor: { id: `smoke-peer-${label}`, name: 'Smoke Peer', kind: 'human' },
					file: 'hub.txt', cursor: { line: 1, character: 0 },
				}));
				for (let i = 0; i < 60 && !got.includes('presence_update'); i++) { await new Promise(r => setTimeout(r, 100)); }
			} finally {
				hub.stop();
				try { peer?.close(); } catch { /* already gone */ }
			}
			notes.push(`${label}: ${got.join(',') || 'NOTHING'}`);
			assert(got.includes('presence_update'),
				`${label} socket: no presence_update in 6s (saw ${got.join(',') || 'nothing'}; daemon frames seen at all: ${got.length > 0})`);
		}
		return `${notes.join(' | ')}; ${flavour}`;
	});

	// ── report ───────────────────────────────────────────────────────────────
	const summary = `${TAG} ${failures === 0 ? 'PASS' : 'FAIL'} ${results.length - failures}/${results.length} checks`;
	for (const line of results) {
		console.log(line);
	}
	console.log(summary);
	// The extension host's stdout is not reliably forwarded to the terminal
	// that launched the app (and grep buffers it), so the results also go to a
	// file the runner reads. The host has node; using it here is free.
	try {
		const out = process.env['PIDUX_SMOKE_OUT'] ?? '/tmp/pidux-smoke/results.txt';
		await fs.promises.writeFile(out, [...results, summary].join('\n') + '\n');
	} catch { /* console output above is still the primary record */ }
	return failures;
}
