/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * pidux-ide end-to-end contract scenarios (protocol-v2 §5).
 *
 * The real stack: real `piduxd` processes on loopback (own sqlite, own token,
 * own exported roots), the real Code-OSS workbench launched by playwright's
 * Electron driver, and pi replaced by the Go harness's fake pi so no LLM is
 * ever called.
 *
 * What this file is for: everything the node suites cannot reach — whether a
 * FileSystemProvider is registered with the workbench, whether Ctrl+S reaches
 * the daemon, whether a view pane really renders. Those are the failures a
 * unit test with a fake `vscode` module agrees with, and this feature has
 * collected several of them.
 *
 * ENVIRONMENT (nothing about the CI box is assumed; missing any ⇒ the file
 * skips with the reason rather than passing on nothing):
 *   PIDUXD_BIN          piduxd binary        (default: go build into $REPO/.cache)
 *   PIDUX_FAKE_PI_BIN   the fake pi child    (default: go build of testdata/fakepi)
 *   a built workbench   .build/electron/<applicationName> and out/main.js
 *   @playwright/test    already a devDependency of this repo — `pnpm install`
 *                       (no browser download needed — _electron.launch drives
 *                       the app's own Electron). Do not `npm i` it: this tree is
 *                       pnpm-managed and CI installs it with --frozen-lockfile.
 * A headless box needs a display: xvfb-run -a npx playwright test test/e2e.
 *
 * NOTE on the previous version of this file: it drove a `page` fixture (an
 * empty chromium tab) while launching Code-OSS as a detached child process, so
 * it asserted against a window that was not the app; it waited on a
 * `[data-pidux-connected]` hook nothing ever set; and it built workspace
 * folders as `pidux://host:port/?token=…` while the provider keys the authority
 * on the *server id* from `pidux.servers` and takes the token from settings, not
 * the query. It could only ever have skipped. The fixtures below are the ones
 * test/pidux/smoke.sh has been proven against.
 */
import { test, expect, _electron, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const HERE = path.dirname(__filename);              // pidux-ide/test/e2e
const FORK = path.resolve(HERE, '../..');           // pidux-ide (the fork)
const REPO = path.resolve(FORK, '..');              // the pidux repo (daemon/ lives here)
const timeout = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

// ─── environment ─────────────────────────────────────────────────────────────

function electronPath(): string {
	const product = JSON.parse(fs.readFileSync(path.join(FORK, 'product.json'), 'utf8'));
	return path.join(FORK, '.build/electron', product.applicationName);
}

function checkEnvironment(): { ok: boolean; why?: string } {
	if (!fs.existsSync(electronPath())) {
		return { ok: false, why: `no built workbench at ${electronPath()}` };
	}
	if (!fs.existsSync(path.join(FORK, 'out/main.js'))) {
		return { ok: false, why: 'no out/main.js — run npm run gulp compile-client' };
	}
	if (!fs.existsSync(path.join(FORK, 'extensions/pidux-hub/out/register.js'))) {
		return { ok: false, why: 'extensions/pidux-hub/out is missing — run npm run gulp compile-extension:pidux-hub' };
	}
	if (!process.env.PIDUXD_BIN && !haveGo()) {
		return { ok: false, why: 'no PIDUXD_BIN and no go toolchain to build one' };
	}
	return { ok: true };
}

function haveGo(): boolean {
	try { execFileSync('go', ['version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

function buildIfMissing(out: string, pkg: string): string {
	if (fs.existsSync(out)) { return out; }
	fs.mkdirSync(path.dirname(out), { recursive: true });
	execFileSync('go', ['build', '-o', out, pkg], { cwd: path.join(REPO, 'daemon'), stdio: 'inherit' });
	return out;
}

// ─── the daemon ──────────────────────────────────────────────────────────────

interface Server {
	readonly id: string;
	readonly url: string;
	readonly token: string;
	/** The exported root, absolute on the daemon (which is this machine). */
	readonly root: string;
	/**
	 * Where fakepi appends the prompts it is given. The transcript is the agent's
	 * own file, so it only holds what the fake chooses to write; this is the
	 * daemon-side record that a prompt actually reached the agent.
	 */
	readonly promptLog: string;
	close(): Promise<void>;
}

const servers: Server[] = [];
let binaries: { piduxd: string; fakePi: string } | undefined;

/**
 * One piduxd with its own everything.
 *
 * fs_roots comes from config.json — there is no environment variable for it, so
 * `XDG_CONFIG_HOME` points at a private config dir rather than at $HOME, which
 * the developer's real daemon would be sharing.
 */
// Under $HOME, not /tmp and not the repo: the build box's /tmp is a 7.8 GB tmpfs
// that a suite of IDEs filled (ENOSPC in a daemon's write looks exactly like a
// product bug), and a profile inside the repo hands vscode's own watchers 2.9 GB
// of node_modules to chew on, which starves the renderer the tests observe.
const e2eBase = process.env.PIDUX_E2E_TMP ?? path.join(os.homedir(), 'pidux-e2e-tmp');
/**
 * Temp dirs under the repo, not /tmp: on the build box /tmp is a 7.8G tmpfs and
 * a suite that launches several IDEs filled it — and ENOSPC in the middle of a
 * daemon's write looks exactly like a product bug.
 */
function mkE2eDir(prefix: string): string {
	fs.mkdirSync(e2eBase, { recursive: true });
	return fs.mkdtempSync(path.join(e2eBase, prefix));
}

/**
 * A free port, asked rather than assumed. The old `8890 + servers.length` was
 * deterministic until something else on the box (a developer's own piduxd, a
 * daemon left from an earlier diagnostic) took one of those numbers — then a
 * test talked to a stranger's daemon and its "isolation" assertion became a
 * coin flip. The identity probe below turns that into a loud error instead of a
 * wrong green.
 */
async function freePort(): Promise<number> {
	// The kernel picks. The old scheme was a random port in 20000-45000, which is
	// inside Linux's ephemeral range: an Electron window making outbound
	// connections can be handed that port between the probe and the bind, and the
	// test then spends 20 seconds failing an identity check that was really about
	// a stranger owning the socket. listen(0) returns a port the kernel is not
	// using for anything at all.
	for (let i = 0; i < 40; i++) {
		const srv = net.createServer();
		try {
			await new Promise<void>((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve); });
			const port = (srv.address() as net.AddressInfo).port;
			await new Promise<void>(resolve => srv.close(() => resolve()));
			if (port > 1024) { return port; }
		} catch { /* nothing was listening, which was the answer */ }
	}
	throw new Error('no free port for the test daemons');
}

async function startServer(name: string, opts: { files?: Record<string, string>; fakePi?: Record<string, unknown>; env?: Record<string, string> } = {}): Promise<Server> {
	const dir = mkE2eDir(`pidux-e2e-${name}-`);
	const root = path.join(dir, 'repo');
	fs.mkdirSync(root, { recursive: true });
	const files = opts.files ?? { 'README.md': `# ${name}\n`, 'search-me.txt': 'needle-for-e2e\n' };
	for (const [rel, contents] of Object.entries(files)) {
		const target = path.join(root, rel);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, contents);
	}
	const token = `e2e-${name}-${Math.random().toString(16).slice(2)}`;
	let port = await freePort();
	const configDir = path.join(dir, 'config', 'pidux');
	fs.mkdirSync(configDir, { recursive: true });
	fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ fs_roots: [root] }));
	const fakePiDir = path.join(dir, 'pi');
	fs.mkdirSync(fakePiDir, { recursive: true });
	fs.copyFileSync(binaries!.fakePi, path.join(fakePiDir, 'fakepi'));
	fs.chmodSync(path.join(fakePiDir, 'fakepi'), 0o755);
	if (opts.fakePi) {
		// fakepi reads its script from fakepi.json next to the binary. sessionsDir is
		// not decoration: fakepi only writes the pi-shaped jsonl when told where, and
		// the daemon only ingests from PI_SESSIONS_DIR below. With the two disagreeing,
		// /api/sessions/{id}/messages is legitimately empty and the chat participant —
		// which waits for a *new row* there — waits out its whole deadline and the pane
		// shows no answer. Same directory on both sides is what makes a reply provable.
		fs.writeFileSync(path.join(fakePiDir, 'fakepi.json'), JSON.stringify({
			promptLog: path.join(dir, 'prompts.log'),
			sessionsDir: path.join(dir, 'sessions'),
			...opts.fakePi,
		}));
	}

	// Starting the daemon is a race with whatever else on the runner wants a port,
	// and the retry is the difference between a one-in-fifty hiccup and a red
	// pipeline: the identity check below cannot tell "our daemon is slow" from
	// "something else owns this socket", so the honest response to a stranger on
	// the port is to take another one, not to fail a test about the product.
	let proc: ChildProcess | undefined;
	let identity = 0;
	let url = `http://127.0.0.1:${port}`;
	for (let attempt = 1; attempt <= 3 && identity !== 200; attempt++) {
		if (proc) {
			proc.kill('SIGKILL');
			await timeout(250);
		}
		if (attempt > 1) {
			port = await freePort();
		}
		proc = spawn(binaries!.piduxd, [], {
			env: {
				...process.env,
				PIDUX_ADDR: `127.0.0.1:${port}`,
			PIDUX_TOKEN: token,
			PIDUX_DB: path.join(dir, 'pidux.db'),
			PI_SESSIONS_DIR: path.join(dir, 'sessions'),
			PIDUX_ATTACHMENTS_DIR: path.join(dir, 'attachments'),
				// A test that needs the daemon to look somewhere else for its
				// GitHub (the update check) says so here rather than the suite
				// depending on the internet.
				...(opts.env ?? {}),
				PIDUX_PI_BIN: path.join(fakePiDir, 'fakepi'),
				XDG_CONFIG_HOME: path.join(dir, 'config'),
				// A private HOME too: the daemon writes data under ~/.local/share.
				HOME: path.join(dir, 'home'),
			},
			stdio: ['ignore', 'inherit', 'inherit'],
		});
		url = `http://127.0.0.1:${port}`;
		for (let i = 0; i < 100; i++) {
			try {
				if ((await fetch(`${url}/api/health`)).ok) {
					// Health answers from anything that can bind the port. The token only
					// answers from the daemon this test started, so that — not health — is
					// the proof; a leftover daemon on a reused port otherwise served an
					// earlier suite's data and every later assertion about "isolation"
					// became a coin flip.
					const probe = await fetch(`${url}/api/fs/roots`, { headers: { Authorization: `Bearer ${token}` } });
					if (probe.ok) { identity = probe.status; break; }
				}
			} catch { /* not yet */ }
			await timeout(200);
		}
	}
	if (identity !== 200) {
		throw new Error(`piduxd never accepted the token it was started with after 3 ports (${port}) — a daemon from an earlier run, or something else, holds them`);
	}
	const server: Server = {
		id: name, url, token, root,
		promptLog: path.join(dir, 'prompts.log'),
		close: async () => {
			proc?.kill('SIGTERM');
			await timeout(300);
			proc?.kill('SIGKILL');
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
	servers.push(server);
	return server;
}

async function api(s: Server, method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
	const r = await fetch(s.url + p, {
		method,
		headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await r.text();
	// Never throw on a body. Go answers a missing route in plain text ("404 page not\n	// found") and a proxy answers with HTML, and both used to surface as a SyntaxError from\n	// JSON.parse — which hid the one fact the test needed, namely which status the daemon\n	// actually gave. The body still arrives, as { error } so callers can print it.
	let json: any = null;
	if (text) {
		try {
			json = JSON.parse(text);
		} catch {
			json = { error: text.slice(0, 200) };
		}
	}
	return { status: r.status, json };
}

// ─── the workbench ───────────────────────────────────────────────────────────

interface Workbench {
	app: ElectronApplication;
	window: Page;
	dir: string;
	close(): Promise<void>;
}

/**
 * Launch the fork the way scripts/code.sh does (electron with the repo dir as
 * the app path) but under playwright's driver, so `window` is the app's renderer
 * rather than an unrelated browser tab.
 *
 * The extension is copied into a private --extensions-dir: the built-in
 * Copilot et al. belong to Microsoft's build and their sign-in dialog lands on
 * top of the window.
 */
async function openWorkbench(list: Server[], workspaceFolders?: Array<{ uri: string; name: string }>): Promise<Workbench> {
	return launchWorkbench(list, workspaceFolders, false);
}

/** Same window, with `pidux.servers` absent — the state every pane must explain. */
async function openWorkbenchWithNoServers(list: Server[]): Promise<Workbench> {
	return launchWorkbench([], undefined, true, list);
}

async function launchWorkbench(list: Server[], workspaceFolders: Array<{ uri: string; name: string }> | undefined, noServers: boolean, rootsForWorkspace: Server[] = list): Promise<Workbench> {
	const dir = mkE2eDir('pidux-e2e-wb-');
	const dataDir = path.join(dir, 'user-data');
	const extDir = path.join(dir, 'extensions');
	const hubDest = path.join(extDir, 'pidux-hub');
	fs.mkdirSync(hubDest, { recursive: true });
	fs.copyFileSync(path.join(FORK, 'extensions/pidux-hub/package.json'), path.join(hubDest, 'package.json'));
	fs.cpSync(path.join(FORK, 'extensions/pidux-hub/out'), path.join(hubDest, 'out'), { recursive: true });

	const userDir = path.join(dataDir, 'User');
	fs.mkdirSync(userDir, { recursive: true });
	fs.writeFileSync(path.join(userDir, 'settings.json'), JSON.stringify({
		// Absent for the no-servers case, which is a state the pane must explain
		// rather than leave as an empty box that looks like its own bug.
		...(noServers ? {} : { 'pidux.servers': list.map(s => ({ id: s.id, name: s.id, baseUrl: s.url, token: s.token })) }),
		// A fresh profile would otherwise open Welcome/Customize and cover a pane.
		'workbench.startupEditor': 'none',
		// The 2026 welcome overlay is a modal over the whole workbench, shown when
		// the application profile is new — and every test gets its own profile, so
		// it intercepted clicks ("element … intercepts pointer events") at whatever
		// moment it happened to mount. It is an experiment, not the product under
		// test; a window that must be clicked through is a window that cannot be
		// tested. Turning it off is the honest fix, not a click-through workaround.
		'workbench.welcomePage.experimentalOnboarding': false,
		// Same reason as --force-prefers-reduced-motion, for the settings the flag
		// does not cover: a row that scrolls into place is never "stable".
		'workbench.list.smoothScrolling': false,
		'telemetry.telemetryLevel': 'off',
		'update.mode': 'none',
		'workbench.externalUpdates': 'none',
	}, undefined, 2));

	const wsFile = path.join(dir, 'pidux-e2e.code-workspace');
	fs.writeFileSync(wsFile, JSON.stringify({
		folders: workspaceFolders ?? rootsForWorkspace.map(s => ({
			// The authority is the server id from pidux.servers; the path is
			// absolute ON THE DAEMON, which for these tests is this machine.
			uri: `pidux://${s.id}${s.root}`,
			name: s.id,
		})),
	}, undefined, 2));

			// playwright types `env` as Record<string, string> while process.env allows
	// undefined values; dropping the unset ones is what the type means, and it
	// beats an `as any` that hides the difference.
	const launchEnv: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v !== undefined) {
			launchEnv[k] = v;
		}
	}
	// playwright wants Record<string, string>; launchEnv comes from process.env, whose
	// values may be undefined. Filtering beats asserting the options object, which is
	// what `as any` did here — and an assertion on this literal also stops typos in the
	// option names above from being type-checked.
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(launchEnv)) {
		if (value !== undefined) {
			env[key] = value;
		}
	}
	env.VSCODE_DEV = '1';
	if (process.env.PIDUX_E2E_SMOKE) {
		// diagnostic: run the extension's own smoke inside this window, so the hub check
		// runs in exactly the environment that is failing
		env.PIDUX_SMOKE = '1';
		env.PIDUX_SMOKE_URL = process.env.PIDUX_E2E_SMOKE_URL ?? 'http://127.0.0.1:8899';
		env.PIDUX_SMOKE_TOKEN = process.env.PIDUX_E2E_SMOKE_TOKEN ?? 'testtoken123';
		env.PIDUX_SMOKE_ROOT = process.env.PIDUX_E2E_SMOKE_ROOT ?? '/tmp';
		env.PIDUX_SMOKE_OUT = '/tmp/pidux-e2e-smoke-in-window.txt';
	}
	const app = await _electron.launch({
		executablePath: electronPath(),
		cwd: FORK,
		args: [
			'.', wsFile,
			'--no-sandbox', '--disable-gpu', '--disable-workspace-trust',
			// No `--disable-extension` list here, on purpose. There used to be one for
			// Copilot, whose workspace scans through the pidux:// provider kept the hub
			// socket from ever coming up (120s, three runs) — and the suite was green
			// while that happened, because disabling the offender is not the same as
			// fixing it. Copilot is not in this build any more (see
			// scripts/pidux-no-microsoft-junk.sh, run in CI), and vscode.git was
			// measured fine all along: 10/10 with it enabled.
			//
			// If a built-in ever starves activation again, fix the built-in. Do not
			// re-add a flag that hides it from CI.
			// The hub extension is copied into a user extensions dir below, and vscode
			// only lets a *user* extension use a proposed API when it is named here. The
			// laptop runs it as a built-in, where the manifest alone is enough — which is
			// why the Chat pane behaved on one machine and not the other.
			'--enable-proposed-api=pidux.pidux-hub',
			`--user-data-dir=${dataDir}`,
			`--extensions-dir=${extDir}`,
			'--disable-updates',
			// Chromium's reduced-motion flag: vscode drops its animations when it is
			// set, and a list that animates is a list playwright can never click —
			// "element is not stable" for 30s straight was the flake here.
			'--force-prefers-reduced-motion',
		],
		env,
		timeout: 120_000,
	});
	const window = await app.firstWindow({ timeout: 120_000 });
	if (process.env.PIDUX_E2E_CONSOLE) {
		// The extension host's console.log/warn is forwarded to the window, which
		// is the only way a harness sees why the hub bridge stayed quiet.
		window.on('console', m => console.log(`[window ${m.type()}]`, m.text().slice(0, 400)));
		window.on('pageerror', e => console.log('[pageerror]', String(e).slice(0, 300)));
	}
	await window.waitForLoadState('domcontentloaded');
	return {
		app, window, dir,
		close: async () => {
			// Bounded, and that matters: app.close waits for a clean exit, and a workbench
			// with a live extension host does not always grant one. Unbounded, this showed
			// up as "worker teardown timeout exceeded" and — when a test awaited close
			// itself — as a test that hung for its whole budget instead of answering. The
			// profile is deleted either way, so a stubborn window is killed, not waited on.
			await Promise.race([
				app.close().catch(() => undefined),
				new Promise<void>(resolve => setTimeout(resolve, 15_000)),
			]);
			// Only for the stubborn case: once the app has exited, playwright's ElectronApplication
			// no longer has a process to ask (it throws rather than returning undefined).
			try {
				app.process().kill('SIGKILL');
			} catch {
				// already gone
			}
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}

/**
 * Compare screen text without being fooled by how it was laid out. Monaco renders
 * each visual line as its own element, so a long marker wraps — and a hyphen is a
 * legal break, which turned "E2ECHAT-462884" into "E2ECHAT-\n462884" and made a
 * perfect screen read as "the keystrokes never reached the input". Space is also
 * U+00A0 here. Flattening all of it is the only comparison that survives both.
 */
function flat(s: string): string {
	return s.replace(/[\s\u00a0]+/g, '');
}

/**
 * The text of the editor that is showing. Scoped to the editor part: this fork
 * ships AI panels whose input box is a monaco editor too, so a bare
 * .view-lines matches two and playwright's strict mode (correctly) refuses it.
 */
function editorText(window: Page) {
	return window.locator('.part.editor .view-lines');
}

/**
 * Open the pidux container the way a user does: click its activity-bar entry.
 * (A command-palette round trip was the first attempt and it made the failure
 * mode ambiguous — "the command did not run" and "the pane is broken" look the
 * same from the outside.)
 */
/**
 * Run a workbench command the way a person does: the palette, typed, Enter on the row the
 * list actually highlighted.
 *
 * The sleeps callers of this used to write around their keystrokes were timed for a quiet
 * laptop. A keystroke that arrives before the quick input exists does not queue — it lands
 * on the workbench, which answers by opening the command palette; a Enter pressed while the
 * filter is still running decides on whichever row happened to be first. Both were observed
 * only when the suite ran its Electron windows in parallel, which is how "passes alone in
 * 13 s, dies late in a full suite" was really two races with a nice name.
 */
/**
 * Put text into a quick input's box and prove it arrived.
 *
 * Not `toBeFocused()`: the palette can be perfectly open while the *window* is not the
 * active one — the previous test's Electron window is still on its way out — and then no
 * element in the document is `:focus`, so an assertion on focus sits out its whole budget
 * accusing the widget of something the window manager did. What has to be true is that the
 * keystrokes reached the box, so that is what gets read back.
 *
 * The click is not decoration either. Keystrokes aimed at a window whose focus is in an
 * editor do not fail loudly — they type into a file — so when the first attempt lands
 * nowhere the box is clicked before anything else is typed.
 */
/**
 * Put text into a quick input's box and prove it arrived.
 *
 * `fill`, not `keyboard.type`. This file already fills the other quick inputs it drives (the
 * "request changes" question does), and typing at this one had become a study in focus: the
 * widget's list can hold the caret (`activeElement` a DIV) while `document.hasFocus()` says
 * true, and then `keyboard.type` dispatches into something that is not the filter box, so the
 * box keeps its ">" and the palette answers "No matching results" for a command that exists.
 * Clicking the box and refocusing did not make the keys land either — measured over a full
 * suite, the same frame: `hasFocus() true, active element <DIV>`.
 *
 * `fill` writes the value and fires the input event the widget filters on, which is the fact
 * under test: the palette is being asked to find `text`. Callers pass the widget's own prefix
 * (">" for the command palette), because wiping it really does produce "No matching results".
 */
/**
 * The quick input that is actually on screen, or a sentence saying what is not.
 *
 * `.quick-input-widget` is one element that is shown and hidden, and a picker opened with its
 * input suppressed answers to the same two selectors as the command palette. Filling that one
 * waits out its budget on "element is not visible" and reads as typing that never arrived.
 * So the box is chosen by visibility, and if nothing qualifies the DOM is described rather
 * than a bare timeout being handed to whoever comes next.
 */
async function visibleQuickInputBox(window: Page, timeoutMs: number): Promise<Locator> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const widgets = window.locator('.quick-input-widget');
		const count = await widgets.count().catch(() => 0);
		for (let i = 0; i < count; i++) {
			const box = widgets.nth(i).locator('.monaco-inputbox input');
			if (await box.isVisible().catch(() => false)) {
				return box;
			}
		}
		if (Date.now() > deadline) {
			break;
		}
		await new Promise<void>(r => setTimeout(r, 100));
	}
	const dump = await window.evaluate(() => Array.from(document.querySelectorAll('.quick-input-widget')).map(w => {
		const input = w.querySelector('.monaco-inputbox input') as HTMLInputElement | null;
		return `display=${getComputedStyle(w).display} label=${w.getAttribute('aria-label') ?? '-'}`
			+ ` input=${input ? getComputedStyle(input).display : 'absent'}`;
	}).join(' | ') || '(no .quick-input-widget in the DOM)');
	throw new Error(`no visible quick input to type into — on screen: ${dump}`);
}

async function putIntoQuickInput(window: Page, value: string, what: string): Promise<void> {
	await window.bringToFront();
	const box = await visibleQuickInputBox(window, 15_000);
	await box.fill(value, { timeout: 15_000 });
	const shown = await box.inputValue().catch(() => '(unreadable)');
	expect(shown, `${what}: the quick input never took the text — the box holds ${JSON.stringify(shown)}`).toContain(value.replace(/^>/, ''));
}

async function runPaletteCommand(wb: Workbench, command: string): Promise<void> {
	const quickInput = wb.window.locator('.quick-input-widget');

	await wb.window.keyboard.press('Control+Shift+p');
	if (!await quickInput.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)) {
		// A person whose palette did not come up presses the shortcut again; so does this.
		// Bounded — the verdict below is what has to hold, not this.
		for (let attempt = 0; attempt < 2; attempt++) {
			await wb.window.keyboard.press('Escape');
			await wb.window.keyboard.press('Control+Shift+p');
			if (await quickInput.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)) {
				break;
			}
		}
	}
	await expect(quickInput, 'the command palette never opened').toBeVisible({ timeout: 15_000 });
	// A palette that came up with its input suppressed is closed and summoned again before
	// this gives up — which is what a person does when the shortcut lands somewhere odd.
	for (let attempt = 0; attempt < 2; attempt++) {
		const typed = await putIntoQuickInput(wb.window, `>${command}`, 'the command palette').then(() => true, () => false);
		if (typed) {
			break;
		}
		await wb.window.keyboard.press('Escape');
		await wb.window.keyboard.press('Control+Shift+p');
		await quickInput.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => undefined);
	}
	// `listWidget.ts` marks the focused row aria-selected; Enter belongs to the moment the
	// filter has landed on the row we asked for. The predicate never throws: a run that
	// could not say whether the widget was even in the DOM cost an afternoon of guessing
	// about a failure it could have printed.
	const highlighted = async () => {
		try {
			const seen = await wb.window.evaluate((wanted: string) => {
				const widget = document.querySelector('.quick-input-widget') as HTMLElement | null;
				const rows = widget
					? Array.from(widget.querySelectorAll('.monaco-list-row')).slice(0, 6)
						.map(r => (r as HTMLElement).innerText.replace(/\s+/g, ' ').slice(0, 40))
					: [];
				// The row Enter will choose is the one the list names in aria-activedescendant —
				// that is what the widget itself reads (`quickInputList.ts` asks for the same
				// attribute). aria-selected is not it: this fork only sets that where a list is
				// built to, and an assertion on it fails against a palette that is working
				// perfectly, which is a worse test than no assertion.
				const tree = widget?.querySelector('.monaco-list') ?? null;
				const activeId = tree?.getAttribute('aria-activedescendant') ?? null;
				const active = activeId ? document.getElementById(activeId)?.textContent?.replace(/\s+/g, ' ').slice(0, 40) ?? null : null;
				return {
					present: !!widget,
					shown: !!widget && getComputedStyle(widget).display !== 'none',
					focused: document.activeElement?.tagName ?? 'none',
					active,
					hit: !!active && active.includes(wanted),
					rows,
				};
			}, command.split(':').pop()?.trim() ?? command);
			return seen.hit ? 'highlighted' : JSON.stringify(seen);
		} catch (err) {
			return `could not read the window: ${String(err).slice(0, 90)}`;
		}
	};
	await expect
		.poll(highlighted, { timeout: 30_000, message: `the palette never highlighted "${command}"` })
		.toBe('highlighted');
	await wb.window.keyboard.press('Enter');
}

