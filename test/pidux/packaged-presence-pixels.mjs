/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The presence/terminal PIXEL probe: proof that a peer's reading rect, caret,
// selection band and follow camera actually land on real pixels in the
// *packaged* app, and that the remote terminal is the daemon's own child —
// captured as four screenshots of the shipped window, not asserted from DOM
// counts alone.
//
// Why this exists next to packaged-verify.mjs / real-agent.mjs: those harnesses
// assert panels, transcripts and hunk decisions, and test/e2e/pidux.spec.ts
// asserts the overlay in a dev tree with the hub as a user extension. None of
// them ever put the shipped binaries on screen and looked at the four things
// this probe photographs. "Tested but never called" survived a year here
// (paintPresence had no caller while every unit test passed) — pixel evidence
// from the artifact a tester actually runs is what that class of bug cannot
// hide from. The four PNGs committed under test/pidux/screenshots/ are what
// this script writes; the assertions below are exactly what those images show,
// so the images and this code cannot drift apart.
//
// What it asserts, in order (each pushes a line onto `passed`):
//   1. TALL.md (300 lines, every line says its own number) opens at the top.
//   2. A peer WS frame (Remote Amy, #ff0000) puts a whole-line reading rect on
//      EXACTLY the four lines its viewport claims (wire lines 4..7): the drawn
//      bands tile contiguously from the top of gutter line 4 to the top of
//      gutter line 8 — the gutter is the arbiter because word wrap splits one
//      model line into several rendered rows.  → probe-peer-rect-caret.png
//   3. The caret sits at the top of the cursor's gutter line (wire line 5).
//                                              → same shot as (2)
//   4. A dragged selection paints its own band at the top of gutter line 5,
//      several characters wide (≥3x the caret's width) — a band, not another
//      caret.                            → probe-peer-selection-band.png
//   5. The follow camera: precondition that the window CANNOT already see the
//      whole 300-line file (bottom gutter line < 300 at the top), the chip
//      click reaches the daemon (`following: peer-1` on /api/presence — the
//      arbiter that "the click landed" ≠ "the camera is unwired"), and after
//      the peer moves to line 240 the top rendered row is "line 2xx" AND the
//      top gutter number > 50 AND strictly greater than before. The >50 floor
//      is what makes "camera moved" distinguishable from "everything fits" —
//      same idea as the 200-line doc + topRow > 50 check in pidux.spec.ts, on
//      a file no runner window can show at once.
//                                        → probe-follow-camera-tall.png
//   6. The remote terminal: the palette command opens a `pidux (remote)` shell
//      and `echo ppid=$PPID` echoes THIS probe's spawned daemon pid — the
//      terminal is the daemon's child, on real pixels.
//                                        → probe-terminal-ppid.png
//
// It is a laptop/packaged-only proof, NOT a CI check: it needs the installed
// tarball, the published daemon binary, Xvfb and ImageMagick's `import`. CI
// gates stay deterministic (packaged-verify.mjs, pidux.spec.ts).
//
// Run it against a downloaded build (same env the real-agent runner uses —
// these are the variables /tmp/chatrun.sh exports; run from a directory whose
// node_modules has @playwright/test or playwright-core, e.g. ~/pidux-verify):
//
//   PIDUX_BETA_DIR=~/pidux-verify/beta \
//   PIDUX_APP_DIR=~/pidux-verify/pidux-ide-linux-x64 \
//   PIDUXD_BIN=~/pidux-verify/bin/piduxd-chat \
//   PIDUX_SCALE=2 xvfb-run -a -s "-screen 0 2256x1504x24" \
//     node test/pidux/packaged-presence-pixels.mjs
//
// Before the first screenshot it prints `IDENTITY app` (resources/app/product.json
// commit + version of the tree it is launching) and `IDENTITY daemon` (the
// spawned binary's `version` output + its pid). An image whose build identity
// was not pinned is worthless — a stale tree once passed for a tip build.
//
// Exit code is 0 only when every assertion passed; the last line is
// `PROBE PASS: 4 shots, N assertions` or `PROBE FAIL: <why> (fail shot ...)`.
// Teardown problems (playwright throwing while killing an already-dead app)
// are printed as `teardown warning:` and never change the exit code — a probe
// that exits nonzero after passing every assert gets distrusted and deleted.
const { _electron } = await import('@playwright/test').catch(() => import('playwright-core'));
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const HOME = process.env.HOME;
const BETA = process.env.PIDUX_BETA_DIR || path.join(HOME, 'pidux-verify', 'beta');
const APP = process.env.PIDUX_APP_DIR || path.join(HOME, 'pidux-verify', 'pidux-ide-linux-x64');
const BIN = path.join(APP, 'code-oss');
const DAEMON = process.env.PIDUXD_BIN || path.join(BETA, 'piduxd');
const SCALE = Number(process.env.PIDUX_SCALE || '2');
const TOKEN = 'probe-token';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const shots = [];
const passed = [];
const grab = (name) => {
	const file = path.join(BETA, `${name}.png`);
	execFileSync('import', ['-window', 'root', file]);
	shots.push([name, file]);
	console.log('SHOT', name, '->', file);
};
const fail = (why) => { const file = path.join(BETA, `fail-probe-${shots.length}.png`); try { execFileSync('import', ['-window', 'root', file]); } catch { } throw new Error(`${why} (fail shot ${file})`); };
const ok = (what) => { passed.push(what); console.log('ASSERT', what); };

