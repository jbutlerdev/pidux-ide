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
| `extensions/pidux-hub/` | the client extension: multi-server hub aggregator, `pidux://` filesystem provider, remote LSP URI bridge, FIM completions. **Read its README** — the logic is done and unit-tested, the `vscode` adapters are not. |
| `build/gulpfile.extensions.ts` | one line: compile `extensions/pidux-hub`. |
| `src/vs/workbench/contrib/pidux/` | Mission Control strip, involved-mode diff review, multiplayer presence + follow mode. **Vendored, not contributed**: nothing imports it yet, so it is not in any bundle. |
| `test/e2e/pidux.spec.ts` | the two-daemon full-stack spec (Playwright). |

## Tests that run without a build

Both vendored trees keep their logic vscode-free and run on node alone — no
`node_modules`, no Electron:

```sh
cd extensions/pidux-hub && node --experimental-strip-types --test src/*.test.ts
node --experimental-strip-types --test "src/vs/workbench/contrib/pidux/**/*.test.ts"
```

257 tests (104 extension, 153 workbench read-models). The rule that keeps them runnable — and the code honest — is that
**no file a test imports may contain `import … from "vscode"`**; the host API
lives in `register.ts` / `*Contribution.ts` / `*View.ts`, which are thin on
purpose and not covered by those suites.

`pnpm install` and the build need node 24.22.3 per `.nvmrc`; CI runs
`pnpm install --frozen-lockfile && npm run compile-client` on every push, and
that job — not a mock — is what catches a wrong `vscode` API signature.

For the layer above unit tests there are two harnesses, both self-skipping
without binaries:

```sh
./test/pidux/smoke.sh        # extension host + real daemon; see extensions/pidux-hub/README.md
test/e2e/pidux.spec.ts       # playwright; needs PIDUXD_BIN, PIDUX_FAKE_PI_BIN, CODE_OSS_BIN
```

## Where the protocol lives

`docs/protocol-v2.md` in **the pidux repo** — not here. It defines the fs,
watch, LSP, presence and involved-mode wire formats, and the daemon's Go
tests (including a two-daemon integration harness) assert the same shapes
these modules emit. Change a wire format there first; both sides move in one
protocol change.
