#!/usr/bin/env node
/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * fakels — a stdio Language Server small enough to be a fixture.
 *
 * It exists so the pidux IDE adapters (extension host → daemon /api/lsp →
 * spawned server) can be tested against a *real* LSP conversation with no
 * network, no toolchain and no flake: the answers are deterministic, and two of
 * them are deliberately about the plumbing rather than the language —
 *
 *   "opened:<n>"   only appears if textDocument/didOpen reached the server, and
 *                  counts opens OF THAT DOCUMENT — the smoke names its document
 *                  uniquely per run so a server pooled from an earlier run
 *                  cannot answer for a didOpen that never happened
 *   "uri:<scheme>" reports the scheme the server was told the document lives at,
 *                  which must be the daemon-side file:// path, not pidux://
 *   "cwd:<dir>"    where the daemon actually started this process. Every
 *                  language feature dies silently if the client sends an ensure
 *                  cwd that is not the exported root, and nothing else in the
 *                  chain would ever say so
 *   "rootUri:<u>"  the workspace root the client claimed in initialize
 *
 * Run by the daemon as `node fakels.mjs`; speaks LSP on stdin/stdout.
 */
let buf = Buffer.alloc(0);
const opened = new Map(); // uri -> { text, opens }
let initRootUri = ""; // what the client claimed the workspace is

function send(msg) {
	const body = Buffer.from(JSON.stringify(msg), "utf8");
	process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
	process.stdout.write(body);
}

function reply(id, result) { send({ jsonrpc: "2.0", id, result }); }
function replyErr(id, message) { send({ jsonrpc: "2.0", id, error: { code: -32601, message } }); }

function handle(msg) {
	const { id, method, params } = msg;
	switch (method) {
		case "initialize":
			// `rootUri` is what the client claims the workspace is; the smoke reads
			// it back out of the completion list, because a client that hands the
			// daemon a path it invented is invisible everywhere else.
			initRootUri = params?.rootUri ?? "";
			reply(id, {
				capabilities: {
					completionProvider: { triggerCharacters: [" ", "."] },
					hoverProvider: true,
					definitionProvider: true,
				},
				serverInfo: { name: "fakels", version: "1" },
			});
			return;
		case "initialized":
		case "textDocument/didChange":
		case "textDocument/didClose":
		case "workspace/didChangeConfiguration":
			return; // notifications: no response, ever
		case "textDocument/didOpen": {
			const d = params.textDocument;
			const prev = opened.get(d.uri);
			opened.set(d.uri, { text: d.text ?? "", opens: (prev?.opens ?? 0) + 1 });
			return;
		}
		case "textDocument/completion": {
			const doc = opened.get(params.textDocument.uri);
			const items = [];
			// The two plumbing items come first so a client that never opened the
			// document, or opened it under the wrong URI, fails the assertion
			// rather than silently passing on the word list.
			items.push({ label: `opened:${doc ? doc.opens : 0}`, kind: 1 });
			items.push({ label: `uri:${params.textDocument.uri.split(":")[0]}`, kind: 1 });
			items.push({ label: `cwd:${process.cwd()}`, kind: 1 });
			items.push({ label: `rootUri:${initRootUri}`, kind: 1 });
			// The exact document URI, not just its scheme: a client that builds
			// the path wrongly in BOTH directions (prefixing the root on the way
			// in, stripping it on the way out) round-trips against itself and
			// passes a scheme-only assertion while every real server is handed a
			// file that does not exist.
			items.push({ label: `doc:${params.textDocument.uri}`, kind: 1 });
			const words = new Set((doc?.text ?? "").match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []);
			for (const w of words) { items.push({ label: w, kind: 6 }); }
			reply(id, { isIncomplete: false, items });
			return;
		}
		case "textDocument/hover": {
			const doc = opened.get(params.textDocument.uri);
			if (!doc) { reply(id, null); return; }
			const line = doc.text.split("\n")[params.position.line] ?? "";
			const before = line.slice(0, params.position.character);
			const word = (before.match(/[A-Za-z_][A-Za-z0-9_]*$/) ?? [""])[0];
			reply(id, word ? { contents: { kind: "markdown", value: `fakels hover: ${word}` } } : null);
			return;
		}
		case "textDocument/definition": {
			const doc = opened.get(params.textDocument.uri);
			if (!doc) { reply(id, []); return; }
			reply(id, [{ uri: params.textDocument.uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }]);
			return;
		}
		case "shutdown":
			reply(id, null);
			return;
		case "exit":
			process.exit(0);
			return;
		default:
			// A request the client expects an answer to; answering nothing would
			// hang the caller's promise, which is a much worse failure than this.
			if (id !== undefined) { replyErr(id, `fakels: unhandled ${method}`); }
			return;
	}
}

process.stdin.on("data", (chunk) => {
	buf = Buffer.concat([buf, chunk]);
	for (;;) {
		const sep = buf.indexOf("\r\n\r\n");
		if (sep < 0) { return; }
		const header = buf.subarray(0, sep).toString("ascii");
		const len = Number(/content-length:\s*(\d+)/i.exec(header)?.[1] ?? -1);
		if (!Number.isFinite(len) || len < 0) { buf = Buffer.alloc(0); return; }
		if (buf.length < sep + 4 + len) { return; }
		const body = buf.subarray(sep + 4, sep + 4 + len).toString("utf8");
		buf = buf.subarray(sep + 4 + len);
		try { handle(JSON.parse(body)); } catch { /* a frame we cannot parse is not worth dying over */ }
	}
});

// The daemon owns this process's lifetime; if its stdin closes we are done.
process.stdin.on("end", () => process.exit(0));
