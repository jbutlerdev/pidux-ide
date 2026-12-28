/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Launch the *installed* pidux-ide tarball (the thing a beta tester downloads)
// against a real daemon on the same machine, and assert what the packaged build
// is supposed to give them: the hub working as a built-in extension, the panels
// drawn from the daemon, the transcript hydrated, the hunk decisions on the diff,
// and the update notice able to tell two builds apart.
//
// Deliberately NOT the e2e harness: that launches the dev tree with the hub as a
// *user* extension plus --enable-proposed-api. A tester gets resources/app/
// extensions with no such flag, which is a different registration path and the
// one place a "works in CI, dead on the laptop" bug hides. It found two: the
// published product.json carried neither commit nor version, so the update notice was
// dead in the artifact (see scripts/pidux-build-info.mjs), and a review click landing
// between the editor opening and its record being written declined in silence.
//
// Run it yourself against a downloaded build:
//
//   PIDUX_APP_DIR=~/pidux-beta/app-released \
//   PIDUXD_BIN=~/pidux-beta/piduxd-v1.5.83/bin/piduxd-linux-amd64 \
//   PIDUX_FAKE_PI_BIN=~/pidux-e2e-bin/fakepi \
//   PIDUX_NO_STAMP=1 xvfb-run -a node test/pidux/packaged-verify.mjs
// In the fork the e2e job already has @playwright/test; on a person's machine this proof
// should run from a directory of its own, where only playwright-core is installed and no
// 1.5 GB checkout is required to answer "does the shipped app work here".
const { _electron } = await import('@playwright/test').catch(() => import('playwright-core'));
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { identityMismatchMessage } from './buildIdentity.mjs';

const HOME = process.env.HOME;
// Everything is overridable because this runs in two places: on a laptop, where the
// artifact and the published daemon were downloaded by hand, and in CI, where both
// were just built by the job that is about to publish them.
const FORK = process.env.PIDUX_FORK || process.cwd();
const BETA = process.env.PIDUX_BETA_DIR || path.join(HOME, 'pidux-beta');
const APP = process.env.PIDUX_APP_DIR || path.join(BETA, 'pidux-ide-linux-x64');
const BIN = path.join(APP, process.env.PIDUX_BIN_NAME || 'code-oss');
if (!fs.existsSync(BIN)) {
	throw new Error(`no packaged app at ${BIN} — run scripts/pidux-package-linux.sh first (PIDUX_APP_DIR points elsewhere?)`);
}
const DAEMON = process.env.PIDUXD_BIN || path.join(BETA, 'piduxd');
if (!fs.existsSync(DAEMON)) {
	throw new Error(`no daemon at ${DAEMON} — set PIDUXD_BIN (the e2e job builds one)`);
}
const PORT = 8947;
const PORT2 = 8948;
const TOKEN = 'beta-token';
const STUB_COMMIT = '0123456789abcdef0123456789abcdef01234567';

// One scratch directory, inside the beta dir, cleaned on the way in and on the way out.
// This harness ran a few dozen times against a laptop and left a directory per run in the
// home folder until the disk was full — a gate that fills the machine it tests is not a gate.
for (const stale of fs.readdirSync(BETA).filter(n => n.startsWith('work-'))) {
	fs.rmSync(path.join(BETA, stale), { recursive: true, force: true });
}
const run = fs.mkdtempSync(path.join(BETA, 'work-'));
const root = path.join(run, 'repo');
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(path.join(root, 'README.md'), '# beta box\n');

// fakepi is the scripted agent: it writes the pi-shaped jsonl the daemon ingests,
// which is the only way a turn can exist in the record without a window open — and
// sessionsDir must match PI_SESSIONS_DIR below or the pane has nothing to hydrate.
const FAKE_PI = process.env.PIDUX_FAKE_PI_BIN || path.join(HOME, 'pidux-e2e-bin', 'fakepi');
if (!fs.existsSync(FAKE_PI)) {
	throw new Error(`no scripted agent at ${FAKE_PI} — set PIDUX_FAKE_PI_BIN (the e2e job builds one)`);
}
const REPLY = 'the readme line is added and tested';
fs.mkdirSync(path.join(run, 'pi'), { recursive: true });
fs.copyFileSync(FAKE_PI, path.join(run, 'pi', 'fakepi'));
fs.chmodSync(path.join(run, 'pi', 'fakepi'), 0o755);
fs.writeFileSync(path.join(run, 'pi', 'fakepi.json'), JSON.stringify({
	promptLog: path.join(run, 'prompts.log'),
	sessionsDir: path.join(run, 'sessions'),
	replyText: REPLY,
}));

