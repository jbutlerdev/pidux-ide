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
 *   {"pidux.servers":[{"id":"test","baseUrl":"http://127.0.0.1:8899","token":"…"}]}
 * and a workspace whose root is exported by that daemon.
 */
import * as vscode from "vscode";
import * as fs from "node:fs";
import * as http from "node:http";

const TAG = "PIDUX-SMOKE";
let failures = 0;
const results: string[] = [];

function ok(name: string, detail?: string): void {
	results.push(`${TAG} ok   ${name}${detail ? ` — ${detail}` : ""}`);
}

function fail(name: string, err: unknown): void {
	failures++;
	results.push(`${TAG} FAIL ${name} — ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
}

async function check(name: string, fn: () => Promise<string | void>): Promise<void> {
	try {
		const detail = await fn();
		ok(name, typeof detail === "string" ? detail : undefined);
	} catch (err) {
		fail(name, err);
	}
}

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

function piduxUri(path: string): vscode.Uri {
	return vscode.Uri.parse(`pidux://test/${path.replace(/^\/+/, "")}`);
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
async function startFimEndpoint(port = 8891): Promise<{ server: http.Server; seen: SeenFim[] }> {
	if (fimEndpoint) return fimEndpoint;
	const seen: SeenFim[] = [];
	const server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (c) => { raw += c; });
		req.on("end", () => {
			try { seen.push(JSON.parse(raw || "{}")); } catch { seen.push({}); }
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.write(`data: ${JSON.stringify({ choices: [{ text: "pidux-fim-says hello" }] })}\n\n`);
			res.write("data: [DONE]\n\n");
			res.end();
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", resolve);
	});
	fimEndpoint = { server, seen };
	return fimEndpoint;
}

/** Raw REST against the daemon — the "someone else changed the file" actor. */
async function daemon(path: string, body?: unknown): Promise<any> {
	const res = await fetch(`http://127.0.0.1:8899${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: { Authorization: "Bearer testtoken123", "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	return { status: res.status, json: text ? JSON.parse(text) : {} };
}

export async function run(): Promise<number> {
	// Which directory to drive is the daemon's answer, not this file's guess: the
	// first configured root is the fixture the checks below assume (a text file
	// named notes.txt at its top level).
	const announced = await daemon("/api/fs/roots");
	const ROOT_ABS: string = (announced.json.roots ?? [])[0]?.path ?? "/home/jbutler/pidux-test/repo";
	const ROOT_URI_PATH = ROOT_ABS.replace(/^\/+/, "");

	// ── activation ───────────────────────────────────────────────────────────
	// Stated up front because three features (presence, fs watch, language
	// server channels) ride a WebSocket and a host without one fails them all
	// in silence — the extension host is not a browser, and Electron's node has
	// not always exposed the global.
	ok(`host globals: WebSocket=${typeof (globalThis as any).WebSocket}, fetch=${typeof fetch}`);

	await check("extension is active", async () => {
		const ext = vscode.extensions.getExtension("pidux.pidux-hub");
		assert(ext, "extension pidux.pidux-hub is not installed in this host");
		if (!ext.isActive) await ext.activate();
		assert(ext.isActive, "activate() did not complete");
	});

	await check("commands are contributed", async () => {
		const commands = await vscode.commands.getCommands(true);
		assert(commands.includes("pidux.refresh"), "pidux.refresh missing");
		assert(commands.includes("pidux.showStatus"), "pidux.showStatus missing");
	});

	// ── the pidux:// filesystem ──────────────────────────────────────────────
	await check("roots resolve through /api/fs/roots", async () => {
		const res = await daemon("/api/fs/roots");
		assert(res.status === 200, `daemon roots call returned ${res.status}`);
		assert((res.json.roots ?? []).length > 0, "the daemon exports nothing, so there is nothing to test");
		const paths: string[] = (res.json.roots ?? []).map((r: any) => r.path);
		assert(paths.includes(ROOT_ABS), `daemon does not export ${ROOT_ABS}: ${paths.join(", ")}`);
		return paths.join(", ");
	});

	await check("stat on the root says Directory", async () => {
		const stat = await vscode.workspace.fs.stat(piduxUri(ROOT_URI_PATH));
		assert(stat.type === vscode.FileType.Directory, `type = ${stat.type}`);
		assert(stat.mtime > 0, "mtime must be a real timestamp, not NaN/0");
		return `mtime ${new Date(stat.mtime).toISOString()}`;
	});

	await check("readDirectory lists the workspace", async () => {
		const entries = await vscode.workspace.fs.readDirectory(piduxUri(ROOT_URI_PATH));
		const names = entries.map(([n]) => n);
		assert(names.includes("notes.txt"), `notes.txt missing from ${names.join(", ")}`);
		assert(names.includes("src"), `src missing from ${names.join(", ")}`);
		return names.join(", ");
	});

	await check("a sensitive name is not offered by the explorer", async () => {
		// The daemon never lists .env; the provider must not invent it either,
		// because a FileProvider that guessed would let the user "open" a
		// credential the daemon deliberately keeps out of sight.
		const entries = await vscode.workspace.fs.readDirectory(piduxUri(ROOT_URI_PATH));
		const names = entries.map(([n]) => n);
		assert(!names.includes(".env"), `.env leaked into the listing: ${names.join(", ")}`);
		let threw = false;
		try {
			await vscode.workspace.fs.readFile(piduxUri(`${ROOT_URI_PATH}/.env`));
		} catch {
			threw = true;
		}
		assert(threw, "reading .env directly must not succeed");
	});

	await check("readFile returns the daemon's bytes", async () => {
		const bytes = await vscode.workspace.fs.readFile(piduxUri(`${ROOT_URI_PATH}/notes.txt`));
		const text = new TextDecoder().decode(bytes);
		assert(text.startsWith("line1"), `got ${JSON.stringify(text.slice(0, 20))}`);
	});

	await check("readDirectory on a file fails instead of returning []", async () => {
		let threw = false;
		try {
			await vscode.workspace.fs.readDirectory(piduxUri(`${ROOT_URI_PATH}/notes.txt`));
		} catch {
			threw = true;
		}
		assert(threw, "a directory listing of a file must be an error");
	});

	await check("write + delete round-trips through the provider", async () => {
		const target = piduxUri(`${ROOT_URI_PATH}/pidux-smoke-tmp/hello.txt`);
		await vscode.workspace.fs.createDirectory(piduxUri(`${ROOT_URI_PATH}/pidux-smoke-tmp`));
		await vscode.workspace.fs.writeFile(target, new TextEncoder().encode("written by smoke\n"));
		const back = new TextDecoder().decode(await vscode.workspace.fs.readFile(target));
		assert(back === "written by smoke\n", `read back ${JSON.stringify(back)}`);
		await vscode.workspace.fs.delete(piduxUri(`${ROOT_URI_PATH}/pidux-smoke-tmp`), { recursive: true });
		let gone = false;
		try {
			await vscode.workspace.fs.stat(target);
		} catch {
			gone = true;
		}
		assert(gone, "the tree is still there after delete(recursive)");
	});

	await check("a save with a stale base is refused (the CAS is the provider's job)", async () => {
		const rel = `${ROOT_URI_PATH}/cas-target.txt`;
		const target = piduxUri(rel);
		// Seed the file and let the provider cache its sha. Unique content per
		// run: a rerun must not find last run's "winner" still on disk, or the
		// conflict below would not be a conflict.
		const seed = `v1 ${Date.now()}\n`;
		await daemon("/api/fs/write", { root: ROOT_ABS, path: "cas-target.txt", text: seed });
		await vscode.workspace.fs.readFile(target); // populates the sha cache
		// …then change it behind the provider's back, the way another editor
		// or a `git checkout` would.
		const current = await daemon(`/api/fs/stat?root=${encodeURIComponent(ROOT_ABS)}&path=cas-target.txt`);
		const winner = `changed by someone else ${Date.now()}\n`;
		await daemon("/api/fs/write", {
			root: ROOT_ABS, path: "cas-target.txt", text: winner,
			sha256: current.json.sha256,
		});
		let conflicted: unknown;
		try {
			await vscode.workspace.fs.writeFile(target, new TextEncoder().encode("my stale save\n"));
		} catch (err) {
			conflicted = err;
		}
		assert(conflicted, "the stale save was accepted — that is silent data loss");
		const onDisk = new TextDecoder().decode(await vscode.workspace.fs.readFile(piduxUri(rel)));
		assert(onDisk === winner, `the loser's save overwrote the winner: ${JSON.stringify(onDisk)}`);
	});

	await check("non-UTF-8 content is refused, not mangled", async () => {
		const target = piduxUri(`${ROOT_URI_PATH}/binary-smoke.bin`);
		let threw = false;
		try {
			// 0xFF 0xFE is invalid UTF-8: a lenient decode would hand the daemon
			// replacement characters and quietly destroy the file.
			await vscode.workspace.fs.writeFile(target, new Uint8Array([0xff, 0xfe, 0x00, 0x41]));
		} catch {
			threw = true;
		}
		assert(threw, "invalid UTF-8 was written anyway");
	});

	await check("a path outside every exported root is refused", async () => {
		let threw = false;
		try {
			await vscode.workspace.fs.readFile(vscode.Uri.parse("pidux://test/etc/passwd"));
		} catch {
			threw = true;
		}
		assert(threw, "the provider read a file nobody exported");
	});

	await check("rename keeps the source hash and never overwrites", async () => {
		const from = piduxUri(`${ROOT_URI_PATH}/rename-src.txt`);
		const to = piduxUri(`${ROOT_URI_PATH}/rename-dst.txt`);
		await daemon("/api/fs/write", { root: ROOT_ABS, path: "rename-src.txt", text: "src\n" });
		await daemon("/api/fs/write", { root: ROOT_ABS, path: "rename-dst.txt", text: "dst\n" });
		let threw = false;
		try {
			await vscode.workspace.fs.rename(from, to, { overwrite: false });
		} catch {
			threw = true;
		}
		assert(threw, "rename silently replaced an existing file");
		await vscode.workspace.fs.rename(from, to, { overwrite: true });
		const moved = new TextDecoder().decode(await vscode.workspace.fs.readFile(to));
		assert(moved === "src\n", `destination holds ${JSON.stringify(moved)} after overwrite`);
	});

	await check("a remote file opens in the real editor", async () => {
		const uri = piduxUri(`${ROOT_URI_PATH}/notes.txt`);
		const ed = await vscode.window.showTextDocument(uri, { preview: false });
		assert(vscode.window.activeTextEditor?.document.uri.toString() === uri.toString(),
			"the active editor is not the remote file");
		const text = ed.document.getText();
		const onDisk = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
		assert(text === onDisk, "the buffer and the daemon disagree about the bytes");
		assert(text.split("\n")[0].startsWith("line1"), `buffer starts ${JSON.stringify(text.slice(0, 12))}`);
		return `${ed.document.lineCount} lines, model ${ed.document.uri.scheme}`;
	});

	// ── language features: extension host → daemon /api/lsp → spawned server ─
	await check("completions come from a server the daemon spawned", async () => {
		const rel = `${ROOT_URI_PATH}/smoke-lang.sh`;
		await daemon("/api/fs/write", {
			root: ROOT_ABS,
			path: "smoke-lang.sh",
			text: "#!/bin/sh\nalpha_word=1\necho alpha_word\n",
		});
		const uri = piduxUri(rel);
		await vscode.workspace.openTextDocument(uri);
		const list: vscode.CompletionList = await vscode.commands.executeCommand(
			"vscode.executeCompletionItemProvider", uri, new vscode.Position(2, 12));
		const labels = (list?.items ?? []).map((i) => (typeof i.label === "string" ? i.label : i.label.label));
		// These two labels exist only if the request travelled the whole way:
		// didOpen delivered, and the document named by its daemon-side path.
		const opens = Number(labels.find((l) => l.startsWith("opened:"))?.slice(7) ?? -1);
		assert(opens >= 1, `the server never saw textDocument/didOpen (labels: ${labels.join(", ") || "none"}; `
			+ `a hub/lsp socket needs a WebSocket, this host has ${typeof (globalThis as any).WebSocket})`);
		assert(labels.includes("uri:file"), `the server was handed a non-daemon URI (labels: ${labels.join(", ")})`);
		assert(labels.includes("alpha_word"), `no completions came back: ${labels.join(", ")}`);
		return `${labels.length} items, didOpen x${opens}`;
	});

	await check("hover is answered by that same server", async () => {
		const uri = piduxUri(`${ROOT_URI_PATH}/smoke-lang.sh`);
		const hovers: vscode.Hover[] = await vscode.commands.executeCommand(
			"vscode.executeHoverProvider", uri, new vscode.Position(2, 12));
		const text = (hovers ?? [])
			.map((h) => h.contents.map((c) => (typeof c === "string" ? c : (c as any).value ?? "")).join(""))
			.join("");
		assert(text.includes("fakels hover: alpha"), `hover said ${JSON.stringify(text.slice(0, 80))}`);
		return text.slice(0, 40);
	});

	// ── inline completion ────────────────────────────────────────────────────
	await check("inline completion streams from the configured endpoint", async () => {
		const { seen } = await startFimEndpoint();
		const uri = piduxUri(`${ROOT_URI_PATH}/notes.txt`);
		const doc = await vscode.workspace.openTextDocument(uri);
		const at = new vscode.Position(0, doc.lineAt(0).text.length);
		// No vscode.executeInlineCompletionItemProvider command exists, so this
		// asks the very object activate() registered (see fimProviderForSmoke).
		const provider = (await import("./register.js")).fimProviderForSmoke();
		assert(provider, "no inline completion provider was registered");
		const items = (await provider!.provideInlineCompletionItems(
			doc, at, { triggerKind: vscode.InlineCompletionTriggerKind.Invoke } as any,
			new vscode.CancellationTokenSource().token,
		)) ?? [];
		assert(items.length === 1, `expected one completion, got ${items.length} (fim off? endpoint wrong?)`);
		const ins = items[0].insertText;
		const inserted = typeof ins === "string" ? ins : (ins as any)?.value ?? "";
		assert(inserted.startsWith("pidux-fim-says"), `inserted ${JSON.stringify(inserted)}`);
		const last = seen[seen.length - 1] ?? {};
		assert(typeof last.prompt === "string" && last.prompt.includes("line1"),
			`the model was not given the document prefix: ${JSON.stringify(String(last.prompt).slice(0, 60))}`);
		assert(last.model === "fake-model", `settings' model never reached the wire: ${JSON.stringify(last.model)}`);
		return `prompt ${String(last.prompt).length} chars, ${seen.length} request(s)`;
	});

	// ── report ───────────────────────────────────────────────────────────────
	const summary = `${TAG} ${failures === 0 ? "PASS" : "FAIL"} ${results.length - failures}/${results.length} checks`;
	for (const line of results) console.log(line);
	console.log(summary);
	// The extension host's stdout is not reliably forwarded to the terminal
	// that launched the app (and grep buffers it), so the results also go to a
	// file the runner reads. The host has node; using it here is free.
	try {
		const out = process.env["PIDUX_SMOKE_OUT"] ?? "/tmp/pidux-smoke/results.txt";
		fs.writeFileSync(out, [...results, summary].join("\n") + "\n");
	} catch { /* console output above is still the primary record */ }
	return failures;
}
