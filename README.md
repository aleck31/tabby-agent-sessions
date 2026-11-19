# tabby-agent-sessions

Feasibility skeleton: a Tabby side pane listing AI agent sessions for the focused terminal's working directory, backed by [`asbutler`](https://github.com/aleck31/agent-session-butler).

## How it works

Tabby has no sidebar extension point (verified against `builtin-plugins/*/typings` — zero `sidebar`/`sidePanel` hits). The supported equivalent is a split pane holding our own tab:

- `ToolbarButtonProvider` adds a toolbar button that toggles the pane
- the button splits the active `SplitTabComponent` and inserts `SessionListTabComponent` on the right (`addTab(panel, relative, 'r')`) — terminals leave more slack on that side
- the pane follows the focused sibling via `SplitTabComponent.focusChanged$`, reading `session.getWorkingDirectory()`
- session data comes from `asbutler list --path <cwd>` (JSON) — parsing is *not* reimplemented here, so adding an agent in Go surfaces it in Tabby for free
- **SSH terminals work too**: asbutler is run on the remote host over Tabby's existing authenticated connection, so no second login. If it isn't installed there, the pane says so and links to the [asbutler releases](https://github.com/aleck31/agent-session-butler/releases), instead of showing an empty list
- a click selects a row; **double-click** (or the hover `▶`) types the row's resume command — supplied by asbutler, e.g. `claude --resume <id>`, `codex resume <id>` — into the adjacent terminal. Refused for a `locked` session, when asbutler offers no resume for that agent, and while that terminal is running something
- the hover `✎` renames a session via `asbutler rename`, editing the title in place — Enter commits, Escape cancels. Untitled sessions start from an empty box rather than asbutler's `(untitled · …)` placeholder
- the hover `✕` deletes via `asbutler rm`, behind a native confirm dialog that defaults to Cancel. **Permanent** — asbutler unlinks the file and the JSON exposes no path for the plugin to trash it instead
- cmd/ctrl-click toggles rows and shift-click extends a range; with two or more selected, a Delete bar removes them in one `asbutler rm` call, skipping any held by a running agent
- Kiro keeps sessions in three stores and opening one in a newer engine copies it forward, so rows are badged `v1`/`v2`/`v3` — dimmed for the stale copies — and keyed by id *and* store. The resume command comes from asbutler per row; delete and rename pass `--store`, since asbutler refuses an ambiguous id rather than picking one
- agent chips filter the rows already fetched, so switching filters costs nothing; sessions whose directory no longer exists are badged `orphan`
- while a directory switch is in flight the previous rows are dimmed and inert, so an action can't land on the directory you just left

## Requirements

`asbutler` **>= 0.8.7** ([releases](https://github.com/aleck31/agent-session-butler/releases)), installed on whichever machine the terminal is on — this one for local shells, the remote host for SSH. The pane queries only the terminal's directory (`--path`): ~0.3s once asbutler's enrich cache is warm, longer the first time a large directory is read.

The binary is resolved by searching your login shell's `PATH` first — a GUI-launched Electron app only inherits `/usr/bin:/bin:/usr/sbin:/sbin` from launchd, so Tabby's own `PATH` doesn't find `~/.local/bin` — then `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`. On Windows it searches `%USERPROFILE%\.local\bin` and `%LOCALAPPDATA%\Programs` plus the system and user `%PATH%`, honouring `PATHEXT`. Override if it lives elsewhere:


## Develop

```bash
npm install
npm run check          # tsc --noEmit + Angular template parse + unit tests
npm test               # asbutler transport/parsing only; needs no Angular
npm run build          # or: npm run watch
```

Load the checkout into Tabby by registering it in the plugins folder's `package.json`, which links it:

```bash
cd ~/Library/Application\ Support/tabby/plugins
[ -f package.json ] || echo '{}' > package.json
npm install "file:/path/to/tabby-agent-sessions"
```

Don't symlink it into `plugins/node_modules` by hand: Tabby installs plugins with npm's Arborist, which deletes anything there that `package.json` doesn't list, so the next plugin install or update from Tabby would remove it (Eugeny/tabby#11521).

Restart Tabby to load a rebuilt bundle — it reads plugins once at startup.

`npm run check` is worth running before you trust a template change: the template is an inline string that Angular compiles at runtime, so webpack will bundle a broken binding without complaint and the pane just renders blank.

## Known gaps

- delete is permanent, and can't be made recoverable here — asbutler unlinks the file and the JSON row exposes no path, which also rules out reveal-in-Finder entirely
- no `TabRecoveryProvider`, so the pane doesn't survive a restart (and `recoverTabs` is off in this config anyway)
- **on Windows there is no cwd to query** — PowerShell doesn't move its process cwd on `cd` — and Tabby's fallback scrapes *all* terminal output for anything path-like, so an agent printing a path moves it. The pane instead reads the directory from the PowerShell (`PS E:\Toys>`) or cmd (`E:\Toys>`) prompt under the cursor, and while an agent owns the screen it holds that terminal's last prompt directory and says so. A custom prompt (oh-my-posh, starship) isn't recognised and falls back to Tabby's scrape; to fix that, have your prompt report the directory — Tabby prefers a reported cwd over everything else. Append to your `$PROFILE` (`notepad $PROFILE`), since running it in a session only lasts that session:

  ```powershell
  function prompt { "$([char]27)]1337;CurrentDir=$($PWD.Path)$([char]7)PS $($PWD.Path)> " }
  ```

  Note it's iTerm2's OSC 1337 `CurrentDir=`; Tabby does not read the more widely documented OSC 7.

- switching directory costs a fresh `asbutler` subprocess (~0.3s warm); the pane dims the previous rows meanwhile rather than caching other directories

Managing sessions across directories is deliberately not here — that's what `asbutler webui` is for. This pane only ever deals with the focused terminal's directory.

Note the 2s cwd poll is **not** a gap: `focusChanged$` alone misses a plain `cd`, which Tabby emits no event for. Removing it leaves the directory silently stale.