const root2 = path.join(run, 'repo2');
fs.mkdirSync(root2, { recursive: true });
fs.writeFileSync(path.join(root2, 'SECOND.md'), '# the second folder\n');

const configDir = path.join(run, 'config', 'pidux');
fs.mkdirSync(configDir, { recursive: true });
// Load-bearing: fs_roots has NO environment override — the daemon reads it only from
// $XDG_CONFIG_HOME/pidux/config.json (daemon/internal/config/config.go). Env-only spawn
// means {"roots":[]} from /api/fs/roots, a dead pidux:// explorer and a ! badge. See BETA.md.
fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ fs_roots: [root, root2] }));

// The published build-info, verbatim, except the commit: the notice is supposed to
// fire on a *different commit at the same version*, which is the only comparison
// that distinguishes "the identity works" from "the version never moves".
const PUBLISHED_FILE = process.env.PIDUX_BUILD_INFO || path.join(BETA, 'build-info.json');
const published = JSON.parse(fs.readFileSync(PUBLISHED_FILE, 'utf8'));
const offered = { ...published, commit: STUB_COMMIT, publishedAt: new Date().toISOString() };
const stub = http.createServer((req, res) => {
	const base = `http://127.0.0.1:${stub.address().port}`;
	if (req.url.includes('/releases/')) {
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify({
			tag_name: 'main', name: 'pidux-ide (rolling build)', html_url: 'https://example.invalid/tag/main',
			assets: [
				{ name: 'build-info.json', browser_download_url: `${base}/dl/build-info.json` },
				{ name: `pidux-ide-${published.version}-linux-x64.tar.gz`, browser_download_url: `${base}/dl/pidux-ide.tar.gz` },
			],
		}));
		return;
	}
	if (req.url.endsWith('/dl/build-info.json')) {
		res.writeHead(200, { 'content-type': 'application/json' });
		res.end(JSON.stringify(offered));
		return;
	}
	res.writeHead(404).end();
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));

const daemon = spawn(DAEMON, [], {
	env: {
		...process.env,
		PIDUX_ADDR: `127.0.0.1:${PORT}`,
		PIDUX_TOKEN: TOKEN,
		PIDUX_DB: path.join(run, 'pidux.db'),
		PI_SESSIONS_DIR: path.join(run, 'sessions'),
		PIDUX_ATTACHMENTS_DIR: path.join(run, 'attachments'),
		PIDUX_PI_BIN: path.join(run, 'pi', 'fakepi'),
		XDG_CONFIG_HOME: path.join(run, 'config'),
		PIDUX_UPDATE_BASE: `http://127.0.0.1:${stub.address().port}/repos/o/r`,
		PIDUX_IDE_REPO: 'o/r',
	},
});
for (let i = 0; i < 60; i++) {
	if (await fetch(`http://127.0.0.1:${PORT}/api/health`).then(r => r.ok).catch(() => false)) { break; }
	await new Promise(r => setTimeout(r, 500));
}

const daemon2 = spawn(DAEMON, [], {
	env: {
		...process.env,
		PIDUX_ADDR: `127.0.0.1:${PORT2}`,
		PIDUX_TOKEN: TOKEN,
		PIDUX_DB: path.join(run, 'pidux2.db'),
		PI_SESSIONS_DIR: path.join(run, 'sessions2'),
		PIDUX_ATTACHMENTS_DIR: path.join(run, 'attachments2'),
		PIDUX_PI_BIN: path.join(run, 'pi', 'fakepi'),
		XDG_CONFIG_HOME: path.join(run, 'config'),
	},
});
for (let i = 0; i < 60; i++) {
	if (await fetch(`http://127.0.0.1:${PORT2}/api/health`).then(r => r.ok).catch(() => false)) { break; }
	await new Promise(r => setTimeout(r, 500));
}