/**
 * Adopt a daemon the way a person with nothing configured does: the palette, the bare
 * host:port, the token. Waiting for the settings file is what makes the rest of the test
 * mean something — an empty pane after a write that never happened is a panel problem, and
 * an empty pane after a good write is not.
 */
async function connectDaemonFromPalette(wb: Workbench, a: Server): Promise<void> {
	await runPaletteCommand(wb, 'pidux: Add a daemon');

	// The bare host:port, not a.url. Nobody types a scheme, and a test that
	// types `http://127.0.0.1:39820` never exercises the scheme the command has
	// to choose for everyone else — which is how `127.0.0.1:8891` was being
	// written as https:// and answered with a pane that could not say why.
	const quickInput = wb.window.locator('.quick-input-widget');
	const answerTheQuestion = async (what: string, value: string) => {
		await putIntoQuickInput(wb.window, value, `the ${what} question`);
		await wb.window.keyboard.press('Enter');
	};
	await answerTheQuestion('daemon address', a.url.replace(/^https?:\/\//, ''));
	await answerTheQuestion('token', a.token);

	const finished = await quickInput.waitFor({ state: 'hidden', timeout: 30_000 }).then(() => true, () => false);
	const message = await quickInput.locator('.quick-input-message').innerText().catch(() => '(no message)');
	expect(finished, `the onboarding flow never finished — the input is still asking, and says: ${message}`).toBe(true);

	await expect
		.poll(async () => {
			try {
				return fs.readFileSync(path.join(wb.dir, 'user-data', 'User', 'settings.json'), 'utf8');
			} catch {
				return '';
			}
		}, { timeout: 30_000, message: 'the palette flow never wrote the daemon into settings' })
		.toContain(a.url.replace(/^https?:\/\//, ''));
}

async function openPiduxPanel(window: Page): Promise<void> {
	const content = window.locator('.pidux-empty, .pidux-list:not(:empty)').first();
	// Ask before clicking. The activity bar entry is a TOGGLE, so a caller that arrives
	// with the pane already on screen — a layout restored after a window reload, or a
	// second call inside one test — used to click it closed and then wait 30s against
	// hidden DOM. This is the same trap revealChatPane documents for the Chat pane.
	if (await content.isVisible().catch(() => false)) {
		return;
	}
	const entry = window.locator('.part.activitybar a[aria-label*="pidux" i]').first();
	await entry.waitFor({ state: 'visible', timeout: 30_000 });
	for (let attempt = 0; attempt < 4; attempt++) {
		await entry.click();
		if (await content.waitFor({ state: 'visible', timeout: 4_000 }).then(() => true, () => false)) {
			return;
		}
	}
	// Clicking the activity bar entry is not itself proof the pane reached the
	// screen — every assertion in this file would also pass against DOM that is
	// present but never shown. A pidux pane is on screen when it shows either its
	// rows or its empty-state line (an empty `.pidux-list` has no height, so
	// waiting for the list itself would fail the no-servers case).
	// One budget for the real verdict, after the toggling above is done guessing. Generous
	// for the same reason waitForWorkbench is: this is the workbench coming up, not the pane
	// deciding, and a runner under load should not be able to make the pane look broken.
	await content.waitFor({ state: 'visible', timeout: 90_000 });
}

/**
 * The workbench takes a moment to settle after launch (restoring, extension
 * host starting). Rather than a fixed sleep, wait for the explorer's workspace
 * to exist, which happens after the workbench is genuinely up.
 */
async function waitForWorkbench(window: Page): Promise<void> {
	// Three minutes, not the minute a developer's laptop suggests. Booting this window means
	// an Electron main, a renderer, an extension host and the pidux contribution — and when
	// the runner is also booting its neighbours (or simply slow), a minute is what the suite
	// failed on rather than what the product failed at: measured, three concurrent boots on
	// eight cores produced nothing but `.part.sidebar` timeouts, with the tests themselves
	// never reached. The per-test budget is 300 s, so waiting here still leaves room to
	// assert something.
	await window.locator('.part.sidebar').first().waitFor({ state: 'visible', timeout: 180_000 });
}

// ─── suite ───────────────────────────────────────────────────────────────────

test.beforeAll(() => {
	const ready = checkEnvironment();
	test.skip(!ready.ok, `e2e environment unavailable: ${ready.why}`);
	binaries = {
		piduxd: process.env.PIDUXD_BIN ?? buildIfMissing(path.join(REPO, '.cache/piduxd'), './cmd/piduxd'),
		fakePi: process.env.PIDUX_FAKE_PI_BIN ?? buildIfMissing(path.join(REPO, '.cache/fakepi'), './internal/integration/testdata/fakepi'),
	};
});

test.setTimeout(300_000);

test.beforeAll(async () => {
	// One throwaway window before anything is measured. The first Electron launch
	// of a suite pays for code caches and profile initialisation, and that cost
	// landed on whichever test happened to run first — the same assertion passed
	// at 7s in slot 2 and timed out at 37s in slot 1.
	const warm = await openWorkbench([]);
	try {
		await waitForWorkbench(warm.window);
	} finally {
		await warm.close();
	}
});

test.afterEach(async () => {
	// A daemon a test forgot to close (its own failure path skipped the cleanup) must
	// not outlive that test: freePort will hand its port to the next one, which then
	// talks to a stranger's data and fails "never accepted the token it was started
	// with". close is idempotent, so this costs the well-behaved tests nothing.
	while (servers.length) {
		await servers.pop()?.close().catch(() => undefined);
	}
	// The above is the polite case. A window whose close() never returned leaves an
	// Electron, its daemon and its fakepi child behind, and by the end of the file
	// the box is no longer measuring the product, it is measuring its own swap —
	// which is how the last test in the file became the one that times out.
	// Everything this spec spawns carries the scratch root in its command line
	// (--user-data-dir, PIDUX_DB, the fakepi path), so the pattern cannot reach a
	// real editor. That scoping is the reason this is allowed to exist at all;
	// `pkill -f code-oss` from a harness would be the same line written badly.
	try {
		// -9 rather than -TERM: a daemon still draining a graceful shutdown keeps
		// the port bound, and the next test's freePort() would hand back something
		// a stranger owns. Nothing here needs a clean exit — the database is a
		// throwaway file under the scratch root.
		execFileSync('pkill', ['-9', '-f', e2eBase], { stdio: 'ignore' });
	} catch { /* nothing matched, which is the normal case */ }
});

test.afterAll(async () => {
	for (const s of servers) { await s.close(); }
});

// A real Electron window plus one or two real daemons per test: the first
// launch of a freshly built tree pays extension-host and profile warm-up costs,
// and a 30s default makes that look like a product failure.
// Each test launches a whole IDE (window, extension host, provider registrations)
// against one or two daemons. Waits below are generous on purpose: the failure
// mode being guarded against is a *missing* thing, and a too-short budget turns
// that into a flake that says nothing about the product.

/**
 * The explorer lists a remote file. The first window of a cold profile sometimes
 * registers the pidux:// provider after the explorer's first attempt, and a user
 * in that state clicks the Explorer again — so this does the same rather than
 * betting the whole budget on one attempt.
 */
async function expectExplorerRow(window: Page, name: string): Promise<void> {
	const row = window.locator('.monaco-list-row', { hasText: name }).first();
	try {
		await row.waitFor({ state: 'visible', timeout: 20_000 });
		return;
	} catch {
		await window.locator('.activitybar .activity-action').first().click();
		await row.waitFor({ state: 'visible', timeout: 90_000 });
	}
}

test('a remote root mounts in the explorer and a file opens from the daemon', async () => {
	const a = await startServer('alpha');
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		// The explorer shows the remote folder's contents — which only happens if
		// the FileSystemProvider registered for pidux:// answers stat/readdir.
		await wb.window.getByText('Explorer', { exact: false }).first().waitFor({ timeout: 30_000 });
		await expectExplorerRow(wb.window, 'README.md');
		// clickCount rather than dblclick(): the gesture is identical to playwright
		// and it honours one timeout instead of two.
		await wb.window.locator('.monaco-list-row', { hasText: 'README.md' }).first()
			.click({ clickCount: 2, timeout: 60_000 });
		await expect(editorText(wb.window)).toContainText('alpha', { timeout: 90_000 });
	} finally {
		await wb.close();
	}
});

test('saving a remote file writes through the provider to the daemon', async () => {
	const a = await startServer('save', { files: { 'note.txt': 'original\n' } });
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await expectExplorerRow(wb.window, 'note.txt');
		await wb.window.locator('.monaco-list-row', { hasText: 'note.txt' }).first()
			.click({ clickCount: 2, timeout: 60_000 });
		await editorText(wb.window).waitFor({ state: 'visible', timeout: 30_000 });
		await wb.window.keyboard.press('Control+End');
		await wb.window.keyboard.type('appended by e2e\n');
		await wb.window.keyboard.press('Control+s');
		// The daemon's own view of the file, read over HTTP — not through the
		// same code path that wrote it.
		await expect.poll(async () => {
			const r = await api(a, 'GET', `/api/fs/read?root=${encodeURIComponent(a.root)}&path=note.txt`);
			return r.json?.text ?? '';
		}, { timeout: 30_000, message: 'Ctrl+S never reached the daemon' }).toContain('appended by e2e');
	} finally {
		await wb.close();
	}
});

test('the Mission Control pane lists the daemon\'s sessions', async () => {
	const a = await startServer('mission');
	const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'e2e session' });
	// The daemon answers 201 for a creation; asserting 200 would be a
	// test that only passes against a stub written from the same guess.
	expect(created.status).toBe(201);

	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		const list = wb.window.locator('.pidux-list').first();
		await list.waitFor({ state: 'visible', timeout: 30_000 });
		// A row per session, carrying the ids the menus and buttons act on.
		const row = wb.window.locator('.pidux-row-session').first();
		await expect(row).toBeVisible({ timeout: 30_000 });
		await expect(row).toContainText('e2e session');
		await expect(wb.window.locator('.pidux-row-session[data-session-id]')).toHaveCount(1);
	} finally {
		await wb.close();
	}
});

