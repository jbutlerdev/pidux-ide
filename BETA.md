# pidux-ide — beta notes

pidux-ide is a Code-OSS fork that edits a **remote** checkout: the files, the language
servers and the agent all live on another machine, behind a small daemon called `piduxd`.
Your window is thin; the work happens there.

This is a beta. It is usable for real work, and it has sharp edges, listed at the bottom
rather than hidden.

## You need two things

1. **A daemon.** Someone runs `piduxd` on the machine that holds the code:

   ```sh
   PIDUX_TOKEN="$(openssl rand -hex 16)" piduxd
   # listens on 0.0.0.0:8790 by default (PIDUX_ADDR to change it)
   ```

   Keep the token. It is the only thing between a stranger and your repositories, so
   treat it like a password and prefer `https://` (behind a reverse proxy or Cloudflare
   Access) over exposing the port.

   **Then tell it which directories to serve.** This is the step that bites, because
   `fs_roots` has **no environment variable** — every other setting above has a `PIDUX_*`
   env override, this one does not. An env-only spawn gives you a daemon that answers
   `/api/health`, logs you in, and lists sessions, while every `pidux://` folder in the
   window stays dead. It is read from exactly one file: `$XDG_CONFIG_HOME/pidux/config.json`,
   or `~/.config/pidux/config.json` when `XDG_CONFIG_HOME` is unset. A JSON object, with
   the absolute directories as a string array under `fs_roots`:

   ```sh
   mkdir -p ~/.config/pidux
   cat > ~/.config/pidux/config.json <<'EOF'
   { "fs_roots": ["/home/you/src/myrepo"] }
   EOF
   ```

   If the file already exists (the daemon writes one with a generated token on first
   start), add the key to it. Either way **restart `piduxd` afterwards** — the config is
   read once, at startup, and never re-read.

   What a missing `fs_roots` looks like, so you recognise it instead of blaming the app:
   the folder in the Explorer carries a `!` badge and lists nothing, `Ctrl+Shift+F` finds
   nothing, and opening a file fails with `no configured root contains … (the daemon
   exports: nothing)` in the developer console. The window never says "configure me" — the
   daemon simply answers `{"roots":[]}` and every `/api/fs/*` read behind it is refused.
   So confirm, on the daemon's own machine:

   ```sh
   curl -s -H "authorization: Bearer $PIDUX_TOKEN" http://127.0.0.1:8790/api/fs/roots
   # {"roots":[]}                                          → config not read: wrong path, wrong key, or no restart
   # {"roots":[{"path":"/home/you/src/myrepo","name":"myrepo"}]}  → the folder will mount
   ```

   Entries are absolute (a relative one resolves against the daemon's working directory,
   which is a trap worth avoiding), `"/"` is refused — it would export the whole disk —
   and a path is served by the longest root that contains it, so exporting both a project
   and a subtree of it works.

2. **This app.** One tarball, Linux x64, no installer and no Node needed:

   ```sh
   curl -L -o pidux-ide.tar.gz "$(curl -s \
     https://api.github.com/repos/jbutlerdev/pidux-ide/releases/tags/main \
     | grep -o 'https://[^\"]*linux-x64.tar.gz' | head -1)"
   tar xzf pidux-ide.tar.gz
   ./pidux-ide-linux-x64/code-oss
   ```

   That is the **rolling build**: whatever the pipeline last passed, and
   `pidux-ide-version.txt` in the directory names the commit it came from. It needs
   the ordinary Electron system libraries (`libgtk-3-0`, `libnss3`, `libasound2t64`,
   `libgbm1`) and nothing else. There is no updater yet — a new build is a new
   tarball — and the first window is an ordinary Code-OSS: the pidux parts appear
   once a daemon is connected.

   <details>
   <summary>Or build it yourself (the same thing the CI does, eleven commands)</summary>

   ```sh
   git clone https://github.com/jbutlerdev/pidux-ide && cd pidux-ide
   node --version                     # needs Node 22+
   pnpm install --frozen-lockfile
   npm run electron                   # downloads the matching Electron
   npm run gulp compile-client
   npm run gulp compile-extension:pidux-hub
   ./scripts/code.sh                  # or: bash scripts/pidux-package-linux.sh
   ```

   </details>

## Connect a daemon

`F1` → **pidux: Add a daemon…**, then the address (`https://build.local:8891`) and the
token. That writes `pidux.servers` for you. If it says *not connected yet*, the address
or the token is wrong — those are the only two things it can be — and the **Output → pidux**
channel says which.

You can have several daemons; each folder in a pidux window names the one it comes from.

## The daily loop

| Want | Do |
|---|---|
| See what is running | the **pidux** activity bar entry: one row per session, with its model, message count and how long since it spoke |
| Start work | the `+` in the panel header, or `F1` → **pidux: New session** (it asks which repository, never invents a path) |
| Talk to the agent | the **Chat** pane. Type a sentence; the pidux agent answers from that session. `/involved` and `/auto` switch how much it may change without asking |
| Aim a new conversation at a session | click its row. The row click does not send anything |
| Review what it changed | the **Changes** pane: Accept, Reject, Request changes, Ask about it, and **View** for the real diff in the editor |
| Find code | `Ctrl+Shift+F` and `Ctrl+P` search the **daemon's** tree, not your disk |
| Run something on that machine | `F1` → **pidux: Open a terminal on the remote folder** (it is also a profile in the terminal picker). `Ctrl+\` still opens a shell *here*, and the app tells you which is which |
| Open a file | the Explorer, or `Ctrl+P` — the same remote files, edited in place with conflict detection (a file changed on the server while you were typing refuses to save until you reload) |

Saving is safe by construction: every write carries the hash of the bytes you loaded, and
`piduxd` rejects it if the file moved underneath you.

## What is not there yet

- **Two kinds of terminal, and the app names them.** `Ctrl+`` opens a shell on *your* computer
  and says so once per window — a clean `git status` in a window where the agent just said it
  changed three files is a bad afternoon. The daemon's own shell is `F1` → **pidux: Open a
  terminal on the remote folder**: the daemon starts it, so `echo $PPID` in there reports the
  daemon's pid. If it is refused, the terminal still opens and prints why (the directory is
  outside what the daemon serves, that shell is not installed there, that box cannot do ptys);
  what it will not do is quietly give you a local shell dressed as the remote one.
- **No installer, no auto-update** for the IDE itself. Build from source as above.
- **Extensions of yours run locally.** Language servers for pidux files are started by the
  daemon; your other extensions run where you are.
- **No backlog on reconnect.** Close the laptop for ten minutes and you miss what happened;
  the panels re-hydrate from the daemon's own records, but a disconnected window does not
  replay the frames it missed.
- **Components, cron and `/goal` state** are stored but not drawn in the desktop panels. A
  pi extension that asks a question through `session_ui` will be heard by the Android app and
  silently ignored here.
- **Cloudflare Access** protects the HTTP API; the live-update websocket needs the Access
  cookie, so behind Access the panels can be stale.

## When something breaks

Say all of these, and there is enough to fix it:

- the **session's name** as the panel shows it (and its id if you can get one), and what you expected instead;
- the **Output → pidux** channel and the developer console (`Help → Toggle Developer Tools`);
- the `piduxd` log lines around the moment — every request is logged with its path;
- whether the daemon was reachable: `curl -H "authorization: Bearer <token>" <url>/api/sessions`.

For a lost or corrupted file, keep the daemon's database (`~/.local/share/pidux/pidux.db`)
— every write it made is recorded there.
