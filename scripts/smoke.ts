// Host safety: every herdr process and CLI call runs with all four XDG base
// dirs redirected into a temp root, so config, sessions, sockets, and plugin
// state never touch the host installation. The script aborts before any
// mutation unless the session socket is verified to live under the temp root.
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runOverlayMouseSmoke } from "./smoke-overlay-mouse.ts";
import { runPickerLifecycleSmoke } from "./smoke-picker-lifecycle.ts";
import { PLUGIN_ROOT, SECOND_SESSION_NAME, SESSION_NAME, SmokeRuntime, XDG_CONFIG_DIR } from "./smoke-runtime.ts";
import {
  CONFIG_FILE_NAME,
  KEY_CTRL_C,
  KEY_ENTER,
  KEY_ESCAPE,
  PICKER_PANE_LABEL,
  PLUGIN_ID,
  type SmokeSession,
} from "./smoke-support.ts";

const GIT_COMMAND = "git";
const HERDR_CONFIG_DIR = "herdr";
const HERDR_ONBOARDING_COMPLETE = "onboarding = false\n";
const SMOKE_CONFIG = '[keymap]\nup = ["up", "ctrl-k"]\ndown = ["down", "ctrl-j"]\n';
const KEY_CTRL_J = "\u000a";
const KEY_CTRL_R = "\u0012";
const KEY_INPUT_SETTLE_MS = 100;
// Fixed settles cover popup paths whose state the probe cannot observe directly.
const QUERY_SETTLE_MS = 400;
const CANCEL_SETTLE_MS = 600;
const ESCAPE_SETTLE_MS = 800;
const RELOAD_REDRAW_MS = 1_000;
const SMOKE_QUERY = "smoke-";
const FIRST_WORKSPACE_ID = "w1";
const FIRST_WORKSPACE_LABEL = "smoke-one";
const SEEDED_WORKSPACE_ID = "w2";
const DISPATCH_TARGET_WORKSPACE_ID = "w3";
const DISPATCH_TARGET_WORKSPACE_LABEL = "smoke-two";
const FIXTURE_DEFAULT_BRANCH = "main";
const FIXTURE_WORKTREE_BRANCH = "feature";
const SECOND_SESSION_CHECK_PREFIX = "second ";
const SECOND_SESSION_WORKSPACE_LABEL = "smoke-second-session";
const FIXTURE_REPO_DIR = "sample-repo";
const FIXTURE_WORKTREE_DIR = "sample-repo-wt";
// OSC title escape plus a bidi isolate: the label the sanitizer must neutralize.
const ADVERSARIAL_WORKSPACE_LABEL = "evil\u001B]0;pwn\u0007two\u2066";
const ADVERSARIAL_RENDER_FRAGMENTS = ["\u001b]0;pwn", "\u0007two\u001b"] as const;
const OVERLAY_CONFIG_PREFIX = 'placement = "overlay"\n\n';
const PLUGIN_COMMAND_PENDING_STATUSES: ReadonlySet<string> = new Set(["running", "queued"]);
const PLUGIN_COMMAND_SUCCEEDED = "succeeded";
const ACTION_IDS = [
  "all",
  "projects",
  "workspaces",
  "repo-workspaces",
  "worktrees",
  "repo-worktrees",
  "agents",
  "repo-agents",
  "last-workspace",
] as const;

const rt = new SmokeRuntime();

const git = (cwd: string, ...args: string[]): void => {
  execFileSync(GIT_COMMAND, args, { cwd, stdio: "ignore" });
};

async function startPrimaryServer(): Promise<void> {
  // herdr 0.9.x renders setup in each client, and a fresh config still shows
  // first-run onboarding that captures input before plugin popups. Real
  // installations have completed it, so the isolated runtime must match.
  const herdrConfigDir = join(rt.root, XDG_CONFIG_DIR, HERDR_CONFIG_DIR);
  mkdirSync(herdrConfigDir, { recursive: true });
  writeFileSync(join(herdrConfigDir, CONFIG_FILE_NAME), HERDR_ONBOARDING_COMPLETE, "utf8");

  rt.server = rt.spawnServer(SESSION_NAME, rt.serverLog);
  // No Herdr mutation is allowed until its session socket proves isolation.
  await rt.verifySessionIsolation(SESSION_NAME, "");
}

function createFixtureRepository(): string {
  const repo = join(rt.fixtureRoot, FIXTURE_REPO_DIR);
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", FIXTURE_DEFAULT_BRANCH);
  // Reusing signed history avoids weakening Git policy; CI's shallow checkout must remain fetchable.
  git(repo, "fetch", "-q", "--no-tags", "--update-shallow", PLUGIN_ROOT, "HEAD");
  git(repo, "checkout", "-q", "-B", FIXTURE_DEFAULT_BRANCH, "FETCH_HEAD");
  git(repo, "worktree", "add", "-q", join(rt.fixtureRoot, FIXTURE_WORKTREE_DIR), "-b", FIXTURE_WORKTREE_BRANCH);
  return repo;
}

