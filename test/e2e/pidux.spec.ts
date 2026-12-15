/**
 * pidux-ide end-to-end contract scenarios (protocol-v2 §5 + docs/protocol-v2.md).
 *
 * These run the REAL stack: two `piduxd` processes on loopback (one per
 * project root, separate sqlite + sessions dir + token), a Code-OSS workbench
 * opened on a multi-root `pidux://` workspace, and the pi child replaced by
 * the same fake `pi` the Go harness uses (daemon/internal/integration/
 * testdata/fakepi) so no LLM is ever called.
 *
 * ENVIRONMENT (nothing is assumed about the CI box):
 *   PIDUXD_BIN          built daemon binary (default: go build into .cache)
 *   PIDUX_FAKE_PI_BIN   the fake pi child (default: go build of testdata/fakepi)
 *   CODE_OSS_BIN        Code-OSS launch script (default: ./scripts/code.sh)
 * Missing any of them ⇒ the file skips with an explicit reason instead of a
 * false pass. `npm i -D @playwright/test && npx playwright install chromium`
 * in pidux-ide/ first.
 *
 * Ownership: the workbench UI hooks these tests look for live in
 * src/vs/workbench/contrib/pidux/* (agent E) and extensions/pidux-hub (agent D).
 * Where a selector depends on their markup the test states the requirement in
 * the data-testid it asks for — if it is missing, that is a RED(agent D/E)
 * finding for them, not something this file works around.
 */
import { test, expect, type Page } from '@playwright/test';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const REPO = path.resolve(__dirname, '../../..'); // pidux-ide/../..
const timeout = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// stack fixtures
// ---------------------------------------------------------------------------

type Server = {
  url: string;
  token: string;
  cwd: string;
  proc: ChildProcess;
  close: () => Promise<void>;
};

const servers: Server[] = [];
let binPaths: { piduxd: string; fakePi: string; code: string } | null = null;

function buildIfMissing(out: string, pkgDir: string, pkg: string): string {
  if (fs.existsSync(out)) return out;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  execFileSync('go', ['build', '-o', out, pkg], { cwd: pkgDir, stdio: 'inherit' });
  return out;
}

function envReady(): { ok: boolean; why?: string } {
  const go = tryExec('go', ['version']);
  if (!go) return { ok: false, why: 'go toolchain not on PATH' };
  const code = process.env.CODE_OSS_BIN ?? path.join(REPO, 'pidux-ide/scripts/code.sh');
  if (!fs.existsSync(code)) return { ok: false, why: `no Code-OSS launcher at ${code}` };
  return { ok: true };
}

function tryExec(cmd: string, args: string[]): string | null {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8' });
  } catch {
    return null;
  }
}

function git(dir: string, ...args: string[]) {
  execFileSync('git', args, {
    cwd: dir,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'pidux e2e',
      GIT_AUTHOR_EMAIL: 'e2e@example.invalid',
      GIT_COMMITTER_NAME: 'pidux e2e',
      GIT_COMMITTER_EMAIL: 'e2e@example.invalid',
    },
  });
}

