# Herdr Pickers

Mouse-aware, fzf-ranked Herdr pickers for projects, workspaces, worktrees,
and agents. By default, every interactive mode opens in a centered Herdr
popup sized to 75% of the terminal in each dimension. Set
`placement = "overlay"` for a full-pane zoom. The plugin also owns
previous-workspace history because Herdr has no native last-focused-
workspace action.

## Requirements

- Herdr `>= 0.8.0` (plugin panes and socket API)
- Bun `>= 1.3`
- fzf `>= 0.48`
- Git
- macOS or Linux; Windows is out of scope

Tested on macOS with Ghostty `1.3.1` and Herdr `0.9.1`. Herdr `0.8.2` can be
verified on demand with `HERDR_SMOKE_FLOOR=1 ./scripts/run-smoke` (after
`MISE_ENV=herdr-floor mise install`).

## Install

```sh
herdr plugin install sagmans/herdr-pickers
```

Pin a specific revision with `--ref`:

```sh
herdr plugin install sagmans/herdr-pickers --ref v0.3.3
```

Installing registers the plugin and its actions. It does not change any
Herdr keybindings — bind what you want, as shown below.

## Optional keybindings

Add entries to Herdr's `config.toml` (`[[keys.command]]`, type `shell`):

```toml
[[keys.command]]
key = "prefix+s"
type = "shell"
command = "herdr plugin action invoke herdr-pickers.workspaces"

[[keys.command]]
key = "prefix+shift+s"
type = "shell"
command = "herdr plugin action invoke herdr-pickers.repo-workspaces"

[[keys.command]]
key = "prefix+w"
type = "shell"
command = "herdr plugin action invoke herdr-pickers.worktrees"

[[keys.command]]
key = "prefix+shift+w"
type = "shell"
command = "herdr plugin action invoke herdr-pickers.repo-worktrees"

[[keys.command]]
key = "prefix+shift+p"
type = "shell"
command = "herdr plugin action invoke herdr-pickers.projects"

[[keys.command]]
key = "prefix+a"
type = "shell"
command = "herdr plugin action invoke herdr-pickers.agents"

[[keys.command]]
key = "prefix+shift+a"
type = "shell"
command = "herdr plugin action invoke herdr-pickers.repo-agents"

[[keys.command]]
key = "prefix+shift+l"
type = "shell"
command = "herdr plugin action invoke herdr-pickers.all"

[[keys.command]]
key = "prefix+u"
type = "shell"
command = "herdr plugin action invoke herdr-pickers.last-workspace"
```

## Actions

| Action | Purpose |
| --- | --- |
| `herdr-pickers.all` | Search projects, workspaces, and worktrees by repository. |
| `herdr-pickers.projects` | Search tracked or configured repositories. |
| `herdr-pickers.workspaces` | Search actionable non-bare workspaces. |
| `herdr-pickers.repo-workspaces` | Search workspaces in the invoking repository. |
| `herdr-pickers.worktrees` | Search worktrees across tracked repositories. |
| `herdr-pickers.repo-worktrees` | Search worktrees in the invoking repository. |
| `herdr-pickers.agents` | Search every agent Herdr tracks. |
| `herdr-pickers.repo-agents` | Search agents in the invoking repository. |
| `herdr-pickers.last-workspace` | Toggle to the previously focused workspace. |

## Project discovery

Project discovery configuration is optional:

```sh
herdr plugin config-dir herdr-pickers
```

When `[projects].roots` is empty, project and global worktree modes mirror
repositories already tracked by Herdr. Set explicit parent roots to include
repositories not yet opened in Herdr:

```toml
[projects]
roots = ["~/projects", "~/work"]
```

## Picker controls

| Input | Action |
| --- | --- |
| typing | Fuzzy search visible repository, identity, relation, and detail text |
| `Ctrl-n` / `↓` | Move selection down |
| `Ctrl-p` / `↑` | Move selection up |
| `Enter` | Dispatch highlighted target |
| mouse click | Move selection |
| mouse double-click | Dispatch clicked target |
| mouse wheel | Scroll |
| `Esc` | Close overlay; in a popup, clear search or close when search is empty |
| `Ctrl-C` | Close |
| `Ctrl-r` | Reload the current catalog without closing |
| `Backspace` | Delete the previous search character |

