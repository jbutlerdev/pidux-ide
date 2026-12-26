/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Where the workbench renderer's main thread actually goes. Start the app with
// PIDUX_CDP_PORT=9222 (see real-agent.mjs), then run this while it is stuck:
//
//   node test/pidux/renderprofile.mjs [seconds]
//
// It prints the functions holding the thread by self time. Written because a pane that
// "feels slow" has exactly one honest answer available, and it is not a guess.
// Node ships a WebSocket client; the fork's node_modules also has `ws` for the extension
// tests, and either is fine, so prefer the platform and keep the dependency out of it.
const WebSocket = globalThis.WebSocket ?? (await import('ws')).default;

const PORT = process.env.PIDUX_CDP_PORT || '9222';
const SECONDS = Number(process.argv[2] || '12');
const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = list.find(t => t.type === 'page' && String(t.url).includes('vscode-file')) ?? list.find(t => t.type === 'page');
if (!page) { throw new Error(`no workbench target on :${PORT} — ${list.map(t => t.url).join(', ')}`); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const waiting = new Map();
const send = (method, params = {}) => new Promise((resolve, reject) => {
	const n = ++id;
	waiting.set(n, { resolve, reject });
	ws.send(JSON.stringify({ id: n, method, params }));
});
ws.addEventListener('message', ev => {
	const msg = JSON.parse(String(ev.data));
	if (msg.id && waiting.has(msg.id)) {
		const w = waiting.get(msg.id);
		waiting.delete(msg.id);
		msg.error ? w.reject(new Error(JSON.stringify(msg.error))) : w.resolve(msg.result);
	}
});
await new Promise((resolve, reject) => {
	ws.addEventListener('open', resolve);
	ws.addEventListener('error', () => reject(new Error(`cannot attach to :${PORT}`)));
});

await send('Profiler.enable');
await send('Profiler.setSamplingInterval', { interval: 200 });
await send('Profiler.start');
await new Promise(r => setTimeout(r, SECONDS * 1000));
const { profile } = await send('Profiler.stop');

const byId = new Map((profile.nodes ?? []).map(n => [n.id, n]));
const self = new Map();
for (const [i, node] of (profile.samples ?? []).entries()) {
	const dt = (profile.timeDeltas?.[i] ?? 0) / 1000;
	self.set(node, (self.get(node) ?? 0) + dt);
}
const rows = [...self.entries()].map(([nodeId, ms]) => {
	const n = byId.get(nodeId);
	const f = n?.callFrame ?? {};
	return { ms: Math.round(ms), where: `${f.functionName || '(anon)'}  ${(String(f.url || '').split('/').pop() || '?')}:${f.lineNumber}:${f.columnNumber}` };
}).sort((a, b) => b.ms - a.ms).slice(0, 14);
console.log(`profiled ${page.url.slice(0, 60)} for ${SECONDS}s of wall time`);
for (const r of rows) { console.log(`  ${String(r.ms).padStart(6)} ms  ${r.where}`); }
ws.close();
