# AGENTS.md

## Project boundary

Herdr Pickers is a Bun/TypeScript Herdr plugin. Herdr runs it unsandboxed as the
current user, directly from TypeScript; there is no build step and no runtime
npm dependency.

Use [README.md](README.md) for user-facing behavior and
[SECURITY.md](SECURITY.md) for private vulnerability reporting. Follow
[RELEASE.md](RELEASE.md) for every release.

## Repository map

- `herdr-plugin.toml`: public actions, events, popup geometry, platform support,
  and runtime entrypoints.
- `src/actions/` and `src/pane.ts`: Herdr entrypoints and popup lifecycle.
- `src/picker.ts` and `src/navigation.ts`: mode orchestration and catalog
  loading.
- `src/client/`: Herdr command and JSON compatibility boundary.
- `src/catalog.ts`, `src/rows.ts`, and `src/terminal-picker.ts`: target
  normalization, visible/searchable rows, and terminal interaction.
- `src/dispatch.ts`: selection dispatch for navigation and agent targets.
- `src/last-workspace/`: locked, atomic previous-workspace state.
- `tests/`: Bun tests mirroring source modules, plus cross-module scenario
  suites (`picker-*`, `subprocess-cancellation`); `scripts/smoke.ts` is the
  isolated real-Herdr PTY test, with shared smoke values in
  `scripts/smoke-support.ts`.

## Commands

Use tool versions from `mise.toml`; `mise.lock` pins their checksums, so run
`mise lock --platform linux-x64,macos-arm64` after changing a tool version. The
floor Herdr compatibility check (`HERDR_SMOKE_FLOOR=1 ./scripts/run-smoke`)
uses `mise.herdr-floor.toml`; install its pin or refresh its lock with
`MISE_ENV=herdr-floor` set (`MISE_ENV=herdr-floor mise install`):

```sh
mise install
bun install --frozen-lockfile
```

Run one test file while iterating:

```sh
bun test tests/<module>.test.ts
```

After cloning, run `scripts/setup-hooks` once. It sets
`core.hooksPath=.githooks` for this clone and its worktrees. The hooks run the
generic checks first (DCO sign-off, message structure, gitleaks secret scan,
signed commits on push), then this repo's checks in `.githooks/<hook>.d/`. They
replace pull-request CI.

All checks must pass before a push. Never bypass them with `--no-verify`. The
generic files in `.githooks/` and `scripts/setup-hooks` are copies of the dotf
template (`templates/githooks/`); change them there, not here.

Commit messages follow `.githooks/GIT_CONVENTION.md`, which `commit-msg` and
`pre-push` enforce. The generic checks need gitleaks, osv-scanner, semgrep,
lizard and markdownlint-cli2, plus actionlint and zizmor when a push changes
workflow files. A missing tool blocks the hook.

`pre-commit` runs the type check, Biome (format and lint), and pinned shell and
Python checks (`scripts/lint-scripts`: `shellcheck`, `shfmt`, and `ruff`) on
the staged files; `pre-push` runs the full gate below (including
`./scripts/run-smoke` on each pushed tip). Biome is a pinned devDependency;
`scripts/biome` refuses a missing binary or one that differs from the
`package.json` pin, so run `bun install --frozen-lockfile` first. Fix formatting
with `bun run format`.

The pre-push gate:

```sh
bun test
bun run typecheck
bun audit
bun run lint
./scripts/lint-scripts
./scripts/run-smoke
```

TypeScript lint and format rules live in `biome.jsonc` (every relaxed rule
carries its reason); shell and Python script lint/format rules live in
`scripts/lint-scripts` with tool versions pinned in `mise.toml`.

Run `./scripts/run-smoke` for changes to plugin registration, Herdr commands or
JSON, popup/TTY behavior, discovery, dispatch, events, or persisted workspace
state. `./scripts/run-smoke` runs pinned `bun`, `herdr`, `fzf`, and `uv` (with
managed Python `3.14.10`) directly without `mise` shims. It requires the tools
in `mise.toml` (plus `MISE_ENV=herdr-floor mise install` for
`HERDR_SMOKE_FLOOR=1`). Use `bun run smoke` only when direct non-shim tools and
managed Python `3.14.10` are already configured on `PATH`.

## Change constraints

- Keep `herdr-plugin.toml`, `package.json`, README action documentation, and
  `tests/manifest.test.ts` aligned when public plugin metadata or entrypoints
  change.
- Use explicit `.ts` extensions for local imports. Keep discriminated-union and
  enum switches exhaustive with a `never` default.
- Parse external Herdr JSON in `src/client/types.ts`. Treat fields as untrusted
  and preserve compatibility fallbacks unless the supported Herdr contract
  changes.
- Route every repository name, branch, label, child-process message, and other
  untrusted terminal string through `src/util/terminal-text.ts`.
  Visible/searchable rows must not expose hidden ids or paths.
- Preserve terminal cleanup on success, cancellation, signals, and failures: raw
  mode, mouse tracking, cursor, wrapping, and alternate-screen state must be
  restored.
- Keep navigation catalogs reload-on-demand. Only agent catalogs poll, currently
  through the picker refresh path.
- Preserve atomic writes and locking for previous-workspace state; event-hook
  failures must not break workspace close behavior.
- Keep child-process invocation argv-based. Do not introduce shell interpolation
  for paths, labels, ids, or queries.
- Keep runtime `dependencies` absent unless the plugin trust model, notices,
  documentation, and manifest tests are intentionally revised.

## Smoke and release safety

`scripts/smoke.ts` redirects all four XDG base directories, removes inherited
`HERDR_*` routing, and verifies the temporary socket path before any Herdr
mutation. Preserve those gates. A named Herdr session alone does not isolate the
shared plugin registry; never test with manual `herdr plugin link`, `unlink`, or
`install` against host configuration.

The automated smoke does not prove mouse click, double-click, wheel behavior, or
visual fidelity. Before release, exercise those paths in a disposable real
terminal session and confirm cleanup leaves the terminal usable.
