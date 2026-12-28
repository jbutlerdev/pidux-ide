# pidux-ide

A `microsoft/vscode` fork: a thin client for one or more
[`piduxd`](https://github.com/jbutlerdev/pidux) daemons. Upstream remote is
`microsoft/vscode`; the working branch is `pidux-ide`.

```sh
git remote -v          # upstream = microsoft/vscode, origin = jbutlerdev/pidux-ide
git fetch upstream && git merge upstream/main
```

## What this fork changes

| path | change |
|---|---|
| `product.json` | `extensionsGallery` → **Open VSX**. Code - OSS ships with no gallery at all, so the extension UI is inert; the Marketplace ToS bars a non-VS-Code client, which makes Open VSX the only legal gallery here. |
| `extensions/pidux-hub/` | the client extension: multi-server hub aggregator, `pidux://` filesystem provider, remote LSP URI bridge, FIM completions, and the bridge that feeds the panels. **Read its README** — the logic and the `vscode` adapters are both done, and `test/pidux/smoke.sh` exercises them in a real extension host against a real daemon. |
| `build/gulpfile.extensions.ts` | one line: compile `extensions/pidux-hub`. |
| `src/vs/workbench/contrib/pidux/` | Mission Control strip, involved-mode diff review, multiplayer presence + follow mode — contributed as a sidebar container with three view panes. It does **no networking**: the workbench runs under CSP `default-src 'none'`, so every frame arrives from the extension host. See its README for the four-command bridge and why. |
| `test/e2e/pidux.spec.ts` | the Playwright suite: real Electron window against one or two real daemons — explorer mount, save-through, all three panes (accept verified by reading the file back over HTTP), two-daemon isolation. |

## Tests that run without a build

Both vendored trees keep their logic vscode-free and run on node alone — no
`node_modules`, no Electron:

```sh
# extension half, from extensions/pidux-hub (what CI runs)
node --experimental-strip-types --import ../../test/pidux/registerTsHooks.mjs \
  --test $(find src -name '*.test.ts' | sort)

# workbench half, from the repo root
node --experimental-strip-types --import ./test/pidux/registerTsHooks.mjs \
  --test $(find test/pidux/unit -name '*.test.ts' | sort)
```

Both need `--import`: the sources import each other with `.js` specifiers (what
the compiler and the workbench loader want), so without that resolver whole
files fail to load and node still reports a green run over the survivors — a
suite can pass while most of it is absent. The workbench half lives in
`test/pidux/unit/`, not beside the code it tests, because the build globs `src/`
itself and dies on `*.test.ts` it was not told about.

313 tests (147 extension, 166 workbench). The rule that keeps them runnable — and the code honest — is that
**no file a test imports may contain `import … from "vscode"`**; the host API
lives in `register.ts` / `pidux.contribution.ts` / the panes, which are thin on
purpose and covered instead by the two harnesses below — because a mock
extension host is what let four real bugs (a wrong URI, a save that overwrote
the winner, a presence frame read from the wrong key, a socket that only
dispatched events) stay invisible behind 313 greens.

`pnpm install` and the build need node 24.22.3 per `.nvmrc`; CI runs
`pnpm install --frozen-lockfile && npm run compile-client` on every push, and
that job — not a mock — is what catches a wrong `vscode` API signature. It also
runs the playwright suite in a real window (`panels e2e`), building `piduxd`
from the pidux repo: for a while "CI green" meant nothing about the panels,
because nothing in CI ever launched one.

For the layer above unit tests there are two harnesses, both self-skipping
without binaries:

```sh
./test/pidux/smoke.sh        # extension host + real daemon; see extensions/pidux-hub/README.md
test/e2e/pidux.spec.ts       # playwright; needs PIDUXD_BIN, PIDUX_FAKE_PI_BIN, CODE_OSS_BIN
```

Every harness spawns its `piduxd` with a private `XDG_CONFIG_HOME` whose
`pidux/config.json` carries `fs_roots` — there is **no environment variable for
roots** (`daemon/internal/config/config.go` reads them only from that file), so an
env-only spawn answers `{"roots":[]}` on `GET /api/fs/roots` and every `pidux://`
folder draws a `!` badge while `/api/fs/list` never fires. That is a product fact a
beta tester meets head-on; BETA.md, "tell it which directories to serve", is the
exact procedure, and a harness that drops the config write reproduces the bug, not
the product.

## Where the protocol lives

`docs/protocol-v2.md` in **the pidux repo** — not here. It defines the fs,
watch, LSP, presence and involved-mode wire formats, and the daemon's Go
tests (including a two-daemon integration harness) assert the same shapes
these modules emit. Change a wire format there first; both sides move in one
protocol change.

For what a beta tester is handed, and the list of what they will miss,
see [BETA.md](BETA.md) — it is written to be read by someone who did not
build this.