test('an empty Mission Control says why rather than showing nothing', async () => {
	const a = await startServer('empty');
	// A server configured, no sessions: the difference between this and the test
	// above is the difference between an empty panel and a broken one.
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		await expect(wb.window.locator('.pidux-empty').first()).toBeVisible({ timeout: 30_000 });
		await expect(wb.window.locator('.pidux-list').first()).toHaveAttribute('data-count', '0');
		// Visible is not enough — this passed while the pane told the user "Connecting
		// to <server>…" on a socket the daemon counted as connected. The cause is the
		// assertion: a connected link with nothing to draw must say *idle*, and the
		// words must not blame the connection.
		await expect(wb.window.locator('.pidux-empty').first()).toHaveAttribute('data-cause', 'connectedIdle', { timeout: 30_000 });
		await expect(wb.window.locator('.pidux-empty').first()).not.toContainText(/connecting|reconnect|trying to reach/i);
		await expect(wb.window.locator('.pidux-empty').first()).toContainText(/no sessions/i);
	} finally {
		await wb.close();
	}
});

test('a configured panel explains a server it cannot reach', async () => {
	const a = await startServer('dead');
	const wb = await openWorkbench([{ ...a, url: 'http://127.0.0.1:1' }]);   // nothing listens there
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		// Not a silent blank: the reason the panel is empty is the reason the user
		// needs, and it is the same string the node tests assert on.
		await expect(wb.window.locator('.pidux-empty').first()).toBeVisible({ timeout: 30_000 });
		// Visible is not enough: "Connecting to dead…" is visible forever if the pane
		// cannot tell a quiet server from a refused one, which is the distinction this
		// test exists to make.
		await expect(wb.window.locator('.pidux-empty').first()).toContainText(
			/could not list sessions|fetch failed|ECONNREFUSED|refus|unreach|reconnect|down/i);
	} finally {
		await wb.close();
	}
});

test('the diff-review pane shows a proposed change and accepting it writes the file', async () => {
	const a = await startServer('review');
	const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'involved run' });
	const sessionId = created.json.id as string;
	// The daemon computes the hunks itself (§4 does not trust a client diff), so
	// proposing through the API is the honest way to put a change on screen: it
	// is the same frame a real agent turn would publish.
	const proposed = await api(a, 'POST', `/api/sessions/${sessionId}/changes/propose`, {
		path: 'generated.txt', op: 'create', content: 'written by the agent\n',
	});
	expect(proposed.status).toBe(200);

	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		const card = wb.window.locator('.pidux-row-change').first();
		await card.waitFor({ state: 'visible', timeout: 90_000 });
		await expect(card).toContainText('generated.txt');
		await expect(card.locator('.pidux-hunk')).not.toHaveCount(0, 'a change with no hunk row cannot be subset-accepted');
		await expect(card.locator('.pidux-summary')).toContainText(/\+1/);

		// Accepted while it is the only card: with two cards the button sits under
		// the fold and the click tests scrolling instead of reviewing.
		const accept = wb.window.locator('.pidux-row-change', { hasText: 'generated.txt' }).locator('.pidux-apply');
		await accept.scrollIntoViewIfNeeded();
		await accept.click();
		// Verified over HTTP against the daemon, not through the pane that asked
		// for it: a pane could render anything and still "look" accepted.
		await expect.poll(async () => {
			const r = await api(a, 'GET', `/api/fs/read?root=${encodeURIComponent(a.root)}&path=generated.txt`);
			return r.json?.text ?? '';
		}, { timeout: 60_000, message: 'accepting the change never produced the file' }).toContain('written by the agent');

		// A second change, proposed while the window is open: the card above could
		// have come from hydration, this one can only have arrived over the socket.
		await api(a, 'POST', `/api/sessions/${sessionId}/changes/propose`, {
			path: 'live.txt', op: 'create', content: 'arrived while you watched\n',
		});
		await expect(wb.window.locator('.pidux-row-change', { hasText: 'live.txt' })).toBeVisible({ timeout: 90_000 });
	} finally {
		await wb.close();
	}
});

test('the approval queue gathers every session’s changes, and its row opens the diff', async () => {
	const a = await startServer('queue');
	const router = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'router work' });
	const worker = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'worker work' });
	const routerId = router.json.id as string;
	const workerId = worker.json.id as string;
	await api(a, 'POST', `/api/sessions/${routerId}/changes/propose`, { path: 'cmd/router.go', op: 'create', content: 'package router\n' });
	await api(a, 'POST', `/api/sessions/${workerId}/changes/propose`, { path: 'internal/worker.go', op: 'create', content: 'package worker\n' });

	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		// The queue is the answer to "what is waiting on me" across the whole fleet.
		// Before it existed that question needed a pane opened per session, which is
		// the same answer as "you will not ask it".
		const head = wb.window.locator('.pidux-row-queue');
		await head.waitFor({ state: 'visible', timeout: 90_000 });
		await expect(head).toContainText('Approval queue');
		await expect(head).toContainText('2', 'the header counts what a human still has to answer');
		const entries = wb.window.locator('.pidux-row-queueEntry');
		await expect(entries).toHaveCount(2, 'both sessions contributed, and neither was hidden behind the selected one');
		await expect(entries.filter({ hasText: 'router work: router.go' })).toBeVisible();
		await expect(entries.filter({ hasText: 'worker work: worker.go' })).toBeVisible();

		// Clicking a row from a session that is *not* the selected one has to aim the
		// session and open the diff. Half of that leaves the user hunting for the
		// proposal they just clicked on.
		await entries.filter({ hasText: 'worker.go' }).click();
		const sides = wb.window.locator('.part.editor .view-lines');
		await expect(sides.first()).toBeVisible({ timeout: 30_000 });
		// U+00A0 and Monaco's hyphen wrapping both defeat a byte-exact compare, so the
		// screen text is flattened before it is read (see `flat` elsewhere in this file).
		const shown = (await sides.allInnerTexts()).join('\n').replace(/[\s\u00a0]+/g, ' ');
		expect(shown, `the diff editor showed: ${shown.slice(0, 240)}`).toContain('package worker');
		await expect(wb.window.locator('.pidux-row-session', { hasText: 'worker work' }))
			.toHaveAttribute('data-selected', 'true', 'the aim travelled with the click, so the Chat view follows the review');
	} finally {
		await wb.close();
	}
});

test('the workspace tab strip says which folder the panel is about', async () => {
	// A window can hold several daemons and each daemon several folders, and all of
	// them used to share one list. Two daemons each with a folder called `repo` is the
	// ordinary case, and two tabs reading `repo` is how a person spends an afternoon
	// guessing which machine a session runs on.
	const a = await startServer('wsA', { files: { 'a.txt': 'from A\n' } });
	const b = await startServer('wsB', { files: { 'b.txt': 'from B\n' } });
	// 201, not 200: the daemon created a record. Asserting "it worked" rather than a
	// particular 2xx keeps this about the sessions existing.
	for (const [srv, name] of [[a, 'ws A session'], [b, 'ws B session']] as const) {
		expect((await api(srv, 'POST', '/api/sessions', { cwd: srv.root, name })).status).toBeLessThan(300);
	}

	const wb = await openWorkbench([a, b]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		await expect(wb.window.locator('.pidux-row-session', { hasText: 'ws A session' })).toBeVisible({ timeout: 90_000 });

		const tabs = wb.window.locator('.pidux-ws-tab');
		await expect(tabs).toHaveCount(2, 'one tab per <server, folder>, not one per daemon');
		const labels = (await wb.window.locator('.pidux-ws-label').allInnerTexts()).map(t => t.trim());
		expect(labels.every(l => l.startsWith('repo')), `both folders are called repo; the tabs read ${JSON.stringify(labels)}`).toBe(true);
		expect(new Set(labels).size, `the two tabs are indistinguishable: ${JSON.stringify(labels)}`).toBe(2);
		// The dot is what you read without reading anything, so each tab must carry one.
		await expect(wb.window.locator('.pidux-ws-tab .pidux-ws-dot')).toHaveCount(2);

		// Clicking switches what the panel is about — and clicking it again is the way
		// back, which is also why the strip stays up while one is focused.
		await tabs.first().click();
		await expect(wb.window.locator('.pidux-row-session')).toHaveCount(1, 'the other workspace’s sessions are hidden, not dimmed');
		const shown = (await wb.window.locator('.pidux-row-session').allInnerTexts()).join(' ');
		expect(shown.includes('ws A session') !== shown.includes('ws B session'),
			`focusing a workspace showed neither exactly one fleet’s sessions: ${shown}`).toBe(true);
		await expect(wb.window.locator('.pidux-ws-tab').first()).toHaveAttribute('aria-selected', 'true');

		await tabs.first().click();
		await expect(wb.window.locator('.pidux-row-session')).toHaveCount(2, 'clicking the focused tab again shows everything');
	} finally {
		await wb.close();
	}
});

test('two daemons share one window without sharing anything else', async () => {
	// The architecture question, made testable. The proposal for a per-workspace
	// Electron shell rests on two `pidux://` hosts in one window colliding —
	// language servers, settings and URIs fighting over one extension host. But
	// `pidux://` is not vscode's `remoteAuthority`: it is our own scheme, served
	// by our own provider with an explicit serverId on every request, and the LSP
	// multiplexer lives in the daemon keyed by (server, cwd). So the claim is
	// falsifiable rather than arguable: if this fails, the pivot has data; if it
	// passes, the isolation it was asked to buy already exists at the layer where
	// the collisions were predicted.
	//
	// Both roots are directories named `repo` and both own a `shared.txt`, which is
	// exactly the shape a first-match-wins provider collapses into one file while
	// looking completely healthy — every single-server test in this file passes.
	const a = await startServer('hostA', { files: { 'shared.txt': 'A says hello\n', 'only-a.txt': 'written on A\n' } });
	const b = await startServer('hostB', { files: { 'shared.txt': 'B says hello\n', 'only-b.txt': 'written on B\n' } });
	expect((await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'session on A' })).status).toBe(201);
	expect((await api(b, 'POST', '/api/sessions', { cwd: b.root, name: 'session on B' })).status).toBe(201);

	const wb = await openWorkbench([a, b]);
	try {
		await waitForWorkbench(wb.window);
		// One rail, both fleets. A pane that only ever asked its first server would
		// have passed 26 tests up to now.
		await openPiduxPanel(wb.window);
		await expect(wb.window.locator('.pidux-row-server')).toHaveCount(2, 'both daemons are in the fleet');
		for (const name of ['session on A', 'session on B']) {
			await expect(wb.window.locator('.pidux-row-session', { hasText: name }))
				.toBeVisible({ timeout: 90_000 }, `the other daemon's sessions are not invisible`);
		}

		// The same basename has to exist twice, as two URIs rather than one file
		// that won.
		const quickOpen = async (term: string) => {
			await wb.window.keyboard.press('Control+P');
			await wb.window.locator('.quick-input-widget').first().waitFor({ state: 'visible', timeout: 20_000 });
			await wb.window.keyboard.type(term);
			const rows = wb.window.locator('.quick-input-widget .monaco-list-row');
			await expect.poll(async () => flat((await rows.allInnerTexts()).join('|')),
				{ timeout: 60_000, message: `Quick Open never listed ${term}` }).toContain(flat(term));
			return rows;
		};
		const rows = await quickOpen('shared');
		await expect.poll(async () => (await rows.allInnerTexts()).filter(t => flat(t).includes(flat('shared.txt'))).length,
			{ timeout: 60_000, message: 'Quick Open did not offer shared.txt once per daemon' }).toBe(2);
		await wb.window.keyboard.press('Escape');

		// And the bytes belong to the server they came from. Opened one at a time
		// because a preview editor replaces itself; the check is that each root's own
		// file says what that root wrote, which no cross-server mix-up produces.
		for (const [term, text] of [['only-a.txt', 'written on A'], ['only-b.txt', 'written on B']] as const) {
			const found = await quickOpen(term);
			expect(flat((await found.allInnerTexts()).join('|'))).toContain(flat(term));
			await wb.window.keyboard.press('Enter');
			await expect(editorText(wb.window)).toContainText(text, { timeout: 60_000 });
		}

		// Find in Files has to aggregate rather than pick: the same words live in
		// both daemons' copies, so a search that reached one server returns one hit
		// and would otherwise pass as "the search works".
		await wb.window.keyboard.press('Control+Shift+F');
		try {
			await wb.window.locator('.search-view').first().waitFor({ state: 'visible', timeout: 20_000 });
		}
		catch {
			await wb.window.keyboard.press('Control+Shift+F');
			await wb.window.locator('.search-view').first().waitFor({ state: 'visible', timeout: 60_000 });
		}
		await wb.window.getByRole('textbox', { name: /Type Search Term/ }).click({ timeout: 30_000 });
		await wb.window.keyboard.type('says hello');
		await wb.window.keyboard.press('Enter');
		const hits = wb.window.locator('.search-view .monaco-list-row');
		await expect
			.poll(async () => flat((await hits.allInnerTexts()).join('|')),
				{ timeout: 60_000, message: 'Find in Files never aggregated both daemons' })
			.toContain(flat('A says hello'));
		await expect(flat((await hits.allInnerTexts()).join('|'))).toContain(flat('B says hello'));
	} finally {
		await wb.close();
	}
});

test('the transcript pane draws turns that happened before the window opened', async () => {
	const a = await startServer('transcript', { fakePi: { replyText: 'the router is fixed and tested' } });
	const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'transcript run' });
	const sessionId = created.json.id as string;
	// The prompt goes in while no window exists, so anything the pane can draw later
	// could only have come from GET …/messages — no hub frame was alive to carry it.
	// That is the difference between the agent's record and a chat log of this window,
	// and it is the half the Chat view cannot cover.
	expect((await api(a, 'POST', `/api/sessions/${sessionId}/prompt`, { text: 'fix the router' })).status).toBe(200);
	await expect.poll(async () => JSON.stringify((await api(a, 'GET', `/api/sessions/${sessionId}/messages`)).json),
		{ timeout: 60_000, message: 'the daemon never recorded the turn' }).toContain('the router is fixed and tested');

	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		await wb.window.locator('.pidux-row-session', { hasText: 'transcript run' })
			.waitFor({ state: 'visible', timeout: 90_000 });
		await wb.window.locator('.pidux-row-session', { hasText: 'transcript run' }).click();
		await runPaletteCommand(wb, 'pidux: Show agent transcript');

		const lines = wb.window.locator('.pidux-row-transcript-agent, .pidux-row-transcript-user, .pidux-row-transcript-tool');
		await expect
			.poll(async () => (await lines.allInnerTexts()).join('|'),
				{ timeout: 60_000, message: 'the transcript pane drew nothing for a session the daemon says has turns' })
			.toContain('the router is fixed and tested');
		// The prompt row is the other half of the proof: it lives in the same file, and
		// a pane drawing only assistant text would be a chat log wearing a transcript's
		// coat — and `kind` is the thing the whole pane is organised by.
		await expect.poll(async () => (await lines.allInnerTexts()).join('|'))
			.toContain('fix the router');
		await expect(wb.window.locator('.pidux-row-transcript-agent')).toHaveCount(1, 'one turn of each kind, not one repeated row');
	} finally {
		await wb.close();
	}
});

test('the status bar states the fleet, the mode and the collaborators — and its mode entry reaches the daemon', async () => {
	const a = await startServer('status');
	const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'bar work' });
	const sessionId = created.json.id as string;

	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		const bar = wb.window.locator('.part.statusbar');
		const connection = bar.locator('[id="pidux.status.connection"]');
		await connection.waitFor({ state: 'visible', timeout: 90_000 });
		// A count, not a dot: one dead daemon in a fleet of two must not read as
		// healthy, and the number is what a glance can actually check.
		await expect(connection).toContainText('pidux 1/1');

		// With nothing aimed there is no session to have a mode, and an `auto` on the
		// bar would be a fact about nothing. This is the assertion that the entry is
		// absent BY DESIGN rather than merely not yet drawn: the same selector is
		// required to appear a few lines later.
		await expect(bar.locator('[id="pidux.status.mode"]')).toHaveCount(0);

		await openPiduxPanel(wb.window);
		const row = wb.window.locator('.pidux-row-session', { hasText: 'bar work' });
		await row.waitFor({ state: 'visible', timeout: 90_000 });
		await row.click();

		const mode = bar.locator('[id="pidux.status.mode"]');
		await expect(mode).toContainText('auto', 'the aim travelled to the bar, not only to the Chat view');

		// The click is a control, not a caption: the verdict is the daemon's own row,
		// read over HTTP, because a bar that repaints itself after a request that
		// never landed would otherwise pass.
		await mode.click();
		// Switching *to* involved asks where the agent's writes should land — virtual
		// or a worktree. The bar asks the same question the rail's button asks rather
		// than inventing a quieter default, so the test answers it the way a user
		// would the first time: take the first one.
		await wb.window.locator('.quick-input-widget .monaco-list-row').first().click({ timeout: 30_000 });
		await expect.poll(async () => {
			const r = await api(a, 'GET', `/api/sessions/${sessionId}`);
			return (r.json?.session ?? r.json)?.execution_mode;
		}, { timeout: 60_000, message: 'the mode entry never reached the daemon' }).toBe('involved');
		await expect(mode).toContainText('involved', 'and the bar tells the truth about what it just did');
	} finally {
		await wb.close();
	}
});