const call = async (method, p, body, port = PORT) => {
	const r = await fetch(`http://127.0.0.1:${port}${p}`, {
		method,
		headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await r.text();
	return { status: r.status, json: text ? JSON.parse(text) : null };
};

// The state the panels must draw: a session with turns that happened before this
// window existed, and a change nobody has decided yet.
const created = await call('POST', '/api/sessions', { cwd: root, name: 'beta run' });
if (created.status !== 201 && created.status !== 200) {
	throw new Error(`seeding a session said ${created.status}: ${JSON.stringify(created.json)}`);
}
const sessionId = created.json.id ?? created.json.session?.id;
const prompted = await call('POST', `/api/sessions/${sessionId}/prompt`, { text: 'add a line to the readme' });
if (prompted.status !== 200) {
	throw new Error(`prompting the agent said ${prompted.status}: ${JSON.stringify(prompted.json)}`);
}
// Both turns have to be in the daemon's record *before* a window exists, or the
// pane could be drawing a live frame and the test would prove nothing about hydrate.
for (let i = 0; i < 120; i++) {
	const got = await call('GET', `/api/sessions/${sessionId}/messages`);
	if (JSON.stringify(got.json).includes(REPLY)) { break; }
	await new Promise(r => setTimeout(r, 500));
}
const record = await call('GET', `/api/sessions/${sessionId}/messages`);
if (!JSON.stringify(record.json).includes(REPLY)) {
	throw new Error(`the daemon never recorded the turn: ${JSON.stringify(record.json).slice(0, 200)}`);
}
const proposed = await call('POST', `/api/sessions/${sessionId}/changes/propose`, {
	path: 'beta.txt', op: 'create', content: 'a first line\nthe first attempt\n',
});
if (proposed.status >= 300) {
	throw new Error(`seeding a change said ${proposed.status}: ${JSON.stringify(proposed.json)}`);
}
const daemonSays = await call('GET', '/api/update/ide?platform=linux-x64');

const dataDir = path.join(run, 'user-data');
const userDir = path.join(dataDir, 'User');
fs.mkdirSync(userDir, { recursive: true });
fs.writeFileSync(path.join(userDir, 'settings.json'), JSON.stringify({
	'pidux.servers': [
		{ id: 'beta', name: 'beta', baseUrl: `http://127.0.0.1:${PORT}`, token: TOKEN },
		{ id: 'other', name: 'other', baseUrl: `http://127.0.0.1:${PORT2}`, token: TOKEN },
	],
	'workbench.startupEditor': 'none',
	'workbench.welcomePage.experimentalOnboarding': false,
	'workbench.list.smoothScrolling': false,
	'telemetry.telemetryLevel': 'off',
	'update.mode': 'none',
	'workbench.externalUpdates': 'none',
}, undefined, 2));
const wsFile = path.join(run, 'beta.code-workspace');
fs.writeFileSync(wsFile, JSON.stringify({
	folders: [{ uri: `pidux://beta${root}`, name: 'beta' }, { uri: `pidux://other${root2}`, name: 'other' }],
}, undefined, 2));

// A second folder on a second daemon, so the strip has something to disambiguate.
const created2 = await call('POST', '/api/sessions', { cwd: root2, name: 'other run' }, PORT2);
if (created2.status >= 300) {
	throw new Error(`seeding the second session said ${created2.status}`);
}

// The shipped artifact's product.json carries no commit and no version, so the
// notice has nothing to compare and stays silent forever (measured: it did). Stamp
// the identity the publish step already knows — the same values build-info.json
// carries — so this run measures whether the notice works once the identity exists.
const productPath = path.join(APP, 'resources/app/product.json');
const shippedProduct = JSON.parse(fs.readFileSync(productPath, 'utf8'));
const shippedPkg = JSON.parse(fs.readFileSync(path.join(APP, 'resources/app/package.json'), 'utf8'));
console.log('identity as shipped : commit=%s version=%s', String(shippedProduct.commit).slice(0, 9), shippedProduct.version);
// Same guard as real-agent.mjs: the stamp below writes build-info.json's commit into
// the installed product.json, so a build-info.json that does not describe this
// artifact would have the update-notice check bless a real build against a fiction's
// metadata. In CI the two are built by one job and this is free; run by hand against
// a stale ~/pidux-beta it is the only thing that catches the mismatch.
// shortcut: identity means commit only — a build-info.json with the same commit but a
// different version is blessed; upgrade when a version-skew incident shows the notice can care.
const identityMismatch = identityMismatchMessage({
	publishedCommit: published.commit,
	installedCommit: shippedProduct.commit,
	publishedFile: PUBLISHED_FILE,
	productFile: productPath,
});
if (identityMismatch) {
	if (process.env.PIDUX_ALLOW_COMMIT_MISMATCH === '1') {
		console.warn('!! IDENTITY MISMATCH — continuing under PIDUX_ALLOW_COMMIT_MISMATCH=1:');
		for (const line of identityMismatch.split('\n')) { console.warn('!! ' + line); }
		console.warn('!! nothing below this line is proof about the published build — it is proof about two different builds.');
	} else {
		throw new Error(`IDENTITY MISMATCH — refusing to bless the artifact.\n${identityMismatch}`);
	}
}
// Stamp it the way the build does — with the packaging script, not by hand — so this
// run exercises the fix rather than a reproduction of it.
if (process.env.PIDUX_NO_STAMP) {
	console.log('identity check only: not stamping — the artifact must ship with it');
} else {
	const stampOut = path.join(run, 'dist');
fs.mkdirSync(stampOut, { recursive: true });
execFileSync(process.execPath, [
	path.join(FORK, 'scripts/pidux-build-info.mjs'), stampOut, 'linux-x64', productPath,
], { env: { ...process.env, PIDUX_BUILD_COMMIT: published.commit }, cwd: FORK, stdio: 'inherit' });
const stamped = JSON.parse(fs.readFileSync(productPath, 'utf8'));
	console.log('identity stamped    : commit=%s version=%s (by scripts/pidux-build-info.mjs)', String(stamped.commit).slice(0, 9), stamped.version);
}

const app = await _electron.launch({
	executablePath: BIN,
	cwd: run,
	args: [
		'.', wsFile,
		'--no-sandbox', '--disable-gpu', '--disable-workspace-trust',
		`--user-data-dir=${dataDir}`,
		'--disable-updates',
		'--force-prefers-reduced-motion',
	],
});
const win = await app.firstWindow();
const noise = [];
win.on('console', m => {
	const t = m.text();
	if (/pidux|reject|change|update|error/i.test(t) && !/\[createDeferredPromise\]/.test(t)) { noise.push(`${m.type()}: ${t}`.slice(0, 220)); }
});
const results = [];
let shot = 0;
async function check(name, fn) {
	try {
		await fn();
		results.push(['ok  ', name]);
	} catch (err) {
		const file = path.join(BETA, `fail-${++shot}.png`);
		await win.screenshot({ path: file, fullPage: true }).catch(() => { });
		results.push(['FAIL', `${name} — ${String(err.message || err).split('\n')[0]} [${path.basename(file)}]`]);
	}
}
const visible = (selector, timeout = 60000) => win.locator(selector).first().waitFor({ state: 'visible', timeout });

await check('the published artifact can render a terminal (xterm really mounted)', async () => {
	// Every other check here looks at panels the fork draws itself, and all of them stayed green
	// while the published app could not render a single terminal. Nothing had ever asserted that
	// xterm mounts — and the failure is silent by construction: the loader's rejection is swallowed
	// inside Promises.withAsyncBody, resolve never fires, and the pending promise is cached in a
	// static, so every later terminal inherits the hang with no log and no toast.
	//
	// xterm arrives at runtime out of node_modules.asar, which `src/vs/amdX.ts` only reaches for
	// when product.json carries a commit — which pidux-build-info.mjs stamps in for the update
	// notice. A dev tree has no commit and always takes the plain node_modules branch, so no dev
	// test can see the artifact ship without the archive. This check runs against the artifact.
	//
	// Trigger it, then assert on it — and only these two answers may be told apart. The accelerator on
	// its own opened nothing in run 52111894386 step 20 (`no terminal panel opened at all`): the frame
	// shows why — a fresh profile hands focus to the chat pane's composer, whose webview swallows the
	// keydown before the workbench keybinding service ever sees it. So: wait for the shell to be up,
	// try the accelerator, and fall back to the command palette, which is exactly how
	// test/pidux/real-agent.mjs has always opened a terminal against this same packaged tree. Neither
	// route loosens what is asserted below — xterm must mount and the pty must echo.
	await visible('.part.sidebar', 90_000);
	// Focus, not luck. A key only becomes a command if the workbench document hears it, and on a fresh
	// profile the chat pane's composer holds focus — a keydown sent there never reaches the keybinding
	// service, which is the difference between "xterm is broken" and "the harness never asked".
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().at(-1)?.webContents.focus()).catch(() => { });
	await win.evaluate(() => { const el = document.activeElement; if (el instanceof HTMLElement) { el.blur(); } }).catch(() => { });
	await win.keyboard.press('Escape');
	await win.keyboard.press('Control+Backquote');
	let panels = await win.locator('.terminal-wrapper').count().catch(() => 0);
	for (let i = 0; panels === 0 && i < 12; i++) {
		await new Promise(r => setTimeout(r, 500));
		panels = await win.locator('.terminal-wrapper').count().catch(() => 0);
	}
	if (panels === 0) {
		await win.keyboard.press('Control+Shift+p');
		const palette = win.locator('.quick-input-widget:visible .monaco-inputbox input').first();
		await palette.waitFor({ state: 'visible', timeout: 20_000 });
		await palette.fill('>Terminal: Create New Terminal', { timeout: 15_000 });
		const row = win.locator('.quick-input-widget:visible .monaco-list-row', { hasText: 'Create New Terminal' }).first();
		await row.waitFor({ state: 'visible', timeout: 15_000 });
		await win.keyboard.press('Enter');
		await win.locator('.quick-input-widget:visible').first().waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => { });
	}
	const view = win.locator('.terminal-wrapper .xterm').first();
	try {
		await view.waitFor({ state: 'visible', timeout: 30_000 });
	} catch {
		panels = await win.locator('.terminal-wrapper').count().catch(() => 0);
		if (panels === 0) {
			throw new Error('no terminal panel opened at all — neither the accelerator nor the command palette could trigger one, which says nothing about xterm and should be fixed here rather than trusted');
		}
		throw new Error(`a terminal panel opened and stayed empty (${String(panels)} panel(s), no .xterm): the built app cannot load its runtime node modules — check that resources/app/node_modules.asar exists and contains @xterm/xterm/lib/xterm.js`);
	}
	const box = win.locator('.xterm-helper-textarea').first();
	await box.click({ timeout: 15_000 });
	await win.keyboard.type('echo pidux-$((6*7))\n', { delay: 20 });
	for (let i = 0; i < 40; i++) {
		const seen = (await win.locator('.xterm-rows').first().innerText().catch(() => '')) ?? '';
		if (seen.includes('pidux-42')) { return; }
		await new Promise(r => setTimeout(r, 500));
	}
	throw new Error('the terminal mounted but never echoed its own command, so the pty is not live in the published artifact');
});