const freePort = async () => { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; };

// Teardown must never decide the verdict: playwright's Electron teardown can
// throw (app.process() on a closed app) long after the last assertion passed.
let daemon, app, win, peer, keepAlive, proc;

async function probe() {
	const PORT = await freePort();

	const run = fs.mkdtempSync(path.join(BETA, 'probe-'));
	const root = path.join(run, 'repo');
	fs.mkdirSync(root, { recursive: true });
	fs.writeFileSync(path.join(root, 'README.md'), '# probe box\n');
	// A >200-line file so "the camera moved" is visible: each line says its own number.
	const lines = []; for (let i = 1; i <= 300; i++) { lines.push(`line ${String(i).padStart(3, '0')} - probe filler for the follow camera`); }
	lines[136] = 'line 137 - PEER CURSOR SITS HERE';
	lines[239] = 'line 240 - FOLLOWED CURSOR MOVED HERE';
	fs.writeFileSync(path.join(root, 'TALL.md'), lines.join('\n') + '\n');
	execFileSync('git', ['init', '-q', '.'], { cwd: root, stdio: 'ignore' });
	execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' });
	execFileSync('git', ['-c', 'user.email=probe@pidux.local', '-c', 'user.name=pidux probe', 'commit', '-qm', 'seed'], { cwd: root, stdio: 'ignore' });

	const dlog = fs.openSync(path.join(run, 'daemon.log'), 'w');
	// The packaged daemon reads fs_roots ONLY from $XDG_CONFIG_HOME/pidux/config.json;
	// with no file it serves {"roots":[]} and the remote FS provider refuses to list a
	// single file (measured: explorer '!' badge, no /api/fs/list call ever made).
	const piduxCfgDir = path.join(run, 'config', 'pidux'); // matches XDG_CONFIG_HOME in the daemon env below
	fs.mkdirSync(piduxCfgDir, { recursive: true });
	fs.writeFileSync(path.join(piduxCfgDir, 'config.json'), JSON.stringify({ fs_roots: [root] }));
	daemon = spawn(DAEMON, [], { stdio: ['ignore', dlog, dlog], env: {
		...process.env, PIDUX_ADDR: `127.0.0.1:${PORT}`, PIDUX_TOKEN: TOKEN,
		PIDUX_DB: path.join(run, 'pidux.db'), PI_SESSIONS_DIR: path.join(run, 'sessions'),
		PIDUX_ATTACHMENTS_DIR: path.join(run, 'attachments'), PIDUX_PI_BIN: '/bin/false',
		XDG_CONFIG_HOME: path.join(run, 'config'),
	} });
	for (let i = 0; i < 60; i++) { if (await fetch(`http://127.0.0.1:${PORT}/api/health`).then(r => r.ok).catch(() => false)) { break; } await sleep(500); }
	// Pin the launched build before any capture: images from an unidentified
	// tree cannot be cited as evidence for any particular build.
	const product = JSON.parse(fs.readFileSync(path.join(APP, 'resources', 'app', 'product.json'), 'utf8'));
	if (!product.commit) { fail('product.json of the launched app tree has no commit — not a pinned build'); }
	let daemonVer = 'unknown';
	try { daemonVer = execFileSync(DAEMON, ['version'], { encoding: 'utf8', timeout: 10000 }).trim(); } catch (e) { daemonVer = `version subcommand failed: ${e?.message ?? e}`; }
	console.log('IDENTITY app        :', product.commit, 'version', product.version, 'tree', APP);
	console.log('IDENTITY daemon     :', daemonVer, '| pid', daemon.pid, '| binary', DAEMON);
	const call = async (method, p, body) => {
		const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { signal: AbortSignal.timeout(8000), method,
			headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body) });
		const t = await r.text(); return { status: r.status, json: t ? JSON.parse(t) : null };
	};
	const TAG = path.basename(run).replace('probe-', '');
	const created = await call('POST', '/api/sessions', { cwd: root, name: `probe run ${TAG}` });
	if (created.status >= 300) { throw new Error(`session create said ${created.status}`); }
	const sessionId = created.json.id ?? created.json.session?.id;
	console.log('daemon pid          :', daemon.pid, 'session', sessionId);

	const wsFile = path.join(run, 'probe.code-workspace');
	const userDir = path.join(run, 'user-data', 'User');
	fs.mkdirSync(userDir, { recursive: true });
	fs.writeFileSync(path.join(userDir, 'settings.json'), JSON.stringify({
		'pidux.servers': [{ id: 'probe', name: 'probe', baseUrl: `http://127.0.0.1:${PORT}`, token: TOKEN }],
		'workbench.startupEditor': 'none',
		'workbench.welcomePage.experimentalOnboarding': false,
		'workbench.list.smoothScrolling': false,
		'telemetry.telemetryLevel': 'off',
		'update.mode': 'none',
		'workbench.externalUpdates': 'none',
	}, undefined, 2));
	fs.writeFileSync(wsFile, JSON.stringify({ folders: [{ uri: `pidux://probe${root}`, name: 'probe' }] }, undefined, 2));

	app = await _electron.launch({ executablePath: BIN, cwd: run, args: [
		wsFile, '--no-sandbox', '--disable-gpu', '--disable-workspace-trust',
		`--force-device-scale-factor=${SCALE}`, `--user-data-dir=${path.join(run, 'user-data')}`,
		`--logsPath=${path.join(run, 'logs')}`,
		'--disable-updates', '--force-prefers-reduced-motion',
	] });
	// Grab the process handle while the app is alive: playwright's app.process()
	// throws after close, and teardown must not depend on it.
	proc = app.process();
	proc?.stdout?.on('data', b => fs.appendFileSync(path.join(run, 'app.log'), b));
	proc?.stderr?.on('data', b => fs.appendFileSync(path.join(run, 'app.log'), b));
	win = await app.firstWindow();
	win.setDefaultTimeout(25000);
	const consoleNoise = [];
	win.on('console', m => { const t = m.text(); if (/pidux|presence/i.test(t)) { consoleNoise.push(t.slice(0, 200)); } });
	await win.locator('.monaco-workbench').first().waitFor({ state: 'visible', timeout: 60000 });
	console.log('window url          :', win.url().slice(0, 80));
	{
		let status = '';
		for (let i = 0; i < 40; i++) {
			status = await win.locator('.part.statusbar').innerText().catch(() => '');
			if (status && !/no servers/i.test(status)) { break; }
			await sleep(1000);
		}
		console.log('statusbar           :', JSON.stringify(status.replace(/\s+/g, ' ').slice(0, 120)));
		// The hub's own words: which server count did it activate with?
		const walk = (dir, depth) => { let out = []; if (depth > 6 || !fs.existsSync(dir)) { return out; }
			for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) { out = out.concat(walk(p, depth + 1)); } else if (/pidux/i.test(e.name)) { out.push(p); } } return out; };
		for (const f of walk(path.join(run, 'logs'), 0)) {
			console.log('HUBLOG', path.basename(f), ':', fs.readFileSync(f, 'utf8').split('\n').filter(l => /activate|server/i.test(l)).slice(0, 5).join(' || '));
		}
		if (/no servers/i.test(status)) { throw new Error('the hub never connected to the daemon — statusbar still says "no servers"'); }
	}

	const revealPidux = async () => {
		if (await win.locator('.pidux-list:not(:empty), .pidux-empty').first().isVisible().catch(() => false)) { return; }
		for (let i = 0; i < 4; i++) {
			await win.locator('.part.activitybar a[aria-label*="pidux" i]').first().click().catch(() => { });
			if (await win.locator('.pidux-list:not(:empty), .pidux-empty').first().waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) { break; }
		}
	};
	await revealPidux();
	await win.locator('.pidux-row-session', { hasText: `probe run ${TAG}` }).first().waitFor({ state: 'visible', timeout: 60000 });
	console.log('session rows        :', JSON.stringify(await win.locator('.pidux-row-session').allInnerTexts().then(a => a.map(s => s.replace(/\s+/g, ' ').slice(0, 40)))));
	// Aiming the window = clicking the session row (setSelectedSession lives in that click).
	await win.locator('.pidux-row-session', { hasText: `probe run ${TAG}` }).first().click();

	async function runPalette(title) {
		for (let attempt = 0; attempt < 3; attempt++) {
			await win.keyboard.press('Escape').catch(() => { });
			await win.locator('.part.titlebar').first().click({ position: { x: 300, y: 8 }, timeout: 5000 }).catch(() => { });
			await sleep(300);
			await win.keyboard.press('Control+Shift+p');
			const box = win.locator('.quick-input-widget:visible .monaco-inputbox input').first();
			if (await box.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
				await box.fill(title, { timeout: 15000 });
				const wanted = title.replace(/^>\s*/, '').split(':').pop().trim();
				const row = win.locator('.quick-input-widget:visible .monaco-list-row', { hasText: wanted }).first();
				if (await row.waitFor({ state: 'visible', timeout: 15000 }).then(() => true, () => false)) {
					await win.keyboard.press('Enter');
					await win.locator('.quick-input-widget:visible').first().waitFor({ state: 'hidden', timeout: 15000 }).catch(() => { });
					return;
				}
				await win.keyboard.press('Escape').catch(() => { });
			}
		}
		try { execFileSync('import', ['-window', 'root', path.join(BETA, 'fail-palette.png')]); } catch { }
		throw new Error(`palette never ran ${JSON.stringify(title)} (fail-palette.png)`);
	}

	// Open TALL.md: Quick Open first (the FS provider does serve listings), explorer as fallback.
	const tallRow = () => win.locator('.explorer-item, .monaco-list-row', { hasText: 'TALL.md' }).first();
	let opened = false;
	await win.keyboard.press('Escape').catch(() => { });
	await win.locator('.part.titlebar').first().click({ position: { x: 300, y: 8 }, timeout: 5000 }).catch(() => { });
	await win.keyboard.press('Control+p');
	const qo = win.locator('.quick-input-widget:visible .monaco-inputbox input').first();
	if (await qo.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)) {
		await qo.fill('TALL.md', { timeout: 10000 });
		const qrow = win.locator('.quick-input-widget:visible .monaco-list-row', { hasText: 'TALL.md' }).first();
		if (await qrow.waitFor({ state: 'visible', timeout: 20000 }).then(() => true, () => false)) {
			await win.keyboard.press('Enter');
			opened = true;
		}
		await win.keyboard.press('Escape').catch(() => { });
	}
	if (!opened) {
		await runPalette('>View: Show Explorer');
		await sleep(2000);
		// The tree ships collapsed; walk it open with the keyboard the tree itself owns.
		const folder = win.locator('.part.sidebar .monaco-list-row').first();
		await folder.click().catch(() => { });
		await win.keyboard.press('ArrowRight');
		await sleep(800);
		await win.keyboard.press('ArrowRight');
		await sleep(1500);
		const side = await win.locator('.part.sidebar').innerText().catch(() => '(no sidebar)');
		console.log('SIDEBAR text        :', JSON.stringify(side.slice(0, 300)));
		try { execFileSync('import', ['-window', 'root', path.join(BETA, 'fail-explorer.png')]); } catch { }
		const t = tallRow();
		await t.waitFor({ state: 'visible', timeout: 30000 });
		await t.dblclick();
	} else {
		await sleep(1500);
		const seen = await win.locator('.monaco-editor').first().isVisible().catch(() => false);
		if (!seen) { throw new Error('quick-open said Enter but no editor appeared'); }
	}
	await win.locator('.monaco-editor').first().waitFor({ state: 'visible', timeout: 30000 });
	await sleep(1500);
	const gutter = () => win.locator('.margin-view-overlays .line-numbers').allInnerTexts()
		.then(a => a.map(s => parseInt(s, 10)).filter(n => !Number.isNaN(n)));
	const g0 = await gutter();
	console.log('GUTTER open        :', JSON.stringify(g0.slice(0, 3)), '..', JSON.stringify(g0.slice(-2)));
	if (!g0.includes(1)) { fail('the tall file did not open at the top'); }
	ok('TALL.md opened at line 1');

	// ---- the peer ----
	const WS = globalThis.WebSocket ?? (await import('ws')).default;
	peer = new WS(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(TOKEN)}`);
	await new Promise((res, rej) => { peer.addEventListener('open', res, { once: true }); peer.addEventListener('error', e => rej(new Error(`peer ws: ${e}`)), { once: true }); });
	let frame = { file: 'TALL.md', cursor: { line: 5, character: 2 }, viewport: { start_line: 4, end_line: 7 } };
	const beat = () => peer.send(JSON.stringify({ type: 'presence', session_id: sessionId,
		actor: { id: 'peer-1', name: 'Remote Amy', kind: 'human', color: '#ff0000' }, ...frame }));
	beat(); keepAlive = setInterval(beat, 2000);
	await win.locator('.pidux-row-presence', { hasText: 'Remote Amy' }).first().waitFor({ state: 'visible', timeout: 90000 });

	// gutterLineTops: rendered gutter line-number boxes → {model line number → top
	// in page px}. The gutter numbers are the arbiter of which model line a band
	// sits on, immune to wrap and to the font's line height.
	const gutterLineTops = async () => {
		const els = win.locator('.margin-view-overlays .line-numbers');
		const out = new Map();
		for (let i = 0, n = await els.count(); i < n; i++) {
			const b = await els.nth(i).boundingBox();
			const num = parseInt((await els.nth(i).innerText()).trim(), 10);
			if (b && !Number.isNaN(num)) { out.set(num, b.y); }
		}
		return out;
	};
	const seen = async (sel, ms = 60000) => {
		const t0 = Date.now();
		while (Date.now() - t0 < ms) {
			if (await win.locator(sel).count().catch(() => 0) > 0) { return true; }
			await sleep(500);
		}
		return false;
	};
	// Box geometry helpers. Monaco splits a whole-line decoration into one overlay
	// div per covered MODEL line, each positioned at that line's top with the line's
	// height — so "the rect is on the expected line" is checkable against the
	// rendered geometry the screenshot also contains, and the committed PNG and
	// this assertion cannot disagree about where the band is.
	const overlayBoxes = async (cls) => {
		const els = win.locator(`.part.editor .view-overlays [class*="pidux-presence-${cls}-"]`);
		const out = [];
		for (let i = 0, n = await els.count(); i < n; i++) {
			const b = await els.nth(i).boundingBox();
			if (!b) { continue; }
			// Monaco's ViewOverlays duplicates every decoration node into a second
			// .view-overlays container for z-order (measured: 4 rect bands match 8
			// nodes), so identity is the box itself, not the DOM node.
			if (!out.some(u => Math.abs(u.y - b.y) <= 1 && Math.abs(u.x - b.x) <= 1
				&& Math.abs(u.width - b.width) <= 1 && Math.abs(u.height - b.height) <= 1)) { out.push(b); }
		}
		return out.sort((p, q) => p.y - q.y || p.x - q.x);
	};
	// Control first (the e2e's trick): if the daemon's table has the rect and the editor
	// does not, the overlay is what failed — not the socket.
	const snap = await call('GET', `/api/presence?session=${encodeURIComponent(sessionId)}`);
	console.log('daemon control      :', JSON.stringify((snap.json?.actors ?? []).map(x => ({ id: x?.actor?.id, file: x?.file, cursor: x?.cursor, viewport: x?.viewport, following: x?.following }))));
	// Aim hard: the controller paints only for the selected session.
	await win.locator('.pidux-row-session', { hasText: `probe run ${TAG}` }).first().click().catch(() => { });
	console.log('aimed rows          :', await win.locator('.pidux-row-session[data-selected="true"]').count());
	await win.locator('.monaco-editor .view-lines').first().click({ position: { x: 200, y: 60 }, timeout: 5000 }).catch(() => { });
	// (b) rect + caret
	const rectSeen = await seen('.part.editor .view-overlays [class*="pidux-presence-rect-"]');
	if (!rectSeen) {
		const diag = {
			presenceRows: await win.locator('.pidux-row-presence').allInnerTexts().catch(() => []),
			sessionRowsSelected: await win.locator('.pidux-row-session[data-selected="true"]').count().catch(() => -1),
			editorTabs: await win.locator('.tabs-container .tab').allInnerTexts().catch(() => []),
			status: await win.locator('.part.statusbar').innerText().catch(() => ''),
			decorationsAll: await win.locator('[class*="pidux-"]').count().catch(() => -1),
			console: consoleNoise.slice(-12),
		};
		console.log('DIAG rect-miss       :', JSON.stringify(diag, null, 1));
		try { execFileSync('import', ['-window', 'root', path.join(BETA, 'fail-presence.png')]); } catch { }
		fail('no presence rect appeared');
	}
	if (!(await seen('.part.editor .view-overlays [class*="pidux-presence-caret-"]'))) {
		console.log('DIAG caret-miss counts:', JSON.stringify(await win.evaluate(() => ({
			rect: document.querySelectorAll('[class*="pidux-presence-rect"]').length,
			caret: document.querySelectorAll('[class*="pidux-presence-caret"]').length,
			sel: document.querySelectorAll('[class*="pidux-presence-selection"]').length,
		}))));
		try { execFileSync('import', ['-window', 'root', path.join(BETA, 'fail-caret.png')]); } catch { }
		fail('no peer caret appeared');
	}
	// The rect covers exactly the four MODEL lines the peer's viewport claims
	// (wire 4..7). Word wrap splits one model line into several rendered px rows,
	// so the arbiter is the gutter: the bands must tile contiguously from the top
	// of gutter line 4 to the top of gutter line 8 (exclusive end) — the claims
	// of probe-peer-rect-caret.png. The caret sits at the top of gutter line 5.
	{
		const tops = await gutterLineTops();
		const rects = await overlayBoxes('rect');
		const ys = rects.map(b => Math.round(b.y));
		const h = rects[0]?.height ?? 0;
		const wantStart = tops.get(4); const wantEnd = tops.get(8);
		const contiguous = ys.every((y, i) => i === 0 || Math.abs(y - (ys[i - 1] + h)) <= 1);
		if (rects.length < 4 || wantStart === undefined || wantEnd === undefined
			|| Math.abs(ys[0] - wantStart) > 1 || Math.abs(ys[ys.length - 1] + h - wantEnd) > 1 || !contiguous) {
			const diagRects = await win.evaluate(() => [...document.querySelectorAll('.part.editor [class*="pidux-presence-rect-"]')].map(e => {
				const r = e.getBoundingClientRect();
				return { cls: e.className, y: Math.round(r.y), x: Math.round(r.x), w: Math.round(r.width), h: Math.round(r.height), gp: e.parentElement?.parentElement?.className };
			}));
			console.log('DIAG rect boxes      :', JSON.stringify(diagRects));
			console.log('DIAG gutter tops     :', JSON.stringify([...tops.entries()]));
			fail(`the reading rect does not tile gutter lines 4..7 exactly: ${JSON.stringify({ ys, h, wantStart, wantEnd, contiguous })}`);
		}
	}
	ok('peer rect: bands tile gutter lines 4..7 exactly (wrap-aware)');
	const carets = await overlayBoxes('caret');
	if (carets.length !== 1) { fail(`expected exactly one peer caret, saw ${carets.length}`); }
	{
		const tops = await gutterLineTops();
		const want = tops.get(5);
		if (want === undefined || Math.abs(carets[0].y - want) > 1) { fail(`the caret is not on the cursor's line 5: caret y ${carets[0].y}, gutter line 5 top ${want}`); }
	}
	ok('peer caret: one caret on the gutter line 5');
	await sleep(800);
	await grab('probe-peer-rect-caret');

	// (c) selection band — a real dragged range on line 5, its own class and its
	// own width: the claim of probe-peer-selection-band.png is that this is a
	// band (chars 2..12 of one model line, so ~10 glyphs wide where it starts),
	// not a second caret. Width is asserted RELATIVE to the caret because word
	// wrap shortens the first wrapped row of every paragraph below the full width.
	frame = { ...frame, selection: { start: { line: 5, character: 2 }, end: { line: 5, character: 12 } } };
	beat();
	if (!(await seen('.part.editor .view-overlays [class*="pidux-presence-selection-"]'))) {
		console.log('DIAG band-miss:', JSON.stringify(await win.evaluate(() => ({
			sel: document.querySelectorAll('[class*="pidux-presence-selection"]').length,
			rect: document.querySelectorAll('[class*="pidux-presence-rect"]').length,
		}))));
		try { execFileSync('import', ['-window', 'root', path.join(BETA, 'fail-band.png')]); } catch { }
		fail('no selection band appeared');
	}
	const tops1 = await gutterLineTops();
	const bands = await overlayBoxes('selection');
	if (bands.length !== 1) { fail(`expected one selection band on line 5, saw ${bands.length}`); }
	if (tops1.get(5) === undefined || Math.abs(bands[0].y - tops1.get(5)) > 1) { fail(`the selection band is not on the selected line 5: band y ${bands[0].y}, gutter line 5 top ${tops1.get(5)}`); }
	if (bands[0].width < carets[0].width * 3) { fail(`the "selection band" is caret-thin (${bands[0].width}px vs caret ${carets[0].width}px) — a drag must read as a band`); }
	ok(`selection band: one band on the gutter line 5, ${Math.round(bands[0].width)}px wide (≥3x the caret)`);
	await sleep(800);
	await grab('probe-peer-selection-band');

	// (d) follow camera on the tall file — click the Who-is-here chip (that IS the follow door).
	const gBefore = await gutter();
	// Precondition with a name: the window must NOT already show the whole file,
	// or "the camera moved" and "everything fits" are the same picture and the
	// >50 check below would be vacuous. (300 lines is why the file is 300 lines.)
	if (!(gBefore[0] === 1 && gBefore.at(-1) < 300)) {
		fail(`the window already shows lines ${gBefore[0]}..${gBefore.at(-1)} of the 300-line file — the follow camera has nowhere to go; use a taller file or a shorter window`);
	}
	await win.locator('.pidux-row-presence .pidux-actor[data-actor-id="peer-1"]').first().click({ timeout: 10000 });
	// The arbiter that the chip click reached the controller at all — the daemon's
	// `following` field, the same one pidux.spec.ts uses, so "the click never
	// landed" and "the camera is unwired" do not fail with the same message. The
	// pane re-renders on every beat, so re-say the chip only after four silent
	// polls (a second click while the first is in flight would toggle follow OFF).
	let followPolls = 0;
	const t0 = Date.now();
	let following = false;
	while (Date.now() - t0 < 30000 && !following) {
		const s = await call('GET', `/api/presence?session=${encodeURIComponent(sessionId)}`);
		following = (s.json?.actors ?? []).some(x => x?.following === 'peer-1');
		if (!following && ++followPolls % 4 === 0) {
			await win.locator('.pidux-row-presence .pidux-actor[data-actor-id="peer-1"]').first().click({ timeout: 2000 }).catch(() => { });
		}
		await sleep(1000);
	}
	if (!following) { fail('no beat ever said this window follows peer-1 — the chip click never reached the presence controller'); }
	ok('follow chip: the daemon says this window follows peer-1');
	frame = { file: 'TALL.md', cursor: { line: 240, character: 6 }, viewport: { start_line: 235, end_line: 275 } };
	beat();
	let gAfter = gBefore;
	const viewLineTop = async () => (await win.locator('.part.editor .view-lines .view-line').first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
	let topLine = '';
	for (let i = 0; i < 40; i++) { beat(); topLine = await viewLineTop(); gAfter = await gutter(); if (/line 2[0-9][0-9]/.test(topLine)) { break; } await sleep(700); }
	console.log('GUTTER before      :', JSON.stringify(gBefore.slice(0, 3)), '..', JSON.stringify(gBefore.at(-1)));
	console.log('GUTTER after follow:', JSON.stringify(gAfter.slice(0, 3)), '..', JSON.stringify(gAfter.at(-1)));
	console.log('top view-line      :', JSON.stringify(topLine.slice(0, 60)));
	fs.writeFileSync(path.join(BETA, 'probe-camera-evidence.txt'),
		`file TALL.md has 300 lines\nbefore follow top=${gBefore[0]} bottom=${gBefore.at(-1)}\nafter  follow top=${gAfter[0]} bottom=${gAfter.at(-1)}\ntop rendered view-line after follow: ${JSON.stringify(topLine)}\nfollowed cursor line 240\n`);
	// > 50, not "≈ target": the exact target is follow.ts's arithmetic on a
	// viewport height this probe cannot know; any camera that followed the peer
	// to line 240 has the top well past line 50, and a no-op stays at 1.
	if (!/line 2[0-9][0-9]/.test(topLine)) { fail(`the follow camera never moved: top line still ${JSON.stringify(topLine)}`); }
	if (!(gAfter[0] > 50 && gAfter[0] > gBefore[0])) { fail(`the top gutter line is ${gAfter[0]} after following to line 240 — expected > 50 and > the pre-follow ${gBefore[0]} (camera-moved vs everything-fits)`); }
	ok(`follow camera: top row moved ${gBefore[0]} → ${gAfter[0]} (> 50) on the 300-line file`);
	await sleep(800);
	await grab('probe-follow-camera-tall');

	// (a) the remote terminal showing the ppid proof
	await runPalette('>pidux: Open a terminal on the remote folder');
	let termText = '';
	for (let i = 0; i < 30; i++) { termText = (await win.locator('.xterm-rows').first().innerText().catch(() => '')).replace(/\s+/g, ' '); if (termText.trim().length > 0) { break; } await sleep(1000); }
	if (!termText.trim()) { fail('no terminal rows appeared'); }
	await win.locator('.xterm-helper-textarea').first().click({ timeout: 8000 }).catch(() => { });
	await win.keyboard.type('echo ppid=$PPID\n', { delay: 12 });
	for (let i = 0; i < 30; i++) {
		termText = (await win.locator('.xterm-rows').first().innerText().catch(() => '')).replace(/\s+/g, ' ');
		if (termText.includes(`ppid=${String(daemon.pid)}`)) { break; }
		await sleep(1000);
	}
	console.log('TERMINAL text      :', JSON.stringify(termText.slice(-200)));
	if (!termText.includes(`ppid=${String(daemon.pid)}`)) { fail(`terminal never echoed ppid=${daemon.pid}`); }
	ok(`remote terminal: echo ppid=$PPID → ${daemon.pid} (the daemon's own child)`);
	await sleep(800);
	await grab('probe-terminal-ppid');

	if (shots.length !== 4) { fail(`expected 4 screenshots, captured ${shots.length}`); }
	console.log('work kept           :', run);
}

