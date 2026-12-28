/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The real-agent run: a packaged app, a published piduxd, and the machine's own pi.
//
// packaged-verify.mjs is the deterministic gate and must stay that way — it runs in CI
// against a scripted agent, with no model and no credentials. This is the other half: the
// same panels driven by a real model actually editing a file, which is the only way to
// catch what a script cannot — the size and shape of a real person's session directory,
// the turns nobody scripted, and a proposal that came from a tool call rather than a POST.
//
// It therefore needs what CI cannot have: a working `pi` with credentials on this machine.
// It is a person's command, not a gate:
//
//   PIDUXD_BIN=~/pidux-beta/piduxd-v1.5.85/piduxd-v1.5.85/bin/piduxd-linux-amd64 \
//   PIDUX_REAL_PI_BIN=$(command -v pi) PIDUX_APP_DIR=~/pidux-beta/app-flat \
//   PIDUX_BETA_DIR=~/pidux-beta xvfb-run -a -s "-screen 0 2256x1504x24" node test/pidux/real-agent.mjs
//
// What it proves, in order: the pane lists the session, the transcript holds turns that no
// script wrote, the review gate held the agent's edit instead of letting it into the repo,
// Accept put it there, and the window is still answering at 2256x1504 when it is done.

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
import net from 'node:net';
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
// Ports are chosen, not assumed. Binding a fixed port and hoping means a daemon left
// over from an earlier attempt answers instead — same token, different database — and
// every number you then read is about a process you are not testing.
const freePort = async () => {
	const probe = net.createServer();
	await new Promise(r => probe.listen(0, '127.0.0.1', r));
	const port = probe.address().port;
	await new Promise(r => probe.close(r));
	return port;
};
const PORT = await freePort();
const PORT2 = await freePort();

const TOKEN = 'beta-token';
const STUB_COMMIT = '0123456789abcdef0123456789abcdef01234567';

// Every scratch file this script makes — both databases, the user data, the repos — goes
// under one `work-*` directory inside the beta dir, so "clean up" is one command and not an
// archaeology exercise across the home directory. Older runs are deleted on the way in: a
// proof that leaves five gigabytes behind each time is a proof that fills someone's disk.
for (const stale of fs.readdirSync(BETA).filter(n => n.startsWith('work-'))) {
	fs.rmSync(path.join(BETA, stale), { recursive: true, force: true });
}
const run = fs.mkdtempSync(path.join(BETA, 'work-'));
const keep = process.env.PIDUX_KEEP === '1';
const root = path.join(run, 'repo');
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(path.join(root, 'README.md'), '# beta box\n');
// A git repo, because the review gate diffs against HEAD: an agent's write becomes a
// proposed change only if there is a base to propose it against.
execFileSync('git', ['init', '-q', '.'], { cwd: root, stdio: 'ignore' });
execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' });
execFileSync('git', ['-c', 'user.email=beta@pidux.local', '-c', 'user.name=pidux beta', 'commit', '-qm', 'seed'], { cwd: root, stdio: 'ignore' });

// fakepi is the scripted agent: it writes the pi-shaped jsonl the daemon ingests,
// which is the only way a turn can exist in the record without a window open — and
// sessionsDir must match PI_SESSIONS_DIR below or the pane has nothing to hydrate.
const REAL_PI = process.env.PIDUX_REAL_PI_BIN || 'pi';
if (REAL_PI !== 'pi' && !fs.existsSync(REAL_PI)) {
	throw new Error(`no pi at ${REAL_PI} — this run needs the machine's own pi (PIDUX_REAL_PI_BIN)`);
}
const REPLY = 'the readme line is added and tested';
fs.mkdirSync(path.join(run, 'pi'), { recursive: true });
// The real pi, not the scripted one: the daemon launches it with --mode rpc and the
// session id, and it writes its own jsonl. Nothing here scripts a reply.
fs.writeFileSync(path.join(run, 'pi', 'fakepi'), `#!/bin/sh\nexec ${REAL_PI} "$@"\n`);
fs.chmodSync(path.join(run, 'pi', 'fakepi'), 0o755);
fs.writeFileSync(path.join(run, 'pi', 'fakepi.json'), JSON.stringify({
	promptLog: path.join(run, 'prompts.log'),
	sessionsDir: path.join(run, 'sessions'),
	replyText: REPLY,
}));

// The box's own pi history, bounded. The daemon ingests everything under its sessions dir,
// and a person's ~/.pi/agent/sessions is a gigabyte and hundreds of files — enough to make
// the first hydrate the story of the run, and enough to fill a disk when the run is repeated.
// So the default is a handful of real transcripts, copied: real pi-shaped jsonl, no gigabytes.
// PIDUX_REAL_SESSIONS=all points the daemon at the real directory instead, which is the scale
// test and is deliberately opt-in.
const PI_SESSIONS = path.join(HOME, '.pi', 'agent', 'sessions');
const sessionsDir = path.join(run, 'sessions');
fs.mkdirSync(sessionsDir, { recursive: true });
if (process.env.PIDUX_REAL_SESSIONS === 'all') {
	console.log('sessions            :', PI_SESSIONS, '(all — the scale test)');
} else if (fs.existsSync(PI_SESSIONS)) {
	const limit = Number(process.env.PIDUX_REAL_SESSIONS_N || '3');
	const files = fs.readdirSync(PI_SESSIONS, { recursive: true })
		.map(String).filter(f => f.endsWith('.jsonl')).slice(0, limit);
	for (const f of files) {
		fs.mkdirSync(path.join(sessionsDir, path.dirname(f)), { recursive: true });
		fs.copyFileSync(path.join(PI_SESSIONS, f), path.join(sessionsDir, f));
	}
	console.log('sessions            :', `${files.length} copied from ${PI_SESSIONS} (PIDUX_REAL_SESSIONS=all for the whole history)`);
}

const root2 = path.join(run, 'repo2');
fs.mkdirSync(root2, { recursive: true });
fs.writeFileSync(path.join(root2, 'SECOND.md'), '# the second folder\n');

const configDir = path.join(run, 'config', 'pidux');
fs.mkdirSync(configDir, { recursive: true });
// This write is load-bearing, not ceremony: fs_roots has NO environment override
// (daemon/internal/config/config.go reads it only from $XDG_CONFIG_HOME/pidux/config.json).
// Spawn the daemon env-only without this file and /api/fs/roots answers {"roots":[]},
// every pidux:// folder gets the Explorer's ! badge, and /api/fs/list never fires —
// the exact dead-explorer a packaged probe walked into. See BETA.md, "The daemon sees no files".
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