await check('the packaged workbench boots (not a blank body)', () => visible('.part.sidebar'));
await check('the explorer lists a file over the daemon (packaged FileSystemProvider)', () => visible('.monaco-list-row', 90000));
await check('the pidux panel draws the session (fleet rail)', async () => {
	const entry = win.locator('.part.activitybar a[aria-label*="pidux" i]').first();
	await entry.waitFor({ state: 'visible', timeout: 30000 });
	const already = await win.locator('.pidux-list:not(:empty), .pidux-empty').first().isVisible().catch(() => false);
	if (!already) {
		for (let i = 0; i < 4; i++) {
			await entry.click();
			if (await win.locator('.pidux-list:not(:empty), .pidux-empty').first().waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) { break; }
		}
	}
	await visible('.pidux-row-session', 90000);
	if (!(await win.locator('.pidux-row-session', { hasText: 'beta run' }).first().isVisible().catch(() => false))) {
		// A red gate has to arrive with its evidence, because the next person to see it is
		// reading a CI log, not the window. This is the same sentence the beta tester would
		// be describing — an empty rail with a daemon that has sessions — and the four things
		// that distinguish its causes are: what rows exist, what the empty state says, whether
		// the status cluster thinks the servers are connected, and what the renderer logged.
		const rows = await win.locator('.pidux-row-session').allTextContents();
		const empties = await win.locator('.pidux-empty').allTextContents();
		const tabs = await win.locator('.pidux-ws-tab').allTextContents();
		const status = (await win.locator('.statusbar').innerText().catch(() => '(no status bar)')).replace(/\s+/g, ' ');
		const listed = await call('GET', '/api/sessions');
		throw new Error(`the session the daemon has is not a row in the pane — `
			+ `rows=${JSON.stringify(rows.slice(0, 6))}, empty=${JSON.stringify(empties)}, `
			+ `tabs=${JSON.stringify(tabs)}, status="${status.slice(0, 160)}", `
			+ `daemon says ${JSON.stringify((listed.json.sessions ?? listed.json).slice?.(0, 3)?.map(s => s.name))}, `
			+ `console ${JSON.stringify(noise.slice(-6))}`);
	}
});
await check('the workspace tab strip says which folder the panel is about', async () => {
	await visible('.pidux-ws-tab', 40000);
	const labels = await win.locator('.pidux-ws-tab').allTextContents();
	if (labels.length < 2) {
		throw new Error(`two daemons, two folders, ${labels.length} tab(s): ${JSON.stringify(labels)}`);
	}
	const before = await win.locator('.pidux-row-session').count();
	await win.locator('.pidux-ws-tab', { hasText: 'repo2' }).first().click();
	await win.waitForTimeout(1500);
	const after = await win.locator('.pidux-row-session').count();
	if (after >= before) {
		throw new Error(`focusing repo2 left ${after} of ${before} sessions on screen — the strip is decoration`);
	}
	// Clicking the focused tab again is the way back to "everything".
	await win.locator('.pidux-ws-tab', { hasText: 'repo2' }).first().click();
	await win.waitForTimeout(1200);
	const back = await win.locator('.pidux-row-session').count();
	if (back < before) {
		throw new Error(`clicking the focused tab again did not bring the other folder's sessions back (${back}/${before})`);
	}
});
await check('the changes pane can reject a change of its own', async () => {
	const second = await call('POST', `/api/sessions/${sessionId}/changes/propose`, {
		path: 'paneonly.txt', op: 'create', content: 'pane path\n',
	});
	if (second.status >= 300) { throw new Error(`seeding said ${second.status}`); }
	await visible('.pidux-row-change', 60000);
	const row = win.locator('.pidux-row-change', { hasText: 'paneonly.txt' }).first();
	await row.waitFor({ state: 'visible', timeout: 30000 });
	await row.locator('.pidux-reject').first().click();
	for (let i = 0; i < 20; i++) {
		const after = await call('GET', `/api/sessions/${sessionId}/changes`);
		const list = after.json.changes ?? after.json;
		if ((list.find(c => c.path === 'paneonly.txt') ?? {}).status === 'rejected') { return; }
		await win.waitForTimeout(500);
	}
	throw new Error('the pane rejected it visibly and the daemon still has it pending');
});