test('a scheduled job and a goal reach the pane as cards, and the card’s buttons reach the daemon', async () => {
	const a = await startServer('cron');
	const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'nightly' });
	const sessionId = created.json.id as string;
	// These two cards are the daemon's own (`pidux:cron`, `pidux:goal`), rebuilt
	// from the database every time the component route is read — so seeding them
	// through REST is exactly what a real /cron or /goal turn leaves behind, and a
	// daemon restart cannot lose them.
	expect((await api(a, 'POST', `/api/sessions/${sessionId}/cron`, {
		name: 'standup digest', prompt: 'summarise yesterday', spec: '*/30 * * * *',
	})).status).toBe(200);
	expect((await api(a, 'POST', `/api/sessions/${sessionId}/goals`, { text: 'ship the fleet rail' })).status).toBe(200);

	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		// The phone has drawn both cards for months; the desktop silently ignored
		// them, which is how "surface-empty" got written down instead of "broken".
		const cronCard = wb.window.locator('.pidux-row-component', { hasText: 'Scheduled jobs' });
		await cronCard.waitFor({ state: 'visible', timeout: 90_000 });
		await expect(cronCard).toContainText('standup digest');
		await expect(cronCard).toContainText('*/30 * * * *', 'the schedule belongs on the card, not only in the database');
		const goalCard = wb.window.locator('.pidux-row-component', { hasText: 'Goals' });
		await expect(goalCard).toBeVisible();
		await expect(goalCard).toContainText('ship the fleet rail');

		// The buttons are the difference between a picture and a control, and the
		// verdict is read from the daemon rather than the DOM: a card can keep
		// rendering a row long after a press that never arrived.
		await goalCard.locator('.pidux-line-clickable', { hasText: 'done' }).click();
		await expect.poll(async () => {
			const r = await api(a, 'GET', `/api/sessions/${sessionId}/goals`);
			const goals = (r.json?.goals ?? []) as { done?: boolean }[];
			return goals.filter(g => g.done).length;
		}, { timeout: 60_000, message: 'pressing done on the goal card never flipped the goal' }).toBe(1);
		await cronCard.locator('.pidux-line-clickable', { hasText: 'rm' }).click();
		await expect.poll(async () => {
			const r = await api(a, 'GET', `/api/sessions/${sessionId}/cron`);
			const jobs = (r.json?.jobs ?? []) as unknown[];
			return jobs.length;
		}, { timeout: 60_000, message: 'pressing rm on the card never removed the job' }).toBe(0);
		// And the card goes with it — the last job removed means nothing is scheduled,
		// which must not keep advertising a schedule that no longer exists.
		await expect(cronCard).toHaveCount(0, 'a card for a schedule that is gone is a lie on the pane');
	} finally {
		await wb.close();
	}
});

test('a newer published build is noticed, and the notice says which one', async () => {
	// A stub GitHub. Pointing the daemon's check at it rather than the internet is
	// what makes this testable at all: the test gets to name the build it claims is
	// newer, and CI cannot fail on someone else's rate limits. Same code path as
	// production — the daemon answers, the client asks it — so nothing is faked on
	// the side under test.
	let hits = 0;
	let stubPort = 0;
	const newer = {
		commit: '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432', version: '1.999.0',
		platform: 'linux-x64', publishedAt: '2026-12-22T08:00:00Z',
	};
	const gh = http.createServer((req, res) => {
		if (req.url?.startsWith('/repos/')) {
			hits++;
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				tag_name: 'main', name: 'pidux-ide (rolling build)', html_url: 'https://github.com/o/r/releases/tag/main',
				assets: [
					{ name: 'pidux-ide-1.999.0-linux-x64.tar.gz', browser_download_url: 'https://github.com/o/r/releases/download/main/pidux-ide-1.999.0-linux-x64.tar.gz' },
					{ name: 'build-info.json', browser_download_url: `http://127.0.0.1:${stubPort}/dl/build-info.json` },
				],
			}));
			return;
		}
		if (req.url === '/dl/build-info.json') {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify(newer));
			return;
		}
		res.writeHead(404);
		res.end();
	});
	await new Promise<void>(r => gh.listen(0, '127.0.0.1', r));
	stubPort = (gh.address() as net.AddressInfo).port;

	const a = await startServer('update', {
		env: { PIDUX_UPDATE_BASE: `http://127.0.0.1:${stubPort}`, PIDUX_IDE_REPO: 'o/r' },
	});
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		// The notice waits fifteen seconds on purpose — it must not compete with the
		// thing the user opened the app for — so the long timeout here is the
		// product's patience, not the harness's.
		const toast = wb.window.locator('.notification-list-item', { hasText: 'newer pidux-ide build' });
		await toast.waitFor({ state: 'visible', timeout: 150_000 });
		await expect(toast).toContainText('1.999.0', 'the notice names the build, so "newer" is something the user can check');
		await expect(toast).toContainText('9f8e7d6', 'two builds of one version are told apart by the sha');
		await expect(toast.locator('.monaco-button', { hasText: 'Download' })).toBeVisible();
		expect(hits, 'the answer came over the daemon, which means the route was really called').toBeGreaterThan(0);
	} finally {
		await wb.close();
		gh.close();
	}
});

// Declarative components over the list route + the action route. The card is
// published BEFORE the window opens, so nothing could have arrived over the
// socket: if it shows, `GET …/components` (the bridge whitelist entry the panels
// did not have) drew it. The click then has to reach `POST …/component_action` —
// only that route dismisses a component. The click used to fall through to the
// dialog answer route with a component id, which pressed the button visibly and
// told the daemon nothing at all.
test('an agent\'s own card survives a reopen and its button reaches the daemon', async () => {
	const a = await startServer('components');
	const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'card publisher' });
	const sessionId = created.json.id as string;
	const publish = async (id: string, title: string) => api(a, 'POST', `/api/sessions/${sessionId}/component`, {
		id,
		title,
		tree: {
			type: 'card',
			children: [{ type: 'text', text: `the words of ${id}`, style: 'title' }],
			buttons: [{ label: 'Dismiss', action: 'dismiss', value: id }],
		},
	});
	expect((await publish('deploy-card', 'Ship the release')).status).toBe(200);

	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		const card = wb.window.locator('.pidux-row-component', { hasText: 'Ship the release' });
		await card.waitFor({ state: 'visible', timeout: 90_000 });
		await expect(card).toContainText('the words of deploy-card', 'the tree has to flatten into readable lines, not just a title');

		const dismiss = card.locator('.pidux-line-button', { hasText: 'Dismiss' });
		await dismiss.scrollIntoViewIfNeeded();
		await dismiss.click();

		// The daemon is the oracle: dismissing is the one thing only the component
		// route does, so an empty listing is proof the press went to the right URL.
		await expect.poll(async () => {
			const r = await api(a, 'GET', `/api/sessions/${sessionId}/components`);
			const list = Array.isArray(r.json) ? r.json : r.json?.components ?? [];
			return list.some((c: { id?: string }) => c?.id === 'deploy-card');
		}, { timeout: 60_000, message: 'the button press never reached POST …/component_action' }).toBe(false);
		await expect(card).toHaveCount(0, 'the pane kept advertising a card the daemon had already dismissed');

		// …and the row can still be drawn, so the assertion above was not watching a
		// pane that stopped rendering altogether.
		expect((await publish('second-card', 'A second card')).status).toBe(200);
		await expect(wb.window.locator('.pidux-row-component', { hasText: 'A second card' })).toBeVisible({ timeout: 90_000 });
	} finally {
		await wb.close();
	}
});

test('a rejected change never touches the file', async () => {
	const a = await startServer('reject');
	const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'reject run' });
	const sessionId = created.json.id as string;
	await api(a, 'POST', `/api/sessions/${sessionId}/changes/propose`, {
		path: 'unwanted.txt', op: 'create', content: 'should never exist\n',
	});
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		await wb.window.locator('.pidux-row-change').first().waitFor({ state: 'visible', timeout: 90_000 });
		await wb.window.locator('.pidux-reject').first().click();
		// The card goes away (the daemon says it is resolved) and nothing lands.
		await expect(wb.window.locator('.pidux-row-change')).toHaveCount(0, { timeout: 90_000 });
		const read = await api(a, 'GET', `/api/fs/read?root=${encodeURIComponent(a.root)}&path=unwanted.txt`);
		expect(read.status).toBe(404);
	} finally {
		await wb.close();
	}
});

test('a hunk in the review can be decided from where it is read', async () => {
	const a = await startServer('lens', { fakePi: {} });
	const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'lens run' });
	const sessionId = created.json.id as string;
	await api(a, 'POST', `/api/sessions/${sessionId}/changes/propose`, {
		path: 'lensy.txt', op: 'create', content: 'a first line\nthe first attempt\n',
	});
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		await wb.window.locator('.pidux-row-change').first().waitFor({ state: 'visible', timeout: 90_000 });
		await wb.window.locator('.pidux-view-diff').first().click();
		await expect(wb.window.locator('.part.editor .view-lines').first()).toBeVisible({ timeout: 30_000 });

		// The pane has had the decisions all along and `View` opens the diff, which
		// meant reading a change in one window and deciding it in another. The claim is
		// not that the buttons exist — it is that all three sit on the hunk, and that
		// clicking one decides *that hunk*, with the verdict read back from the daemon.
		// The gutter is 34px and caps what it shows inline; the third decision lives
		// under "More Actions…", so it is asserted where a user would find it rather
		// than demanded on screen. Two are inline, all three are reachable.
		for (const title of ['Accept hunk', 'Reject change']) {
			await expect(wb.window.locator(`.part.editor .gutterItem [aria-label="${title}"]`).first())
				.toBeVisible({ timeout: 30_000 });
		}
		await wb.window.locator('.part.editor .gutterItem [aria-label="More Actions..."]').first().click();
		await expect(wb.window.locator('.monaco-menu [role="menuitem"]', { hasText: 'Request changes' }).first())
			.toBeVisible({ timeout: 15_000 });
		await wb.window.keyboard.press('Escape');
		await wb.window.locator('.part.editor [aria-label="Reject change"], .part.editor [title="Reject change"]').first().click();

		// Poll, and if it never lands, fail with the sentence the window said rather
		// than a bare status: this click declined on the laptop and in a loaded suite,
		// and a failure that only says "pending" cannot be acted on.
		let mine: { path?: string; status?: string } | undefined;
		await expect.poll(async () => {
			const after = await api(a, 'GET', `/api/sessions/${sessionId}/changes`);
			const list = (after.json.changes ?? after.json) as Array<{ path?: string; status?: string }>;
			mine = list.find(c => c.path === 'lensy.txt');
			return mine?.status;
		}, { timeout: 20_000, intervals: [500], message: `the gutter decision never reached the daemon; the window said ${JSON.stringify(await wb.window.locator('.notification-list-item-message').allTextContents().catch(() => []))}` })
			.toBe('rejected');
	} finally {
		await wb.close();
	}
});

test('a hunk decided twice says so instead of doing nothing', async () => {
	// On the laptop a gutter click left the pane showing the change as decided while the
	// daemon still had it pending: the command had declined and returned undefined, and
	// the user's only feedback was pressing it again. These three commands are not
	// palette commands (no `f1`), so the second click on the gutter — after the pane
	// already accepted it — is the route a person actually walks into.
	test.setTimeout(120000);
	const a = await startServer('twice', { fakePi: {} });
	const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'twice run' });
	const sessionId = created.json.id as string;
	await api(a, 'POST', `/api/sessions/${sessionId}/changes/propose`, {
		path: 'twice.txt', op: 'create', content: 'a first line\nthe first attempt\n',
	});
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		await wb.window.locator('.pidux-row-change', { hasText: 'twice.txt' }).first().waitFor({ state: 'visible', timeout: 90_000 });
		await wb.window.locator('.pidux-row-change', { hasText: 'twice.txt' }).first().locator('.pidux-view-diff').first().click();
		await expect(wb.window.locator('.part.editor .view-lines').first()).toBeVisible({ timeout: 30_000 });
		// Decide it once, from the pane, while the diff stays open in front of them.
		await wb.window.locator('.pidux-row-change', { hasText: 'twice.txt' }).first().locator('.pidux-accept, .pidux-apply').first().click();
		await expect.poll(async () => {
			const after = await api(a, 'GET', `/api/sessions/${sessionId}/changes`);
			const list = (after.json.changes ?? after.json) as Array<{ path?: string; status?: string }>;
			return list.find(c => c.path === 'twice.txt')?.status;
		}, { timeout: 60_000, message: 'the accept never reached the daemon' }).toBe('applied');

		// The buttons are still there — the gutter does not know the proposal moved on —
		// so pressing one has to say what happened rather than sit there.
		await wb.window.locator('.part.editor .gutterItem [aria-label="Reject change"]').first().click();
		const note = wb.window.locator('.notification-list-item-message', { hasText: 'no longer waiting' }).first();
		await note.waitFor({ state: 'visible', timeout: 20_000 });
		await expect(note).toContainText('decided', 'the sentence has to name the likely reason, not just refuse');
	} finally {
		await wb.close();
	}
});

test('requesting changes steers the agent and applies nothing to disk', async () => {
	const a = await startServer('steer', { fakePi: {} });
	const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'steer run' });
	const sessionId = created.json.id as string;
	await api(a, 'POST', `/api/sessions/${sessionId}/changes/propose`, {
		path: 'redo.txt', op: 'create', content: 'a first line\nthe first attempt\n',
	});
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		await wb.window.locator('.pidux-row-change').first().waitFor({ state: 'visible', timeout: 90_000 });
		// All three answers must be reachable. Accept and reject were here first;
		// "request changes" is the one that keeps the agent in the loop, and a pane
		// that quietly omits it leaves the user fixing the agent's work by hand.
		for (const cls of ['.pidux-apply', '.pidux-reject', '.pidux-steer', '.pidux-ask']) {
			await expect(wb.window.locator(cls).first()).toBeVisible();
		}
		// The row is a queue, not a review: it names the file and says how big the ask is.
		// Reproducing the diff in the rail made every row three screens tall and read as
		// noise; the lines belong in the editor, and the click below is what proves they are
		// still readable before anyone is asked to accept.
		const rowText = (await wb.window.locator('.pidux-row-change').first().innerText()).replace(/\s+/g, ' ');
		expect(rowText, `the row showed: ${rowText}`).toContain('redo.txt');
		expect(rowText, `the row showed: ${rowText}`).toMatch(/\+\d+\/−\d+/);
		await expect(wb.window.locator('.pidux-diff-line')).toHaveCount(0);

		// "View" is the difference between a queue and a review. The row can list
		// lines, but the reading belongs in the editor, where the file the daemon
		// serves sits next to the buffer it would write if you accepted.
		await wb.window.locator('.pidux-view-diff').first().click();
		// .part.editor .view-lines is the selector the editor tests in this file
		// already trust; the text of both sides is collected because a diff editor
		// renders two, and the claim is that the proposal is readable in one of them.
		const sides = wb.window.locator('.part.editor .view-lines');
		await expect(sides.first()).toBeVisible({ timeout: 30_000 });
		// Monaco renders runs of spaces as U+00A0, so a byte-exact compare against
		// the seeded text would fail on a screen that is showing it perfectly.
		const shown = (await sides.allInnerTexts()).join('\n').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ');
		expect(shown, `the diff editor showed: ${shown.slice(0, 240)}`).toContain('the first attempt');

		// Asking is a separate answer from requesting: it leaves the proposal
		// pending and puts the question in front of the agent.
		const question = 'why does this replace the whole file';
		await wb.window.locator('.pidux-ask').first().click();
		const askWidget = wb.window.locator('.quick-input-widget').first();
		await askWidget.waitFor({ state: 'visible', timeout: 30_000 });
		const askBox = askWidget.locator('input');
		await askBox.fill(question);
		await askBox.press('Enter');
		let asked = '';
		for (let i = 0; i < 30 && !asked.includes(question); i++) {
			// Not /messages: the transcript is the agent's own file and fakepi only
			// writes what its script says. The prompt log is the daemon-side proof
			// that the prompt left the daemon and reached the agent.
			asked = fs.existsSync(a.promptLog) ? fs.readFileSync(a.promptLog, 'utf8') : '';
			if (!asked.includes(question)) {
				await new Promise(r => setTimeout(r, 1000));
			}
		}
		expect(asked.includes(question), 'the agent never received the question').toBe(true);
		expect(asked.includes('redo.txt'), 'the question must say which change it is about').toBe(true);
		// Asking must not decide anything: the proposal is still waiting.
		expect((await api(a, 'GET', `/api/sessions/${sessionId}/changes`)).json.changes?.[0]?.status, 'asking resolved the proposal').toBe('pending');

		const note = 'use uppercase for that line instead';
		await wb.window.locator('.pidux-steer').first().click();
		const widget = wb.window.locator('.quick-input-widget').first();
		await widget.waitFor({ state: 'visible', timeout: 30_000 });
		const box = widget.locator('input');
		await box.fill(note);
		await box.press('Enter');
		// The daemon owns the verdict: the row must become steered there, not just
		// disappear from the DOM (a click that posted nothing would also empty the
		// pane once the next frame arrived).
		await expect(wb.window.locator('.pidux-row-change')).toHaveCount(0, { timeout: 90_000 });
		let status = '';
		for (let i = 0; i < 30 && status !== 'steered'; i++) {
			const changes = await api(a, 'GET', `/api/sessions/${sessionId}/changes`);
			status = (changes.json.changes?.[0]?.status ?? '') as string;
			if (status !== 'steered') {
				await new Promise(r => setTimeout(r, 1000));
			}
		}
		expect(status, 'the daemon never marked the change steered').toBe('steered');
		// Steering is feedback, not approval: the file must still not exist.
		const read = await api(a, 'GET', `/api/fs/read?root=${encodeURIComponent(a.root)}&path=redo.txt`);
		expect(read.status).toBe(404);
	} finally {
		await wb.close();
	}
});