/** Start one piduxd with its own db/sessions/token/workdir. */
async function startServer(name: string, opts: { git?: boolean } = {}): Promise<Server> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pidux-e2e-${name}-`));
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'README.md'), `# ${name}\n`);
  fs.writeFileSync(path.join(cwd, 'search-me.txt'), 'needle-for-e2e\n');
  if (opts.git) {
    git(cwd, 'init', '-q', '--initial-branch=main');
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-q', '-m', 'initial');
  }
  const token = `e2e-${name}-${Math.random().toString(16).slice(2)}`;
  const port = 8890 + servers.length; // distinct, loopback only
  const proc = spawn(binPaths!.piduxd, [], {
    env: {
      ...process.env,
      PIDUX_ADDR: `127.0.0.1:${port}`,
      PIDUX_TOKEN: token,
      PIDUX_DB: path.join(dir, 'pidux.db'),
      PI_SESSIONS_DIR: path.join(dir, 'sessions'),
      PIDUX_ATTACHMENTS_DIR: path.join(dir, 'attachments'),
      PIDUX_PI_BIN: binPaths!.fakePi,
      HOME: process.env.PIDUX_E2E_HOME ?? process.env.HOME ?? dir,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const url = `http://127.0.0.1:${port}`;
  // wait for /api/health (unauthenticated by design) rather than a fixed sleep
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.ok) break;
    } catch {
      /* not up yet */
    }
    await timeout(200);
  }
  const s: Server = {
    url,
    token,
    cwd,
    proc,
    close: async () => {
      proc.kill('SIGTERM');
      await timeout(500);
      proc.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  servers.push(s);
  return s;
}

async function api(s: Server, method: string, p: string, body?: unknown) {
  const r = await fetch(s.url + p, {
    method,
    headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
}

/** Open the workbench on a multi-root pidux:// workspace. */
async function openWorkbench(page: Page, roots: { server: Server; rel: string }[]) {
  const ws = {
    folders: roots.map((r) => ({
      // pidux://<host:port>/<root-relative path>?token=… — the URI shape
      // extensions/pidux-hub/remoteFsProvider.ts registers the provider for.
      uri: `pidux://${new URL(r.server.url).host}${r.rel}?token=${r.server.token}`,
      name: path.basename(r.server.cwd),
    })),
  };
  const file = path.join(os.tmpdir(), `pidux-e2e-${Date.now()}.code-workspace`);
  fs.writeFileSync(file, JSON.stringify(ws, null, 2));
  const proc = spawn(binPaths!.code, [file, '--no-sandbox', '--disable-gpu', '--disable-workspace-trust'], {
    env: { ...process.env, PIDUX_E2E: '1' },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  page.on('close', () => proc.kill('SIGKILL'));
  await page.waitForSelector('[data-pidux-connected="true"]', { timeout: 60_000 });
  return proc;
}

test.beforeAll(async () => {
  const ready = envReady();
  test.skip(!ready.ok, `e2e environment unavailable: ${ready.why}`);
  binPaths = {
    piduxd: process.env.PIDUXD_BIN ?? buildIfMissing(path.join(REPO, '.cache/piduxd'), path.join(REPO, 'daemon'), './cmd/piduxd'),
    fakePi:
      process.env.PIDUX_FAKE_PI_BIN ??
      buildIfMissing(path.join(REPO, '.cache/fakepi'), path.join(REPO, 'daemon'), './internal/integration/testdata/fakepi'),
    code: process.env.CODE_OSS_BIN ?? path.join(REPO, 'pidux-ide/scripts/code.sh'),
  };
});

test.afterAll(async () => {
  for (const s of servers) await s.close();
});

// ---------------------------------------------------------------------------
// scenarios
// ---------------------------------------------------------------------------

test('two piduxd instances serve one multi-root workspace and rg search spans both', async ({ page }) => {
  const a = await startServer('a', { git: true });
  const b = await startServer('b', { git: true });
  fs.writeFileSync(path.join(b.cwd, 'other-needle.txt'), 'needle-for-e2e in B too\n');

  await openWorkbench(page, [
    { server: a, rel: '/' },
    { server: b, rel: '/' },
  ]);

  // Both remote roots mounted (agent E: missionControl / explorer integration).
  await expect(page.getByRole('treeitem', { name: /README\.md/ }).first()).toBeVisible({ timeout: 30_000 });

  // Search is the daemon's /api/fs/search (rg --json), per root.
  await page.keyboard.press('Control+Shift+F');
  await page.getByRole('textbox', { name: /search/i }).first().fill('needle-for-e2e');
  await page.keyboard.press('Enter');
  // One result row per server: proves the query went to BOTH daemons, not one.
  await expect(page.getByText('search-me.txt')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('other-needle.txt')).toBeVisible({ timeout: 30_000 });

  // And the servers really are separate: A cannot see B's files.
  const r = await api(a, 'GET', `/api/fs/read?root=${encodeURIComponent(b.cwd)}&path=other-needle.txt`);
  expect([403, 400]).toContain(r.status);
});

test('remote LSP: hover, goto-definition and diagnostics over /api/lsp', async ({ page }) => {
  const a = await startServer('lsp', { git: true });
  const file = path.join(a.cwd, 'main.ts');
  fs.writeFileSync(file, 'export const answer = 42;\nanswer;\n');

  await openWorkbench(page, [{ server: a, rel: '/' }]);
  await page.getByRole('treeitem', { name: 'main.ts' }).first().dblclick();

  // Hover — the fake language server answers with "FAKE-HOVER <uri> <line> <col>".
  await page.locator('.view-lines').getByText('answer', { exact: false }).first().click();
  await expect(page.locator('.monaco-hover')).toContainText('FAKE-HOVER', { timeout: 30_000 });

  // Go to definition stays in the same file (the fake returns line 0).
  await page.keyboard.press('F1');
  await page.getByRole('option', { name: /go to definition/i }).first().click();
  await expect(page.locator('.monaco-editor')).toBeVisible();

  // Diagnostics are pushed by the server as publishDiagnostics and must show
  // as a problem (the fake publishes one per opened document).
  await page.keyboard.press('Control+Shift+M');
  await expect(page.getByText(/fakelsp|fake diagnostic/i).first()).toBeVisible({ timeout: 30_000 });
});

for (const strategy of ['virtual', 'worktree'] as const) {
  test(`auto→involved toggle (${strategy}): propose, apply a hunk subset, reject`, async ({ page }) => {
    const a = await startServer(`involved-${strategy}`, { git: true });
    const target = path.join(a.cwd, 'src/app.ts');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const base = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
    fs.writeFileSync(target, base);

    // A hosted session the workbench can switch modes on.
    const created = await api(a, 'POST', '/api/sessions', { cwd: a.cwd, name: `e2e ${strategy}` });
    expect(created.status).toBe(201);
    const id = created.json.id as string;

    await openWorkbench(page, [{ server: a, rel: '/' }]);

    // Toggle auto → involved through the UI (agent E: piduxChat / missionControl
    // renders the toggle; the daemon call it must make is PUT .../mode).
    await page.getByRole('button', { name: /auto/i }).first().click();
    await page.getByRole('menuitem', { name: /involved/i }).first().click();
    await page.getByRole('menuitem', { name: new RegExp(strategy, 'i') }).first().click();
    await expect.poll(async () => {
      const s = await api(a, 'GET', `/api/sessions/${id}`);
      return `${s.json.execution_mode}/${s.json.involved_strategy}`;
    }, { timeout: 20_000 }).toBe(`involved/${strategy}`);

    // The agent proposes a two-region change; the daemon computes the hunks.
    const proposed = base.replace('line 2', 'APPLIED BY REVIEW').replace('line 17', 'NEVER APPLIED');
    const pr = await api(a, 'POST', `/api/sessions/${id}/changes/propose`, {
      path: 'src/app.ts',
      op: 'edit',
      base_sha256: sha256(base),
      content: proposed,
    });
    expect(pr.status).toBe(200);
    expect((pr.json.hunks ?? []).length).toBeGreaterThanOrEqual(2);

    // Diff workbench shows exactly the daemon's hunks, and per-hunk apply is
    // the only path that touches the file (agent E: diffWorkbench).
    await page.getByRole('treeitem', { name: 'app.ts' }).first().dblclick();
    await expect(page.getByText('APPLIED BY REVIEW').first()).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: /apply hunk/i }).first().click();
    await expect.poll(async () => fs.readFileSync(target, 'utf8'), { timeout: 20_000 }).toContain('APPLIED BY REVIEW');
    expect(fs.readFileSync(target, 'utf8')).not.toContain('NEVER APPLIED');

    // Rejecting the rest leaves the bytes alone.
    const pr2 = await api(a, 'POST', `/api/sessions/${id}/changes/propose`, {
      path: 'src/rejected.ts',
      op: 'create',
      base_sha256: null,
      content: 'should never exist\n',
    });
    expect(pr2.status).toBe(200);
    await page.getByRole('button', { name: /reject/i }).first().click();
    await expect
      .poll(async () => fs.existsSync(path.join(a.cwd, 'src/rejected.ts')), { timeout: 20_000 })
      .toBe(false);
  });
}

test('presence: two windows on one session see each other and the agent', async ({ page, context }) => {
  const a = await startServer('presence', { git: true });
  const created = await api(a, 'POST', '/api/sessions', { cwd: a.cwd, name: 'presence e2e' });
  const id = created.json.id as string;
  const file = path.join(a.cwd, 'note.ts');
  fs.writeFileSync(file, 'export const x = 1;\n');

  await openWorkbench(page, [{ server: a, rel: '/' }]);
  const page2 = await context.newPage();
  await openWorkbench(page2, [{ server: a, rel: '/' }]);

  await page.getByRole('treeitem', { name: 'note.ts' }).first().dblclick();
  await page.locator('.view-lines').first().click();

  // The peer window must render the first window's cursor decoration
  // (agent B publishes presence_update on /ws; agent E renders the overlay).
  await expect(page2.locator('[data-pidux-presence-actor]').first()).toBeVisible({ timeout: 30_000 });

  // A tool call in the session jsonl shows the synthetic agent actor.
  await api(a, 'POST', `/api/sessions/${id}/prompt`, { text: 'write note.ts' });
  await expect(page.locator('[data-pidux-presence-kind="agent"]').first()).toBeVisible({ timeout: 30_000 });
});

function sha256(text: string): string {
  // node's crypto, kept local so the spec needs no deps beyond playwright
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createHash } = require('node:crypto');
  return createHash('sha256').update(text).digest('hex');
}
