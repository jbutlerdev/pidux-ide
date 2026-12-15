# pidux-hub — the pidux client extension

Talks to one or more `piduxd` daemons (protocol
[`docs/protocol-v2.md`](https://github.com/jbutlerdev/pidux/blob/feat/pidux-ide/docs/protocol-v2.md)
in the pidux repo — that file, not this README, is the contract).

## Layout

| file | what it does |
|---|---|
| `types.ts` | the §1–§4 wire shapes, declared once |
| `hubManager.ts` | N servers × one reconnecting `/ws` + REST, per-server state, bearer token + `CF-Access-Client-Id`/`-Secret` on every call |
| `remoteFsProvider.ts` | `pidux://<server-id>/<path>` ⇄ `(server, root, relpath)`, `/api/fs/*`, sha256 CAS with a typed `ConflictError` |
| `remoteLspBridge.ts` | `pidux://` ⇄ `file://` JSON-RPC URI rewriter + `ensure`→attach lifecycle |
| `fimCompletion.ts` | 90 ms debounce, in-flight cancellation, multi-file context, OpenAI-compatible streaming FIM |
| `register.ts` | the vscode activation seam (see below) |

Every module above is **vscode-free by construction**: dependencies (`fetch`,
`WebSocket`, clock) are constructor-injected, so the whole contract surface is
unit-testable without an extension host. Nothing a test imports may contain
`import … from "vscode"`.

## Tests

```sh
cd extensions/pidux-hub && node --experimental-strip-types --test src/*.test.ts
```

62 tests: URI round-trips (`..`, %-escapes, unicode, root-only, windows
separators) plus a fuzz loop proving `translate(parse(x)) === x`, 409 →
`ConflictError` carrying the server's current sha, "no `file://` may leave the
host and no `pidux://` may enter it", debounce collapsing 20 keystrokes into
one request, abort-on-newer-request, stop-token truncation, byte-budget
context trimming. They are excluded from `tsconfig.json` so they never ship.

An `Entry` with **no `sha256`** is not an oversight and does not mean "write
without a conflict check": the daemon omits the hash for anything `read` would
refuse (above the 1 MiB cap, or a dotfile), so such a path is not editable
here and must not be written with an empty base. Contract §1 states this.
Sensitive names (`.env`, private keys, `.ssh`, …) never appear in a listing at
all, so the explorer cannot even offer them. Moving a **file** requires its
`sha256` — `rename()` refuses without it, and so does the daemon; pass the
`isDirectory` flag for the case that genuinely has no hash.

One known limit worth naming: REST calls send the Cloudflare Access service-token
headers, `/ws` cannot — a browser/Electron `WebSocket` has no header path — so a
daemon behind Access authenticates the API and leaves the socket at
`"reconnecting"`. `hubManager.connect` carries the `shortcut:` comment; the fix
is a ticket/subprotocol or cookie, and it is not needed until the IDE really
sits behind Access.

## What is live, and what is not

The adapters exist and run: `register.ts` registers the `pidux://`
FileSystemProvider (`stat`/`readFile`/`writeFile`/`createDirectory`/`delete`/
`rename`, plus `onDidChangeFile` from `WS /api/fs/watch`), the language
features that ride `WS /api/lsp/{lsp_id}` through the daemon-owned server, the
inline-completion provider, the hub connection behind the status-bar item, and
the commands.

What is **not** here is the workbench UI: the Mission Control strip, the diff
review panel and the presence overlay live in
`src/vs/workbench/contrib/pidux`, where the read-models are written and tested
but the view panes that render them are not, and nothing is imported by
`workbench.common.main.ts` yet. Opening a pidux folder therefore gives you a
working editor, completions, hover, inline completion and the status bar — not
the panels.

## Checking it in the real workbench

The node suites cannot import `vscode`, so they cannot see any of the above.
`smoke.ts` runs inside the extension host against a real daemon:

```sh
./test/pidux/smoke.sh                      # prints PIDUX-SMOKE lines, exits non-zero on failure
./test/pidux/smoke.sh --keep               # leaves the window up on $DISPLAY for a screenshot
```

It asserts the things a mock lets through: that `pidux://` paths resolve to the
daemon's roots, that `.env` is never offered by the explorer, that a save with
a stale base hash is *refused* rather than silently winning, that invalid
UTF-8 is refused rather than mangled, that a language server the daemon spawned
saw `textDocument/didOpen` and was given a daemon-side `file://` URI, and that
the inline-completion request carried the document's prefix and the configured
model. It expects a daemon exporting one root containing `notes.txt`;
`test/pidux/fakels.mjs` is the language server, and a local fake
OpenAI-compatible endpoint is started by the smoke itself.