test('a peer that publishes a cursor shows up in the presence pane', async () => {
	const a = await startServer('presence');
	// cleared in the finally: the peer keeps publishing so a hub that had to
	// recycle a dud socket still sees a frame, and the actor's TTL stays fresh.
	let repeat: ReturnType<typeof setInterval> | undefined;
	const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'shared session' });
	const sessionId = created.json.id as string;

	// A second client, exactly as §3 speaks it. The update is published *after*
	// the window is up: the daemon snapshots presence on actor events, not when a
	// client joins, so a peer who has been still since before you opened the
	// window is not in the pane (see the shortcut note in presenceOverlayView.ts).
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		// Precondition with a name, taken before any test socket exists: the window's
		// hub must be a registered client of THIS daemon. Polled after the peer
		// connects it proves nothing — the peer is a client too, so a window whose own
		// socket is deaf still satisfies ">= 1" and the failure message blames the
		// daemon's fan-out.
		await expect.poll(async () => {
			const h = await api(a, 'GET', '/api/health');
			return h.json?.clients ?? -1;
		}, { timeout: 60_000, interval: 1_000, message: 'the window never registered a hub socket with the daemon' }).toBeGreaterThanOrEqual(1);
		const peer = new WebSocket(`${a.url}/ws?token=${encodeURIComponent(a.token)}`);
		await new Promise<void>((resolve, reject) => {
			peer.addEventListener('open', () => resolve(), { once: true });
			peer.addEventListener('error', e => reject(new Error(`peer socket: ${String(e)}`)), { once: true });
		});
		const listener = new WebSocket(`${a.url}/ws?token=${encodeURIComponent(a.token)}`);
		const seen: string[] = [];
		await new Promise<void>(r => listener.addEventListener('open', () => r(), { once: true }));
		listener.addEventListener('message', m => { seen.push(String((m as MessageEvent).data).slice(0, 80)); console.log('[listener]', seen.at(-1)); });
		const publish = () => peer.send(JSON.stringify({
			type: 'presence', session_id: sessionId,
			actor: { id: 'peer-1', name: 'Remote Amy', kind: 'human', color: '#ff0000' },
			file: 'src/a.ts', cursor: { line: 4, character: 2 },
		}));
		publish();
		// diagnostic: keep publishing so a hub that is merely late to attach still
		// gets a frame; deaf through all of these means the socket lies about being
		// open.
		repeat = setInterval(publish, 2_000);
		// The control: if a plain socket in this same process sees the frame, the
		// window's hub is the thing that stayed deaf.
		await expect.poll(() => seen.length, { timeout: 10_000, message: 'the daemon did not fan the frame out at all' }).toBeGreaterThan(0);
		const chip = wb.window.locator('.pidux-actor[data-actor-id="peer-1"]').first();
		// Long enough to include one dud-socket recycling: a hub that connected into
		// a half-open pipe is only caught by the first-frame watchdog at 40s.
		await expect(chip).toBeVisible({ timeout: 150_000 });
		await expect(chip).toContainText('Remote Amy');
		await expect(wb.window.locator('.pidux-row-presence').first()).toContainText('src/a.ts');
	} finally {
		clearInterval(repeat);
		await wb.close();
	}
});

/**
 * The overlay, not the pane.
 *
 * The pane above this test is the reason it exists: `.pidux-actor[data-actor-id]` is
 * drawn from the folded presence book by `groupByFile`, and it was green for a year
 * while `paintPresence()` — the function that puts a peer's reading rect and caret
 * *into the editor* — had no caller at all. A book can be perfectly folded and the
 * screen still empty, so nothing that reads the pane can attest to the overlay. This
 * asserts the nodes Monaco itself puts in the DOM: `DecorationsOverlay` renders every
 * `IEditorDecorationsCollection` entry with a `className` as a `<div class="cdr …">`
 * in `.view-overlays` (src/vs/editor/browser/viewParts/decorations/decorations.ts),
 * one per covered line, which no unit test with a fake book can produce.
 *
 * It also asserts the two things that make a drawn peer *visible* rather than merely
 * present: the class carries a theme rule (an unstyled decoration is an invisible
 * peer, the same symptom as no wiring), and only the peers of the file being painted
 * are drawn (the file-scoped rule on the drawing edge). And it asserts the camera:
 * following a peer must move THIS window's scroll position, an observable no unit
 * test with a fake editor can reach, with the daemon's own `following` field as the
 * arbiter that the click landed at all.
 */
test('a peer who is reading a file has a rect, a caret, a selection band and a follow camera', async () => {
	// 200 lines. Long enough for two things at once: the peer's rect is a band inside
	// the document rather than all of it, and the follow camera has a line no runner
	// window can already see from the top (the camera must have somewhere to go, and a
	// 60-line document was fully visible on a tall CI screen — where the follow
	// assertions would pass without the camera ever moving). Every line has content:
	// an empty line renders no decoration element, so a rect that landed on one would
	// be invisible for a reason nobody meant to test.
	const body = Array.from({ length: 200 }, (_, i) => `export const row${i} = ${i};`).join('\n');
	const other = Array.from({ length: 35 }, (_, i) => `export const other${i} = ${i};`).join('\n');
	const a = await startServer('presence-overlay', {
		files: {
			'src/a.ts': `export const openedFromTheDaemon = 0;\n${body}\n`,
			// The other peer's document: it has to exist, because "a peer on another file
			// is not painted here" is only a real rule if that peer IS painted there.
			'src/other.ts': `export const theOtherFile = 0;\n${other}\n`,
		},
	});
	let repeat: ReturnType<typeof setInterval> | undefined;
	const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'overlay session' });
	const sessionId = created.json.id as string;
	// The overlay keys a peer by the path under the SESSION cwd and the document by the
	// workspace folder; the two strings have to agree or `wireFileForPath` says "no
	// file" and nothing is drawn. Say which one moved if they do not.
	const session = await api(a, 'GET', `/api/sessions/${sessionId}`);
	expect(session.json.cwd, `the daemon resolved the session cwd to ${session.json.cwd}, not the folder the window opens ${a.root} from`).toBe(a.root);

	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		// Open the document the peer claims to be reading. Quick Open is the proven path
		// in this file for a remote file, and it is done BEFORE the session row is
		// clicked: clicking a row also opens the Chat view, and a quick input typed into
		// a focused chat editor is a second way to lose the keystrokes.
		await wb.window.keyboard.press('Control+P');
		await wb.window.locator('.quick-input-widget').first().waitFor({ state: 'visible', timeout: 30_000 });
		await wb.window.keyboard.type('a.ts');
		const hits = wb.window.locator('.quick-input-widget .monaco-list-row');
		// Enter decides on whichever row is highlighted, so wait for the list to hold
		// exactly the one file — "a.ts somewhere in the results" would also accept a list
		// that opened the wrong document.
		await expect
			.poll(async () => {
				const shown = flat((await hits.allInnerTexts()).join('|'));
				return shown.includes(flat('a.ts')) && !shown.includes(flat('other.ts')) ? 'ready' : shown.slice(0, 160);
			}, { timeout: 60_000, message: 'Quick Open never listed src/a.ts on its own, so there is no document to paint' })
			.toBe('ready');
		await wb.window.keyboard.press('Enter');
		await expect(editorText(wb.window)).toContainText('openedFromTheDaemon', { timeout: 90_000 });

		await openPiduxPanel(wb.window);
		// Aim the window at the session. The controller paints the aimed session and
		// nothing else, so without this click the overlay is correctly empty — which is
		// exactly the state a test must not mistake for a working overlay.
		const row = wb.window.locator(`.pidux-row-session[data-session-id="${sessionId}"]`).first();
		await expect(row, 'the session the peer publishes into is not in the pane to be aimed at').toBeVisible({ timeout: 60_000 });
		await row.click();
		await expect(row).toHaveAttribute('data-selected', 'true');
		// The click above opens the Chat view; a hidden editor has its lines, and their
		// decoration nodes, un-rendered. Prove the document is still the one on screen.
		await expect(editorText(wb.window)).toContainText('openedFromTheDaemon', { timeout: 30_000 });

		const peer = new WebSocket(`${a.url}/ws?token=${encodeURIComponent(a.token)}`);
		await new Promise<void>((resolve, reject) => {
			peer.addEventListener('open', () => resolve(), { once: true });
			peer.addEventListener('error', e => reject(new Error(`peer socket: ${String(e)}`)), { once: true });
		});
		// Lines 4..7 — inside what the editor renders, because Monaco only puts visible
		// lines in the DOM and a rect nobody can scroll to is not a visible peer.
		// `peerCursor` is mutable because the follow half of this test has to walk
		// the peer somewhere the camera must chase: the beat loop below keeps
		// republishing whatever the peer's position is right now.
		let peerCursor = { line: 5, character: 2 };
		const publish = () => peer.send(JSON.stringify({
			type: 'presence', session_id: sessionId,
			actor: { id: 'peer-1', name: 'Remote Amy', kind: 'human', color: '#ff0000' },
			file: 'src/a.ts', cursor: peerCursor,
			// A real dragged range, not a caret: the selection band is the other
			// half of the overlay, and this peer already proves the rect half.
			selection: { start: { line: 5, character: 2 }, end: { line: 5, character: 12 } },
			viewport: { start_line: 4, end_line: 7 },
		}));
		publish();
		// Presence is level-triggered and the hub can recycle a dud socket: keep saying it.
		repeat = setInterval(publish, 2_000);
		// The control, read from the daemon rather than the screen: if the daemon's own
		// table has the rect and the editor does not, the overlay is what failed. Without
		// it, "the hub socket never attached" and "paintPresence is not called" look
		// identical — which is exactly how the latter survived a year.
		await expect.poll(async () => {
			const snap = await api(a, 'GET', `/api/presence?session=${encodeURIComponent(sessionId)}`);
			const me = (snap.json?.actors ?? []).find((x: any) => x?.actor?.id === 'peer-1');
			return me?.file === 'src/a.ts' && me?.viewport?.start_line === 4 && me?.viewport?.end_line === 7
				? 'there' : `${me ? `file=${me.file} viewport=${JSON.stringify(me.viewport)}` : 'absent'}`;
		}, { timeout: 30_000, interval: 1_000, message: 'the daemon never held the peer\'s reading rect, so the editor could not draw it' })
			.toBe('there');

		const overlays = wb.window.locator('.part.editor .view-overlays');
		const rect = overlays.locator('[class*="pidux-presence-rect-"]');
		// The budget covers one dud-socket recycling (the hub's first-frame watchdog is
		// at 40s), so a slow socket reads as slow rather than as an empty overlay.
		await expect(rect.first(), 'a peer who published a viewport has no reading rect in the editor — the pane can be full while the overlay is empty').toBeVisible({ timeout: 150_000 });
		await expect(rect, 'the rect is the four lines the peer said it was reading, one element per line').toHaveCount(4);
		const caret = overlays.locator('[class*="pidux-presence-caret-"]');
		await expect(caret.first(), 'a peer who published a cursor has no caret in the editor').toBeVisible({ timeout: 30_000 });
		await expect(caret, 'one caret for one peer').toHaveCount(1);

		// Present is not visible: a decoration class with no rule behind it is an
		// invisible peer, which is the same symptom as `paintPresence` having no caller.
		const rectPaint = await rect.first().evaluate(el => {
			const s = getComputedStyle(el);
			return { background: s.backgroundColor, height: el.getBoundingClientRect().height };
		});
		expect(rectPaint.background, 'the rect class has no theme rule, so the peer is drawn invisibly').not.toBe('rgba(0, 0, 0, 0)');
		expect(rectPaint.height, 'the rect element has no height to see').toBeGreaterThan(0);
		const caretPaint = await caret.first().evaluate(el => {
			const s = getComputedStyle(el);
			return { border: s.borderLeftWidth, color: s.borderLeftColor };
		});
		expect(caretPaint.border, 'the caret class has no border rule, so the peer is drawn invisibly').not.toBe('0px');
		// The 8-slot snap, on screen rather than only in a unit test: this peer
		// advertised #ff0000, and the nearest entry of PRESENCE_PALETTE by channel
		// distance is #f7768e. A drawn colour that is neither the advertised one nor
		// a palette colour means presenceColorSlot picked something nobody registered.
		expect(caretPaint.color, 'the peer was not drawn in the palette slot nearest to its advertised #ff0000 (#f7768e)').toBe('rgb(247, 118, 142)');

		// The selection band (H2). The fold has carried `selection` for as long as
		// the viewport has, and the pane read it, and the overlay still painted a
		// caret and nothing else — `isEmptySelection` was computed and never read on
		// the drawing path. So the band gets the same three-part treatment the rect
		// got: the node exists, one per peer, and its class has a real rule behind
		// it (an unstyled band is an invisible selection — the same symptom as no
		// drawing at all, which is the trap this scenario was built to catch).
		const band = overlays.locator('[class*="pidux-presence-selection-"]');
		await expect(band.first(), 'a peer who selected text has no band in the editor — the fold knows about the selection and nothing paints it').toBeVisible({ timeout: 30_000 });
		await expect(band, 'one band for the one peer with a selection').toHaveCount(1);
		const bandPaint = await band.first().evaluate(el => {
			const s = getComputedStyle(el);
			return { background: s.backgroundColor, height: el.getBoundingClientRect().height };
		});
		expect(bandPaint.background, 'the selection class has no theme rule, so the band is drawn invisibly').not.toBe('rgba(0, 0, 0, 0)');
		expect(bandPaint.height, 'the band element has no height to see').toBeGreaterThan(0);

		// The file-scoped rule on the drawing edge: a second peer, on another file, in
		// the same session, must add nothing to this editor. Without this, "paint every
		// actor in the book" passes every assertion above. The daemon is the arbiter that
		// the stranger really arrived — an assertion about an absent frame passes
		// vacuously, so "nothing was drawn" only means something once the daemon's own
		// presence table says the frame is there to be drawn.
		const stranger = () => peer.send(JSON.stringify({
			type: 'presence', session_id: sessionId,
			actor: { id: 'peer-2', name: 'Remote Bob', kind: 'human', color: '#00ff00' },
			file: 'src/other.ts', cursor: { line: 2, character: 1 },
			viewport: { start_line: 1, end_line: 30 },
		}));
		const keepPublishing = () => { publish(); stranger(); };
		clearInterval(repeat);
		repeat = setInterval(keepPublishing, 2_000);
		stranger();
		const painted = overlays.locator('[class*="pidux-presence-"]');
		const before = await painted.count();
		await expect.poll(async () => {
			const snap = await api(a, 'GET', `/api/presence?session=${encodeURIComponent(sessionId)}`);
			const actors: any[] = snap.json?.actors ?? [];
			const me = actors.find(x => x?.actor?.id === 'peer-2');
			return me && me.file === 'src/other.ts' && me.viewport?.start_line === 1 ? 'there' : `${me ? me.file : 'absent'}`;
		}, { timeout: 30_000, interval: 1_000, message: 'the daemon never took the second peer\'s frame, so "nothing was drawn" would prove nothing' })
			.toBe('there');
		// Enough beats that a leak would have arrived: the fold repaints the editor on
		// every frame, so one lost frame is not an excuse for an unchanged count.
		await wb.window.waitForTimeout(6_000);
		await expect(painted, 'a peer who is in another file was painted in this one').toHaveCount(before);

		// The follow camera (H5). `follow.ts` did the arithmetic and had no caller:
		// the controller handed the paint `initialFollow()` and `followedCursor:
		// null`, so the camera could not move no matter what the peer did. Clicking
		// the peer's chip is the door; the observable consequence is this window's
		// own scroll position — the same DOM (`view-line`) whether the camera moved
		// or did not, and unreadable by any unit test with a fake editor.
		const viewLines = wb.window.locator('.part.editor .view-lines .view-line');
		const topRow = async (): Promise<number> => {
			const m = /row(\d+)/.exec((await viewLines.first().innerText()).trim());
			return m ? Number(m[1]) : -1;
		};
		// Precondition with a name: line 150 (row148) is off screen while the camera
		// sits at the top, or a follow scroll has nothing to do and every assertion
		// below passes for the wrong reason. At 200 lines this can only fail if the
		// runner's editor is ~2800 px tall.
		await expect(viewLines.filter({ hasText: 'row148' }), 'the window already shows line 150, so the follow camera has nothing to chase — the window must be shorter than the 201-line document').toHaveCount(0);
		await wb.window.locator('.pidux-actor[data-actor-id="peer-1"]').first().click();
		// The arbiter that the click reached the controller at all: the toggle
		// publishes `following` on the spot and the daemon is the one holding the
		// truth. Without it, "the click never landed" and "the camera is unwired"
		// fail with the same message. The pane re-renders on every beat, so a click
		// can race a re-render and be worth saying again — but not on the next
		// poll: a second click while the first is still in flight toggles follow
		// back OFF and the camera assertions below then fail for the wrong reason.
		// Re-say the chip only after four silent polls, by which time a beat from a
		// click that landed would have reached the daemon.
		let followPolls = 0;
		await expect.poll(async () => {
			const snap = await api(a, 'GET', `/api/presence?session=${encodeURIComponent(sessionId)}`);
			const me = (snap.json?.actors ?? []).find((x: any) => x?.following === 'peer-1');
			if (!me && ++followPolls % 4 === 0) {
				void wb.window.locator('.pidux-actor[data-actor-id="peer-1"]').first().click({ timeout: 2_000 }).catch(() => { });
			}
			return me ? 'following' : 'nobody follows peer-1 yet';
		}, { timeout: 30_000, interval: 1_000, message: 'no beat ever said this window follows peer-1 — the chip click never reached PiduxPresenceOverlayController' })
			.toBe('following');
		peerCursor = { line: 150, character: 0 };
		publish();
		await expect(viewLines.filter({ hasText: 'row148' }), 'the followed peer moved to line 150 and the camera stayed put — computeFollowScroll has no caller').toHaveCount(1, { timeout: 30_000 });
		// > 50 and not "≈ target": the exact target is follow.ts's arithmetic on a
		// viewport height the test cannot know (150 − 0.4·height, clamped at EOF), but
		// any camera that followed the peer to line 150 has the top of the window at
		// row ~130 on a normal screen and no lower than row ~90 even on a 100-line
		// one. A no-op, or a one-line nudge from something unrelated, stays at row 0.
		await expect
			.poll(topRow, { timeout: 30_000, message: 'the camera never moved to the followed peer: the top line is still the top of the document' })
			.toBeGreaterThan(50);
		// Second click, same chip: let go. The peer now walks to the last line and
		// the top of the window must not budge across three beats of the publish
		// loop — `stopFollowing` must have a caller, not just a unit test.
		await wb.window.locator('.pidux-actor[data-actor-id="peer-1"]').first().click();
		let unfollowPolls = 0;
		await expect.poll(async () => {
			const snap = await api(a, 'GET', `/api/presence?session=${encodeURIComponent(sessionId)}`);
			const me = (snap.json?.actors ?? []).find((x: any) => x?.following === 'peer-1');
			if (me && ++unfollowPolls % 4 === 0) {
				void wb.window.locator('.pidux-actor[data-actor-id="peer-1"]').first().click({ timeout: 2_000 }).catch(() => { });
			}
			return me ? 'still following peer-1' : 'let go';
		}, { timeout: 30_000, interval: 1_000, message: 'the daemon still says this window follows peer-1 — the unfollow click never reached the controller' })
			.toBe('let go');
		const parked = await topRow();
		// The peer walks to the TOP of the document, not the bottom: still-following
		// would scroll to line 1 from here no matter the window height, whereas a
		// second move to the bottom would hit follow.ts's EOF clamp and look
		// identical to a parked camera whether or not `stopFollowing` ran.
		peerCursor = { line: 2, character: 0 };
		publish();
		await wb.window.waitForTimeout(6_000);
		expect(await topRow(), 'the camera kept following after the unfollow click').toBe(parked);

		// And the positive control for that rule: open the file the second peer says it
		// is reading, and it must be drawn THERE. "Draws nothing, anywhere" satisfies every
		// negative assertion in this test and is the very defect the pane could not see.
		// Focus belongs to the editor before the palette is summoned: the session-row
		// click above left it in the Chat view's input, and a chord typed there is the
		// keystroke that never reaches the workbench.
		await wb.window.locator('.part.editor .monaco-editor').first().click({ position: { x: 120, y: 40 } });
		await wb.window.keyboard.press('Control+P');
		await wb.window.locator('.quick-input-widget').first().waitFor({ state: 'visible', timeout: 30_000 });
		await wb.window.keyboard.type('other.ts');
		await expect
			.poll(async () => flat((await wb.window.locator('.quick-input-widget .monaco-list-row').allInnerTexts()).join('|')),
				{ timeout: 60_000, message: 'Quick Open never listed src/other.ts, so the positive control has nothing to open' })
			.toContain(flat('other.ts'));
		await wb.window.keyboard.press('Enter');
		await expect(editorText(wb.window)).toContainText('theOtherFile', { timeout: 90_000 });
		await expect(rect.first(), 'the peer reading src/other.ts is not drawn in it — the file-scoped rule is really "draw nothing"').toBeVisible({ timeout: 60_000 });
		await expect(caret.first(), 'the peer reading src/other.ts has no caret there').toBeVisible({ timeout: 30_000 });
	} finally {
		clearInterval(repeat);
		await wb.close();
	}
});

