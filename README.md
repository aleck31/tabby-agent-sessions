# tabby-agent-sessions

A sidebar for Tabby listing the AI agent sessions of the current terminal's working directory, backed by [`asbutler`](https://github.com/aleck31/agent-session-butler).

The **Agent Sessions** button in Tabby's toolbar shows or hides it. It stays beside every tab, follows whichever terminal you're in, comes back open after a restart, and keeps the width you drag it to.

![Three tabs running Claude Code, Kiro and Codex, with the sidebar listing the project's sessions; the first agent is waiting for a permission](https://raw.githubusercontent.com/aleck31/tabby-agent-sessions/master/docs/sidebar.png)

## Using it

- **Cards** show the title, agent, message count and last update, plus the model of the last reply and the number of subagents where the agent records them. Hover for exact figures, or `⌄` to read the last turn (what you asked, and the agent's final reply, each with its time and a copy button for the full text) with the session's size, date and id, which has a copy button too
- **Search** matches titles and ids; the agent icons filter; sort by last updated, most messages or size
- A click selects a card; **double-click** (or `▷`) types its resume command, e.g. `claude --resume <id>`, into the current terminal. Refused while a running agent holds the session (a green dot on its icon), when asbutler has no resume command for that agent, and while the terminal is running something
- `✎` renames in place: Enter saves, Escape cancels
- The bin deletes, after a confirm dialog. **Permanent**: asbutler removes the session itself
- Cmd/Ctrl-click and Shift-click select several cards, to delete them together; ones in use are skipped
- **SSH terminals work too**: asbutler runs on the remote host over Tabby's own connection, with no second login, and the header names the connection. If it isn't installed there, the sidebar says so and links to the [releases](https://github.com/aleck31/agent-session-butler/releases)
- Kiro keeps sessions in three stores and copies one forward when a newer engine opens it, so its cards are tagged `v1`/`v2`/`v3`. A session whose directory no longer exists is tagged `orphan`
- The card of the session running in the terminal you're in has a coloured left edge, orange while its agent waits for you
- When a newer asbutler is out, a row at the bottom says so for the machine the terminal is on. **Update** runs `asbutler update` there in the background, after a confirm dialog; `×` skips that version
- On a tab without a terminal, such as Settings, the last list stays dimmed and can't be acted on

The list is read when the directory changes, when the agent in the terminal finishes a turn, and again on coming back to a tab or to Tabby after 30 seconds; the refresh button reads it at once.

## Which agent needs you

With **Show profile icon on tab** turned on in Tabby's Window settings (it is off by default), a tab running an agent shows that agent's icon.

The line under a tab's name shows what the agent in it is doing:

| Colour | Meaning |
|---|---|
| Orange | Waiting for you: a permission or an answer |
| Red | Stopped on an error, until you look at the tab |
| Green | Finished, until you look at the tab |
| Grey | Working |

A tab with several panes shows the most urgent one. To jump to the next waiting agent, set a key for **Agent Sessions: go to the next agent waiting for you** in Settings → Hotkeys. This works without `asbutler`.

The agents report all this themselves, also over SSH. Seen with Claude Code 2.1.354, Codex 0.179.0 and Kiro CLI 3.14.0; an agent that reports nothing shows nothing.

## How it works

- Tabby has no sidebar API, so the plugin adds one element to the row Tabby's window is laid out in. If a Tabby release has no such row, the button opens the same list in a split pane instead
- The directory comes from the focused terminal (`session.getWorkingDirectory()`), checked within 2s of the terminal printing something, because Tabby emits no event for a `cd`
- Agent status comes from [OSC 7501](https://www.superlogical.com/rex/docs/build/program-status) in the terminal's output. Which session is running comes from the resume command an agent reports ([OSC 7577](https://www.superlogical.com/rex/docs/build/program-resume), Kiro) or from its terminal title (Claude Code, Kiro's v2 engine; Codex when `tui.terminal_title` includes `thread-name`); if two sessions share the title, no card is marked
- Sessions come from `asbutler list --path <cwd>` as JSON; nothing is parsed here, so an agent added to asbutler appears in Tabby by itself

## Requirements

`asbutler` **>= 0.8.7** ([releases](https://github.com/aleck31/agent-session-butler/releases); >= 0.9.0 for the model and subagent count), installed on whichever machine the terminal is on — this one for local shells, the remote host for SSH. The sidebar queries only the terminal's directory (`--path`): ~0.3s once asbutler's enrich cache is warm, longer the first time a large directory is read.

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

- over SSH, an agent that is killed keeps its mark until the shell reports its next prompt (OSC 133 or `CurrentDir`); a shell that reports neither keeps it until the tab closes or another agent starts
- delete is permanent, and can't be made recoverable here — asbutler unlinks the file and the JSON row exposes no path, which also rules out reveal-in-Finder entirely
- **on Windows there is no cwd to query** — PowerShell doesn't move its process cwd on `cd` — and Tabby's fallback scrapes *all* terminal output for anything path-like, so an agent printing a path moves it. The sidebar instead reads the directory from the PowerShell (`PS E:\Toys>`) or cmd (`E:\Toys>`) prompt under the cursor, and while an agent owns the screen it holds that terminal's last prompt directory and says so. A custom prompt (oh-my-posh, starship) isn't recognised and falls back to Tabby's scrape; to fix that, have your prompt report the directory — Tabby prefers a reported cwd over everything else. Append to your `$PROFILE` (`notepad $PROFILE`), since running it in a session only lasts that session:

  ```powershell
  function prompt { "$([char]27)]1337;CurrentDir=$($PWD.Path)$([char]7)PS $($PWD.Path)> " }
  ```

  Note it's iTerm2's OSC 1337 `CurrentDir=`; Tabby does not read the more widely documented OSC 7.

- switching directory costs a fresh `asbutler` subprocess (~0.3s warm); the previous rows are dimmed meanwhile. Directories already visited show at once

Managing sessions across directories is deliberately not here — that's what `asbutler webui` is for. The sidebar only ever deals with the current terminal's directory.

Note the 2s cwd poll is **not** a gap: `focusChanged$` alone misses a plain `cd`, which Tabby emits no event for. Removing it leaves the directory silently stale.

## License

[GNU Affero General Public License v3.0 or later](./LICENSE) (`AGPL-3.0-or-later`), Copyright (c) 2026 iX. Versions up to 0.5.0 were released under MIT.

The agent logos come from [Lobe Icons](https://github.com/lobehub/lobe-icons) and keep its MIT license, reproduced in the bundle's header.