const dlog1 = fs.openSync(path.join(run, 'daemon.log'), 'w');
const daemon = spawn(DAEMON, [], { stdio: ['ignore', dlog1, dlog1],
	env: {
		...process.env,
		PIDUX_ADDR: `127.0.0.1:${PORT}`,
		PIDUX_TOKEN: TOKEN,
		PIDUX_DB: path.join(run, 'pidux.db'),
		PI_SESSIONS_DIR: sessionsDir,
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

const dlog2 = fs.openSync(path.join(run, 'daemon2.log'), 'w');
const daemon2 = spawn(DAEMON, [], { stdio: ['ignore', dlog2, dlog2],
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
	const r = await fetch(`http://127.0.0.1:${port}${p}`, { signal: AbortSignal.timeout(8000),
		method,
		headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await r.text();
	return { status: r.status, json: text ? JSON.parse(text) : null };
};

// A real instruction for a real agent. Small, checkable, and it has to touch a file for
// the review rail to have anything to show.
// A second repo, outside every fs root and outside the window's workspace, so the agent's
// writes never reach the remote filesystem provider. If the window freezes with the agent in
// the workspace but not here, the writes through pidux:// are what hang the renderer.
// Every name the rail is searched by carries this run's id. Rows are matched by text, and the
// daemon adopts every transcript it finds in the sessions dir as a row of its own — so on a
// box that has run this test before, `real agent run` names two rows and `.first()` silently
// picks the one from a previous run, which is how a proof ended up reviewing someone else's
// session and a Chat pane ended up asking an unrelated agent to remember a word.
const TAG = path.basename(run).replace('work-', '');
const AGENT_RUN = `real agent run ${TAG}`;
const OTHER_RUN = `other run ${TAG}`;

const agentRoot = process.env.PIDUX_PLAIN_FS ? path.join(run, 'repo3') : root;
if (process.env.PIDUX_PLAIN_FS) {
	fs.mkdirSync(agentRoot, { recursive: true });
	fs.writeFileSync(path.join(agentRoot, 'README.md'), '# other box\n');
	execFileSync('git', ['init', '-q', '.'], { cwd: agentRoot, stdio: 'ignore' });
	execFileSync('git', ['add', '-A'], { cwd: agentRoot, stdio: 'ignore' });
	execFileSync('git', ['-c', 'user.email=beta@pidux.local', '-c', 'user.name=pidux beta', 'commit', '-qm', 'seed'], { cwd: agentRoot, stdio: 'ignore' });
}
const PROMPT = 'Edit README.md by adding exactly one new line at the end that reads: tested with a real agent. Do not create any other file, and do not run tests.';
const created = await call('POST', '/api/sessions', { cwd: agentRoot, name: AGENT_RUN, prompt: PROMPT, ...(process.env.PIDUX_INVOLVED ? { execution_mode: 'involved', involved_strategy: 'worktree' } : {}) });
if (created.status !== 201 && created.status !== 200) {
	throw new Error(`creating the real session said ${created.status}: ${JSON.stringify(created.json)}`);
}
const sessionId = created.json.id ?? created.json.session?.id;
console.log('session created     :', sessionId);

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
const created2 = await call('POST', '/api/sessions', { cwd: root2, name: OTHER_RUN }, PORT2);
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
// The published metadata must describe the artifact actually installed here.
// Everything below — the offered build-info, the stamp that writes published.commit
// into product.json — trusts build-info.json as "what was published". If it names a
// different commit than the app says it is, the update-notice check compares a real
// artifact against metadata for a build nobody is running and passes anyway. That is
// how a stale Dec-26 build-info.json once blessed a laptop install of another commit.
// So: die here, before the stamp, with both values and both files named.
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

// The panel's real ratio is 3:2 at 2256×1504; the grab has to come back that size or the
// shot proves nothing about what the person actually sees.
const SCALE = Number(process.env.PIDUX_SCALE || '2');

// One launch, two uses: the run's window, and the window that comes back after the process is
// killed. A window reload cannot stand in for a crash — the process stays alive and vscode's
// storage service keeps workspace state in memory across one — so a reload can never show the
// window losing its note of which agent the Chat pane was having. That loss is what the
// daemon-derived answer exists for, and it needed a window that really lost it.
let app;
let win;
const launchApp = async (why) => {
	app = await _electron.launch({
		executablePath: BIN,
		cwd: run,
		args: [
			// Only the workspace file. Passing the folder as well opens a second window, and two
			// workbenches hydrating the same fleet is twice the work and one of the two is the
			// window you are not looking at — a trap this harness walked into once already.
			wsFile,
			'--no-sandbox', '--disable-gpu', '--disable-workspace-trust',
			// The screenshot is a framebuffer grab, so the device scale factor has to be a launch
			// argument and not just an assumption in the setBounds arithmetic below: without it
			// the window is sized in DIPs, drawn 1:1, and the grab comes back the top-left quarter
			// of the panel with the rest black.
			`--force-device-scale-factor=${SCALE}`,
			// PIDUX_CDP_PORT=9222 and the run can be profiled from outside with
			// test/pidux/renderprofile.mjs — a renderer that will not answer to Playwright still
			// answers to the debugger, and "it is slow" is not a diagnosis.
			...(process.env.PIDUX_CDP_PORT ? [`--remote-debugging-port=${process.env.PIDUX_CDP_PORT}`] : []),
			`--user-data-dir=${dataDir}`,
			// Pin where the logs go. Without this the proof can only read the *pane* and guess at
			// what the extension host did with a message — which is how `/history` got blamed twice
			// for something the input was doing. With it, the handler's own log line is evidence.
			`--logsPath=${path.join(BETA, 'logs')}`,
			'--disable-updates',
			'--force-prefers-reduced-motion',
		],
	});
	const log = fs.openSync(path.join(BETA, `app-${why}.log`), 'a');
	app.process()?.stdout?.on('data', (b) => fs.appendFileSync(log, b));
	app.process()?.stderr?.on('data', (b) => fs.appendFileSync(log, b));
	win = await app.firstWindow();
	// Playwright's default action timeout is *no timeout*. One unfocused keypress against a workbench
	// that has stopped servicing the protocol then waits forever, and a proof that never finishes
	// proves nothing — it looks like a machine that is still thinking. Every action is bounded from
	// here, so a stuck step is a red row with a screenshot rather than an overnight hang.
	win.setDefaultTimeout(25_000);
		// A locator is bound to the page it was made from, so it has to be made again for the new window:
		// one held over from a killed window keeps answering about a page that no longer exists, and does
		// so with the confidence of a passing assertion.
		aux = win.locator('.part.auxiliarybar');
	win.on('console', m => {
		const t = m.text();
		if (/pidux|reject|change|update|error/i.test(t) && !/\[createDeferredPromise\]/.test(t)) { noise.push(`${m.type()}: ${t}`.slice(0, 220)); }
	});
	return win;
};
// Declared beside the window because a relaunch replaces it; see launchApp.
let aux;
const noise = [];
await launchApp('boot');
const results = [];
let shot = 0;
// Opening F1 and typing a command, with the two checks that make it trustworthy: the widget being
// filled has to be the visible one (more than one .quick-input-widget exists, and filling a hidden
// one reports success while doing nothing), and the command's own row has to be on screen before
// Enter — otherwise Enter runs whatever was highlighted last.
// The extension host's own account of what it did with a message, read out of the Output panel.
// `--logsPath` produces no file on this packaged build, and pane text alone let the same step be
// misdiagnosed four times. The channel name is what `createOutputChannel('pidux')` registers, and
// `.output-view` is the container the workbench's own output view adds (outputView.ts:150).
async function piduxOutputTail() {
	await runPalette('>Output: Focus on Output View');
	const sel = win.locator('.monaco-select-box').first();
	if (await sel.isVisible().catch(() => false)) {
		await sel.selectOption({ label: 'pidux' }).catch(() => {});
		await sleep(700);
	}
	// Ctrl+End only scrolls what has focus, and Monaco renders only the lines on screen — reading
	// before scrolling back returns the top of a log that is thousands of lines long, which is what
	// made this witness come back empty. Click into the editor, jump to the end, and read; if that
	// yields nothing, force the scroll on the container itself.
	await win.locator('.output-view .view-lines').first().click({ position: { x: 40, y: 20 }, timeout: 5000 }).catch(() => {});
	await win.keyboard.press('Control+End');
	await sleep(400);
	let text = (await win.locator('.output-view .view-lines').first().innerText().catch(() => '')).replace(/\s+/g, ' ');
	if (!text.includes('chat request:')) {
		await win.evaluate(() => {
			const host = document.querySelector('.output-view');
			if (!host) { return; }
			for (const d of [host, ...host.querySelectorAll('div')]) {
				if (d.scrollHeight > d.clientHeight + 20) { d.scrollTop = d.scrollHeight; }
			}
		});
		await sleep(500);
		text = (await win.locator('.output-view .view-lines').first().innerText().catch(() => '')).replace(/\s+/g, ' ');
	}
	return text;
}

async function runPalette(title) {
	// Neither clearModal nor clearToasts is called from here: both are declared further down the file
	// than some of the callers, and a const is not callable from above itself — a run was lost to
	// exactly that. Callers clear what they need first, as they already do.
	await win.keyboard.press('Control+Shift+p');
	const box = win.locator('.quick-input-widget:visible .monaco-inputbox input').first();
	await box.waitFor({ state: 'visible', timeout: 20_000 });
	await box.fill(title, { timeout: 15_000 });
	const wanted = title.replace(/^>\s*/, '').split(':').pop().trim();
	const row = win.locator('.quick-input-widget:visible .monaco-list-row', { hasText: wanted }).first();
	await row.waitFor({ state: 'visible', timeout: 15_000 });
	await win.keyboard.press('Enter');
	await win.locator('.quick-input-widget:visible').first().waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => {});
}

function exthostSaid(since = 0) {
	const root = path.join(BETA, 'logs');
	if (!fs.existsSync(root)) { return ''; }
	const files = [];
	const walk = (dir, depth) => {
		if (depth > 6) { return; }
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, e.name);
			if (e.isDirectory()) { walk(p, depth + 1); }
			else if (e.name.includes('pidux')) { files.push(p); }
		}
	};
	walk(root, 0);
	let out = '';
	for (const f of files) {
		try {
			if (fs.statSync(f).mtimeMs >= since) { out += fs.readFileSync(f, 'utf8'); }
		} catch { /* a log that moved out from under us is not a product failure */ }
	}
	return out;
}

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
// The change rows live in the Changes view, which is a tab of its own in the pidux
// container. A run in which that tab happened not to be the expanded one was reported as
// "the pane never painted a change the daemon was holding" — it was holding it, behind a
// collapsed header. Expand it by name rather than by luck.
const expandPiduxView = async (title) => {
	await revealPidux();
	const header = win.locator('.pane-header').filter({ hasText: new RegExp(title, 'i') }).first();
	if (!(await header.isVisible().catch(() => false))) {
		const seen = await win.locator('.pane-header').allTextContents().catch(() => []);
		throw new Error(`there is no visible "${title}" view header — the headers the window reports are ${JSON.stringify(seen)}`);
	}
	for (let i = 0; i < 6; i++) {
		const expanded = await header.getAttribute('aria-expanded').catch(() => null);
		if (expanded !== 'false') { return true; }
		await header.click();
		await sleep(600);
	}
	throw new Error(`the "${title}" view would not open: its header still reports aria-expanded=false`);
};

const visible = async (selector, timeout = 60_000) => {
	// The auxiliary bar holds the pidux views and the Chat view, and shows one at a time. A run
	// that had been looking at pidux's rows can find Chat in front of them by the time it looks
	// again — nothing "disappeared", the pane was simply never the visible one — so asking
	// whether a pidux row exists always starts by asking for the pane that holds it.
	if (selector.startsWith('.pidux-')) {
		await revealPidux();
	}
	try {
		await win.locator(selector).first().waitFor({ state: 'visible', timeout });
	} catch {
		// "It never appeared" is worth nothing on its own: whether the daemon has the thing,
		// and what the pane is showing instead, is what tells a missing frame apart from a
		// folded state that chose not to paint it.
		// Row by row, not one blob of pane text: "the row is not there" and "the row is there
		// under a session the pane is not showing" read identically in a blob, and are entirely
		// different bugs.
		const rowDump = async (cls) => {
			const texts = await win.locator(cls).allInnerTexts().catch(() => []);
			return `${String(texts.length)} ${cls}: ${JSON.stringify(texts.map((t) => t.replace(/\s+/g, ' ').trim().slice(0, 60)))}`;
		};
		const rail = [
			await rowDump('.pidux-row-session'),
			await rowDump('.pidux-row-change'),
			await rowDump('.pidux-row-mission'),
		].join(' | ');
		// Which headers exist and which say they are folded, plus the pixels. Three of these
		// failures were argued from row counts alone; the pane's own account of itself settles it.
		const headers = await win.locator('.pane-header').evaluateAll((els) => els.map((el) => ({
			t: (el.textContent || '').trim().slice(0, 28),
			e: el.getAttribute('aria-expanded'),
		}))).catch(() => []);
		await win.screenshot({ path: path.join(BETA, `missing-${String(Date.now())}.png`), fullPage: true }).catch(() => { });
		const queue = await call('GET', '/api/changes?limit=50').catch(() => ({ status: 0, json: null }));
		throw new Error(`${selector} never became visible in ${String(Math.round(timeout / 1000))}s — ${rail}; `
			+ `the selected row is ${JSON.stringify((await win.locator('.pidux-row-session[data-selected="true"]').first().innerText().catch(() => '(none)')).replace(/\s+/g, ' ').slice(0, 80))}; `
			+ `the headers are ${JSON.stringify(headers)}; `
			+ `the daemon's queue answers ${queue.status} ${JSON.stringify(queue.json).slice(0, 260)}`);
	}
};

// ---------------------------------------------------------------------------
// The real run: a real daemon, a real pi child, a real model. Nothing here
// scripts an answer — every line the pane shows came out of the agent.
// ---------------------------------------------------------------------------
const SCREEN = { width: 2256, height: 1504 };
await app.evaluate(({ BrowserWindow }, size) => {
	// No window manager under Xvfb, so sizing the window to the screen IS maximizing it.
	// setBounds is in DIPs and the device scale factor multiplies them: divide, or the
	// framebuffer grab comes back a crop of the top-left.
	const w = BrowserWindow.getAllWindows()[0];
	w.setBounds({ x: 0, y: 0, width: Math.round(size.width / size.scale), height: Math.round(size.height / size.scale) });
	if (typeof w.focus === 'function') { w.focus(); }
}, { ...SCREEN, scale: SCALE });

const revealPidux = async () => {
	if (await win.locator('.pidux-list:not(:empty), .pidux-empty').first().isVisible().catch(() => false)) { return; }
	for (let i = 0; i < 4; i++) {
		await win.locator('.part.activitybar a[aria-label*="pidux" i]').first().click();
		if (await win.locator('.pidux-list:not(:empty), .pidux-empty').first().waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) { break; }
	}
};
console.log('stage               : revealing the pane');
await revealPidux();
console.log('stage               : pane revealed, waiting for the row');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const row = win.locator('.pidux-row-session', { hasText: AGENT_RUN }).first();
try {
	await row.waitFor({ state: 'visible', timeout: 60_000 });
} catch (err) {
	// Say what the window holds and what the daemon holds, in one breath: those two
	// disagreeing is the whole difference between a pane problem and a daemon problem, and
	// the second is the one a daemon log is needed for.
	// Is the renderer even answering? A real pi session is a different size of thing from
	// the scripted one — hundreds of turns with tool output — and a pane that freezes the
	// workbench on it is the failure worth knowing about, so say which side is stuck.
	const answered = await Promise.race([
		win.evaluate(() => document.querySelectorAll('.pidux-row-session').length).then(n => `answered rows=${n}`),
		new Promise(r => setTimeout(() => r('renderer did not answer in 8s'), 8000)),
	]);
	const bytes = await call('GET', `/api/sessions/${sessionId}/messages`);
	console.log('DIAG renderer       :', answered);
	console.log('DIAG messages reply :', typeof bytes.json === 'string' ? `string ${bytes.json.length}B` : JSON.stringify(bytes.json).length + 'B');
	console.log('DIAG daemon health  :', JSON.stringify((await call('GET', '/api/health')).json));
	try { execFileSync('import', ['-window', 'root', path.join(BETA, 'freeze.png')]); console.log('DIAG shot           :', path.join(BETA, 'freeze.png')); } catch { }
	// Which window is Playwright even talking to? The screenshot showed more than one, and a
	// handle to a window the app has since closed answers nothing — that is a harness fault,
	// not a product freeze, and the two must not be confused.
	const wins = await Promise.race([
		// Playwright hands the main process the electron module as the first argument;
		// `require` is not defined in that context, and a diagnostic that crashes instead of
		// answering is worse than no diagnostic.
		app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => ({
			title: w.getTitle(), shown: w.isVisible(), destroyed: w.isDestroyed(), id: w.id,
		}))),
		new Promise(r => setTimeout(() => r('main process did not answer in 8s'), 8000)),
	]);
	console.log('DIAG windows        :', JSON.stringify(wins));
	console.log('DIAG win state      :', JSON.stringify({ closed: win.isClosed(), url: String(win.url()).slice(0, 60) }));
	// A renderer that will not answer is only diagnosable from inside it. Ask the same CDP
	// the debugger would: pause it and print where it is stuck.
	try {
		const cdp = await win.context().newCDPSession(win);
		await cdp.send('Debugger.enable');
		await cdp.send('Debugger.pause');
		await sleep(1500);
		const frames = await cdp.send('Debugger.getCallFrames').catch(() => ({ callFrames: [] }));
		console.log('DIAG stuck at       :', JSON.stringify((frames.callFrames ?? []).slice(0, 6)
			.map(f => `${f.functionName || '(anon)'} @ ${String(f.url).split('/').pop()}:${f.lineNumber}`)));
		await cdp.send('Debugger.resume').catch(() => { });
		await cdp.detach().catch(() => { });
	} catch (err) {
		console.log('DIAG cdp            :', String(err && err.message).slice(0, 120));
	}
	const rows = await win.locator('.pidux-row-session').allTextContents();
	const empties = await win.locator('.pidux-empty').allTextContents();
	const tabs = await win.locator('.pidux-ws-tab').allTextContents();
	const status = (await win.locator('.statusbar').innerText().catch(() => '(none)')).replace(/\s+/g, ' ');
	const listed = await call('GET', '/api/sessions');
	const one = await call('GET', `/api/sessions/${sessionId}`);
	console.log('DIAG rows           :', JSON.stringify(rows.slice(0, 6)));
	console.log('DIAG empty          :', JSON.stringify(empties));
	console.log('DIAG tabs           :', JSON.stringify(tabs));
	console.log('DIAG status         :', status.slice(0, 170));
	console.log('DIAG daemon list    :', JSON.stringify((listed.json.sessions ?? listed.json).slice?.(0, 4)?.map(x => `${x.name}:${x.status}`)));
	console.log('DIAG this session   :', JSON.stringify(one.json).slice(0, 400));
	console.log('DIAG console        :', JSON.stringify(noise.slice(-8)));
	for (const f of ['daemon.log', 'daemon2.log']) {
		console.log(`DIAG ${f}`, JSON.stringify(fs.readFileSync(path.join(run, f), 'utf8').split('\n').slice(-8)));
	}
	throw err;
}
console.log('rail says           :', (await row.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160));

// Wait for the agent to say something it was not told to say: the transcript is the
// daemon's record of the child's own turns, so a reply here came from the model.
let messages = [];
console.log('stage               : waiting for the agent to speak');
for (let i = 0; i < 150; i++) {
	const got = await call('GET', `/api/sessions/${sessionId}/messages`);
	messages = got.json?.messages ?? got.json ?? [];
	if (Array.isArray(messages) && messages.some(m => (m.role ?? m.type) === 'assistant' || m.role === 'agent')) { break; }
	await sleep(1000);
}
const agentSays = messages.filter(m => (m.role ?? m.type ?? '').toString().match(/assistant|agent/)).map(m => m.text ?? m.content ?? '');
console.log('turns recorded      :', messages.length, '| agent said:', JSON.stringify(String(agentSays.at(-1) ?? '(nothing yet)').replace(/\s+/g, ' ').slice(0, 220)));

// Wait for the review gate to hand back a real proposal: the child wrote a file and the
// daemon kept it for a human.
let pending = [];
console.log('stage               : waiting for the agent to leave a mark');
if (process.env.PIDUX_INVOLVED) {
	// Involved mode: the edit is supposed to be caught on its way to the repository and
	// held for a person. (It needs the child to hand its writes to the review gate, which
	// the real pi does not do yet — running with PIDUX_INVOLVED=1 is the check on that, and
	// it fails loudly rather than quietly showing an empty queue.)
	const askForMark = async (minutes) => {
		for (let i = 0; i < minutes * 60; i++) {
			const got = await call('GET', `/api/sessions/${sessionId}/changes`);
			const list = got.json?.changes ?? got.json ?? [];
			pending = (Array.isArray(list) ? list : []).filter(c => c.status === 'pending');
			if (pending.length) { return true; }
			await sleep(1000);
		}
		return false;
	};
	if (!(await askForMark(2.5))) {
		// A real model sometimes answers a request like this with prose — "here is the line I
		// would add" — and stops. That is not the product failing, and failing the run on it
		// would teach the next person to ignore this harness. Say the quiet part: ask for the
		// edit, explicitly, once.
		console.log('stage               : the agent answered with prose — asking once, plainly');
		await call('POST', `/api/sessions/${sessionId}/prompt`, { text: 'Make that edit now, with your edit tool, instead of describing it.' });
		await askForMark(2.5);
	}
	if (!pending.length) {
		const st = await call('GET', `/api/sessions/${sessionId}`);
		throw new Error(`the agent never left anything to review — session says ${JSON.stringify(st.json).slice(0, 300)}, `
			+ `console ${JSON.stringify(noise.slice(-6))}`);
	}
	console.log('pending change      :', JSON.stringify(pending.map(c => `${c.path} (${c.op})`)));

	// A terminal is the one place a thin client can lie: the folder is on another machine, and a
	// local shell there edits the wrong files while looking like the right one. The requirements doc
	// calls that "worse than absent", so the proof says what a person actually gets instead of
	// assuming it is either fine or broken.
	await runPalette('>Terminal: Create New Terminal');
	let termText = '';
	let terminals = 0;
	for (let i = 0; i < 20; i++) {
		terminals = await win.locator('.terminal-tabs-entry, .single-terminal-tab .monaco-highlighted-label').count().catch(() => 0);
		termText = (await win.locator('.xterm-rows').first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
		if (terminals > 0 || termText) { break; }
		await sleep(1000);
	}
	console.log('terminal on remote  :', terminals === 0 && !termText
		? 'none opened — the workbench refused a shell on a folder it cannot reach, which is the honest answer'
		: `opened (${String(terminals)} tab(s)), buffer begins ${JSON.stringify(termText.slice(0, 120))}`);
	if (terminals > 0 && !/daemon|remote|not.*reach|ssh/i.test(termText)) {
		results.push(['FAIL', `a terminal opened on the pidux:// folder is a plain local shell (buffer: ${JSON.stringify(termText.slice(0, 80))}) — it looks like the remote box and is the person's own machine`]);
	}

	// How long the rail takes to show a change the daemon already holds, with nothing clicked and no
	// refresh asked for. This is the difference between the push frame working and the 30s hydrate
	// ladder covering for it — and a test that merely waits "a few minutes" cannot tell those apart,
	// which is how a live-update bug kept wearing a passing test.
	const changedPath = String(pending[0]?.path ?? '');
	const railFrom = Date.now();
	let railSeconds = -1;
	for (let i = 0; i < 45; i++) {
		await revealPidux();
		const row = win.locator('.pidux-row-change', { hasText: changedPath }).first();
		if (await row.isVisible().catch(() => false)) { railSeconds = (Date.now() - railFrom) / 1000; break; }
		await sleep(1000);
	}
	if (railSeconds < 0) {
		throw new Error(`the daemon holds a change to ${changedPath} and the changes rail never showed it, however long the ladder asked`);
	}
	const secs = Math.round(railSeconds);
	console.log('live frame          :', secs <= 10
		? `the rail showed ${changedPath} ${String(secs)}s after the daemon had it, with nothing clicked`
		: `the rail needed ${String(secs)}s for ${changedPath} — that is the periodic hydrate, not the push frame`);
	if (railSeconds > 15) {
		results.push(['FAIL', `the changes rail filled only from the periodic hydrate (${String(secs)}s), so the live proposed_change frame never reaches the pane`]);
	}
} else {
	// Auto mode is the person telling the agent to get on with it, so the mark is on the
	// file itself and the review queue is honestly empty. Waiting for a proposal here would
	// be testing a promise this mode never made.
	let wrote = '';
	for (let i = 0; i < 150; i++) {
		wrote = fs.readFileSync(path.join(agentRoot, 'README.md'), 'utf8');
		if (/tested with a real agent/.test(wrote)) { break; }
		await sleep(1000);
	}
	console.log('file on disk        :', JSON.stringify(wrote.replace(/\s+/g, ' ').slice(0, 120)));
	if (!/tested with a real agent/.test(wrote)) {
		const st = await call('GET', `/api/sessions/${sessionId}`);
		throw new Error(`the agent never edited the file — README says ${JSON.stringify(wrote)}, session says ${JSON.stringify(st.json).slice(0, 240)}`);
	}
}
// Proof this was not the scripted agent. fakepi's signature is one canned sentence and no
// session file on disk; a real turn has a real model name and a real transcript path.
const SCRIPTED_REPLY = 'the readme line is added and tested';
const row0 = await call('GET', `/api/sessions/${sessionId}`);
const rec = row0.json ?? {};
if (rec.model === 'fake/model' || !rec.model) {
	throw new Error(`this does not look like a real agent: the row says model=${JSON.stringify(rec.model)} provider=${JSON.stringify(rec.provider)}`);
}
if (agentSays.some(t => String(t).includes(SCRIPTED_REPLY))) {
	throw new Error(`the agent answered with the scripted line — fakepi is in the harness, not the real pi`);
}
if (!rec.session_file || !fs.existsSync(rec.session_file)) {
	throw new Error(`no transcript on disk (${rec.session_file}) — a real pi child writes one`);
}
console.log('real agent says     :', `${rec.provider}/${rec.model}`, 'transcript:', rec.session_file.replace(/^.*\/(sessions\/)/, '$1'));

// A second person in the session, so "Who Is Here" is a fact rather than a caption.
// Node 22+ ships a WebSocket client; the fork's node_modules also has ws for the extension
// tests. Either is fine, so the platform goes first and the proof needs no dependencies.
const WS = globalThis.WebSocket ?? (await import('ws')).default;
const peer = new WS(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(TOKEN)}`);
await new Promise((resolve, reject) => {
	peer.addEventListener('open', () => resolve(), { once: true });
	peer.addEventListener('error', e => reject(new Error(`peer socket: ${e}`)), { once: true });
});
const publish = () => peer.send(JSON.stringify({
	type: 'presence', session_id: sessionId,
	actor: { id: 'peer-1', name: 'Remote Amy', kind: 'human', color: '#ff0000' },
	file: 'README.md', cursor: { line: 1, character: 3 },
}));
publish();
const keepAlive = setInterval(publish, 2000);
await win.locator('.pidux-row-presence', { hasText: 'Remote Amy' }).first().waitFor({ state: 'visible', timeout: 90_000 });

const grab = async (name) => {
	const file = path.join(BETA, `real-${name}.png`);
	await win.bringToFront();
	execFileSync('import', ['-window', 'root', file]);
	console.log('shot                :', file);
};

// The update notice is a bottom-right toast and the rail is on the right, so on a fresh profile it
// sits over the very rows the proof clicks: Playwright waits out its timeout on an element that is
// visible, enabled and unreachable. A person gets the close button for free; a harness that never
// reaches for a mouse has to press it.
const clearToasts = async () => {
	for (let i = 0; i < 4; i++) {
		// The notice the proof provokes (the run stamps the app with the placeholder commit so the
		// update notice must fire) carries its own answer, and it is the one worth pressing: it is
		// the affordance a person is offered, and using it proves the dismissal works instead of
		// merely getting it out of the way.
		const dismiss = win.getByRole('button', { name: /tell me about this build again/i }).first();
		if (await dismiss.isVisible().catch(() => false)) {
			await dismiss.click({ timeout: 2000 }).catch(() => {});
			await win.waitForTimeout(400);
			continue;
		}
		const close = win.locator('.notifications-toasts .codicon-close').first();
		if (!(await close.isVisible().catch(() => false))) { return; }
		// vscode's toast toolbar is hover-rendered (`custom-hover`), so the icon can report itself
		// visible while a click on it is intercepted by the message body.
		await close.hover({ timeout: 1500 }).catch(() => {});
		await close.click({ timeout: 2000, force: true }).catch(() => {});
		await win.waitForTimeout(400);
	}
};
await clearToasts();
await row.click();
if (!process.env.PIDUX_INVOLVED) {
	// Nothing to open: auto mode applied the edit itself, so the honest picture is the rail
	// with the session and the transcript, and no change row.
	await grab('rail');
}
// Everything below is involved mode's promise: nothing reaches the repository until a
// person says yes, and the diff itself carries the buttons that say it.
if (process.env.PIDUX_INVOLVED) {
	await expandPiduxView('changes');
	try {
		await visible('.pidux-row-change', 60_000);
	} catch (err) {
		// Ask which of the two ways a change reaches the pane is broken. A reload hydrates from
		// nothing, so a row that appears afterwards indicts the live `proposed_change` frame,
		// and one that still does not appear indicts hydrate itself. Without this the run says
		// "the rail never painted it" and leaves a human to guess which half of the product
		// to read.
		const first = String(err.message ?? err).split('\n')[0];
		await win.reload?.().catch(() => { });
		await win.waitForFunction(() => !!document.querySelector('.pidux-row-session'), null, { timeout: 150_000 }).catch(() => { });
		await revealPidux();
		await expandPiduxView('changes');
		const painted = await win.locator('.pidux-row-change').count();
		if (painted === 0) {
			throw new Error(`${first} — and a window reload did not paint it either, so neither the frame nor hydrate brings a change the daemon is holding`);
		}
		// Named rather than waved through. The rail fills from the daemon's records when the
		// window asks, and not from the `proposed_change` frame the daemon broadcasts at the
		// moment the change is made — so a person watching an agent finish sees an empty queue
		// until something forces a hydrate. Recorded as a failure (it is one) and the run
		// continues, because the proof past this point is a different promise.
		results.push(['FAIL', 'live proposed_change frame never reached the pane; a reload painted it']);
		console.log('known defect        : the review queue fills on hydrate, not on the live frame — continuing');
	}
	// The agent's own proposal, found by its path rather than by "the first row": which row is
	// first is the rail's decision, and clicking the top one can decide somebody else's change.
	const changeRow = win.locator('.pidux-row-change', { hasText: pending[0].path.split('/').pop() }).first();
	await changeRow.waitFor({ state: 'visible', timeout: 30_000 });
	await changeRow.locator('.pidux-view-diff').first().click();
	await visible('.part.editor .view-lines', 60_000);
	for (const title of ['Accept hunk', 'Reject change']) {
		await visible(`.part.editor .gutterItem [aria-label="${title}"]`, 30_000);
	}
	await grab('review');

	// Accepting is the human's decision, and the file is only supposed to change after it. An
	// involved session works in an ephemeral worktree, so nothing has touched the repo yet.
	const before = fs.readFileSync(path.join(agentRoot, 'README.md'), 'utf8');
	if (/tested with a real agent/.test(before)) {
		throw new Error(`the agent wrote straight into the repo — the review gate let an involved session through: ${JSON.stringify(before)}`);
	}
	// The group is the container that holds both the title (where the tab lives) and the editor
	// (where the gutter lives); .editor-instance holds only the editor, so filtering it by the
	// tab matches nothing.
	const pane = win.locator('.editor-group-container', { has: win.locator('.tab.active', { hasText: pending[0].path.split('/').pop() }) }).first();
	await pane.locator('.gutterItem [aria-label="Accept hunk"]').first().click();
	let wrote = before;
	for (let i = 0; i < 40; i++) {
		wrote = fs.readFileSync(path.join(agentRoot, 'README.md'), 'utf8');
		if (/tested with a real agent/.test(wrote)) { break; }
		await sleep(1000);
	}
	console.log('after Accept        :', JSON.stringify(wrote.replace(/\s+/g, ' ').slice(0, 120)));
	if (!/tested with a real agent/.test(wrote)) {
		throw new Error(`Accept did not reach the repository — README still says ${JSON.stringify(wrote)}`);
	}
}

	await runPalette('>pidux: Show agent transcript');
await win.locator('.pidux-row-transcript-agent, .pidux-row-transcript-user, .pidux-row-transcript-tool, .pidux-row-transcript-cause')
	.first().waitFor({ state: 'visible', timeout: 90_000 });
console.log('transcript rows     :', await win.locator('.pidux-row-transcript-agent, .pidux-row-transcript-user, .pidux-row-transcript-tool').count());
await grab('transcript');

// ---------------------------------------------------------------------------
// The Chat pane. Everything else here reads the daemon or the DOM of a pane we
// own; this drives vscode's own chat widget — the surface a person reaches for
// first, and the one no test in this repo had ever sent a message through. Three
// claims, in order:
//
//   1. typing in Chat reaches the daemon and a real model answers in the pane;
//   2. the conversation is still on screen after a window reload (durable record);
//   3. the agent still knows what it was told — a follow-up that only makes sense
//      against the first turn, answered correctly, means the window came back to
//      the *same* session. That is the whole meaning of "resumable".
//
// Tokens are counted, not matched once: the user's own turn contains the words it
// asked for, so "is the word on screen" would be answered by the question itself.
// ---------------------------------------------------------------------------
if (process.env.PIDUX_CHAT !== '0') {
	const WORD = `pidux${Math.random().toString(36).slice(2, 8)}`;
	const ACK = `ready${Math.random().toString(36).slice(2, 6)}`;
	// `aux` comes from launchApp: the crash below replaces the window, and a locator left bound to
	// the dead page would keep reporting the state of a window that no longer exists.

	const openChat = async () => {
		if (await aux.locator('.chat-input-container').first().isVisible().catch(() => false)) { return; }
		await win.keyboard.press('Control+Alt+i');
		await aux.locator('.chat-input-container').first().waitFor({ state: 'visible', timeout: 20_000 });
	};

	// Whatever is modal in this window sits on top of the Chat pane, and a person cannot type
	// into a chat that is behind it — so the thing gets named in the log before it gets closed.
	const clearModal = async (label) => {
		const dlg = win.locator('.monaco-dialog-modal-block');
		if (!(await dlg.first().isVisible().catch(() => false))) { return; }
		const txt = (await dlg.first().innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 220);
		console.log(`modal (${label})     :`, JSON.stringify(txt));
		// Not `.first()`: that is Cancel on this dialog, and a dismissed Cancel would have let
		// the "survived the reload" claim below pass without any reload having happened.
		// By what the button says. A `.primary` class turned out not to be on it, and the
		// fallback was Escape — which on a confirm dialog is Cancel, and a Cancel here silently
		// untested the whole reload section until the nonce below refused to lie about it.
		const affirmative = dlg.getByRole('button', { name: /^(yes|ok|reload|continue|confirm)$/i }).first();
		if (await affirmative.isVisible().catch(() => false)) {
			console.log('   clicked           :', JSON.stringify((await affirmative.innerText().catch(() => '?')).trim()));
			await affirmative.click().catch(() => { });
		} else {
			const buttons = dlg.locator('.dialog-buttons .monaco-button');
			const n = await buttons.count().catch(() => 0);
			if (n > 0) {
				const last = buttons.nth(n - 1);
				console.log('   clicked           :', JSON.stringify((await last.innerText().catch(() => '?')).trim()), '(last button)');
				await last.click().catch(() => { });
			} else {
				await win.keyboard.press('Escape');
			}
		}
		await sleep(900);
	};

	const typeIntoChat = async (text) => {
		// The notifications stack sits bottom-right, which is where Chat's input and its send
		// button are: an undismissed toast makes every one of these clicks time out on an element
		// that is visible, enabled and unreachable.
		await clearToasts();
		await clearModal('before typing');
		// A hidden pane's DOM answers questions about nothing: innerText comes back empty, so every
		// "did the text leave the box" check passes and the message was never even typed. Whatever
		// took the auxiliary bar (the transcript panel does) has to be put back before typing, and if
		// it cannot be, that is a failure rather than a pass.
		if (!(await aux.locator('.chat-input-container').first().isVisible().catch(() => false))) {
			await win.keyboard.press('Control+Alt+I').catch(() => {});
			await sleep(700);
		}
		if (!(await aux.locator('.chat-input-container').first().isVisible().catch(() => false))) {
			throw new Error('the Chat pane is not on screen — something else has the auxiliary bar, and typing into hidden DOM proves nothing');
		}
		await aux.locator('.chat-input-container').first().click();
		// Chat's input is a Monaco editor: keystrokes land wherever the caret actually is,
		// and a click on the container does not guarantee the editor has it.
		for (let i = 0; i < 10; i++) {
			const focused = await win.evaluate(() => {
				const el = document.activeElement;
				const box = document.querySelector('.part.auxiliarybar .chat-input-container');
				return !!el && !!box && (box === el || box.contains(el));
			});
			if (focused) { break; }
			await aux.locator('.chat-input-container .monaco-editor').first().click({ force: true }).catch(() => { });
			await sleep(300);
		}
		// Compared with whitespace removed: the input is a Monaco editor and it wraps, so a substring
		// of the message can be split across two rendered lines.
		const inBox = async () => {
			const flat = (await aux.locator('.chat-input-container').innerText().catch(() => '')).replace(/\s+/g, '');
			return flat.includes(text.replace(/\s+/g, ''));
		};
		// insertText, not type: a real `/` keystroke makes Monaco auto-open the completion list, and
		// Escape — the only way to close it — is also the chat input's "clear", which took the whole
		// message with it and left the editor unfocused, so the retype went nowhere. Inserting the text
		// dispatches an input event without the keystroke that triggers completions, so there is
		// nothing to dismiss and nothing to clear.
		await win.keyboard.insertText(text);
		// A typed `/` opens the completion list, and Enter while it is open accepts a completion
		// instead of sending. Escape closes the list — but the chat input also treats Escape as
		// "clear", so the text has to be checked afterwards and put back, or the send is an empty
		// message that vscode drops, and an empty box looks exactly like a command that was ignored.
		// Monaco applies an inserted text event to the DOM on the next frame, so an immediate read can
		// say "not there" and the retry below puts the message in twice — which is exactly what the
		// pane showed once, as a question that read its own first half twice. Ask a few times before
		// concluding anything, and re-insert at most once.
		for (let i = 0; i < 8 && !(await inBox()); i++) {
			await sleep(250);
		}
		if (!(await inBox())) {
			console.log('typing            : the insert did not land, clicking back in and inserting once more');
			await aux.locator('.chat-input-container .monaco-editor').first().click({ force: true }).catch(() => {});
			await win.keyboard.insertText(text);
			for (let i = 0; i < 8 && !(await inBox()); i++) {
				await sleep(250);
			}
		}
		const before = (await aux.innerText().catch(() => '')).length;
		await win.keyboard.press('Enter');
		// And check it actually left the box. A message that never got sent looks exactly like a
		// command that was ignored, and the second of those is a product bug while this one is the
		// proof's own problem.
		let left = false;
		for (let i = 0; i < 12; i++) {
			const still = await aux.locator('.chat-input-container').innerText().catch(() => '');
			left = !still.includes(text.slice(-24));
			if (left) { break; }
			await sleep(400);
		}
		if (!left) {
			console.log('typed text stayed in the input', JSON.stringify(text), '— suggest widget was visible:', await win.locator('.suggest-widget').first().isVisible().catch(() => false));
		}
		// Sending means the pane grew. A box that empties because the text was cleared (rather than
		// because a message went out) satisfies every "did it leave" check and proves nothing.
		let grew = false;
		for (let i = 0; i < 12; i++) {
			await scrollPane();
			grew = (await aux.innerText().catch(() => '')).length > before + Math.min(8, text.length / 3);
			if (grew) { break; }
			await sleep(400);
		}
		if (!grew) {
			// Enter is also "accept completion" inside the editor, so the toolbar's own send button is
			// the second attempt — located by what it says, not by a class this file invented.
			await aux.getByRole('button', { name: /^send/i }).first().click({ timeout: 5000 }).catch(() => {});
			for (let i = 0; i < 10; i++) {
				grew = (await aux.innerText().catch(() => '')).length > before + Math.min(8, text.length / 3);
				if (grew) { break; }
				await sleep(400);
			}
		}
		if (!grew) {
			throw new Error(`nothing was sent: the pane did not grow by the message ${JSON.stringify(text.slice(0, 40))}, and the box is empty — vscode dropped it`);
		}
	};

	// Counting elements that contain the word counts the person's own message, which the pane
	// renders too — so "the first reply already said it" was true before the agent had spoken, and
	// any recall answer would have been credited to the conversation that was thrown away. What is
	// evidence is the word appearing in what came *after* the question.
	// The chat list virtualises: a message that is not on screen is not in the DOM, so counting it
	// says "the agent never answered" when the truth is "the pane is scrolled". The scrollable
	// element is found structurally — the tallest div that actually overflows — because this file
	// only ever matches classes that exist in our own source, and the chat list's are not ours.
	const scrollPane = async () => {
		await win.evaluate(() => {
			const host = document.querySelector('.part.auxiliarybar');
			if (!host) { return; }
			for (const d of [host, ...host.querySelectorAll('div')]) {
				if (d.scrollHeight > d.clientHeight + 40 && d.clientHeight > 200) {
					d.scrollTop = d.scrollHeight;
					return;
				}
			}
		});
		await sleep(350);
	};
	const countText = async (re) => {
		await scrollPane();
		return aux.getByText(re).count();
	};
	// `/history` renders the record as `**you** …` / `**agent** …` lines — nothing else in the pane
	// produces a paragraph that begins with those two words. Counting the message's own token instead
	// was wrong twice over: the chat list virtualises, so scrolling the new rows into view scrolls the
	// originals out, and a count that goes down reads as "nothing was rendered".
	const historyRowsOnScreen = async () => {
		await scrollPane();
		return aux.getByText(/^\s*(you|agent)\s/).count();
	};
	// What the agent itself said, read from the daemon's record rather than the screen. The pane
	// renders the person's question as well as the answer, so a count over the pane reports the
	// word as present before the agent has spoken — which made an echo indistinguishable from
	// recall, the exact thing this proof has to keep apart.
	const assistantRows = async (id) => {
		// `call` answers {status, json}; reading it as though it were the array itself yields no
		// rows and no error — which is how a proof reports "the agent never answered" about a turn
		// whose reply the daemon is holding right there. And a read that failed is not an empty
		// transcript either: that distinction has now cost the same bug twice.
		const got = await call('GET', `/api/sessions/${id}/messages`);
		if (got.status < 200 || got.status >= 300) {
			throw new Error(`the daemon refused the transcript of ${String(id)} (status ${String(got.status)}) — an unreadable record is not an empty one`);
		}
		const body = got.json;
		const rows = Array.isArray(body) ? body : (Array.isArray(body?.messages) ? body.messages : undefined);
		if (!rows) {
			throw new Error(`the daemon's transcript reply for ${String(id)} is a shape the proof cannot read — neither a bare array nor {messages: []}`);
		}
		return rows.filter(m => (m.role ?? m.entry?.message?.role) === 'assistant');
	};
	const agentSaid = async (word) => (await assistantRows(sessionId))
		.map(m => m.text ?? m.entry?.message?.content ?? '')
		.filter(t => typeof t === 'string' && t.includes(word)).length;
	const countInReplies = async (asked, word) => {
		const all = (await aux.innerText().catch(() => '')).replace(/\s+/g, ' ');
		const at = all.lastIndexOf(String(asked).replace(/\s+/g, ' '));
		const replies = at < 0 ? all : all.slice(at + String(asked).replace(/\s+/g, ' ').length);
		return (replies.match(new RegExp(word, 'g')) || []).length;
	};

	// The participant talks to the session the panel is aimed at, so aim it the way a
	// person would: click the row.
	const row = win.locator('.pidux-row-session', { hasText: AGENT_RUN }).first();
	if (await row.isVisible().catch(() => false)) { await clearToasts(); await row.click(); await sleep(1200); }

	// Which session a turn reached, and in which role, is answered by the daemon rather
	// than by the screen. A pane that renders the question you just typed looks exactly
	// like a pane the agent replied to — an earlier version of this check counted the
	// occurrences of a token that the request itself contained, and called that a reply.
	const findRow = async (token, role) => {
		const list = await call('GET', '/api/sessions?limit=200');
		const sessions = Array.isArray(list.json?.sessions) ? list.json.sessions : (Array.isArray(list.json) ? list.json : []);
		for (const s of sessions) {
			const m = await call('GET', `/api/sessions/${encodeURIComponent(String(s.id))}/messages?limit=300`);
			const rows = Array.isArray(m.json?.messages) ? m.json.messages : (Array.isArray(m.json) ? m.json : []);
			for (const r of rows) {
				const blob = JSON.stringify(r);
				if (!blob.includes(token)) { continue; }
				const isAssistant = /"(role|type|who|sender)"\s*:\s*"(assistant|agent|model)"/.test(blob);
				const isUser = /"(role|type|who|sender)"\s*:\s*"(user|human|you)"/.test(blob);
				if (role === 'assistant' && !isAssistant) { continue; }
				if (role === 'user' && !isUser) { continue; }
				return s;
			}
		}
		return null;
	};

	const aimed = (await win.locator('.pidux-row-session[data-selected="true"]').first().innerText()
		.catch(() => '(none)')).replace(/\s+/g, ' ').slice(0, 60);
	console.log('chat aimed at       :', aimed);
	await openChat();

	// The cold send is the whole feature as far as a person is concerned: open the window,
	// type a sentence, get an answer. An earlier version of this proof poked the participant
	// picker before the first send and then declared chat working — but a pane that only
	// replies after you have fiddled with its pickers is not one a beta tester can start a
	// conversation in. So the first message goes out with nothing touched, and the daemon
	// (not the screen, which will happily show your own message back to you) is the arbiter.
	const paneDiag = async () => JSON.stringify({
		toolbars: (await aux.locator('.chat-input-toolbars').first().innerText().catch(() => '(none)'))
			.replace(/\s+/g, ' ').slice(0, 120),
		pane: (await aux.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 260),
		// The answer is at the *bottom* of the pane, and slicing the top gave a diagnosis that
		// always ended mid-word in the user's own message — which is exactly where it could not
		// tell "the agent said nothing" from "the agent named the reason".
		answer: (await aux.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(-620),
		// A toast is how the extension says "something of mine failed", and it floats over a
		// different part of the window than the pane being inspected — so without this the one
		// line that names the cause is exactly the line the diagnostic does not read.
		toast: (await win.locator('.notification-toast').first().innerText().catch(() => '(none)'))
			.replace(/\s+/g, ' ').slice(0, 200),
	});

	// The toolbar names the model the pane resolved, and "Ask" with nothing after it is how a
	// Chat pane that will silently swallow every message looks: no model, so the request is
	// drawn and never dispatched. Logged on every run, because the difference between a run
	// that worked and one that did not was sitting right there.
	console.log('chat toolbars     :', JSON.stringify((await aux.locator('.chat-input-toolbars').first()
		.innerText().catch(() => '(none)')).replace(/\s+/g, ' ').slice(0, 120)));
	console.log('stage               : chat — cold first turn, nothing touched');
	await typeIntoChat(`Remember this word exactly: ${WORD}. Now reply with exactly: ${ACK}`);

	if (await aux.getByText('Pick a session').first().isVisible().catch(() => false)) {
		throw new Error('the Chat pane refused to talk to anyone — it only gets a session from a clicked row in the rail, so a fresh window has a Chat pane with nothing to say to');
	}

	let promptSession = null;
	let replySession = null;
	for (let i = 0; i < 150; i++) {
		promptSession = promptSession ?? await findRow(WORD, 'user');
		replySession = replySession ?? await findRow(ACK, 'assistant');
		if (promptSession && replySession) { break; }
		if (i === 44 && !promptSession && process.env.PIDUX_CHAT_SKIP_COLD !== '1') {
			// 45s with nothing on the daemon means the request never left the window. Say what
			// the pane is showing before failing, because every cause of that looks the same
			// from outside: no model chosen, no participant bound, request silently dropped.
			throw new Error(`a message typed into a freshly opened Chat pane reached neither the daemon nor an answer — ${await paneDiag()}`);
		}
		await sleep(1000);
	}
	if (!promptSession) {
		throw new Error(`the Chat pane showed the message but the daemon never recorded it as a turn — ${await paneDiag()}`);
	}
	if (!replySession) {
		throw new Error(`the agent never answered — the prompt reached ${JSON.stringify(promptSession.name ?? promptSession.id)} but no assistant row mentions ${ACK}, and the pane says ${await paneDiag()}`);
	}
	if (String(promptSession.id) !== String(sessionId) || String(replySession.id) !== String(sessionId)) {
		throw new Error(`the Chat pane talked to the wrong session: the turn went to ${JSON.stringify(promptSession.name ?? promptSession.id)} `
			+ `while the panel was aimed at ${JSON.stringify(aimed)} / the run under test is ${JSON.stringify(sessionId)}`);
	}
	let onScreen = 0;
	for (let i = 0; i < 30; i++) {
		onScreen = await countText(new RegExp(ACK));
		if (onScreen >= 2) { break; }
		await sleep(1000);
	}
	if (onScreen < 2) {
		throw new Error(`the daemon has both turns but the Chat pane shows the exchange ${String(onScreen)} time(s) — a conversation with only one half visible is not a chat`);
	}
	// A model that repeats the instruction back is not a defect and refusing the run for it would
	// just make the proof fragile to phrasing. What has to be impossible is the word appearing in
	// an assistant message *after* the follow-up question, since the question does not name it — so
	// the count is taken here and required to move, and an echo in the first turn costs nothing.
	const echoesBefore = await agentSaid(WORD);
	if (echoesBefore > 0) {
		console.log('note              : the first reply repeated the word back; the recall check counts new answers, not existing ones');
	}
	console.log('chat answered       : cold send — prompt and reply recorded on the daemon, both in the pane');
	await grab('chat');

	// The command has to reach the participant, and this is where that can be proved with no crash in
	// the way: the pane is warm, the conversation is bound, and the daemon holds a record. The tell is
	// the ACK appearing again — the history branch re-renders the exchange, so the token the agent was
	// told to reply with shows up a second time. A request that never reached the handler adds nothing
	// at all, and a refusal is still proof the command arrived. Proving it here, rather than only after
	// the kill, is what keeps "the command never arrives" and "it arrives after a crash to a pane with
	// no history" from being reported as one bug.
	const rowsBefore = await historyRowsOnScreen();
	await typeIntoChat('@pidux /history');
	let reached = false;
	let refusal = false;
	for (let i = 0; i < 40; i++) {
		const said = await aux.innerText().catch(() => '');
		refusal = /Pick a session in the pidux panel|Nothing recorded for this session/.test(said);
		reached = (await historyRowsOnScreen()) > rowsBefore || refusal;
		if (reached) { break; }
		await sleep(1000);
	}
	if (!reached) {
		const tail = (await aux.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(-260);
		throw new Error(`@pidux /history produced neither the record nor even a refusal on a warm pane, so the participant was never invoked with the command (gap 16). pane ends: ${JSON.stringify(tail)}`);
	}
	console.log('history in chat     :', refusal
		? '/history reached the participant, and it answered with its own refusal rather than the record'
		: '/history reached the participant and re-rendered the exchange from the daemon record');

	console.log('stage               : chat — reloading the window');
	// A nonce on the window is the only way to know the reload really happened: a Cancel
	// quietly swallowed by the shutdown veto leaves every later assertion looking at the same
	// untouched page and reporting durability it never tested.
	const nonce = `n${Math.random().toString(36).slice(2, 10)}`;
	await win.evaluate((n) => { window.__piduxProofNonce = n; }, nonce);
	await runPalette('>Reload Window');
	// The shutdown veto is what was silently eating this reload a moment ago: with a chat
	// request in flight the window does not reload until the dialog is answered, and the
	// assertions that followed were looking at the untouched page and calling it durability.
	await sleep(2000);
	await clearModal('shutdown veto');
	await win.locator('.pidux-list:not(:empty), .pidux-empty').first().waitFor({ state: 'visible', timeout: 180_000 });
	await sleep(6000);
	const stillNonce = await win.evaluate(() => window.__piduxProofNonce);
	if (stillNonce === nonce) {
		throw new Error('the window never reloaded — the shutdown veto was never answered, so nothing below this line has tested durability at all');
	}
	await clearModal('after reload');
	await openChat();
	// What vscode actually does, asserted rather than hoped: it keeps no transcript of a
	// participant's conversation across a reload, so the pane comes back blank while the daemon
	// still holds every turn. Recorded either way, because a future vscode that does restore it
	// should be noticed here and not in a support conversation — and because the claim this
	// section is allowed to make is that the *record* survives, not the pixels.
	const restored = (await countText(new RegExp(WORD))) > 0;
	console.log('after reload        :', restored
		? 'the Chat pane restored the conversation itself'
		: 'the Chat pane is blank — vscode keeps no participant transcript; the daemon still holds it');


	// The reopened pane has to come back to *this* conversation, not to whatever the rail
	// happens to be pointing at. So point the rail somewhere else on purpose: with nothing
	// binding the two together, the follow-up would be answered by an unrelated agent — or by
	// nobody, if that row is a history session with no process behind it — and this line
	// would fail instead of quietly agreeing.
	const other = win.locator('.pidux-row-session')
		.filter({ hasText: new RegExp(`^(?!.*(${OTHER_RUN}|${AGENT_RUN})).*$`) })
		.first();
	if (!(await other.isVisible().catch(() => false))) {
		// The step has to happen or the next assertion is worthless: with the rail still aimed
		// at the conversation's own session, "it kept its agent" is what a do-nothing proof
		// reports. It passed this way once, agreeing with itself.
		throw new Error('the rail holds no row that is not this conversation or its sibling, so the chat was never pointed away — proving a resumed chat keeps its agent needs the rail pointed somewhere else');
	}
	const label = (await other.innerText().catch(() => '?')).replace(/\s+/g, ' ').slice(0, 40);
	await other.click();
	await sleep(1200);
	const aimedNow = (await win.locator('.pidux-row-session[data-selected="true"]').first().innerText().catch(() => '')).replace(/\s+/g, ' ');
	if (aimedNow.includes(AGENT_RUN)) {
		throw new Error(`the rail was not moved — the selected row is still ${JSON.stringify(aimedNow.slice(0, 60))}, so the follow-up would have reached the right agent either way`);
	}
	console.log('rail moved elsewhere :', JSON.stringify(label), '— the chat must not follow it');

	const beforeFollow = await countText(new RegExp(WORD));
	await typeIntoChat('What word did I ask you to remember? Reply with just the word.');
	// A NEW assistant message containing the word, counted on the daemon rather than the screen —
	// the question never names the token, so only the agent's own answer can put it there.
	let grew = false;
	for (let i = 0; i < 150; i++) {
		grew = (await agentSaid(WORD)) > echoesBefore;
		if (grew) { break; }
		await sleep(1000);
	}
	const recalled = await findRow(WORD, 'assistant');
	if (!grew || !recalled) {
		throw new Error(`after the reload the agent could not say which word it was given — the window reconnected to a session, `
			+ `just not the one that had been listening, so the chat is not resumable`);
	}
	if (String(recalled.id) !== String(sessionId)) {
		throw new Error(`after the reload the Chat pane was talking to ${JSON.stringify(recalled.name ?? recalled.id)} instead of the session `
			+ `that had been given the word (${JSON.stringify(sessionId)}), so a reopened chat is a different conversation`);
	}
	let saidOnScreen = 0;
	for (let i = 0; i < 30; i++) {
		saidOnScreen = await countText(new RegExp(WORD));
		if (saidOnScreen > beforeFollow) { break; }
		await sleep(1000);
	}
	if (saidOnScreen <= beforeFollow) {
		throw new Error(`the reopened chat got an answer from the agent but the Chat pane never showed it (${String(saidOnScreen)} occurrences, `
			+ `same as before asking), so the reopened pane is a dead input box`);
	}
	console.log('resumable           : the agent repeated the word across a window reload (same daemon session)');

	// A reload is not a crash. The process stays alive, vscode's storage service holds workspace
	// state in memory across one, and so the reload above can only ever prove that the window's own
	// note survives — never the case that note is missing, which is what the daemon-derived answer
	// exists for. Kill the window the way a crash does (no flush, no shutdown veto, no
	// onWillShutdown) and come back to the same workspace, and let the answer be the agent's rather
	// than a file's.
	const WORD2 = `quux${TAG}b`;
	const ACK2 = `ready2${TAG}`;
	await typeIntoChat(`Remember a second word exactly: ${WORD2}. Now reply with exactly: ${ACK2}`);
	let acked2 = false;
	for (let i = 0; i < 150; i++) {
		acked2 = (await agentSaid(ACK2)) > 0;
		if (acked2) { break; }
		await sleep(1000);
	}
	if (!acked2) {
		throw new Error('the agent never acknowledged the second word, so the crash step below would ask it about something it was never told');
	}
	console.log('stage               : chat — killing the window the way a crash does');
	const saidWord2Before = await agentSaid(WORD2);
	app.process()?.kill('SIGKILL');
	await sleep(2500);
	await launchApp('crash');
	// The extension has to activate, reconnect and hydrate before any assertion below means
	// anything: a rail with no rows in it is a window with no box attached, not a lost agent.
	// The rows are DOM of the pidux view, and a restored window does not necessarily show it: the
	// viewlet has to be opened before "how many rows" means anything at all, or the wait reports a
	// lost connection for a window that simply has the wrong panel up.
	let rowsAfterCrash = 0;
	for (let i = 0; i < 30; i++) {
		await revealPidux().catch(() => { });
		rowsAfterCrash = await win.locator('.pidux-row-session').count();
		if (rowsAfterCrash > 0) { break; }
		await sleep(1000);
	}
	if (rowsAfterCrash === 0) {
		const seen = JSON.stringify({
			title: await win.title().catch(() => '?'),
			empties: (await win.locator('.pidux-empty').allTextContents().catch(() => [])).map(t => t.slice(0, 60)),
			headers: (await win.locator('.pane-header').allTextContents().catch(() => [])).map(t => t.replace(/\s+/g, ' ').slice(0, 24)),
			rows: await win.locator('.pidux-row').count().catch(() => -1),
		});
		throw new Error(`after the kill the rail never showed a single session — ${seen} — the window came back with no connection to the box, so nothing below this line could have been true`);
	}
	await clearToasts();
	await openChat();
	await typeIntoChat('What was the second word I asked you to remember? Reply with just the word.');
	// Nothing in this message names the token, and the window kept nothing: only the agent that was
	// told can produce it. A window that came back and asked somebody new gets an honest "which
	// word?" — which on screen is indistinguishable from a broken recovery, so the record decides.
	let grew2 = false;
	for (let i = 0; i < 150; i++) {
		grew2 = (await agentSaid(WORD2)) > saidWord2Before;
		if (grew2) { break; }
		await sleep(1000);
	}
	if (!grew2) {
		throw new Error(`after the window was killed, the follow-up drew no answer from ${String(sessionId)} — the reopened window started somebody new rather than asking the box who this folder's agent was, so a crash loses the conversation`);
	}
	console.log('after a crash       : the window kept nothing and the same agent still had the word (the box answered who it was)');

	// `/history` after the resume, not before it. It is the affordance for reading the whole
	// record in the pane, and it is a promise in its own right — but ordering it ahead of the
	// recall question let a weakness in one hide whether the other worked, and the question a
	// person actually asks a reopened window is "are you still the one who was helping me".
	// Two claims, because there are two surfaces. The transcript panel is pidux's own and answers
	// "what has this agent said", via F1, and it is the affordance that must work today; rendering
	// the record back into vscode's Chat pane is the one blocked by gap 16, and is recorded rather
	// than hidden.
	// The transcript panel answers "what has the session the rail is pointing at said", which is a
	// different thing from who the Chat pane is talking to — after a crash the rail has no selection
	// at all, so the honest step is to click the row first and then ask the panel about it. That is
	// also the better claim: it proves the row and the transcript agree, not that two panes happen to
	// show the same default.
	// First, while Chat still has the auxiliary bar.
	const beforeHistory = Date.now() - 2000;
	await typeIntoChat('@pidux /history');
	let recovered = false;
	for (let i = 0; i < 45; i++) {
		recovered = (await historyRowsOnScreen()) > 0;
		if (recovered) { break; }
		await sleep(1000);
	}
	if (!recovered) {
		const tail = (await aux.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(-300);
		// The handler logs the command vscode handed it. If that line says `history`, the bug is in
		// what the handler did with it; if it is missing, vscode never called the participant with a
		// command and the bug is in the send path. Those are different files to fix.
		const heard = exthostSaid(beforeHistory).split('\n').filter(l => /chat request|chat \//.test(l)).slice(-4).join(' | ');
		// Three different bugs look identical from the pane. The handler logs the command it was
		// handed on its first line, so its own words say whether vscode never called it, called it
		// without a command, or called it correctly and rendered nothing.
		const witnessed = (await piduxOutputTail()).split(' | ').filter(l => l.includes('chat request:')).slice(-3).join(' || ');
		console.log('history witness     :', JSON.stringify(witnessed.slice(0, 300)));
		results.push(['FAIL', `after a window reload /history did not render the daemon's record into the Chat pane (gap 16) — the pane ends: ${JSON.stringify(tail)}; the handler said: ${JSON.stringify(heard)}, the output channel said: ${JSON.stringify(witnessed.slice(0, 300))}`]);
		console.log('history in chat     : /history did not render into the Chat pane. handler said:', JSON.stringify(heard.slice(-260)));
	} else {
		console.log('history recovered   : /history rendered the conversation from the daemon into the pane');
	}
	await clearToasts();
	const ownRow = win.locator('.pidux-row-session', { hasText: AGENT_RUN }).first();
	if (!(await ownRow.isVisible().catch(() => false))) {
		throw new Error(`the conversation's own row (${AGENT_RUN}) is not in the rail after the crash, so the transcript panel has nothing to be aimed at`);
	}
	await ownRow.click();
	await sleep(1500);
	await runPalette('>pidux: Show agent transcript');
	let inTranscript = 0;
	for (let i = 0; i < 45; i++) {
		inTranscript = await win.locator('.pidux-row-transcript-agent', { hasText: WORD }).count();
		if (inTranscript > 0) { break; }
		await sleep(1000);
	}
	if (inTranscript === 0) {
		throw new Error('the transcript panel never showed the word the agent was told — the pane that exists to answer "what has this agent said" is not holding the conversation that just happened');
	}
	console.log('transcript holds it : the transcript panel shows the answer the agent gave before the window died');

	// `/new` is the only way out of a remembered agent — the slot is workspace-wide, so a second
	// Chat tab in the same window inherits the first one's agent by design — and an escape hatch
	// nobody walks is a rumour. Prove it: after it, the next message is answered by a *different*
	// session.
	// The palette, not the slash command: the participant is never handed `request.command` in the
	// packaged app (requirements gap 16), so `/new` typed into Chat is a rumour. F1 is the route a
	// person can actually find, and it is the one that has to work. The palette is opened by key and
	// filled — and the locator is built here rather than reusing `qbox`, which belongs to the window
	// that existed before the kill.
	await clearToasts();
	await runPalette('>pidux: New Chat Agent');
	await win.waitForTimeout(1200);
	const NEWWORD = `ziblet${TAG}`;
	await typeIntoChat(`Say the word ${NEWWORD} and nothing else.`);
	let fresh = null;
	for (let i = 0; i < 150; i++) {
		fresh = await findRow(NEWWORD, 'assistant');
		if (fresh) { break; }
		await sleep(1000);
	}
	if (!fresh) {
		throw new Error('after /new the next message got no answer at all — the escape hatch leaves the Chat pane with no agent');
	}
	if (String(fresh.id) === String(sessionId)) {
		throw new Error(`/new did not change the agent: the message after it was answered by ${JSON.stringify(sessionId)} again, so a person cannot leave a remembered conversation`);
	}
	// Moving to a different id is not the same as moving to somebody who was not in the room. The
	// old agent knows the word; the new one was not there for it, and must not produce it. A row
	// adopted from a transcript can satisfy the id check while being the same conversation.
	const remembers = (await assistantRows(fresh.id))
		.map(m => m.text ?? m.entry?.message?.content ?? '')
		.filter(t => typeof t === 'string' && t.includes(WORD)).length;
	if (remembers > 0) {
		throw new Error(`/new moved to ${String(fresh.id)}, which already knows the word from the previous conversation — the Chat pane changed the label of the same agent rather than the agent`);
	}
	console.log('new agent           : /new moved the Chat pane to a different session, and it answered');

	await grab('chat-resumed');
}

// The one claim that separates a remote shell from a local one wearing the remote folder's clothes:
// whose child is it. The daemon spawns the PTY, so $PPID inside the shell must be the daemon's own
// pid — a shell started by Electron anywhere near the client cannot produce that number, and a test
// that only checks "a terminal opened" would pass on either.
await clearToasts();
// What the daemon said around the terminal step, quoted into whatever failure follows. Without
// this the only run that could answer "refused, or never asked" deleted the log before printing.
function daemonLogTail() {
	let out = '';
	for (const f of ['daemon.log', 'daemon2.log']) {
		try {
			const tail = fs.readFileSync(path.join(run, f), 'utf8').split('\n').filter(l => /terminal|error|refus|denied|root/i.test(l)).slice(-6);
			if (tail.length) { out += ` [${f}: ${tail.join(' | ')}]`; }
		} catch { /* the daemon never got that far, which is itself an answer */ }
	}
	return out;
}

await check('the terminal on a pidux:// folder is the daemon\'s own shell', async () => {
	await runPalette('>pidux: Open a terminal on the remote folder');
	let termText = '';
	for (let i = 0; i < 30; i++) {
		termText = (await win.locator('.xterm-rows').first().innerText().catch(() => '')).replace(/\s+/g, ' ');
		if (termText.trim().length > 0) { break; }
		await sleep(1000);
	}
	if (termText.trim().length === 0) {
		// Two different failures look like this one row, and they have different owners. Either no
		// tab exists (the command did nothing) or a tab exists and printed nothing (the client never
		// reached the daemon — and after 30 s of silence the person has nothing to quote either).
		// The tab count separates them, and the daemon's own log says which side refused.
		// Three failures wear this one row, and only two selectors see all of them. A window with a
		// single terminal has no `.terminal-tabs-entry` at all (that is the multi-tab list), and the
		// fork injects a `.terminal-tabs-chat-entry` "pidux agent" row that must not be counted as a
		// shell — so the tab is counted from the tab TEXT node, and the widget is counted separately.
		const tabs = await win.locator('.single-terminal-tab-text, .terminal-tabs-entry:not(.terminal-tabs-chat-entry)').count().catch(() => -1);
		// The third failure is the one that shipped: the panel exists and is sized, but xterm never
		// mounted, so nothing was ever typed into or read from. Counting the widget separates "our
		// client never asked" from "the workbench could not render a terminal at all" — and the
		// latter is a packaged-build defect that no client-side retry would ever fix.
		const xtermNodes = await win.locator('.terminal-wrapper .xterm, .terminal-wrapper canvas, .xterm-helper-textarea').count().catch(() => 0);
		if (xtermNodes === 0) {
			throw new Error(`the terminal widget never mounted: the panel is there but contains no xterm view ` +
				`(${String(tabs)} tab(s), 0 .xterm/canvas/textarea nodes), so the renderer never attached a terminal and ` +
				`nothing in the hub could have opened a shell — a plain "Terminal: Create New Terminal" fails the same ` +
				`way, which makes this a packaged-build problem, not a pidux one${daemonLogTail()}`);
		}
		const daemonSaid = daemonLogTail();
		throw new Error(tabs === 0
			? `no terminal tab opened on the pidux:// folder at all — the command answered nothing${daemonSaid}`
			: `a terminal tab opened (${String(tabs)} tab(s)) but the shell printed nothing for 30 s, so the client never reached the daemon — it should have said "a shell on <daemon>, not on this computer" and then either run the shell or say why not${daemonSaid}`);
	}
	const box = win.locator('.terminal-editor .xterm-helper-textarea, .xterm-helper-textarea').first();
	await box.click({ timeout: 8000 }).catch(() => {});
	await win.keyboard.type('echo ppid=$PPID; stty size\n', { delay: 12 });
	let ppidSeen = '';
	for (let i = 0; i < 30; i++) {
		termText = (await win.locator('.xterm-rows').first().innerText().catch(() => '')).replace(/\s+/g, ' ');
		ppidSeen = termText;
		if (ppidSeen.includes(`ppid=${String(daemon.pid)}`)) { break; }
		await sleep(1000);
	}
	if (!ppidSeen.includes(`ppid=${String(daemon.pid)}`)) {
		throw new Error(`the terminal on the pidux:// folder is not the daemon's shell — it reported ${JSON.stringify(ppidSeen.slice(-160))} and the daemon's pid is ${String(daemon.pid)}; a local shell here edits the wrong files while looking like the right one`);
	}
	if (!/\b\d+ \d+/.test(ppidSeen.match(/stty size/) ? ppidSeen : '')) {
		results.push(['FAIL', 'the remote terminal did not report a geometry from stty, so the window size never reached the pty']);
	}
	console.log('remote terminal     : the shell on the pidux:// folder is the daemon\'s child (ppid', String(daemon.pid), ') and it knows its size');
});

clearInterval(keepAlive);
peer.close();
// Whether vscode thinks a chat request is still open at the end is a claim worth its own row: the
// pane rendering the reply is not the same event as the participant's stream ending, and a request
// left open is what makes the window refuse to close. Measured before the dialog is answered,
// because answering it is what destroys the evidence.
const stillOpen = await aux.getByRole('button', { name: /stop/i }).count().catch(() => 0);
if (stillOpen > 0) {
	results.push(['FAIL', `the last reply rendered but vscode still had a chat request open at shutdown (${String(stillOpen)} stop control(s) on screen), which is why the window vetoes being closed`]);
	console.log('at close            : vscode still holds a chat request open — the response stream never closed');
} else {
	console.log('at close            : no chat request open in vscode at shutdown');
}
// The veto is modal and app.close() waits for the window, so the dialog has to be answered while the
// close is in flight — awaiting the close first would hang the run forever.
const closing = app.close().catch(() => { });
for (let i = 0; i < 12; i++) {
	if (await win.locator('.monaco-dialog-box, .dialog-box').first().isVisible().catch(() => false)) {
		// Clicked directly: `clearModal` is declared further down the file than this runs, and a
		// const cannot be called from above itself — which is what hung the previous run here.
		const dialog = win.locator('.monaco-dialog-box, .dialog-box').first();
		const yes = dialog.getByRole('button', { name: /^(Yes|Cancel)$/ }).first();
		if (await yes.isVisible().catch(() => false)) {
			await yes.click({ timeout: 5000 }).catch(() => {});
		} else {
			await dialog.getByRole('button').first().click({ timeout: 5000 }).catch(() => {});
		}
		break;
	}
	await sleep(300);
}
// Every claim is decided by then; how politely vscode chooses to die is not one of them. Two runs
// were lost waiting on an exit that never came, so the close is raced, not awaited.
const how = await Promise.race([closing.then(() => 'closed'), sleep(20_000).then(() => 'timeout')]);
if (how !== 'closed') {
	console.log('at close            : the window was still alive 20s after the veto was answered — killing it (nothing is left to prove at this point)');
	app.process()?.kill('SIGKILL');
	await sleep(1500);
}
daemon.kill(); daemon2.kill();
if (!keep) { fs.rmSync(run, { recursive: true, force: true }); }
else { console.log('work kept           :', run); }
// A recorded FAIL that changes nothing is a way of lying with better handwriting: both
// `/history` and the `/new` note were pushed into `results` as FAIL and the run still printed
// "Done" and exited 0, so the only person who would ever notice was one reading every line.
const failed = results.filter(r => r[0] === 'FAIL');
if (results.length) {
	console.log('\nresults:');
	for (const [state, name] of results) { console.log(`  ${state}  ${name}`); }
}
if (failed.length) {
	console.log(`\n${String(failed.length)} of ${String(results.length)} checks FAILED — real agent, real daemon.`);
	process.exitCode = 1;
} else {
	// `results` only ever holds rows that failed, so "N checks" used to read as a tally of the run
	// while quietly saying 0. Say what the number is.
	console.log('\nDone — real agent, real daemon. Every check green, no recorded failures.');
}

// The verdict is on screen. Anything still holding the event loop open — the two spawned daemons
// outlive every check, and a socket half-closed by a killed window counts too — turned a three-minute
// proof into a run that printed its result and then sat for 50 minutes until it was killed by hand,
// which is indistinguishable from a harness that hangs. Take the children down and leave.
for (const child of [daemon, daemon2]) {
	try { child?.kill('SIGKILL'); } catch { /* already gone */ }
}
process.exit(failed.length ? 1 : 0);