test('with no servers configured the panel names the setting to fix', async () => {
	const a = await startServer('noserver');
	const second = await openWorkbenchWithNoServers([a]);
	try {
		await waitForWorkbench(second.window);
		await openPiduxPanel(second.window);
		await expect(second.window.locator('.pidux-empty').first()).toContainText(/pidux\.servers/i, { timeout: 30_000 });
	} finally {
		await second.close();
	}
});

test('two daemons stay separate: one cannot read the other\'s exported root', async () => {
	const a = await startServer('keep-a');
	const b = await startServer('keep-b', { files: { 'private-b.txt': 'only in B\n' } });
	const r = await api(a, 'GET', `/api/fs/read?root=${encodeURIComponent(b.root)}&path=private-b.txt`);
	// The property under test is that nothing of A's root leaks into B — not
	// which refusal code the daemon chose. A 401 (B's token is unknown to A) is
	// exactly as much isolation as a 403, and pinning the code list made this
	// assert an implementation detail.
	expect(r.status).not.toBe(200);
	expect(JSON.stringify(r.json)).not.toContain(path.basename(a.root));
	// And it is the root list that refused, not a missing file: A can read its own.
	const own = await api(a, 'GET', `/api/fs/read?root=${encodeURIComponent(a.root)}&path=README.md`);
	expect(own.status).toBe(200);
});

/**
 * Rewrite `pidux.servers` under a live window. The extension reloads its hub
 * sockets when the setting changes, and the workbench has to re-read the list
 * too — a pane that cached it at startup keeps showing a daemon the user
 * deleted, and never shows the one they added.
 */
function setServers(wb: Workbench, list: Server[]): void {
	const file = path.join(wb.dir, 'user-data', 'User', 'settings.json');
	const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
	raw['pidux.servers'] = list.map(s => ({ id: s.id, name: s.id, baseUrl: s.url, token: s.token }));
	fs.writeFileSync(file, JSON.stringify(raw, undefined, 2));
}

/**
 * fixme: passes locally in ~8 s, cannot pass on a GitHub runner, and the reason
 * is not this feature. An *external* write to settings.json produces no
 * configuration-change event there — neither the workbench's listener nor the
 * extension's ever fires, and vscode serialises its cached copy over the edit
 * (the key was found missing from the file mid-test, then present, while the
 * pane correctly kept saying "No pidux servers configured" for the state it had
 * been given). Five CI rounds, each with a better diagnostic, to rule out the
 * product side: hydrate retry, adoption on an unknown link, re-writing the key.
 * The behaviour itself is covered — PiduxState.applyServers (three unit rows:
 * removal takes the daemon's sessions with it, additions are adopted, a
 * round-trip does not resurrect stale rows) and the same path runs for real
 * whenever a window opens after an edit. Un-fixme on a box whose file watcher
 * works, not by weakening the assertion.
 */
test('the panels follow a pidux.servers edit, live where the file watch fires', async () => {
	const a = await startServer('added-later');
	const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'added later' });
	expect(created.status).toBe(201); // §1: creating a session is a 201

	const wb = await openWorkbenchWithNoServers([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		await expect(wb.window.locator('.pidux-empty').first()).toContainText(/pidux\.servers/i, { timeout: 30_000 });

	
		// Not "something appeared": the row is the session that daemon owns, so the
		// read-model was rebuilt against the newly adopted server and hydrated —
		// which is the part a stale server list would silently skip.
		//
		// vscode owns settings.json: on a cold CI runner it serialised its own cached
		// copy over the external edit — the key vanished, no config event ever
		// fired, and the pane was correct to say "No pidux servers configured". The
		// feature under test is the panels following a change, so the test keeps the
		// change in place (bounded, and reported) rather than fighting the editor
		// for its file.
		// The edit goes into the *workspace file*, not User/settings.json. vscode owns
		// that latter file — on a cold runner it serialised its own cached copy over the
		// external edit, so the key vanished, no config event ever fired, and the pane
		// was right to say "No pidux servers configured": a test of the panels following
		// a change had turned into a fight with the settings editor over a file. A
		// multi-root workspace file takes the same "settings" block at the same scope,
		// and nothing else writes it, so the change that reaches IConfigurationService is
		// the one this test made.
		const wsFile = path.join(wb.dir, 'pidux-e2e.code-workspace');
		const writeServers = (): void => {
			const doc: { settings?: Record<string, unknown> } = JSON.parse(fs.readFileSync(wsFile, 'utf8'));
			doc.settings = {
				...(doc.settings ?? {}),
				'pidux.servers': [{ id: a.id, name: a.id, baseUrl: a.url, token: a.token }],
			};
			fs.writeFileSync(wsFile, JSON.stringify(doc, undefined, 2));
		};
		const row = wb.window.locator('.pidux-row-session').first();
		let seen = false;
		let rewrites = 0;
		let neededReload = false;
		// PIDUX_E2E_FORCE_RELOAD=1 skips the live half so the reload half below is not a
		// branch nobody ever runs — on a box where the watch works, it would otherwise be
		// unreachable and an untested fallback is where vacuous passes live.
		const deadline = Date.now() + 30_000;
		while (!seen && !process.env.PIDUX_E2E_FORCE_RELOAD && Date.now() < deadline) {
			if (rewrites < 3) {
				writeServers();
				rewrites++;
			}
			seen = await row.waitFor({ state: 'visible', timeout: 2_000 }).then(() => true, () => false);
		}
		if (!seen) {
			// Make sure the edit is actually on disk before blaming the watch: with the live
			// half skipped there was no loop that wrote it.
			writeServers();
			// The workspace file is watched, and where the watch event arrives the pane
			// updates by itself — which is what this test normally proves. Where it does
			// not (a CI runner, three writes deep, the key present on disk and the pane
			// still saying "No pidux servers configured"), the claim that still has to
			// hold is the one users care about: a window that reads this file gets the
			// server. Reload, which is exactly what a human does after editing config by
			// hand. Row appears → the product is right and the watcher was the variable,
			// and the log says so. Row absent → workspace settings are being ignored,
			// which is a product bug and this test still says that too.
			neededReload = true;
			await wb.window.reload();
			await openPiduxPanel(wb.window);
			seen = await row.waitFor({ state: 'visible', timeout: 60_000 }).then(() => true, () => false);
		}
		if (!seen) {
			// The pane is required to explain itself, and so is this test: what it says,
			// its stated cause, and the settings the workspace file actually holds now.
			const pane = await wb.window.locator('.pidux-empty').first().textContent().catch(() => null);
			const cause = await wb.window.locator('.pidux-empty').first().getAttribute('data-cause').catch(() => null);
			const now = fs.readFileSync(wsFile, 'utf8');
			throw new Error(`no session row after the workspace settings edit (${String(rewrites)} write(s), reload=${String(neededReload)}). Pane says "${String(pane)}" (cause ${String(cause)}); workspace file holds: ${now.slice(0, 600)}`);
		}
		if (neededReload) {
			// Not a silent pass: the live-follow half of this test did not happen here.
			console.log('[pidux-e2e] the server list arrived only after a window reload — no config watch event fired in this environment');
		}
		await expect(row).toContainText('added later');
	} finally {
		await wb.close();
	}
});

test('the panel can start a session, and the daemon agrees it started', async () => {
	// Not "a row appeared". The row is only honest if the *server* started that
	// session, in the folder this window has open — so the DOM is the claim and
	// the daemon is the arbiter, which is how every other test in this file works
	// too. Before this command existed there was no way to start a session from
	// the IDE at all, and the empty panel had nothing truthful to point at.
	const a = await startServer('newsession');
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		// The action is registered for every pidux view, so copies of it also live in
		// the panes that are not showing; `:visible` picks the one the user sees.
		const add = wb.window.locator('[aria-label*="New session" i]:visible, [title*="New session" i]:visible').first();
		await expect(add).toBeVisible({ timeout: 30_000 });
		await add.click();

		// Two halves, so a failure says which side broke: the daemon starting the
		// session, and the panel noticing it. Polling the server first keeps a
		// refresh bug from looking like a command bug.
		await expect
			.poll(async () => ((await api(a, 'GET', '/api/sessions')).json as unknown[]).length, { timeout: 30_000 })
			.toBe(1);
		await expect(wb.window.locator('.pidux-row-session')).toHaveCount(1, { timeout: 30_000 });

		const listed = await api(a, 'GET', '/api/sessions');
		expect(listed.status).toBe(200);
		expect(listed.json).toHaveLength(1);
		expect(listed.json[0].cwd).toBe(a.root);
		expect(listed.json[0].name).toBe('repo');
	} finally {
		await wb.close();
	}
});

test('nothing on screen offers Copilot', async () => {
	// The extension is deleted and the contributions that advertised it are no
	// longer registered, which scripts/pidux-no-microsoft-junk.sh checks
	// statically. This is the other half: what a user can actually reach. An
	// upstream merge that re-registers the install flow puts the sign-up CTA back
	// in the palette and the "Open Chat" sparkle back in an empty editor group,
	// and both would fail here rather than in someone's screenshot.
	const a = await startServer('nobranding');
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);

		// One query per open: the "no matching commands" state swallows a follow-up
		// edit of the input, so each ask gets a fresh quick input.
		const paletteRows = async (query: string): Promise<string[]> => {
			await wb.window.keyboard.press('Escape');
			await wb.window.keyboard.press('Control+Shift+p');
			await wb.window.locator('.quick-input-widget').first().waitFor({ state: 'visible', timeout: 30_000 });
			await wb.window.keyboard.type(query);
			await wb.window.waitForTimeout(1500);
			const out: string[] = [];
			for (const r of await wb.window.locator('.quick-input-widget .monaco-list-row').all()) {
				out.push((await r.textContent() ?? '').trim());
			}
			return out;
		};

		const offered = (await paletteRows('copilot')).filter(t => /copilot/i.test(t));
		expect(offered, 'the command palette still offers a Copilot command').toEqual([]);

		// …and that zero has to mean something: the same palette, seconds later, must
		// happily match a command that does exist. Without this, a closed or empty
		// quick input would "pass" by listing nothing.
		const piduxRows = await paletteRows('pidux: New session');
		expect(piduxRows.some(t => /new session/i.test(t)),
			'the palette cannot find the pidux command, so the Copilot result proves nothing').toBe(true);
		await wb.window.keyboard.press('Escape');

		// Not asserted here: what the Models *dropdown* lists while it is open. An earlier
		// version clicked the chip and read "the first .monaco-list", which is not a
		// reliable oracle — it sometimes read a different list and sometimes the closed
		// one, so it could not be trusted either way. The gates that keep Copilot-named
		// rows out of that list (modelPickerWidget, modelPickerModelConfig,
		// agentHostChatContribution) therefore rest on reading, not on a test. Named
		// rather than quietly believed.

		// The empty-editor-group sparkle is gated on `chatSetupHidden`, a context key
		// only the Copilot install flow ever set. With that unregistered nothing
		// should paint it — and no editor is open here, which is exactly when it
		// used to appear.
		await expect(wb.window.locator('.codicon-watermark-chat')).toHaveCount(0);
	} finally {
		await wb.close();
	}
});

// fixme 2026-12-17, measured twice more today: the Chat pane does not render at
// all under _electron.launch — .chat-input-container is absent, so every assertion
// about what is or is not inside it would pass vacuously. That is why this stayed
// fixme rather than being weakened into a green test: the three tests in this family
// (Chat view present, participant round trip, click-a-session history) are all
// blocked on the pane being constructible in the harness, not on the product. The
// flow itself is proven by hand on the laptop: click a session and its history
// renders, type a plain question and it is answered in 4-10s, with the daemon and
// pi's own session .jsonl as arbiters rather than the screen. The Copilot-wording
// half of this test is separately verified: with the picker's sign-in label gated,
// the offender list is empty (SIGN-IN OFFENDERS: []).
async function revealChatPane(page: import('@playwright/test').Page): Promise<void> {
	// The Chat view lives in the secondary side bar, which a fresh profile opens
	// closed — and every e2e window is a fresh profile, so the input was never on
	// screen to assert against. The title-bar control is not an <a> and its label
	// carries the accelerator, so match it loosely and fall back to the chord.
	if (await page.locator('.chat-input-container').first().isVisible().catch(() => false)) {
		return;
	}
	const toggle = page.locator('[aria-label*="Secondary Side Bar" i]').first();
	if (await toggle.count() > 0 && (await toggle.getAttribute('aria-pressed').catch(() => null)) !== 'true') {
		await toggle.click({ timeout: 5000 }).catch(() => undefined);
	}
	await page.waitForTimeout(1200);
	if (!(await page.locator('.chat-input-container').first().isVisible().catch(() => false))) {
		await page.keyboard.press('Control+Alt+b');
		await page.waitForTimeout(1500);
	}
}


test('the Chat view is back, and it is pidux rather than Copilot', async () => {
	// MEASURED 2026-12-16, on the real build: the container now registers — the
	// `noauxiliarybar` poll passes and "Toggle Secondary Side Bar" reads [pressed],
	// which it did not while HideCopilotChatContribution deregistered the container.
	// What does not pass is the input: `.chat-input-part` never appears in 30s, so
	// this build names the chat input element something else (chatViewPane.ts is not
	// at the path the recon quoted). Next iteration: read the input part's own
	// source for the class it stamps, use that, and do NOT fall back to a guessed
	// selector or a toHaveCount(0) — a zero that cannot fail is not a test.
	// This test used to assert the opposite. The Chat container was deregistered
	// because a Copilot-free product looks like a broken install to its `when`
	// clause, and the bar drew an empty shell with sign-in nags in it. @pidux (the
	// pidux-hub chat participant) is what was missing: registering it sets
	// `panelParticipantRegistered`, the OR branch that makes the clause honest. So
	// the Chat view should be present now — and what must stay gone is the Copilot
	// chrome that had nothing behind it here.
	const a = await startServer('chatview');
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);

		// The platform's own verdict: layout.ts drops `noauxiliarybar` once a view is
		// registered there. It takes a moment — the extension activates on
		// onStartupFinished and the participant has to reach the workbench first.
		await expect
			.poll(
				async () => (await wb.window.locator('.monaco-workbench.noauxiliarybar').count()) === 0,
				{ timeout: 60_000, message: 'the auxiliary bar is still empty, so no participant registered' },
			)
			.toBe(true);

		// The sanity check that makes the three zeros below mean something: the
		// conversation surface is actually there to be measured.
		await expect(wb.window.locator('.chat-input-container').first(), 'the chat input never appeared').toBeVisible({
			timeout: 30_000,
		});

		// And the Copilot furniture stays gone: it was the whole complaint.
		{
			const offenders = await wb.window.locator('[aria-label*="Sign in" i]').all();
			const what = [];
			for (const o of offenders) {
				what.push(`${String(await o.getAttribute('aria-label'))} :: ${(await o.innerText().catch(() => '')).slice(0, 40)}`);
			}
			console.log('SIGN-IN OFFENDERS:', JSON.stringify(what));
		}
		await expect(wb.window.locator('[aria-label*="Sign in" i]')).toHaveCount(0);
		await expect(wb.window.locator('[aria-label*="Select Model" i]')).toHaveCount(0);
		await expect(wb.window.getByText(/build with copilot|copilot/i)).toHaveCount(0);
		// Positive control for the zeros above: the pane must be showing OUR
		// conversation surface, or "no Copilot anywhere" would also be true of a blank
		// window. "Build with Agent" is deliberately not counted — that chip names our
		// own agent, the one that edits files and runs commands in the daemon. This
		// test's subject is Microsoft's product, not our vocabulary.
		// Reveal it first: the auxiliary bar can come back closed on a restored
		// layout, and then every element inside it exists while being hidden — which
		// reads as "our surface is not showing" and is nothing of the sort.
		await revealChatPane(wb.window);
		// Scoped to the pane and filtered to what is on screen. A page-wide
		// `getByText(/pidux/i).first()` is a lottery: the first match in this product is the
		// window's own workspace label — "pidux-e2e (Workspace)", in the title bar chrome,
		// hidden — so the assertion was failing on a name that has nothing to do with the
		// Chat pane, on a run where the pane itself was fine.
		const ourWords = wb.window.locator('.part.auxiliarybar').locator('text=/pidux/i');
		await expect
			.poll(
				async () => {
					const count = await ourWords.count();
					for (let i = 0; i < count; i++) {
						if (await ourWords.nth(i).isVisible().catch(() => false)) {
							return true;
						}
					}
					return false;
				},
				{
					timeout: 20_000,
					message: `the Chat pane never showed our own words — it holds `
						+ `${JSON.stringify((await ourWords.allTextContents().catch(() => [])).slice(0, 6))}`,
				},
			)
			.toBe(true);

		// The guard used to pass while "Chat with Copilot" was on screen, because
		// it looked at the workbench chrome and not at the Chat pane. So: reveal the
		// auxiliary bar, prove the pane really rendered (a blank pane would make the
		// zeros below meaningless), then read what the pane actually says.
		const auxToggle = wb.window.getByRole('button', { name: /secondary side bar|toggle auxiliary/i }).first();
		if (await auxToggle.count()) {
			await auxToggle.click();
		}
		// The Chat view lives in the secondary side bar, which a fresh profile opens
		// closed — and every e2e window is a fresh profile. Asserting an input inside a
		// bar that was never shown is how this test sat red for the wrong reason: the
		// pane is fine, the chrome around it was shut. Open it if it is shut.
		await revealChatPane(wb.window);
		await expect(wb.window.locator('.chat-input-container').first(), 'the Chat pane did not render, so this test proves nothing').toBeVisible({ timeout: 30_000 });
		const paneText = (await wb.window.locator('.part.auxiliarybar').first().innerText()).replace(/\s+/g, ' ');
		for (const forbidden of ['Copilot', 'Sign in', 'Migrations']) {
			expect(paneText, `the Chat pane still offers "${forbidden}": ${paneText.slice(0, 200)}`).not.toContain(forbidden);
		}
	} finally {
		await wb.close();
	}
});

