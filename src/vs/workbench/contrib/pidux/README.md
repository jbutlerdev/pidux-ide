# pidux workbench contribution (vendored at `src/vs/workbench/contrib/pidux/`)

The workbench side of protocol v2 (see `docs/protocol-v2.md` at the repo root —
that file is the contract, this directory is one side of it).

Three panels ship: **Mission Control** (servers, sessions, subagent cards, steer
and abort — plus what an agent asks of you: a dialog to answer, a notification,
or a card of its own whose buttons reach it), **Changes to review** (involved-mode hunks, per-hunk accept/reject)
and **Presence** (who is in which file). They are registered from
`browser/pidux.contribution.ts`, which `workbench.common.main.ts` imports —
container, three `ViewPane`s, the commands behind their buttons.

## Where the network lives, and why it is not here

**Not in this process.** The workbench runs under
`Content-Security-Policy: default-src 'none'` with no `connect-src`, so a
`WebSocket` or `fetch` built here is refused by the document's own policy. That
was measured, not assumed: with a window open, the daemon's access log held no
`/ws` and no `/api/sessions` from it.

So the hub client stays where it already exists — the extension host
(`extensions/pidux-hub/`), which has no such restriction and already owns the
fs/LSP/FIM channel. The panels are a pure render of state the host pushes to
them over four internal commands (an internal seam, not in `package.json` or
the palette):

| direction | command | carried |
|---|---|---|
| host → workbench | `pidux._bridge.frames` | one hub frame, verbatim from the daemon |
| host → workbench | `pidux._bridge.status` | what each socket claims |
| workbench → host | `pidux._bridge.request` | a request built by `protocol.ts` |
| workbench → host | `pidux._bridge.hydrate` | sessions **and** pending changes, per server |

Hydration is not a nicety: the hub has no replay, so without it a window opened
after a turn happened shows *nothing to review* — the most expensive wrong thing
a review panel can say.

## Layout

| path | role |
|---|---|
| `browser/protocol.ts` | the wire types, transcribed from the contract. Only place they exist here. |
| `browser/piduxState.ts` | the fold: frames in (as the daemon sends them), rows out. Evicts peers on §3's TTL — a peer whose process died stops relaying frames silently, so a stale cursor is indistinguishable from a live person unless the client applies the timeout itself. |
| `browser/piduxService.ts` | DI singleton: bridge in, commands out, hydration, problem reporting |
| `browser/pidux.contribution.ts` | container, `ViewPane`s, commands, menus, startup contribution |
| `browser/missionControl/` | hub-stream fold helpers: strip ordering, subagent cards, mode toggle, slash palette, steer/abort builders |
| `browser/diffWorkbench/` | involved-mode review: per-hunk accept/reject model, hunk-subset preview (`applyHunks`), Comment-to-Steer |
| `browser/presenceOverlay/` | actor map (join/update/leave/TTL), colours, remote cursors, follow-mode viewport math |

Everything sits under `browser/` because that is what the fork's
`code-import-patterns` rule demands of a contrib: a file outside a layer
directory has no declared import rights, and `npm run oxlint` says so. The
feature directories below `browser/` are ours; the layer above them is the
platform's contract.

## The rule that makes this verifiable

**No file a unit test imports may import `vscode` or anything from the
workbench.** Everything in `missionControl/`, `diffWorkbench/`,
`presenceOverlay/` and `protocol.ts` is pure data in, data out; the clock is a
parameter, `IMarkdownRenderer` is a constructor argument. The three
`*Contribution.ts` files and `pidux.contribution.ts` are the only places allowed
to touch the workbench, and they are thin: they register, subscribe and paint.
Note that purity is a convention the tests enforce, not something the `browser/`
directory can enforce for us.

Consequences worth knowing:

- every pure function takes `now: number`, which is what makes the TTL and
  duplicate-window tests deterministic;
- `applyHunks` must agree byte-for-byte with the daemon's
  `POST /api/sessions/{id}/changes/apply`; the expectations in
  `test/pidux/unit/hunks.test.ts` are hand-computed from §4 and are the vectors the
  Go side reuses;
- presence frames are read **at the top level** (`{"type":"presence_update",
  "actor":…,"file":…}`), because that is what `daemon/internal/presence` marshals
  and what §3 documents. A fold that reads them out of `data` never errors, never
  logs, and shows an empty presence list forever.

## Tests

Pure modules, house runner (no package.json, no vitest):

```sh
node --experimental-strip-types --import ./test/pidux/registerTsHooks.mjs \
  --test test/pidux/unit/*.test.ts
```

The panels themselves are asserted in a real Electron window against real
daemons — `test/e2e/pidux.spec.ts`, run by `scripts/integration.sh` when it can
find the prerequisites:

```sh
PIDUXD_BIN=… PIDUX_FAKE_PI_BIN=… DISPLAY=:99 \
  npx playwright test test/e2e/pidux.spec.ts
```

They click the panes, accept a change and then verify the file over HTTP — a pane
can render anything and still look accepted.

Known gap, recorded in `browser/presenceOverlay/presenceOverlayView.ts`: a peer who has
not moved since this window opened is absent, because the daemon snapshots
presence on actor events rather than on client joins.
