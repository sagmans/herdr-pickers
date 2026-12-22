import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const PANE_ID = "pane-owner";
export const OTHER_PANE_ID = "pane-other";
export const TAB_ID = "tab-owner";
export const OTHER_TAB_ID = "tab-other";
export const WORKSPACE_ID = "workspace-owner";
export const OTHER_WORKSPACE_ID = "workspace-other";
export const SOCKET_NAME = "s";
export const TEMP_PREFIX = "hpf-";
export const DEFAULT_HERDR_BINARY = "herdr";
export const HERDR_VERSION_PATTERN = /(\d+\.\d+\.\d+)/;
export const AGENT_STATUS = "idle";
export const MAX_ABORT_WAIT_MS = 2_000;
export const SPLIT_DELAY_MS = 5;
export const INPUT_SETTLE_MS = 50;
export const ABORT_DEADLINE_MS = 100;
export const ABORT_TIMED_OUT = "timed-out";
export const OVERSIZED_PAYLOAD_BYTES = 128 * 1024;
export const LARGE_SESSION_PANE_COUNT = 512;
export const OVERSIZED_SNAPSHOT_BYTES = 2 * 1024 * 1024;
export const SUBSCRIBE_METHOD = "events.subscribe";
export const SNAPSHOT_METHOD = "session.snapshot";
export const PING_METHOD = "ping";
export const PONG_TYPE = "pong";
export const EXPECTED_SUBSCRIPTIONS = [
  { type: "pane.focused" },
  { type: "tab.focused" },
  { type: "workspace.focused" },
];

interface HerdrRuntime {
  readonly version: string;
  readonly protocol: number;
}

// The native CLI refuses a socket whose API protocol differs from its own, and
// these tests run against whichever Herdr HERDR_BIN_PATH or PATH provides.
// Probing that exact binary keeps the fake socket compatible across releases.
const HERDR_RUNTIME: HerdrRuntime = probeHerdrRuntime();

function probeHerdrRuntime(): HerdrRuntime {
  const binary = process.env.HERDR_BIN_PATH ?? DEFAULT_HERDR_BINARY;
  const stdio = ["ignore", "pipe", "ignore"] as const;
  const schema = JSON.parse(
    execFileSync(binary, ["api", "schema", "--json"], { encoding: "utf8", stdio: [...stdio] }),
  ) as { protocol?: unknown };
  if (typeof schema.protocol !== "number") throw new Error(`Herdr did not report an API protocol: ${binary}`);
  const version = HERDR_VERSION_PATTERN.exec(
    execFileSync(binary, ["--version"], { encoding: "utf8", stdio: [...stdio] }),
  )?.[1];
  if (!version) throw new Error(`Herdr did not report a version: ${binary}`);
  return { version, protocol: schema.protocol };
}

export interface TestServer {
  readonly path: string;
  readonly requests: Record<string, unknown>[];
  readonly connected: Promise<Socket>;
  close(): Promise<void>;
}

export type RequestHandler = (request: Record<string, unknown>, socket: Socket) => void;

export function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

export function snapshotResponse(id: unknown, focusedPaneId = PANE_ID, paneCount = 1): Record<string, unknown> {
  return {
    id,
    result: {
      type: "session_snapshot",
      snapshot: {
        version: HERDR_RUNTIME.version,
        protocol: HERDR_RUNTIME.protocol,
        focused_workspace_id: focusedPaneId === PANE_ID ? WORKSPACE_ID : OTHER_WORKSPACE_ID,
        focused_tab_id: focusedPaneId === PANE_ID ? TAB_ID : OTHER_TAB_ID,
        focused_pane_id: focusedPaneId,
        workspaces: [
          {
            workspace_id: WORKSPACE_ID,
            number: 1,
            label: "Owner workspace",
            focused: focusedPaneId === PANE_ID,
            pane_count: paneCount,
            tab_count: 1,
            active_tab_id: TAB_ID,
            agent_status: AGENT_STATUS,
          },
        ],
        tabs: [
          {
            tab_id: TAB_ID,
            workspace_id: WORKSPACE_ID,
            number: 1,
            label: "Owner tab",
            focused: focusedPaneId === PANE_ID,
            pane_count: paneCount,
            agent_status: AGENT_STATUS,
          },
        ],
        panes: Array.from({ length: paneCount }, (_, index) => ({
          pane_id: index === 0 ? PANE_ID : `${OTHER_PANE_ID}-${index}`,
          terminal_id: `terminal-${index}`,
          workspace_id: WORKSPACE_ID,
          tab_id: TAB_ID,
          focused: index === 0 && focusedPaneId === PANE_ID,
          agent_status: AGENT_STATUS,
          revision: 0,
        })),
        layouts: [],
        agents: [],
      },
    },
  };
}

export function focusEvent(
  event: "pane_focused" | "tab_focused" | "workspace_focused",
  values: Record<string, unknown>,
): string {
  return line({ event, data: { type: event, ...values } });
}

export async function startServer(onRequest: RequestHandler): Promise<TestServer> {
  const directory = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  const path = join(directory, SOCKET_NAME);
  const sockets = new Set<Socket>();
  const requests: Record<string, unknown>[] = [];
  let resolveConnected!: (socket: Socket) => void;
  const connected = new Promise<Socket>((resolve) => {
    resolveConnected = resolve;
  });
  const server = createServer((socket) => {
    sockets.add(socket);
    resolveConnected(socket);
    let buffer = "";
    let requested = false;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const raw = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const request = JSON.parse(raw) as Record<string, unknown>;
        // The native CLI checks protocol compatibility before requesting a snapshot.
        if (request.method === PING_METHOD) {
          socket.end(
            line({
              id: request.id,
              result: { type: PONG_TYPE, version: HERDR_RUNTIME.version, protocol: HERDR_RUNTIME.protocol },
            }),
          );
          return;
        }
        requests.push(request);
        if (!requested) {
          requested = true;
          onRequest(request, socket);
        }
        newline = buffer.indexOf("\n");
      }
    });
    socket.once("close", () => sockets.delete(socket));
  });
  await listen(server, path);

  return {
    path,
    requests,
    connected,
    async close() {
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

export function standardHandshake(
  options: { readonly splitAcknowledgement?: boolean; readonly snapshotSuffix?: string } = {},
): RequestHandler {
  let subscription: Socket;
  return (request, socket) => {
    if (request.method === SUBSCRIBE_METHOD) {
      subscription = socket;
      const acknowledgement = line({ id: request.id, result: { type: "subscription_started" } });
      if (options.splitAcknowledgement) {
        const midpoint = Math.floor(acknowledgement.length / 2);
        socket.write(acknowledgement.slice(0, midpoint));
        setTimeout(() => socket.write(acknowledgement.slice(midpoint)), SPLIT_DELAY_MS);
      } else {
        socket.write(acknowledgement);
      }
      return;
    }
    if (request.method === SNAPSHOT_METHOD) {
      subscription.write(options.snapshotSuffix ?? "");
      socket.end(line(snapshotResponse(request.id)));
    }
  };
}

export async function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const aborted = new Promise<void>((resolve) => {
    function onAbort(): void {
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const timedOut = Bun.sleep(MAX_ABORT_WAIT_MS).then(() => {
    throw new Error("focus watcher did not abort");
  });
  await Promise.race([aborted, timedOut]);
}