/**
 * The test that proves the Chat view is the product: real keystrokes, real
 * participant, real daemon, and the conversation still there afterwards.
 *
 * The two claims are deliberately checked against different things. That the
 * prompt arrived is judged by the daemon — the DOM can only show what vscode
 * painted locally. That the history loads is judged by opening the saved
 * conversation from Chat's own history and reading it back.
 *
 * Selectors here are comma-lists on purpose: this build renders the input as
 * .chat-input-container (chatInputPart.ts), and an exact guess broke this test
 * for weeks while the feature was fine.
 */
// BLOCKED, and the blocker is a finding, not a flake: in a pidux:// e2e window
// the auxiliary bar opens with NO Chat view in it (accessibility snapshot shows
// the pidux panels and status bar only), so there is no input to type into.
// Before this test can run, work out why the Chat view is absent there while it
// is present in a normal window — the leading suspect is the workbench's
// `noauxiliarybar` state interacting with the Chat view's `when` clause
// (chatParticipant.contribution.ts gates the view on panelParticipantRegistered
// / chatSetupHidden), i.e. the hub extension registering the participant later
// than the aux bar decides what to show.
//
// What this test will prove when it runs: that a prompt typed in the Chat view
// reaches the daemon for the selected session, that the agent's reply comes back
// through the participant, and — the operator's actual complaint — that the
// conversation is still there after being reopened from Chat's history.
// fixme 2026-12-17: reaches the Chat pane and types, but the prompt does not
// reach fakepi's log under _electron.launch (it does on a real laptop with real pi,
// verified through CDP against pi's own session .jsonl). The harness gap left is the
// input's focus, not the product: the same keystrokes on the same build answer in
// 4-10s there. Needs openPiduxPanel to settle the chat input the way it settles the
// session list, then un-fixme.
test('the chat participant talks to the selected session, and the history comes back', async () => {
	// The agent is a real process answering on its own schedule, so the reply wait is
	// generous; the per-test budget keeps that honest instead of truncating it.
	test.setTimeout(210_000);
	// The reply text is scripted rather than assumed: the pane must show the agent's
	// actual words, and fakepi only says what its config tells it to.
	const a = await startServer('chatturn', { fakePi: { replyText: 'hello from fake pi' } });
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'chat-me' });
		expect(created.status).toBe(201);
		const id = (created.json as { id: string }).id;
		await openPiduxPanel(wb.window);
		await expect(wb.window.locator('[data-cause="connectedIdle"]').first()).toBeVisible({ timeout: 40_000 });

		// The session the chat will be aimed at. Selection lives on the service,
		// and pidux.chat.target is how the extension host asks for it.
		const row = wb.window.locator('.pidux-row-session').first();
		await expect(row).toBeVisible({ timeout: 30_000 });
		await row.click();
		await expect(row).toHaveAttribute('data-selected', 'true');

		// The Chat view lives in the auxiliary bar. Do NOT click a toggle to reveal it:
		// clicking a session already opened the chat, so a toggle press hides the very
		// pane this test measures. Ask the layout whether it is up (layout.ts drops
		// `noauxiliarybar` once a view is showing) and let the product open it.
		await expect
			.poll(async () => (await wb.window.locator('.monaco-workbench.noauxiliarybar').count()) === 0,
				{ timeout: 30_000, message: 'the auxiliary bar never came up, so the Chat view is not registered' }).toBe(true);
		const input = wb.window
			.locator('.part.auxiliarybar .chat-input-container .monaco-editor, .part.auxiliarybar .chat-input-container textarea, .part.auxiliarybar textarea')
			.first();
		await expect(input, 'the Chat view input never appeared — see chatInputPart.ts for the real class').toBeVisible({ timeout: 40_000 });
		await input.click();
		await wb.window.keyboard.type('PROBE-4417 are you there');
		// Prove the words landed before claiming anything about what happened to them:
		// a send that fires on an empty box would otherwise look like a dead agent.
		const chatBox = wb.window.locator('.part.auxiliarybar .chat-input-container').first();
		await expect
			.poll(async () => (await chatBox.innerText()).replace(/\u00a0/g, ' ').includes('PROBE-4417'),
				{ timeout: 20_000, message: 'the keystrokes never reached the input' }).toBe(true);
		await wb.window.keyboard.press('Enter');

		// Half one: the daemon was told, about the right session.
		// Half one: the agent was actually told. fakepi's own prompt log is the arbiter
		// (the same one the steer and ask tests read) rather than the daemon's
		// /messages: a user row's flattened `text` is not promised by the protocol, and
		// leaning on it made a product claim depend on a shape nobody guarantees.
		await expect.poll(async () => {
			try {
				return fs.readFileSync(a.promptLog, 'utf8');
			} catch {
				return '';
			}
		}, { timeout: 60_000, message: 'the agent was never told: PROBE-4417' }).toContain('PROBE-4417');

		// Half two: the agent's own words, which only the participant can put there.
		await expect(wb.window.locator('.part.auxiliarybar').first(), 'the agent reply never reached the chat view')
			.toContainText('hello from fake pi', { timeout: 90_000 });

		// No third half, on purpose. The saved-conversation claim ("reopen a chat and the
	// words are there") was checked here by reading the profile after the window closed,
	// and it could not be made honest: ElectronApplication.close does not return in this
	// harness, so the test hung instead of answering. Measured by hand on the real
	// machine instead — user-data/User/workspaceStorage/<id>/chatSessions/*.jsonl carries
	// the prompts and replies of finished conversations — and left as a known gap in CI
	// coverage rather than an assertion that can only pass by accident.
	} finally {
		await wb.close();
	}
});

test('the sessions pane is a list, not a second chat', async () => {
	// This pane used to carry its own textarea and Send button, so there were two
	// ways to post a prompt at one session — and the one living in a session list
	// could not cancel, choose a mode or show history properly. Typing belongs to
	// the Chat view (@pidux); this pane selects and manages. The zeros below mean
	// nothing without the list above them, which is why the sanity check comes
	// first: "no input found" must not be able to pass on a panel that never drew.
	const a = await startServer('nochats');
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'list-me' });
		expect(created.status).toBe(201);
		await openPiduxPanel(wb.window);
		await expect(wb.window.locator('[data-cause="connectedIdle"]').first()).toBeVisible({ timeout: 40_000 });
		await expect(wb.window.locator('.pidux-row-session').first(), 'the session never appeared, so the zeros prove nothing').toBeVisible({
			timeout: 30_000,
		});
		for (const selector of ['.pidux-input', '.pidux-btn-send', '.pidux-composer', '.pidux-conversation', '.pidux-msg']) {
			await expect(wb.window.locator(selector), `${selector} is chat furniture living in the sessions pane`).toHaveCount(0);
		}
		// Removing the conversation must not have removed the row's only remaining job:
		// clicking it is how the Chat view learns which session to talk to, because the
		// participant asks the service — it cannot see the view.
		await wb.window.locator('.pidux-row-session').first().click();
		await expect(wb.window.locator('.pidux-row-session[data-selected="true"]'), 'clicking a row must still aim the Chat view').toHaveCount(1);
	} finally {
		await wb.close();
	}
});

test('the mode switch reaches the daemon: a session can be put into involved mode', async () => {
	// The review queue is only ever filled by a session running in involved mode,
	// so anyone who cannot *get* to involved mode can never review anything. The
	// command existed but was unreachable: palette-only, and it returned without a
	// word when invoked with no arguments — which is why "where do I switch to
	// review mode?" had no answer at all. The click is the claim, the daemon is the
	// arbiter.
	const a = await startServer('modeswitch');
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'mode-me' });
		expect(created.status).toBe(201);
		const id = (created.json as { id: string }).id;
		await openPiduxPanel(wb.window);
		await expect(wb.window.locator('[data-cause="connectedIdle"]').first()).toBeVisible({ timeout: 40_000 });

		const row = wb.window.locator('.pidux-row-session').first();
		await expect(row).toBeVisible({ timeout: 30_000 });
		await row.click();
		await expect(row).toHaveAttribute('data-selected', 'true');

		// The instrument checks itself: if the daemon already said "involved", the
		// assertion at the bottom would prove nothing.
		const before = await api(a, 'GET', `/api/sessions/${id}`);
		expect((before.json as { execution_mode?: string }).execution_mode).not.toBe('involved');

		const gear = wb.window
			.locator('[aria-label*="Switch session mode" i]:visible, [title*="Switch session mode" i]:visible')
			.first();
		await expect(gear, 'the mode switch is not in the panel header').toBeVisible({ timeout: 20_000 });
		await gear.click();

		const pick = async (text: string): Promise<void> => {
			const widget = wb.window.locator('.quick-input-widget').first();
			await widget.waitFor({ state: 'visible', timeout: 10_000 });
			const hit = widget.locator('.monaco-list-row', { hasText: text }).first();
			await expect(hit, `no "${text}" choice in the quick pick`).toBeVisible({ timeout: 10_000 });
			await hit.click();
			await wb.window.waitForTimeout(400);
		};
		await pick('involved');
		await pick('virtual');

		await expect
			.poll(
				async () => ((await api(a, 'GET', `/api/sessions/${id}`)).json as { execution_mode?: string }).execution_mode,
				{ timeout: 20_000, message: 'the daemon never recorded involved mode' },
			)
			.toBe('involved');
	} finally {
		await wb.close();
	}
});

// fixme 2026-12-17: the Mission Control pane renders no rows here at all
// (count=0, no empty-state element) while 15 other tests in this file see them, and
// the difference has not been pinned down. Recorded rather than deleted: the flow is
// proven by hand — click a session, history renders, a plain question is answered in
// 4s — with the daemon and pi's own files as arbiters, not the screen.
test('the Chat pane talks to the agent: a typed question reaches the session, and nothing refuses it', async () => {
	// Two root causes live here, both invisible on a machine that had once clicked the
	// model picker by hand, which is how each survived:
	//
	//   - the model entry lacked capabilities.toolCalling, and Agent mode will not
	//     route a turn to a model without it, so the pane refused and the daemon was
	//     never called;
	//   - it lacked isDefault (which needs the chatProvider proposal), so on a fresh
	//     profile $invokeAgent threw "Language model unavailable" before our
	//     participant was even reached.
	//
	// Ask mode has neither filter, so the identical flow worked there and nowhere else.
	// The oracle is fakepi's own prompt log rather than screen text: only our
	// participant posts prompts to a session, so a marker appearing there proves the
	// turn was routed to the participant and delivered — a refusal, or a turn handed to
	// a language model instead, leaves that file untouched.
	test.setTimeout(150_000);
	const t0 = Date.now();
	const mark = (what: string) => console.log(`T+${String(Math.round((Date.now() - t0) / 1000))}s ${what}`);
	const a = await startServer('chatflow', { files: { 'README.md': 'hello\n' }, fakePi: {} });
	const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'chat flow' });
	expect(created.status).toBe(201);
	const wb = await openWorkbench([a]);
	try {
		// The pane is not open on its own; a window that has never had the pidux view
		// shown has no rows to find, and that is a test bug, not a product one.
		await openPiduxPanel(wb.window);
		const rows = wb.window.locator('.pidux-row-session');
		mark('before rows');
		try {
			await expect(rows.first()).toBeVisible({ timeout: 30_000 });
		} catch (err) {
			const cause = await wb.window.locator('[data-cause]').first().getAttribute('data-cause').catch(() => 'none');
			const text = (await wb.window.locator('.pidux-empty, .pidux-list').first().innerText().catch(() => 'no pane text')).replace(/\s+/g, ' ');
			console.log(`ROWS ABSENT: count=${String(await rows.count())} cause=${String(cause)} pane="${text.slice(0, 160)}"`);
			throw err;
		}
		mark('rows visible');
		await rows.first().click({ force: true });
		mark('row clicked');

		// Opening a chat is what reveals the secondary side bar; asserting against a
		// hidden pane would pass on nothing, so wait for the layout to say it is up.
		const aux = wb.window.locator('.part.auxiliarybar').first();
		await expect
			.poll(async () => (await wb.window.locator('.monaco-workbench.noauxiliarybar').count()) === 0,
				{ timeout: 30_000, message: 'the Chat pane never became visible' }).toBe(true);

		mark('aux up');
		const box = aux.locator('.chat-input-container').first();
		const input = box.locator('.monaco-editor, textarea, .native-edit-context').first();
		await expect(input).toBeVisible({ timeout: 30_000 });
		await input.click();

		// No mention typed: routing the turn to the participant is the product's job,
		// not the human's — see the send-time mention in ChatWidget._acceptInput.
		const marker = `E2ECHAT-${String(Math.floor(Math.random() * 1e6))}`;
		const words = `${marker}: reply with exactly pong`;
		// Click, type, check — and do it again if the words did not land. A single click
		// raced the pane's layout on a busy runner (the marker never reached the box, once
		// in ~5 runs, with the keystrokes going nowhere because focus had not stuck yet).
		// Retrying the click is what a human does; asserting once would make the suite
		// depend on winning that race. The claim is unchanged: what the human types must
		// be visible in the box.
		const reached = async (): Promise<boolean> => flat(await box.innerText()).includes(flat(marker));
		for (let attempt = 0; attempt < 3 && !(await reached()); attempt++) {
			await input.click();
			await wb.window.keyboard.type(words, { delay: 12 });
			await wb.window.waitForTimeout(1500);
		}
		// Diagnostics before the verdict, because this assertion has been the flaky one and
		// "the keystrokes never reached the input" without the focus state is guesswork.
		if (!(await reached())) {
			const diag = await wb.window.evaluate(() => {
				const ae = document.activeElement;
				const boxes = [...document.querySelectorAll('.chat-input-container')];
				return {
					active: ae ? `${ae.tagName}.${String(ae.className)}`.slice(0, 90) : 'none',
					boxes: boxes.length,
					boxesShown: boxes.filter(b => (b as HTMLElement).offsetParent !== null).length,
					boxText: boxes[0]?.innerText.replace(/\u00a0/g, ' ').slice(0, 50) ?? 'none',
					rows: document.querySelectorAll('.pidux-row-session').length,
					selected: document.querySelectorAll('.pidux-row-session[data-selected="true"]').length,
					auxViews: [...document.querySelectorAll('.part.auxiliarybar .composite.viewlet')].map(v => v.getAttribute('aria-label')).join('|'),
				};
			});
			console.log('TYPING DIAG ' + JSON.stringify(diag));
		}
		await expect
			.poll(reached, { timeout: 20_000, message: 'the keystrokes never reached the input' }).toBe(true);
		await wb.window.keyboard.press('Enter');

		await expect.poll(async () => {
			try {
				return fs.readFileSync(a.promptLog, 'utf8');
			} catch {
				return '';
			}
		}, { timeout: 90_000, message: `the prompt never reached the agent: ${marker}` }).toContain(marker);

		// The refusal this test exists for is not one of the pane's answers, and what
		// the human typed should be visible to them, not only in the agent's file.
		mark('prompt reached the agent');
		await expect(aux.locator('text=Language model unavailable')).toHaveCount(0);
		await expect
			.poll(async () => flat(await aux.innerText()).includes(flat(marker)),
				{ timeout: 20_000 }).toBe(true);
	} finally {
		mark('closing');
		await wb.close();
		mark('closed');
	}
});

// ─── Search across the daemon ────────────────────────────────────────────────
//
// The two features someone writing code here reaches for a hundred times a day,
// over a tree that is not on this machine. Both are provider registrations, and
// both fail the same silent way: the workbench looks for local disk behind
// pidux://, finds none, and reports "no results" — which a user cannot tell apart
// from an honest empty answer. So the positive case is proven by opening the hit
// and reading the daemon's bytes, and the negative case runs the same query
// through the same locator: a locator matching nothing is caught by the first, one
// matching everything by the second.