await check('the transcript pane shows turns that predate the window', async () => {
	await win.locator('.pidux-row-session', { hasText: 'beta run' }).first().click();
	await win.keyboard.press('Control+Shift+p');
	await win.keyboard.type('pidux: Show agent transcript');
	await win.keyboard.press('Enter');
	await visible('.pidux-row-transcript-agent, .pidux-row-transcript-user, .pidux-row-transcript-cause', 40000);
	const lines = win.locator('.pidux-row-transcript-agent, .pidux-row-transcript-user, .pidux-row-transcript-tool');
	let body = '';
	for (let i = 0; i < 60; i++) {
		body = (await lines.allInnerTexts()).join('|');
		if (body.includes(REPLY)) { break; }
		await win.waitForTimeout(1000);
	}
	if (!body.includes(REPLY)) {
		const cause = await win.locator('.pidux-row-transcript-cause').first().textContent().catch(() => null);
		throw new Error(`the recorded turn is not in the pane after 60s (cause said: ${cause})`);
	}
});
async function expectText(text) {
	if (!(await win.locator(`text=${text}`).first().isVisible().catch(() => false))) {
		throw new Error(`"${text}" is not on screen`);
	}
}
await check('the change can be decided from the diff its own hunk', async () => {
	// The row is found by the file this script seeded, not by "the first one". Which change
	// is first is the rail's business (it sorts by what needs the person), and a check that
	// clicks whatever happens to be on top ends up rejecting somebody else's proposal —
	// which is exactly what it did once the servers started hydrating in parallel.
	await visible('.pidux-row-change', 60000);
	const row = win.locator('.pidux-row-change', { hasText: 'beta.txt' }).first();
	await row.waitFor({ state: 'visible', timeout: 60_000 });
	await row.locator('.pidux-view-diff').first().click();
	await visible('.part.editor .view-lines', 60000);
	for (const title of ['Accept hunk', 'Reject change']) {
		await visible(`.part.editor .gutterItem [aria-label="${title}"]`, 30000);
	}
	// Two reviews can be open at once, and then "the first gutter button on screen" belongs
	// to whichever editor happens to be leftmost. Ask for the button in the group whose
	// active tab is this review — the tab is named for the change (beta.txt-<id>).
	const pane = win.locator('.editor-group-container', { has: win.locator('.tab.active', { hasText: 'beta.txt' }) }).first();
	try {
		await pane.locator('.gutterItem [aria-label="Reject change"]').first().click();
	} catch (err) {
		console.log('SHAPE', JSON.stringify(await win.evaluate(() => ({
			instances: document.querySelectorAll('.editor-instance').length,
			groups: document.querySelectorAll('.editor-group-container').length,
			tabs: Array.from(document.querySelectorAll('.tabs-container .tab')).map(t => `${t.className}|${t.textContent?.trim().slice(0, 24)}`),
		}))));
		throw new Error(`the reject button was not reachable: ${String(err && err.message).slice(0, 80)}`);
	}
	// The click posts; it does not decide synchronously. Reading the daemon once in the
	// moment after the click asks a still-in-flight request what it did, which reads as a
	// change that refused to be rejected — the sibling check above polls for exactly this.
	let mine;
	for (let i = 0; i < 40; i++) {
		const after = await call('GET', `/api/sessions/${sessionId}/changes`);
		const list = after.json.changes ?? after.json ?? [];
		mine = (Array.isArray(list) ? list : []).find(c => c.path === 'beta.txt');
		if (mine?.status === 'rejected') {
			return;
		}
		await win.waitForTimeout(500);
	}
	const said = await win.locator('.notification-list-item-message, .monaco-action-bar .action-label').allTextContents().catch(() => []);
	const order = await win.locator('.pidux-row-change').allTextContents().catch(() => []);
	throw new Error(`rejecting from the diff left the change as ${JSON.stringify(mine)}; rows ${JSON.stringify(order.slice(0, 4).map(t => t.replace(/\s+/g, ' ').slice(0, 40)))}; ` +
		`the window said ${JSON.stringify(said.slice(-6))}; console ${JSON.stringify(noise.slice(-8))}`);
});
await check('the notice tells the tester a different build is published', async () => {
	await win.keyboard.press('Control+Shift+p');
	await win.keyboard.type('pidux: Check for a newer build');
	await win.keyboard.press('Enter');
	await visible('.notification-list-item-message:has-text("newer pidux-ide build")', 30000);
	await visible('.notification-list-item-message:has-text("0123456")', 10000);
});

await win.screenshot({ path: path.join(BETA, 'installed.png'), fullPage: true }).catch(() => { });
await app.close().catch(() => { });
await daemon.kill('SIGKILL');
await daemon2.kill('SIGKILL');
stub.close();

console.log('\n=== installed build on real hardware (%s) ===', os.hostname());
console.log('app      :', BIN);
console.log('daemon   : /api/update/ide →', JSON.stringify(daemonSays.json));
for (const [state, name] of results) { console.log(` ${state} ${name}`); }
const failed = results.filter(r => r[0] === 'FAIL').length;
// A passing run leaves nothing behind. A failing one keeps its scratch — the database and
// the user data are the postmortem — and at most one such directory ever exists, because
// the next run deletes all of them on the way in.
const du = (p) => { try { return execFileSync('du', ['-sh', p], { encoding: 'utf8' }).split('\t')[0]; } catch { return '?'; } };
if (failed === 0 && process.env.PIDUX_KEEP !== '1') {
	fs.rmSync(run, { recursive: true, force: true });
} else {
	console.log('work kept  :', run, `(${du(run)})`);
}
console.log(`=== ${results.length - failed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