let failure = null;
try {
	await probe();
} catch (e) {
	failure = e;
}

// Teardown: best effort, every step on its own, never fatal — the verdict was
// already decided by the asserts above.
try { if (keepAlive) { clearInterval(keepAlive); } } catch { }
try { peer?.close(); } catch { }
try {
	const closing = app?.close().catch(() => { });
	for (let i = 0; closing && i < 10; i++) {
		const dialog = win?.locator('.monaco-dialog-box, .dialog-box').first();
		if (await dialog?.isVisible().catch(() => false)) {
			await dialog.getByRole('button', { name: /^(Yes|Cancel)$/ }).first().click({ timeout: 5000 }).catch(() => { });
			break;
		}
		await sleep(300);
	}
	await Promise.race([closing, sleep(15000)]);
} catch (e) { console.log('teardown warning    : app.close:', e?.message ?? e); }
try { proc?.kill('SIGKILL'); } catch (e) { console.log('teardown warning    : app process:', e?.message ?? e); }
try { daemon?.kill('SIGKILL'); } catch (e) { console.log('teardown warning    : daemon:', e?.message ?? e); }

if (failure) {
	console.log(`PROBE FAIL: ${failure?.stack?.split('\n')[0] ?? failure}`);
} else {
	console.log(`PROBE PASS: ${shots.length} shots, ${passed.length} assertions`);
}
process.exit(failure ? 1 : 0);