// Herdr focuses the first workspace because it is alone at creation time; the
// second carries an adversarial label, and the third is the dispatch target.
function createFixtureWorkspaces(repo: string): void {
  const created = rt.cli(["workspace", "create", "--cwd", repo, "--label", FIRST_WORKSPACE_LABEL, "--no-focus"]);
  rt.check("workspace create succeeds", created.code === 0, created.stderr.trim());
  const createdTwo = rt.cli([
    "workspace",
    "create",
    "--cwd",
    join(rt.fixtureRoot, FIXTURE_WORKTREE_DIR),
    "--label",
    ADVERSARIAL_WORKSPACE_LABEL,
    "--no-focus",
  ]);
  rt.check("adversarial workspace create succeeds", createdTwo.code === 0, createdTwo.stderr.trim());
  const createdThree = rt.cli([
    "workspace",
    "create",
    "--cwd",
    repo,
    "--label",
    DISPATCH_TARGET_WORKSPACE_LABEL,
    "--no-focus",
  ]);
  rt.check("dispatch-target workspace create succeeds", createdThree.code === 0, createdThree.stderr.trim());
}

/** Links the checkout into the isolated registry and returns its isolated config directory. */
function linkPlugin(): string {
  const linked = rt.cli(["plugin", "link", PLUGIN_ROOT, "--enabled"]);
  rt.check("plugin links", linked.code === 0, linked.stderr.trim());
  const configDirResult = rt.cli(["plugin", "config-dir", PLUGIN_ID]);
  rt.check("plugin config directory resolves", configDirResult.code === 0, configDirResult.stderr.trim());
  const pluginConfigDir = configDirResult.stdout.trim();
  rt.check("plugin config remains isolated", pluginConfigDir.startsWith(`${rt.root}/`), pluginConfigDir);
  mkdirSync(pluginConfigDir, { recursive: true });
  writeFileSync(join(pluginConfigDir, CONFIG_FILE_NAME), SMOKE_CONFIG, "utf8");

  const actions = rt.cli(["plugin", "action", "list", "--plugin", PLUGIN_ID]);
  let registered: string[] = [];
  try {
    const parsed = JSON.parse(actions.stdout) as { result?: { actions?: Array<{ action_id?: string }> } };
    registered = (parsed.result?.actions ?? []).map((action) => action.action_id ?? "").sort();
  } catch {}
  rt.check(
    "all nine actions register",
    JSON.stringify(registered) === JSON.stringify([...ACTION_IDS].sort()),
    `registered: ${registered.join(", ")}`,
  );
  return pluginConfigDir;
}

// Focus history is what last-workspace toggles through: seed one transition
// (w1 -> w2) so the later picker dispatch (-> w3) records w2 as the previous
// workspace.
async function seedFocusHistory(): Promise<void> {
  const seeded = rt.cli(["workspace", "focus", SEEDED_WORKSPACE_ID]);
  rt.check("focus transition seeds last-workspace memory", seeded.code === 0, seeded.stderr.trim());
  await rt.waitForLastWorkspaceState("last-workspace memory records the seed focus", SEEDED_WORKSPACE_ID);
}

/** Returns the workspace focused before dispatch, which the toggle must restore. */
async function runConfiguredKeymapCase(): Promise<string | undefined> {
  const opened = rt.invokeAction("workspaces");
  rt.check("workspaces action exits cleanly", opened.code === 0, opened.stderr.trim());
  const before = rt.focusedWorkspaceId();
  // Keys route to the focused shell pane until the popup paints, so wait for
  // its prompt instead of guessing how long the render takes.
  await rt.waitForPickerPrompt("configured ctrl-j picker renders", rt.clientRawPath);
  rt.sendInput(rt.attach, SMOKE_QUERY);
  await Bun.sleep(QUERY_SETTLE_MS);
  rt.sendInput(rt.attach, KEY_CTRL_J);
  await Bun.sleep(KEY_INPUT_SETTLE_MS);
  // CR keeps acceptance distinct from Ctrl-J's indistinguishable LF byte.
  rt.sendInput(rt.attach, KEY_ENTER);
  const configuredSelection = await rt.poll("configured ctrl-j selection", () => {
    const focused = rt.focusedWorkspaceId();
    return focused === DISPATCH_TARGET_WORKSPACE_ID ? focused : undefined;
  });
  rt.check(
    "configured ctrl-j dispatches the next selection",
    configuredSelection === DISPATCH_TARGET_WORKSPACE_ID,
    configuredSelection,
  );
  return before;
}

