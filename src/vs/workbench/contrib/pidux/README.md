# pidux workbench contribution (vendored at `src/vs/workbench/contrib/pidux/`)

The workbench side of protocol v2 (see `docs/protocol-v2.md` at the repo root —
that file is the contract, this directory is one side of it).

## Layout

| path | role |
|---|---|
| `protocol.ts` | the wire types, transcribed from the contract. Only place they exist here. |
| `missionControl/` | hub-stream fold: server badges, session rows, subagent cards, strip ordering; mode toggle, slash palette, ctx.ui dialog correlation, steer/abort builders |
| `diffWorkbench/` | involved-mode review: per-hunk accept/reject model, hunk-subset preview (`applyHunks`), Comment-to-Steer |
| `presenceOverlay/` | actor map (join/update/leave/TTL), colours, remote cursors, follow-mode viewport math |
| `*Contribution.ts` | host interfaces + the exact vscode/workbench APIs the vendored registration file must call |
| `*View.ts` | read model → render rows/paints. "read model → call vscode API", nothing else |

## The rule that makes this verifiable

**No file a test imports may import `vscode` or anything from the workbench.**
Dependencies (fetch, sockets, sha256, the clock, Monaco) are injected as
function parameters or host interfaces. The `*Contribution.ts` files therefore
also have no `vscode` import: they declare the minimum structural interface the
fork must satisfy (`IMissionControlHost`, `IDiffWorkbenchHost`,
`IPresenceHost`) and list the API calls. The vendored contribution file becomes
"implement the host, pass it in".

Consequences worth knowing:

- every pure function takes `now: number` — nothing in here reads a wall clock,
  which is what makes the TTL/hysteresis/duplicate-window tests deterministic.
- `applyHunks` must agree byte-for-byte with the daemon's
  `POST /api/sessions/{id}/changes/apply`; the expectations in
  `diffWorkbench/hunks.test.ts` are hand-computed from §4 and are the vectors
  the Go side should reuse.

## Tests

House runner, no package.json, no vitest:

```sh
node --experimental-strip-types --test "src/vs/workbench/contrib/pidux/**/*.test.ts"
```

(From this directory: `--test **/*.test.ts`.)

153 tests: reducer across out-of-order + duplicate frames and a disconnect
mid-turn, subagent card lifecycle, mode-toggle payload, the hunk-subset table
(first/middle/last/all/none/create/delete/stale/overlapping/no-newline),
follow-mode hysteresis + mouse-break, presence TTL with an injected clock,
colour stability across reconnects.

## Status — read-models only, and not yet contributed

Nothing here is imported by `workbench.common.main.ts` yet, so it is dead
weight in no bundle and registers no view, action or context key. That is
deliberate: `*Contribution.ts` files declare host *interfaces*
(`IMissionControlHost`, `IDiffWorkbenchHost`, `IPresenceHost`) and the
read-model→render mappers, but the `Registry.as(...)` / `registerAction2` /
`registerEditorContribution` calls that make them appear are not written, and
cannot be verified without a running workbench. The extension side
(`extensions/pidux-hub`) does run and is checked in the real extension host by
`test/pidux/smoke.sh`; these panels are the next layer, and the reason they are
not written yet is the same one the rest of this repo follows: UI that no
harness has ever rendered is a gap described honestly, not a feature delivered.

The hunk numbers this code renders are the daemon's, not the UI's — the Go
side runs the same vectors byte-for-byte in
`daemon/internal/changes/hunk_vectors_test.go` in the pidux repo, so a
preview the user accepts is what lands.