Herdr's main `config.toml` opens picker actions. Configure controls used
inside an open picker in the plugin `config.toml` shown by
`herdr plugin config-dir herdr-pickers`:

```toml
[keymap]
up = ["up", "ctrl-k"]
down = ["down", "ctrl-j"]
```

Each action accepts an array of keys, so one action can keep multiple
bindings. A configured action replaces only that action's defaults. Omitted
actions keep their defaults. In the example, `Ctrl-j` moves down, while the
carriage return sent by `Enter` still accepts. Use an empty array to unbind
an action.

Configurable actions are `up`, `down`, `accept`, and `reload`. Supported
key names are `up`, `down`, `enter`, and `ctrl-a` through `ctrl-z`, except
`ctrl-c`. Printable characters remain search input. `Esc` and `Ctrl-C` are
fixed cancellation controls; they cannot be rebound or used in `[keymap]`.
The `backspace` key name is not supported. A DEL Backspace always edits the
query. Unknown names, malformed arrays, and conflicting keys fail with the
config file path. Reopen the picker after a config change.

## Picker placement

The default surface is a centered popup. Kitty images from the pane
underneath can paint on top of that popup.

If you need a full-pane zoom that hides those images, set `placement` in
the plugin `config.toml`:

1. Open the plugin config directory with `herdr plugin config-dir herdr-pickers`.
2. Set `placement = "overlay"` in `config.toml`.
3. Close any active picker, then invoke a picker action again.

Overlay is not 75% of the terminal. Placement and keymap changes apply after
the current surface closes, not during an in-place mode change.

Each Herdr session permits one picker across all eight interactive modes,
workspaces, and placements. A new action replaces the mode in the same surface
and clears its search and selection. Repeating the current mode also resets it.
The newest request received by the session wins. Other sessions remain independent.

Replacement retains the previous frame until the next mode draws. Raw mode and
mouse tracking remain active; the terminal does not switch screens between modes.
Actions invoked from an overlay retain the original source context for repository
scope. An action from another source uses that source's context.

Obsolete discovery, ranking, refresh, and focus checks receive cancellation.
Late results cannot replace the new mode or dispatch an old selection. A command
already submitted to Herdr cannot be recalled. A request during dispatch or final
teardown waits for one successor after ownership and surface removal are verified.
Request delivery has a three-second timeout; uncertain ownership never permits a
duplicate surface. A short mailbox check observes requests, not navigation catalogs.

Native popup keyboard capture remains unchanged. Replacement works when Herdr
invokes the action; it does not make host shortcuts pass through a modal popup.

Popups block pane navigation. Overlays do not: navigation to another pane,
tab, or workspace cancels the picker and keeps the new destination focused.
Cancellation discards the search without dispatch. Herdr replays focus events,
so the picker checks current focus before it cancels. If the focus connection
fails, the overlay closes and reports an error with a nonzero exit status.
Normal focus departure remains a successful cancellation.
Focus setup runs alongside rendering; acceptance waits for a fresh focus
check. The selected frame stays visible while that check and dispatch run.
On exit, the overlay retains its frame during the close request before it
restores terminal state. The close wait is bounded if Herdr does not reply.
Host navigation and zoom remain available and can still cause layout transitions.

Terminals encode `Ctrl-j` as line feed. A terminal that also sends line feed
for `Enter` cannot distinguish those inputs. Use carriage-return `Enter` or a
different binding there. Some terminals encode a physical Backspace as
`Ctrl-h`. On those terminals, a configured `ctrl-h` action receives Backspace.

The top-right `✕` closes without dispatch. Cancellation is inert. Dispatch
failures close the popup and surface as errors.

All pickers render a loading message immediately and accept `Ctrl-C` during
discovery, including after a mode replacement.
Navigation catalogs load once per mode request and reload only on `Ctrl-r`.
Agent catalogs refresh every second and also support `Ctrl-r`.
Empty navigation catalogs remain open and reloadable.
An empty initial agent catalog closes the picker, including during replacement.
An empty later agent refresh remains open for new agents.

Search uses only rendered group, identity, relation, badge, and detail text.
Hidden paths, workspace ids, agent targets, and workspace agent status do
not enter the search corpus.

## Rows and dispatch

Repository modes group rows under cyan headers. `all` uses green project,
cyan workspace, and magenta worktree badges and identities. Dedicated
navigation modes omit badges. Projects remain flat. Duplicate repository
names and otherwise-identical workspace labels gain only the shortest unique
path suffix required for distinction.

