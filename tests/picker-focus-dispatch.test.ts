import { expect, test } from "bun:test";

import { watchPickerFocus } from "../src/client/picker-focus.ts";
import { readPickerSnapshot } from "../src/client/picker-snapshot.ts";
import { parsePickerSnapshotResponse } from "../src/client/types.ts";
import {
  ABORT_DEADLINE_MS,
  focusEvent,
  LARGE_SESSION_PANE_COUNT,
  line,
  MAX_ABORT_WAIT_MS,
  OTHER_PANE_ID,
  OVERSIZED_SNAPSHOT_BYTES,
  PANE_ID,
  PONG_TYPE,
  SNAPSHOT_METHOD,
  SPLIT_DELAY_MS,
  snapshotResponse,
  standardHandshake,
  startServer,
  WORKSPACE_ID,
} from "./picker-focus-test-support.ts";

test("opens and accepts with a large valid session snapshot", async () => {
  const handshake = standardHandshake();
  const server = await startServer((request, socket) => {
    if (request.method === SNAPSHOT_METHOD)
      socket.end(line(snapshotResponse(request.id, PANE_ID, LARGE_SESSION_PANE_COUNT)));
    else handshake(request, socket);
  });
  try {
    const watcher = await watchPickerFocus(server.path, PANE_ID);
    expect(watcher.signal.aborted).toBe(false);
    await watcher.prepareDispatch();
    expect(watcher.signal.aborted).toBe(false);
  } finally {
    await server.close();
  }
});

test("rejects a snapshot exceeding its separate bounded budget", async () => {
  const handshake = standardHandshake();
  const server = await startServer((request, socket) => {
    if (request.method === SNAPSHOT_METHOD) socket.end("x".repeat(OVERSIZED_SNAPSHOT_BYTES));
    else handshake(request, socket);
  });
  try {
    await expect(watchPickerFocus(server.path, PANE_ID)).rejects.toThrow();
  } finally {
    await server.close();
  }
});

test("acceptance waits for a pending departure snapshot", async () => {
  let finishSnapshot!: () => void;
  let sawSnapshot!: () => void;
  const pending = new Promise<void>((resolve) => {
    sawSnapshot = resolve;
  });
  let snapshots = 0;
  const handshake = standardHandshake();
  const server = await startServer((request, socket) => {
    if (request.method === SNAPSHOT_METHOD && ++snapshots > 1) {
      finishSnapshot = () => socket.end(line(snapshotResponse(request.id, OTHER_PANE_ID)));
      sawSnapshot();
    } else handshake(request, socket);
  });
  try {
    const watcher = await watchPickerFocus(server.path, PANE_ID);
    (await server.connected).write(focusEvent("pane_focused", { pane_id: OTHER_PANE_ID, workspace_id: WORKSPACE_ID }));
    await pending;
    const acceptance = watcher.prepareDispatch().then(
      () => false,
      () => true,
    );
    finishSnapshot();
    expect(await Promise.race([acceptance, Bun.sleep(ABORT_DEADLINE_MS).then(() => false)])).toBe(true);
    expect(watcher.signal.aborted).toBe(true);
  } finally {
    await server.close();
  }
});

test("acceptance confirms current focus then disconnects without aborting", async () => {
  const server = await startServer(standardHandshake());
  try {
    const watcher = await watchPickerFocus(server.path, PANE_ID);
    await watcher.prepareDispatch();
    expect(server.requests.filter((request) => request.method === SNAPSHOT_METHOD)).toHaveLength(2);
    expect(watcher.signal.aborted).toBe(false);
  } finally {
    await server.close();
  }
});

test("snapshot cancellation closes a blocked native client connection", async () => {
  let received!: () => void;
  let disconnected!: () => void;
  const pending = new Promise<void>((resolve) => {
    received = resolve;
  });
  const closed = new Promise<void>((resolve) => {
    disconnected = resolve;
  });
  const server = await startServer((_request, socket) => {
    socket.once("close", disconnected);
    received();
  });
  const controller = new AbortController();
  try {
    const run = readPickerSnapshot(server.path, PANE_ID, controller.signal).then(
      () => false,
      () => true,
    );
    await pending;
    controller.abort();
    expect(await run).toBe(true);
    expect(await Promise.race([closed.then(() => true), Bun.sleep(ABORT_DEADLINE_MS).then(() => false)])).toBe(true);
  } finally {
    await server.close();
  }
});

test("continuous historical replay cannot extend acceptance indefinitely", async () => {
  const event = focusEvent("pane_focused", { pane_id: OTHER_PANE_ID, workspace_id: WORKSPACE_ID });
  const server = await startServer(standardHandshake({ snapshotSuffix: event }));
  let watcher: Awaited<ReturnType<typeof watchPickerFocus>> | undefined;
  try {
    watcher = await watchPickerFocus(server.path, PANE_ID);
    const rejected = watcher.prepareDispatch().then(
      () => false,
      () => true,
    );
    expect(await Promise.race([rejected, Bun.sleep(MAX_ABORT_WAIT_MS).then(() => false)])).toBe(true);
    expect(server.requests.filter((request) => request.method === SNAPSHOT_METHOD).length).toBeGreaterThan(3);
    expect(watcher.signal.aborted).toBe(true);
  } finally {
    watcher?.stop();
    await server.close();
  }
});

test("native snapshot envelopes retain strict focus validation", () => {
  expect(parsePickerSnapshotResponse(line(snapshotResponse(SNAPSHOT_METHOD)), PANE_ID)).toMatchObject({
    kind: "snapshot",
    globallyFocused: true,
  });
  expect(parsePickerSnapshotResponse(line(snapshotResponse(SNAPSHOT_METHOD, OTHER_PANE_ID)), PANE_ID)).toMatchObject({
    kind: "snapshot",
    globallyFocused: false,
  });
  expect(() => parsePickerSnapshotResponse(line({ error: { message: OTHER_PANE_ID } }), PANE_ID)).toThrow(
    "Malformed picker focus lifecycle message",
  );
  expect(() => parsePickerSnapshotResponse(line({ result: { type: PONG_TYPE } }), PANE_ID)).toThrow(
    "Malformed picker focus lifecycle message",
  );
});

test("stop disconnects without aborting selection", async () => {
  const server = await startServer(standardHandshake());
  try {
    const watcher = await watchPickerFocus(server.path, PANE_ID);
    watcher.stop();
    await Bun.sleep(SPLIT_DELAY_MS);

    expect(watcher.signal.aborted).toBe(false);
  } finally {
    await server.close();
  }
});
