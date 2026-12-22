// Isolated runtime harness for the real-Herdr smoke suite: manages temp XDG
// homes, session processes, PTY bridges, polling, and cleanup so smoke cases
// stay small and focused on assertions.
import { execFileSync } from "node:child_process";
import { mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { type CliResult, PICKER_PANE_LABEL, PLUGIN_ID, WORKSPACES_PICKER_PROMPT } from "./smoke-support.ts";
import {
  POLL_BACKOFF_FACTOR,
  POLL_INTERVAL_MAX_MS,
  POLL_INTERVAL_MS,
  POLL_TIMEOUT_EXTENDED_MS,
  POLL_TIMEOUT_MS,
} from "./smoke-timing.ts";

export const PLUGIN_ROOT = join(import.meta.dir, "..");
// Resolved from PATH on purpose: mise pins the Herdr version the smoke targets.
export const HERDR_COMMAND = "herdr";
// A minimal PATH must fail before the PTY bridge can select the system Python.
const PYTHON_COMMAND = ["uv", "run", "--no-project", "--python-preference", "only-managed", "python"] as const;
const PTY_BRIDGE_SCRIPT = "smoke-pty.py";
const CLIENT_TERM = "xterm-256color";
export const XDG_CONFIG_DIR = "x";
export const XDG_STATE_DIR = "s";
const XDG_DATA_DIR = "d";
const XDG_CACHE_DIR = "c";
// Herdr spreads plugin state below the state home; the smoke looks the file up
// instead of assuming the layout so a Herdr change fails loudly.
const PLUGIN_STATE_FILE_NAME = "state.json";
const PLUGIN_STATE_SEARCH_DEPTH = 4;
const PLUGIN_STATE_CURRENT_KEY = "current_workspace_id";
const PLUGIN_STATE_PREVIOUS_KEY = "last_workspace_id";
const CLIENT_EXIT_GRACE_MS = 1_000;
const SESSION_SUFFIX = Date.now().toString(36);
export const SESSION_NAME = `s-${SESSION_SUFFIX}`;
export const SECOND_SESSION_NAME = `t-${SESSION_SUFFIX}`;
// A terminal escape sequence in the client stream proves a real TUI frame was
// painted; the raw PTY file exists as soon as the bridge starts.
const CLIENT_PAINT_MARKER = "\u001b[";
// Picker labels reach the client as UTF-8, so prompt matching must decode the
// raw PTY stream the same way; the ASCII escape marker survives either codec.
const CLIENT_OUTPUT_ENCODING = "utf8";
const MOUSE_SETTLE_FRAME_INITIAL = "";

export interface WorkspaceListRow {
  readonly workspace_id?: string;
  readonly label?: string;
  readonly focused?: boolean;
}

interface LastWorkspaceState {
  readonly current?: string | undefined;
  readonly previous?: string | undefined;
}

export type ServerProc = Bun.Subprocess<"ignore", number, number>;
export type AttachProc = Bun.Subprocess<"pipe", number, "ignore">;

export class SmokeRuntime {
  readonly root: string;
  readonly fixtureRoot: string;
  readonly serverLog: string;
  readonly secondServerLog: string;
  readonly clientRawPath: string;
  readonly secondClientRawPath: string;
  readonly isolatedSessions = new Set<string>();
  server: ServerProc | undefined;
  secondServer: ServerProc | undefined;
  attach: AttachProc | undefined;
  secondAttach: AttachProc | undefined;
  private pluginStatePath: string | undefined;

  constructor() {
    // Short root: herdr socket paths must stay under the sockaddr_un sun_path
    // limit (104 bytes on macOS), which rules out long tmpdir prefixes.
    this.root = mkdtempSync("/tmp/hps-");
    this.fixtureRoot = join(this.root, "fixture");
    this.serverLog = join(this.root, "server.log");
    this.secondServerLog = join(this.root, "server-second.log");
    this.clientRawPath = join(this.root, "client.raw");
    this.secondClientRawPath = join(this.root, "client-second.raw");
  }

  clientBytes(): number {
    try {
      return statSync(this.clientRawPath).size;
    } catch {
      return 0;
    }
  }

  // Environment that routes every herdr invocation into the isolated config.
  isolatedEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (key.startsWith("HERDR_")) continue;
      env[key] = value;
    }
    // XDG_CONFIG_HOME redirects herdr's whole tree (config, sessions,
    // plugin registry, sockets) into the temp root; HERDR_CONFIG_PATH alone
    // only moves the config file, not the sessions directory.
    // herdr spreads state across every XDG base dir; redirecting only
    // XDG_CONFIG_HOME leaked plugin state into the host ~/.local/state.
    env.XDG_CONFIG_HOME = join(this.root, XDG_CONFIG_DIR);
    env.XDG_STATE_HOME = join(this.root, XDG_STATE_DIR);
    env.XDG_DATA_HOME = join(this.root, XDG_DATA_DIR);
    env.XDG_CACHE_HOME = join(this.root, XDG_CACHE_DIR);
    return env;
  }

  readonly cli = (args: readonly string[]): CliResult => this.cliFor(SESSION_NAME, args);

  cliFor(sessionName: string, args: readonly string[]): CliResult {
    try {
      const stdout = execFileSync(HERDR_COMMAND, [...args], {
        env: { ...this.isolatedEnv(), HERDR_SESSION: sessionName },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { code: 0, stdout, stderr: "" };
    } catch (error) {
      const failure = error as { status?: number; stdout?: string; stderr?: string };
      return { code: failure.status ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
    }
  }

  async cliAsyncFor(sessionName: string, args: readonly string[]): Promise<CliResult> {
    const proc = Bun.spawn([HERDR_COMMAND, ...args], {
      env: { ...this.isolatedEnv(), HERDR_SESSION: sessionName },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  }

  readonly check = (label: string, ok: boolean, detail?: string): void => {
    console.error(`${ok ? "ok" : "FAIL"}  ${label}${ok || !detail ? "" : ` — ${detail}`}`);
    if (!ok) this.finish(1);
  };

  readonly poll = async (
    label: string,
    probe: () => string | undefined,
    timeoutMs: number = POLL_TIMEOUT_MS,
  ): Promise<string> => {
    const deadline = Date.now() + timeoutMs;
    let interval = POLL_INTERVAL_MS;
    let probeError: string | undefined;
    for (;;) {
      try {
        const value = probe();
        if (value !== undefined) return value;
        probeError = undefined;
      } catch (error) {
        // A transient probe failure while a picker starts must not end the run;
        // the last error is reported if the deadline expires.
        probeError = error instanceof Error ? error.message : String(error);
      }
      if (Date.now() > deadline) {
        this.check(
          label,
          false,
          `timed out after ${timeoutMs} ms${probeError === undefined ? "" : ` (last probe error: ${probeError})`}`,
        );
        return "";
      }
      await Bun.sleep(interval);
      interval = Math.min(POLL_INTERVAL_MAX_MS, Math.round(interval * POLL_BACKOFF_FACTOR));
    }
  };

  async verifySessionIsolation(sessionName: string, label: string): Promise<void> {
    await this.poll(`${label}server becomes ready`, () =>
      this.cliFor(sessionName, ["pane", "list"]).code === 0 ? "ready" : undefined,
    );
    const status = this.cliFor(sessionName, ["status", "server"]);
    this.check(
      `${label}runtime is isolated under temp config`,
      status.code === 0 && status.stdout.includes(`${this.root}/`),
      `unexpected socket path in: ${status.stdout.trim()}`,
    );
    this.isolatedSessions.add(sessionName);
  }

  sendInput(proc: AttachProc | undefined, text: string): void {
    if (!proc) throw new Error("smoke PTY is not attached");
    proc.stdin.write(text);
  }

  finish(code: number): never {
    if (code !== 0) {
      console.error(`keeping smoke root for inspection: ${this.root}`);
      for (const sessionName of this.isolatedSessions) {
        writeFileSync(
          join(this.root, `${sessionName}-plugins.json`),
          this.cliFor(sessionName, ["plugin", "log", "list"]).stdout,
        );
      }
    }
    if (this.isolatedSessions.has(SESSION_NAME)) this.cli(["plugin", "unlink", PLUGIN_ID]);
    for (const sessionName of [SESSION_NAME, SECOND_SESSION_NAME]) {
      if (!this.isolatedSessions.has(sessionName)) continue;
      this.cliFor(sessionName, ["session", "stop", sessionName]);
      this.cliFor(sessionName, ["session", "delete", sessionName]);
    }
    for (const proc of [this.server, this.secondServer]) {
      if (!proc) continue;
      try {
        proc.kill();
      } catch {}
    }
    // Attached TUI clients exit once their session disappears. Signalling them
    // first wedged them in exit on macOS, and their PTY bridges then waited
    // forever, so let the session shutdown reach them before the fallback kill.
    Bun.sleepSync(CLIENT_EXIT_GRACE_MS);
    for (const proc of [this.attach, this.secondAttach]) {
      if (!proc) continue;
      try {
        proc.kill();
      } catch {}
    }
    if (code === 0) {
      try {
        rmSync(this.root, { recursive: true, force: true });
      } catch {}
    }
    process.exit(code);
  }

  listPanes(): Array<{ pane_id: string; label?: string; focused?: boolean }> | undefined {
    const result = this.cli(["pane", "list"]);
    if (result.code !== 0) return undefined;
    try {
      const parsed = JSON.parse(result.stdout) as {
        result?: { panes?: Array<{ pane_id: string; label?: string; focused?: boolean }> };
      };
      const panes = parsed.result?.panes;
      if (!Array.isArray(panes) || panes.some((pane) => !pane || typeof pane.pane_id !== "string")) return undefined;
      return panes;
    } catch {
      return undefined;
    }
  }

  async waitForOverlayPicker(): Promise<string> {
    // Other panes can redraw before the picker exists, so client byte counts
    // cannot prove that cancellation input will reach the picker.
    return this.poll(
      "overlay picker renders",
      () => {
        const panes = this.listPanes();
        if (panes === undefined) return undefined;
        const pane = panes.find((candidate) => candidate.label === PICKER_PANE_LABEL && candidate.focused === true);
        if (!pane) {
          // A picker pane that exists but never takes focus is the interesting
          // timeout, so the failure detail reports it instead of "no pane".
          const unfocused = panes.filter((candidate) => candidate.label === PICKER_PANE_LABEL);
          if (unfocused.length > 0) throw new Error(`picker pane exists without focus: ${JSON.stringify(unfocused)}`);
          return undefined;
        }
        const text = this.visiblePaneText(pane.pane_id);
        if (text === undefined) throw new Error(`pane read failed for ${pane.pane_id}`);
        if (!text.includes(WORKSPACES_PICKER_PROMPT))
          throw new Error(`pane ${pane.pane_id} shows: ${JSON.stringify(text.slice(0, 160))}`);
        return pane.pane_id;
      },
      POLL_TIMEOUT_EXTENDED_MS,
    );
  }

  async waitForPaneRemoval(label: string, paneId: string): Promise<void> {
    await this.poll(label, () =>
      this.listPanes()?.some((pane) => pane.pane_id === paneId) === false ? paneId : undefined,
    );
    this.check(label, true);
  }

  visiblePaneText(paneId: string): string | undefined {
    const output = this.cli(["pane", "read", paneId, "--source", "visible", "--format", "text"]);
    return output.code === 0 ? output.stdout : undefined;
  }

  readClientOutput(path: string): string {
    try {
      return readFileSync(path, CLIENT_OUTPUT_ENCODING);
    } catch {
      return "";
    }
  }

  listWorkspaceRows(): WorkspaceListRow[] {
    const result = this.cli(["workspace", "list"]);
    if (result.code !== 0) return [];
    try {
      const parsed = JSON.parse(result.stdout) as { result?: { workspaces?: WorkspaceListRow[] } };
      return parsed.result?.workspaces ?? [];
    } catch {
      return [];
    }
  }

  focusedWorkspaceId(): string | undefined {
    return this.listWorkspaceRows().find((workspace) => workspace.focused)?.workspace_id;
  }

  workspaceIdForLabel(label: string): string | undefined {
    return this.listWorkspaceRows().find((workspace) => workspace.label === label)?.workspace_id;
  }

  // Client readiness is an event, not a fixed delay: a loaded runner can take
  // longer than any sleep to connect and paint, and keystrokes sent before the
  // first frame land in the shell instead of the picker.
  async waitForClientPaint(label: string, rawOutputPath: string): Promise<void> {
    await this.poll(
      label,
      () => (this.readClientOutput(rawOutputPath).includes(CLIENT_PAINT_MARKER) ? "painted" : undefined),
      POLL_TIMEOUT_EXTENDED_MS,
    );
    this.check(label, true);
  }

  async waitForPickerPrompt(label: string, rawOutputPath: string): Promise<void> {
    await this.poll(
      label,
      () => (this.readClientOutput(rawOutputPath).includes(WORKSPACES_PICKER_PROMPT) ? "rendered" : undefined),
      POLL_TIMEOUT_EXTENDED_MS,
    );
    this.check(label, true);
  }

  // Focus history is written by a one-shot event process, so the toggle action
  // must not run until the transition it depends on is persisted; polling the
  // file is the only observable the smoke has for that write.
  async waitForLastWorkspaceState(label: string, current: string, previous?: string): Promise<void> {
    await this.poll(
      label,
      () => {
        const state = this.readLastWorkspaceState();
        if (state?.current !== current) return undefined;
        if (previous !== undefined && state.previous !== previous) return undefined;
        return state.previous ?? current;
      },
      POLL_TIMEOUT_EXTENDED_MS,
    );
    this.check(label, true);
  }

  private readLastWorkspaceState(): LastWorkspaceState | undefined {
    this.pluginStatePath ??= findPluginStateFile(join(this.root, XDG_STATE_DIR), PLUGIN_STATE_SEARCH_DEPTH);
    if (this.pluginStatePath === undefined) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(this.pluginStatePath, "utf8")) as Record<string, unknown>;
      const current = parsed[PLUGIN_STATE_CURRENT_KEY];
      const previous = parsed[PLUGIN_STATE_PREVIOUS_KEY];
      return {
        current: typeof current === "string" ? current : undefined,
        previous: typeof previous === "string" ? previous : undefined,
      };
    } catch {
      return undefined;
    }
  }

  // A pane read can land while the picker is still painting, and a torn frame
  // yields both wrong rows and wrong scroll comparisons; requiring two identical
  // consecutive reads makes every later assertion act on a quiesced screen.
  async waitForSettledFrame(label: string, paneId: string): Promise<string> {
    let previous = MOUSE_SETTLE_FRAME_INITIAL;
    return this.poll(
      label,
      () => {
        const text = this.visiblePaneText(paneId);
        if (text === undefined) return undefined;
        const settled = text === previous ? text : undefined;
        previous = text;
        return settled;
      },
      POLL_TIMEOUT_EXTENDED_MS,
    );
  }

  async sendPaneInput(paneId: string, label: string, text: string): Promise<void> {
    const sent = this.cli(["pane", "send-text", paneId, text]);
    this.check(label, sent.code === 0, sent.stderr.trim());
  }

  invokeAction(action: string): CliResult {
    return this.cli(["plugin", "action", "invoke", `${PLUGIN_ID}.${action}`]);
  }

  spawnServer(sessionName: string, logPath: string): ServerProc {
    const logFd = openSync(logPath, "a");
    return Bun.spawn([HERDR_COMMAND, "--session", sessionName, "server"], {
      env: { ...this.isolatedEnv(), HERDR_SESSION: sessionName },
      stdin: "ignore",
      stdout: logFd,
      stderr: logFd,
    });
  }

  // A real PTY is required because popup input routes through the attached client.
  spawnClient(sessionName: string, rawOutputPath: string): AttachProc {
    const rawOutput = openSync(rawOutputPath, "a");
    return Bun.spawn(
      [...PYTHON_COMMAND, join(import.meta.dir, PTY_BRIDGE_SCRIPT), HERDR_COMMAND, "--session", sessionName],
      {
        env: { ...this.isolatedEnv(), HERDR_SESSION: sessionName, TERM: CLIENT_TERM },
        stdin: "pipe",
        stdout: rawOutput,
        stderr: "ignore",
      },
    );
  }
}

function findPluginStateFile(directory: string, depth: number): string | undefined {
  if (depth < 0) return undefined;
  try {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isFile() && entry.name === PLUGIN_STATE_FILE_NAME) return path;
      if (entry.isDirectory()) {
        const nested = findPluginStateFile(path, depth - 1);
        if (nested !== undefined) return nested;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}