Workspace and worktree modes include the invoking source, marked with a `●`
current marker and preselected; selecting it re-focuses its workspace.
Selecting an open target focuses its existing workspace. Selecting an
unopened project creates and focuses a workspace. Selecting an unopened
linked worktree asks Herdr to open it; direct workspace creation is a
fallback only when Herdr reports missing or unlinked worktree metadata.

Agent rows nest beneath repository headers. Status marks mirror Herdr:
`●` blocked (red), `●` working (yellow), `●` done (cyan), `○` idle (green),
and `·` unknown (gray). The agent running in the invoking pane is
preselected (pane-id based; Herdr's focused flags are only a fallback).

Every picker preselects the currently opened item on open. Typing always
moves the pointer to the best match (first ranked row); clearing the query
returns it to the current item. Live reloads preserve pointer position.

## Previous workspace

`workspace.focused` records current and previous workspace ids in atomic
state under Herdr's `herdr-pickers` state directory. `workspace.closed`
prunes closed ids and automatically focuses the previous workspace when the
currently focused workspace is closed. Repeated toggling switches between
two live workspaces; the first press from empty state only seeds current
focus. Delayed focus events and stale workspace ids are ignored.

## Update, uninstall, and development

```sh
# reinstall / update to the default branch
herdr plugin install sagmans/herdr-pickers

# uninstall (plugin config and state directories are preserved by Herdr)
herdr plugin uninstall herdr-pickers

# local development: link a checkout instead of installing
git clone https://github.com/sagmans/herdr-pickers
cd herdr-pickers
bun install
herdr plugin link .
```

Run the checks:

```sh
bun test
bun run typecheck
bun run lint         # Biome format and lint check (bun run format fixes formatting)
./scripts/lint-scripts  # Pinned shellcheck, shfmt, and ruff checks on repo scripts
./scripts/run-smoke     # PTY smoke with pinned tools (direct PATH, no shims)
bun run smoke           # Direct smoke entrypoint when tools are already on PATH
```

The smoke automates dispatch, toggling, reload, all-mode replacement, concurrent
startup, dismissal requests, and teardown in isolated Herdr sessions. It verifies
unchanged process and overlay pane identity, repository scope, and search reset.
Two behaviors still need human verification: mouse click/double-click/wheel selection
and visual fidelity in a real terminal emulator. Give both a quick pass in a
disposable session before trusting a release.

## Trust

Herdr plugins run unsandboxed as your user. This plugin invokes only the
Herdr CLI, fzf, and Git. It performs no network requests, collects no
telemetry, and ships no runtime npm dependencies. Untrusted text such as
repository names, branch names, and child-process output is sanitized
before it can reach your terminal.

## Troubleshooting

- `HERDR_PLUGIN_ID is required` — invoke through Herdr, not by running the
  open entrypoint directly.
- No `herdr-pickers.*` actions — reinstall or `herdr plugin link .` from a
  checkout.
- No projects or worktrees — open a repository in Herdr or configure
  `[projects].roots`.
- No agents — open an agent pane first.
- `Herdr command could not be started.` — check the Herdr executable and
  retry. A proven process-creation failure releases its unclaimed reservation.
- `herdr plugin failed` — Herdr refused to open the picker pane. The refusal
  releases the unclaimed reservation, so retry after you fix the cause.
- Focus observation failed — the picker closes safely and reports failure.
  Check that the affected Herdr session remains available.
- `Picker request could not be delivered before the deadline. Reopen after the
  current picker closes.` — close the current picker, then retry. Close active
  pickers before updating from a version without mode replacement.
- `Picker startup is pending. Retry after the earlier picker opens, or after 10
  seconds when its reservation expires.` — an earlier picker request was sent,
  but its picker did not start. Wait for it to open or for its 10-second
  reservation to expire so a new picker can take over. A late picker from the
  earlier request then exits and does not show a duplicate surface. Ownership
  uses `picker-sessions.sqlite` in the plugin state directory. Do not delete
  this file while any picker is active. If an unrelated process reuses a
  recorded PID, ownership fails closed; restart the affected session to
  recover.
- Red fzf error — verify `fzf --version` is `>= 0.48`.

## License

MIT — see [LICENSE](LICENSE). The bundled Tokyo Night-derived palette is
covered by its own MIT notice in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