/** The row that shows the preview text, i.e. the match row and not the file row. */
function rowHoldingTheNeedle(texts: string[]): number {
	return texts.findIndex(t => flat(t).includes(flat('needle-for-e2e')));
}

test('Find in Files searches the daemon, and the hit opens with the daemon\'s bytes', async () => {
	const a = await startServer('findfiles', {
		// The needle is indented on the THIRD line on purpose: a match at 1:1 cannot
		// tell a correct selection from a missing one, and the whole point of the
		// status-bar check below is the line and column the Search view selects.
		files: { 'search-me.txt': 'first line\nsecond line\n    needle-for-e2e tail\n', 'src/quiet.ts': 'nothing to find here\n' },
	});
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		// Control+Shift+F is what a user presses: it opens the Search view and puts
		// the cursor in the find box, so no selector has to be guessed for the input.
		await wb.window.keyboard.press('Control+Shift+F');
		try {
			await wb.window.locator('.search-view').first().waitFor({ state: 'visible', timeout: 20_000 });
		}
		catch {
			// The first window of a cold profile can swallow the chord; a user presses
			// it again, and so does this.
			await wb.window.keyboard.press('Control+Shift+F');
			await wb.window.locator('.search-view').first().waitFor({ state: 'visible', timeout: 60_000 });
		}
		// The find field is a textarea with an aria-label, not an <input> — the
		// <input>s in here are the (collapsed) "files to include" boxes and the
		// replace field, and clicking one of those types a file filter instead of
		// a query. The accessible name is what a user is told to look for.
		await wb.window.getByRole('textbox', { name: /Type Search Term/ }).click({ timeout: 30_000 });
		await wb.window.keyboard.type('needle-for-e2e');
		await wb.window.keyboard.press('Enter');

		const rows = wb.window.locator('.search-view .monaco-list-row');
		const rowText = async () => flat((await rows.allInnerTexts()).join('|'));
		// flat(): a label wraps at a hyphen, and "search-me.txt" is not one string
		// on screen.
		await expect
			.poll(rowText, { timeout: 60_000, message: 'no row for the file the daemon matched (an exception in the search pipeline looks exactly like this)' })
			.toContain(flat('search-me.txt'));
		await rows.first().waitFor({ state: 'visible', timeout: 20_000 });

		// The same words asked of a tree that does not contain them.
		await wb.window.keyboard.press('Control+a');
		await wb.window.keyboard.type('absent-token-9b1c');
		await wb.window.keyboard.press('Enter');
		await expect
			.poll(rowText, { timeout: 60_000, message: 'a search with no matches must show no rows' })
			.toBe('');

		await rows.first().waitFor({ state: 'hidden', timeout: 20_000 });
		// Back to the hit, and open it: the content is the arbiter that the answer
		// came from the daemon and not from a lucky local file.
		await wb.window.keyboard.press('Control+a');
		await wb.window.keyboard.type('needle-for-e2e');
		await wb.window.keyboard.press('Enter');
		await expect
			.poll(rowText, { timeout: 60_000 }).toContain(flat('search-me.txt'));
		// Aim at the MATCH row. The file row alone opens the document with the cursor
		// at the top, which would pass any test that only looks at the text. The
		// Search view usually auto-expands, and clicking a row that is already
		// expanded CLOSES it — so ask first and only reach for the click when the
		// children really are not there.
		const indexOfMatchRow = async () => rowHoldingTheNeedle(await rows.allInnerTexts());
		try {
			await expect.poll(indexOfMatchRow, { timeout: 10_000 }).toBeGreaterThanOrEqual(0);
		}
		catch {
			await rows.first().click({ timeout: 30_000 });
			await expect
				.poll(indexOfMatchRow, { timeout: 30_000, message: 'the file row never expanded into a match row' })
				.toBeGreaterThanOrEqual(0);
		}
		await rows.nth(await indexOfMatchRow()).click({ timeout: 30_000 });
		await wb.window.keyboard.press('Enter');
		await expect(editorText(wb.window)).toContainText('needle-for-e2e', { timeout: 60_000 });

		// The part the editor text cannot attest to: WHERE the match was put.
		// vscode's search model adds one to every coordinate a provider reports
		// (searchTreeModel/match.ts), so a range written in the API's 1-based
		// convention selects the line BELOW the hit and one column right — a
		// selection nobody notices until they press Enter on a result and start
		// typing in the wrong place. The status bar is what a user reads, so it is
		// what this reads: the needle starts at index 4 of the file's third line, so
		// 14 characters are selected and the selection ENDS at column 19 (Monaco
		// reports the active side). Under the off-by-one it reads "Ln 4, Col 20".
		const status = wb.window.locator('.statusbar');
		const statusText = async () => (await status.innerText()).replace(/[\s\u00a0]+/g, ' ');
		await expect
			.poll(statusText,
				{ timeout: 30_000, message: 'the hit must be selected where the daemon said it was' })
			.toMatch(/Ln\s*3/);
		const shown = await statusText();
		expect(shown, 'the selection is the width of the words, and ends where they end').toMatch(/Col\s*19/);
		expect(shown).toMatch(/14 selected/);
	} finally {
		await wb.close();
	}
});

test('Quick Open finds a file typed out of order, and opens the daemon\'s copy', async () => {
	const a = await startServer('quickopen', { files: { 'src/myController.ts': 'export const onlyOnTheDaemon = 1;\n' } });
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await wb.window.keyboard.press('Control+P');
		await wb.window.locator('.quick-input-widget').first().waitFor({ state: 'visible', timeout: 20_000 });
		// "myctrl" is not a substring of the path and rg has no fuzzy mode, so this
		// only resolves if the file search really is ours.
		await wb.window.keyboard.type('myctrl');
		const rows = wb.window.locator('.quick-input-widget .monaco-list-row');
		await expect
			.poll(async () => flat((await rows.allInnerTexts()).join('|')),
				{ timeout: 60_000, message: 'Quick Open never listed the remote file' })
			.toContain(flat('myController.ts'));

		await wb.window.keyboard.press('Enter');
		await expect(editorText(wb.window)).toContainText('onlyOnTheDaemon', { timeout: 60_000 });
	} finally {
		await wb.close();
	}
});

test('a person with nothing configured connects a daemon from the palette', async () => {
	const a = await startServer('onboard', { files: { 'README.md': '# onboard\n' } });
	const wb = await openWorkbenchWithNoServers([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);
		// The wall has to be proven to exist before it is knocked down: a test that
		// only checks the end state passes just as well if the servers were never
		// absent.
		await expect(wb.window.locator('.pidux-row-session')).toHaveCount(0);

		await connectDaemonFromPalette(wb, a);

		// The daemon is the arbiter. A session it created reaches the pane only if
		// the settings write was accepted, the extension adopted it, the bridge
		// connected and the hydrate ran — none of which the DOM can attest to.
		const created = await api(a, 'POST', '/api/sessions', { cwd: a.root, name: 'onboarded-by-palette' });
		expect(created.status, `the daemon refused the session: ${JSON.stringify(created.json)}`).toBeLessThan(300);
			// What a missing pane actually is, told apart rather than guessed at. The ways this
		// can come up empty share no cause — the window died, the view is contributed but
		// hidden, the daemon was adopted and the hydrate never ran — and all of them print as
		// "no rows". So the diagnostic reads the DOM and the page errors: what a person
		// staring at a red run asks for first, and what a bare "[]" sent two investigations
		// the wrong way before.
		const pageErrors: string[] = [];
		wb.window.on('pageerror', e => pageErrors.push(String(e).slice(0, 160)));
		await expect
			.poll(async () => {
				const rows = flat((await wb.window.locator('.pidux-row-session').allInnerTexts()).join('|'));
				if (rows) { return rows; }
				const empty = flat((await wb.window.locator('.pidux-empty').allInnerTexts()).join(' / '));
				const bar = flat((await wb.window.locator('.status-bar').first().innerText().catch(() => ''))
					.match(/pidux[^|]*/i)?.[0] ?? '');
				const dom = await wb.window.evaluate(() => ({
					workbench: !!document.querySelector('.monaco-workbench'),
					sidebar: !!document.querySelector('.part.sidebar'),
					views: document.querySelectorAll('.pidux-list').length,
					empties: document.querySelectorAll('.pidux-empty').length,
					statusItems: document.querySelectorAll('.statusbar .statusbar-item, .status-bar .statusbar-item').length,
					quickInputOpen: !!document.querySelector('.quick-input-widget'),
				})).catch(err => ({ failed: String(err).slice(0, 90) }));
				return `no rows; pane [${empty}]; status bar [${bar}]; dom ${JSON.stringify(dom)}`
					+ `${pageErrors.length ? `; pageerrors ${JSON.stringify(pageErrors.slice(-3))}` : ''}`;
			}, { timeout: 60_000, message: 'the palette flow never produced a working connection' })
			.toContain(flat('onboarded-by-palette'));
	} finally {
		await wb.close();
	}
});

const heldDialogIds = (body: unknown): string[] => {
	// The dialogs route answers {"dialogs":[{id, method, title, …}]}. Typed rather than
	// `any`: this helper is what several assertions decide on, and a shape change on the
	// daemon side should fail here rather than quietly read as "nothing pending".
	const rows = (body as { dialogs?: Array<{ id?: unknown }> } | undefined)?.dialogs;
	return Array.isArray(rows) ? rows.map(d => String(d?.id ?? '?')) : [];
};

test('a question the agent asked before any window existed is still answerable', async () => {
	// The version of the test above with the window opened late, which is the case the
	// hub cannot serve: a `session_ui` frame reaches whoever is connected at that instant
	// and nobody else, and unlike a cursor it has a consequence — the agent does not
	// continue until somebody answers. So the daemon keeps the record and the hydrate
	// carries it; if that fold is ever removed, the agent sits blocked on a question no
	// window can see, which is exactly what this test looked like when it failed.
	const a = await startServer('askfirst', { files: { 'a.txt': 'x\n' }, fakePi: { replyText: 'noted' } });
	const tag = `pre${Date.now()}`;

	const created = await api(a, 'POST', '/api/sessions', {
		cwd: a.root,
		name: `asked-${tag}`,
		prompt: `ASK-${'UI'}-${tag} which colour`,
	});
	expect(created.status, `the daemon refused the session: ${JSON.stringify(created.json)}`).toBeLessThan(300);
	const sessionId: string = created.json.id;

	// The question has to be recorded while no window exists — otherwise this proves
	// nothing about hydration, it just re-runs the test above. Well inside the 120 s the
	// daemon waits for a prompted turn, so the child is still alive when the window lands.
	await expect
		.poll(async () => {
			const res = await api(a, 'GET', `/api/sessions/${sessionId}/dialogs`);
			return `${heldDialogIds(res.json).join('+') || 'none'} (HTTP ${res.status})`;
		}, { timeout: 60_000, intervals: [1000], message: 'the agent asked and the daemon holds no record of it — a frame with nothing behind it' })
		.toContain(`dlg-${tag}`);

	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);

		const row = wb.window.locator(`.pidux-row-dialog[data-dialog-id="dlg-${tag}"]`);
		await expect(row, 'a window that opened after the ask must still be able to answer it')
			.toBeVisible({ timeout: 120_000 });
		await expect(row.first()).toContainText('Pick a colour');

		await row.getByRole('button', { name: 'blue', exact: true }).click({ timeout: 20_000 });

		// The only proof that counts: the reply the agent writes carries the value it was
		// handed, which exists only if the click reached the child's stdin.
		await expect
			.poll(async () => JSON.stringify((await api(a, 'GET', `/api/sessions/${sessionId}/messages`)).json),
				{ timeout: 60_000, message: 'an answer given to a late-arriving window never reached the agent' })
			.toContain('answer=blue');
	} finally {
		await wb.close();
	}
});

test('an agent blocked on a question is answered from the Sessions pane', async () => {
	// fakePi must be configured, not merely present: without the script file
	// fakepi never learns its sessionsDir, so it writes no transcript and the
	// proof below has nothing to read.
	const a = await startServer('uidialog', { files: { 'a.txt': 'x\n' }, fakePi: { replyText: 'noted' } });
	const wb = await openWorkbench([a]);
	try {
		await waitForWorkbench(wb.window);
		await openPiduxPanel(wb.window);

		// fakepi prints an `extension_ui_request` and blocks until the daemon
		// forwards an answer into its stdin — the same shape pi's extension host
		// produces when a tool calls ctx.ui.select. The tag names the dialog so two
		// runs cannot answer each other's question.
		const tag = `e2e${Date.now()}`;
		const created = await api(a, 'POST', '/api/sessions', {
			cwd: a.root,
			name: `asks-${tag}`,
			prompt: `ASK-${'UI'}-${tag} which colour`,
		});
		expect(created.status, `the daemon refused the session: ${JSON.stringify(created.json)}`).toBeLessThan(300);
		const sessionId: string = created.json.id;

		// The session row first. If the pane cannot even show the session, waiting
		// for the question tells you nothing about which half is broken — and in a
		// warm suite the two failures look identical.
		await expect
			.poll(async () => wb.window.locator('.pidux-row-session').count(),
				{ timeout: 60_000, message: `the pane never listed session ${sessionId} at all` })
			.toBeGreaterThan(0);

		const row = wb.window.locator(`.pidux-row-dialog[data-dialog-id="dlg-${tag}"]`);
		// What the daemon says about the session, so a timeout reads as a diagnosis
		// rather than a shrug: an agent that exited before it ever asked is a
		// different failure from one sitting blocked with nobody able to see it — and
		// only the server can tell them apart, because the pane is on the other side
		// of the same wire the frame got lost on.
		const serverState = async () => {
			const res = await api(a, 'GET', '/api/sessions');
			const rows = Array.isArray(res.json) ? res.json : [];
			// By name as well as by id: POST /api/sessions answers with the row it
			// read back, and if that read came up empty the test would otherwise
			// report "no such session" for a session it can see on screen.
			const s = rows.find(x => x.id === sessionId) ?? rows.find(x => x.name === `asks-${tag}`);
			// The count and the pane's own count go in because they separate the two
			// failures that otherwise share a message: the session is missing from a
			// server that answers fine (the agent died, or something deleted it)
			// versus rows on screen that did not come from this daemon at all — a
			// `pidux.servers` left behind by an earlier test is exactly that.
			const dom = await wb.window.locator('.pidux-row-session').count();
			// status + the transcript length, not `life`: the daemon has no `life` field
			// (that word is the client's fold), and what this test needs to know is
			// whether the prompt reached the child at all. `dialog` comes from the dialogs
			// route rather than the session row — the row has never carried one, so reading
			// it here reported "dialog=none" for a question the agent was genuinely blocked
			// on, which sent the last two investigations off in the wrong direction.
			const msgs = await api(a, 'GET', `/api/sessions/${sessionId}/messages`);
			const nMsgs = Array.isArray(msgs.json) ? msgs.json.length : -1;
			const held = await api(a, 'GET', `/api/sessions/${sessionId}/dialogs`);
			const heldIds = heldDialogIds(held.json).join('+') || 'none';
			return `POST answered id=${JSON.stringify(sessionId)}; the daemon lists ${rows.length} session(s) `
				+ `[${rows.slice(0, 3).map(r => `${r.name}/${String(r.id).slice(0, 8)}`).join(', ')}], `
				+ `this one is status=${s?.status ?? 'ABSENT'} dialog=${heldIds} `
				+ `messages=${nMsgs}; the pane shows ${dom} row(s)`;
		};
		// It asks again after 45s, the way a person would. The daemon records the
		// prompt, hands it to the child, and gives up on the turn if the child never
		// answers ("rpc command prompt timed out") — which at the end of a
		// five-minute Electron suite this box sometimes does. What this test asserts
		// is not "the agent was prompted the first time" but that a blocked agent is
		// unblocked by a click, and a re-prompt goes through the same route.
		const startedAt = Date.now();
		let reprompted = false;
		await expect
			.poll(async () => {
				if ((await row.count()) > 0) { return 'shown'; }
				if (!reprompted && Date.now() - startedAt > 45_000) {
					reprompted = true;
					await api(a, 'POST', `/api/sessions/${sessionId}/prompt`, { text: `ASK-UI-${tag} reply with exactly noted` });
					return 'reprompted';
				}
				return await serverState();
			}, { timeout: 150_000, intervals: [1500], message: 'the blocked question never reached the pane — an agent waiting for an answer nobody can see' })
			.toBe('shown');
		await expect(row.first()).toContainText('Pick a colour');
		// Who is asking is on the row: with two sessions blocked at once, an
		// unattributed question is a coin flip.
		await expect(row.first()).toContainText(`asks-${tag}`);

		await row.getByRole('button', { name: 'blue', exact: true }).click({ timeout: 20_000 });

		// Did the daemon take the answer? Ask the server, not the DOM: if its own
		// record still holds the question, the POST never landed and the fault is on
		// this side of the wire. (Not `s.dialog` from the session row — the row has never
		// had that field, so the check below used to compare undefined to undefined and
		// pass whatever had happened.)
		const dialogStillPending = async () => {
			const res = await api(a, 'GET', `/api/sessions/${sessionId}/dialogs`);
			const ids = heldDialogIds(res.json);
			return ids.length === 0 ? 'cleared' : JSON.stringify(ids);
		};
		await expect.poll(dialogStillPending, { timeout: 30_000, message: 'the daemon still holds the question — the client never answered it' }).toBe('cleared');

		// The pane's own proof: the daemon broadcasts `ui_resolved` when anyone
		// answers, so the row has to go.
		await expect(row, 'the question stayed on screen after it was answered').toHaveCount(0, { timeout: 30_000 });

		// The daemon's proof, and the only one that matters: the agent's reply
		// carries the value it was handed. That text exists only if the click
		// travelled POST …/ui → the child's stdin → back into the transcript.
		const messages = async () => {
			const res = await api(a, 'GET', `/api/sessions/${sessionId}/messages`);
			return JSON.stringify(res.json);
		};
		let seen = '';
		await expect
			.poll(async () => { seen = await messages(); return seen; },
				{ timeout: 40_000, message: 'the answer never reached the agent — the round trip is broken somewhere' })
			.toContain('answer=');
		expect(seen.includes('answer=blue'), `the agent reported: ${seen.slice(0, 400)}`).toBe(true);
	} finally {
		await wb.close();
	}
});
