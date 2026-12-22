import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { PICKER_TOKEN_ENV, PickerSession } from "../src/picker-session.ts";

const TEMP_PREFIX = "/tmp/hpp-focus-";
const PANE = "picker-pane";
const OTHER = "other-pane";
const TAB = "picker-tab";
const WORKSPACE = "picker-workspace";
const STOP = "\x1b[?1049l";
const STALE_TOKEN = "stale-generation";
const PRIVATE_EXECUTABLE_MODE = 0o700;
const TEST_TIMEOUT_MS = 10_000;
const PTY = join(import.meta.dir, "fixtures/picker-pane-pty.py");
// Fixture environments omit PATH, so resolve the managed launcher before isolation.
const UV_COMMAND = Bun.which("uv");
if (!UV_COMMAND) throw new Error("The pane fixtures require uv on the parent PATH");
const PYTHON_COMMAND = [UV_COMMAND, "run", "--no-project", "--python-preference", "only-managed", "python"] as const;
const ENTRYPOINT = join(import.meta.dir, "../src/pane.ts");
const FAKE_COMMAND = `#!${process.execPath}
import { createConnection } from "node:net";
const socket = createConnection(process.env.HERDR_SOCKET_PATH);
socket.on("connect", () => socket.write(JSON.stringify({ method: "test.command", args: process.argv.slice(2) }) + "\\n"));
socket.on("data", data => process.stdout.write(data));
`;

function snapshot(focused: boolean) {
  return {
    result: {
      type: "session_snapshot",
      snapshot: {
        focused_workspace_id: WORKSPACE,
        focused_tab_id: TAB,
        focused_pane_id: focused ? PANE : OTHER,
        workspaces: [{ workspace_id: WORKSPACE, focused: true, active_tab_id: TAB }],
        tabs: [{ tab_id: TAB, workspace_id: WORKSPACE, focused: true }],
        panes: [{ pane_id: PANE, tab_id: TAB, workspace_id: WORKSPACE, focused }],
      },
    },
  };
}

async function startMockPaneServer(
  onRequest: (
    request: { id?: unknown; method: string; args?: string[]; params?: { pane_id: string } },
    socket: Socket,
  ) => void,
): Promise<{
  root: string;
  socketPath: string;
  close(): Promise<void>;
}> {
  const root = mkdtempSync(TEMP_PREFIX);
  const socketPath = join(root, "s");
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (data) => {
      buffer += data.toString();
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(buffer.slice(0, newline)) as {
        id?: unknown;
        method: string;
        args?: string[];
        params?: { pane_id: string };
      };
      buffer = "";
      onRequest(request, socket);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    root,
    socketPath,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function runPtyEntrypoint(
  env: Record<string, string>,
  token: string,
): Promise<{ output: string; error: string; status: number }> {
  const child = Bun.spawn([...PYTHON_COMMAND, PTY, Bun.which("bun")!, ENTRYPOINT], {
    env: { ...env, [PICKER_TOKEN_ENV]: token },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const [output, error, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { output, error, status };
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await child.exited;
    }
  }
}

for (const scenario of ["setup-error", "protocol-error", "departure"] as const) {
  test(
    `pane entrypoint distinguishes ${scenario} from cancellation`,
    async () => {
      let observer: Socket | undefined;
      let snapshots = 0;
      let closes = 0;
      const mockServer = await startMockPaneServer((request, socket) => {
        if (request.method === "events.subscribe") {
          observer = socket;
          const result =
            scenario === "setup-error"
              ? { error: { message: "private detail" } }
              : { result: { type: "subscription_started" } };
          socket.write(`${JSON.stringify({ id: request.id, ...result })}\n`);
        } else if (request.method === "plugin.pane.close") {
          closes++;
          socket.end("{}\n");
        } else if (request.method === "test.command") {
          if (request.args?.includes("snapshot")) {
            snapshots++;
            socket.end(JSON.stringify(snapshot(snapshots === 1)));
            if (snapshots === 1)
              socket.once("close", () => {
                observer?.write(
                  scenario === "protocol-error"
                    ? "{malformed private detail}\n"
                    : `${JSON.stringify({
                        event: "pane_focused",
                        data: { type: "pane_focused", pane_id: OTHER, workspace_id: WORKSPACE },
                      })}\n`,
                );
              });
          } else socket.end(JSON.stringify({ result: { workspaces: [] } }));
        }
      });
      const binary = join(mockServer.root, "herdr-test.ts");
      writeFileSync(binary, FAKE_COMMAND, { mode: PRIVATE_EXECUTABLE_MODE });
      const env = {
        HERDR_SOCKET_PATH: mockServer.socketPath,
        HERDR_PLUGIN_STATE_DIR: mockServer.root,
        HERDR_PLUGIN_CONFIG_DIR: mockServer.root,
        HERDR_PANE_ID: PANE,
        HERDR_BIN_PATH: binary,
      };
      const session = new PickerSession(env);
      try {
        const probe = Bun.spawn([binary, "workspace", "list"], { env, stdout: "pipe", stderr: "pipe" });
        expect(await new Response(probe.stderr).text()).toBe("");
        expect(await probe.exited).toBe(0);
        const token = await session.reserve("overlay", async () => false);
        session.request("workspaces", {});
        const { output, error, status } = await runPtyEntrypoint(env, token!);
        expect(error).toBe("");
        expect(status).toBe(scenario === "departure" ? 0 : 1);
        expect(output).toContain(STOP);
        expect(closes).toBe(1);
        expect(output).not.toContain("private detail");
        if (scenario !== "departure") expect(output).toMatch(/picker focus observation/i);
        else expect(snapshots).toBeGreaterThan(1);
      } finally {
        session.close();
        await mockServer.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
}

test(
  "a rejected overlay child closes only the pane Herdr opened for it",
  async () => {
    const closedPanes: string[] = [];
    const mockServer = await startMockPaneServer((request, socket) => {
      if (request.method === "plugin.pane.close") {
        if (request.params?.pane_id) closedPanes.push(request.params.pane_id);
        socket.end("{}\n");
      }
    });
    const env = {
      HERDR_SOCKET_PATH: mockServer.socketPath,
      HERDR_PLUGIN_STATE_DIR: mockServer.root,
      HERDR_PLUGIN_CONFIG_DIR: mockServer.root,
      HERDR_PANE_ID: PANE,
    };
    const session = new PickerSession(env);
    try {
      const { output, error, status } = await runPtyEntrypoint(env, STALE_TOKEN);
      expect(error).toBe("");
      expect(status).toBe(1);
      expect(output).toContain("Picker reservation is missing or stale");
      expect(closedPanes).toEqual([PANE]);
    } finally {
      session.close();
      await mockServer.close();
    }
  },
  TEST_TIMEOUT_MS,
);