async function runLastWorkspaceToggleCase(before: string | undefined): Promise<void> {
  // The toggle restores whatever the event process recorded last, so the
  // dispatched transition must be persisted before the action reads it.
  await rt.waitForLastWorkspaceState(
    "last-workspace memory records the dispatched focus",
    DISPATCH_TARGET_WORKSPACE_ID,
    before,
  );
  const toggled = rt.invokeAction("last-workspace");
  rt.check("last-workspace action exits cleanly", toggled.code === 0, toggled.stderr.trim());
  await rt.poll("last-workspace restores the previous focus", () => {
    const focused = rt.focusedWorkspaceId();
    return focused === before ? focused : undefined;
  });
}

async function runPopupCancelAndReloadCases(): Promise<void> {
  const bytesBeforeProjects = rt.clientBytes();
  const projects = rt.invokeAction("projects");
  rt.check("projects action exits cleanly", projects.code === 0, projects.stderr.trim());
  await rt.poll("projects picker renders", () => (rt.clientBytes() > bytesBeforeProjects ? "rendered" : undefined));
  rt.sendInput(rt.attach, KEY_CTRL_C);
  await Bun.sleep(CANCEL_SETTLE_MS);

  const reloadReopened = rt.invokeAction("workspaces");
  rt.check("reload picker exits cleanly", reloadReopened.code === 0, reloadReopened.stderr.trim());
  const bytesBeforeReload = rt.clientBytes();
  rt.sendInput(rt.attach, KEY_CTRL_R);
  await Bun.sleep(RELOAD_REDRAW_MS);
  rt.check(
    "ctrl-r redraws the picker",
    rt.clientBytes() > bytesBeforeReload,
    "client output did not grow after ctrl-r",
  );
  rt.sendInput(rt.attach, KEY_ESCAPE);
  await Bun.sleep(CANCEL_SETTLE_MS);
}

// The adversarial workspace label must never reach the client as a live escape
// sequence: the sanitizer strips control bytes, so the rendered text may still
// show inert "]0;pwn" characters, but ESC-prefixed OSC must be absent or the
// terminal would execute it.
function checkAdversarialLabelSanitized(): void {
  const rendered = rt.readClientOutput(rt.clientRawPath);
  rt.check(
    "adversarial label is sanitized in render",
    ADVERSARIAL_RENDER_FRAGMENTS.every((fragment) => !rendered.includes(fragment)),
    "raw OSC payload from the adversarial label reached the client",
  );
}

async function runPopupEscapeCase(): Promise<void> {
  const reopened = rt.invokeAction("workspaces");
  rt.check("reopen picker exits cleanly", reopened.code === 0, reopened.stderr.trim());
  const stableFocus = rt.focusedWorkspaceId();
  rt.sendInput(rt.attach, KEY_ESCAPE);
  await Bun.sleep(ESCAPE_SETTLE_MS);
  const afterEscape = rt.focusedWorkspaceId();
  rt.check(
    "escape closes without dispatching",
    afterEscape === stableFocus,
    `focus moved from ${String(stableFocus)} to ${String(afterEscape)}`,
  );
}

async function runOverlayCancelCase(openLabel: string, name: string, key: string): Promise<void> {
  const opened = rt.invokeAction("workspaces");
  rt.check(openLabel, opened.code === 0, opened.stderr.trim());
  const paneId = await rt.waitForOverlayPicker();
  const focusBefore = rt.focusedWorkspaceId();
  rt.sendInput(rt.attach, key);
  await rt.waitForPaneRemoval(`overlay ${name} removes the picker pane`, paneId);
  const focusAfter = rt.focusedWorkspaceId();
  rt.check(
    `overlay ${name} closes without dispatching`,
    focusAfter === focusBefore,
    `focus moved from ${String(focusBefore)} to ${String(focusAfter)}`,
  );
}

async function runOverlayCancelCases(pluginConfigDir: string): Promise<void> {
  writeFileSync(join(pluginConfigDir, CONFIG_FILE_NAME), `${OVERLAY_CONFIG_PREFIX}${SMOKE_CONFIG}`, "utf8");
  rt.check(
    "no overlay picker exists before opening",
    rt.listPanes()?.every((pane) => pane.label !== PICKER_PANE_LABEL) === true,
  );
  await runOverlayCancelCase("overlay workspaces action exits cleanly", "ctrl-c", KEY_CTRL_C);
  await runOverlayCancelCase("overlay escape action exits cleanly", "escape", KEY_ESCAPE);
}

