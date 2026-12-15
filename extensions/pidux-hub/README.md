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

## Status — read this before you debug activation

The **logic** is complete and tested. The **adapters are not**: `register.ts`
still has the `vscode` registrations commented out, so `package.json` points
`main` at the barrel and activating this extension currently does nothing.
What remains is mechanical, and each adapter's needed APIs are listed in the
source it registers:

- `remoteFsProvider` → `vscode.FileSystemProvider` (`stat`, `readFile`,
  `writeFile`, `createDirectory`, `delete`, `rename`,
  `onDidChangeFile` fed by `WS /api/fs/watch`) + `FileSearchProvider` /
  `TextSearchProvider` over `/api/fs/find` + `/api/fs/search`.
- `remoteLspBridge` → a `TextDocumentContentProvider` for the `pidux://`
  scheme plus the language-client transport over `WS /api/lsp/{lsp_id}`.
  Frames without a `jsonrpc` member are daemon keepalives — ignore them.
- `fimCompletion` → `languages.registerInlineCompletionItemProvider`.
- `hubManager` → status bar + the Mission Control view in
  `src/vs/workbench/contrib/pidux`.

They were left unwritten on purpose: they cannot be type-checked in the
container this was developed in (`pnpm install` has not run), and unverifiable
glue that looks finished is worse than a named gap.