async function startSecondSession(repo: string): Promise<void> {
  rt.secondServer = rt.spawnServer(SECOND_SESSION_NAME, rt.secondServerLog);
  // The second session gets the same isolation gate before any mutation.
  await rt.verifySessionIsolation(SECOND_SESSION_NAME, SECOND_SESSION_CHECK_PREFIX);
  const secondWorkspace = rt.cliFor(SECOND_SESSION_NAME, [
    "workspace",
    "create",
    "--cwd",
    repo,
    "--label",
    SECOND_SESSION_WORKSPACE_LABEL,
    "--no-focus",
  ]);
  rt.check("second-session workspace creates", secondWorkspace.code === 0, secondWorkspace.stderr.trim());
  rt.secondAttach = rt.spawnClient(SECOND_SESSION_NAME, rt.secondClientRawPath);
  await rt.waitForClientPaint("secondary client paints its first frame", rt.secondClientRawPath);
}

async function runLifecycleCases(repo: string, pluginConfigDir: string): Promise<void> {
  const primarySession: SmokeSession = {
    label: "primary session",
    rawOutputPath: rt.clientRawPath,
    run: rt.cli,
    runAsync: (args) => rt.cliAsyncFor(SESSION_NAME, args),
    input: (text) => rt.sendInput(rt.attach, text),
  };
  const secondarySession: SmokeSession = {
    label: "secondary session",
    rawOutputPath: rt.secondClientRawPath,
    run: (args) => rt.cliFor(SECOND_SESSION_NAME, args),
    runAsync: (args) => rt.cliAsyncFor(SECOND_SESSION_NAME, args),
    input: (text) => rt.sendInput(rt.secondAttach, text),
  };
  await runPickerLifecycleSmoke({
    root: rt.root,
    repo,
    pluginConfigDir,
    baseConfig: SMOKE_CONFIG,
    primary: primarySession,
    secondary: secondarySession,
    firstWorkspaceId: FIRST_WORKSPACE_ID,
    firstWorkspaceLabel: FIRST_WORKSPACE_LABEL,
    dispatchWorkspaceId: DISPATCH_TARGET_WORKSPACE_ID,
    dispatchWorkspaceLabel: DISPATCH_TARGET_WORKSPACE_LABEL,
    check: rt.check,
    poll: rt.poll,
  });
}

async function checkPluginCommandsSucceeded(): Promise<void> {
  for (const [label, sessionName] of [
    ["primary", SESSION_NAME],
    ["secondary", SECOND_SESSION_NAME],
  ] as const) {
    let pluginEntries: Array<Record<string, unknown> & { status?: string }> = [];
    // Focus events can outlive picker teardown; running hooks are not failed commands.
    await rt.poll(`${label} plugin commands settle`, () => {
      const logs = rt.cliFor(sessionName, ["plugin", "log", "list"]);
      try {
        const parsed = JSON.parse(logs.stdout) as {
          result?: { logs?: Array<Record<string, unknown> & { status?: string }> };
        };
        pluginEntries = parsed.result?.logs ?? [];
      } catch {
        pluginEntries = [{ error: "invalid plugin log response" }];
      }
      return pluginEntries.some(
        (entry) => entry.status !== undefined && PLUGIN_COMMAND_PENDING_STATUSES.has(entry.status),
      )
        ? undefined
        : "settled";
    });
    const failedEntries = pluginEntries.filter((entry) => entry.status !== PLUGIN_COMMAND_SUCCEEDED);
    rt.check(`every ${label} plugin command succeeded`, failedEntries.length === 0, JSON.stringify(failedEntries));
  }
}

async function main(): Promise<void> {
  console.error(`smoke root: ${rt.root}`);
  mkdirSync(rt.fixtureRoot, { recursive: true });
  await startPrimaryServer();
  const repo = createFixtureRepository();
  createFixtureWorkspaces(repo);
  const pluginConfigDir = linkPlugin();
  rt.attach = rt.spawnClient(SESSION_NAME, rt.clientRawPath);
  await rt.waitForClientPaint("primary client paints its first frame", rt.clientRawPath);
  await seedFocusHistory();
  const before = await runConfiguredKeymapCase();
  await runLastWorkspaceToggleCase(before);
  await runPopupCancelAndReloadCases();
  checkAdversarialLabelSanitized();
  await runPopupEscapeCase();
  await runOverlayCancelCases(pluginConfigDir);
  await runOverlayMouseSmoke(rt, repo);
  await startSecondSession(repo);
  await runLifecycleCases(repo, pluginConfigDir);
  await checkPluginCommandsSucceeded();
  console.error("smoke passed");
  rt.finish(0);
}

process.on("exit", () => {
  // Belt and braces if finish() was bypassed: only clean up on success.
  if (process.exitCode === 0 || process.exitCode === undefined) {
    try {
      rmSync(rt.root, { recursive: true, force: true });
    } catch {}
  }
});

main().catch((error: unknown) => {
  console.error(`smoke crashed: ${error instanceof Error ? error.message : String(error)}`);
  rt.finish(1);
});
