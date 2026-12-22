import { expect, test } from "bun:test";

import { watchPickerFocus } from "../src/client/picker-focus.ts";
import {
  ABORT_DEADLINE_MS,
  ABORT_TIMED_OUT,
  EXPECTED_SUBSCRIPTIONS,
  focusEvent,
  INPUT_SETTLE_MS,
  line,
  OTHER_PANE_ID,
  OTHER_TAB_ID,
  OTHER_WORKSPACE_ID,
  OVERSIZED_PAYLOAD_BYTES,
  PANE_ID,
  SNAPSHOT_METHOD,
  SUBSCRIBE_METHOD,
  snapshotResponse,
  standardHandshake,
  startServer,
  TAB_ID,
  WORKSPACE_ID,
  waitForAbort,
} from "./picker-focus-test-support.ts";

test("caller cancellation interrupts focus setup", async () => {
  const server = await startServer(() => {});
  const controller = new AbortController();
  try {
    const run = watchPickerFocus(server.path, PANE_ID, controller.signal).then(
      () => false,
      () => true,
    );
    await server.connected;
    controller.abort();
    expect(await Promise.race([run, Bun.sleep(ABORT_DEADLINE_MS).then(() => ABORT_TIMED_OUT)])).toBe(true);
    await run;
  } finally {
    await server.close();
  }
});

test("caller cancellation aborts active focus observation", async () => {
  const server = await startServer(standardHandshake());
  const controller = new AbortController();
  try {
    const watcher = await watchPickerFocus(server.path, PANE_ID, controller.signal);
    controller.abort();
    expect(watcher.signal.aborted).toBe(true);
    watcher.stop();
  } finally {
    await server.close();
  }
});

test("subscribes before snapshot and handles split and coalesced messages", async () => {
  const sameFocusEvents =
    focusEvent("pane_focused", { pane_id: PANE_ID, workspace_id: WORKSPACE_ID }) +
    focusEvent("tab_focused", { tab_id: TAB_ID, workspace_id: WORKSPACE_ID }) +
    focusEvent("workspace_focused", { workspace_id: WORKSPACE_ID });
  const server = await startServer(standardHandshake({ splitAcknowledgement: true, snapshotSuffix: sameFocusEvents }));

  try {
    const watcher = await watchPickerFocus(server.path, PANE_ID);

    expect(server.requests.map(({ method }) => method)).toEqual([SUBSCRIBE_METHOD, SNAPSHOT_METHOD]);
    expect(server.requests[0]?.params).toEqual({ subscriptions: EXPECTED_SUBSCRIPTIONS });
    expect(server.requests[1]?.params).toEqual({});
    expect(server.requests[0]?.id).not.toBe(server.requests[1]?.id);
    expect(watcher.signal.aborted).toBe(false);
    watcher.stop();
  } finally {
    await server.close();
  }
});

const departures = [
  ["pane focus", focusEvent("pane_focused", { pane_id: OTHER_PANE_ID, workspace_id: WORKSPACE_ID })],
  ["tab focus", focusEvent("tab_focused", { tab_id: OTHER_TAB_ID, workspace_id: WORKSPACE_ID })],
  ["workspace focus", focusEvent("workspace_focused", { workspace_id: OTHER_WORKSPACE_ID })],
] as const;

for (const [label, event] of departures) {
  test(`aborts when ${label} leaves the owner`, async () => {
    let departed = false;
    const handshake = standardHandshake();
    const server = await startServer((request, socket) => {
      if (departed && request.method === SNAPSHOT_METHOD) socket.end(line(snapshotResponse(request.id, OTHER_PANE_ID)));
      else handshake(request, socket);
    });
    try {
      const watcher = await watchPickerFocus(server.path, PANE_ID);
      const socket = await server.connected;

      departed = true;
      socket.write(event);
      await waitForAbort(watcher.signal);

      expect(watcher.signal.aborted).toBe(true);
    } finally {
      await server.close();
    }
  });
}

test("historical focus events do not cancel the currently focused picker", async () => {
  const server = await startServer(standardHandshake());
  try {
    const watcher = await watchPickerFocus(server.path, PANE_ID);
    (await server.connected).write(focusEvent("pane_focused", { pane_id: OTHER_PANE_ID, workspace_id: WORKSPACE_ID }));
    await Bun.sleep(INPUT_SETTLE_MS);
    expect(watcher.signal.aborted).toBe(false);
    expect(server.requests.filter((request) => request.method === SNAPSHOT_METHOD).length).toBeGreaterThan(1);
    watcher.stop();
  } finally {
    await server.close();
  }
});

test("rejects setup when the snapshot is not globally focused", async () => {
  const server = await startServer((request, socket) => {
    if (request.method === SUBSCRIBE_METHOD)
      socket.write(line({ id: request.id, result: { type: "subscription_started" } }));
    if (request.method === SNAPSHOT_METHOD) socket.write(line(snapshotResponse(request.id, OTHER_PANE_ID)));
  });

  try {
    await expect(watchPickerFocus(server.path, PANE_ID)).rejects.toThrow();
  } finally {
    await server.close();
  }
});

test("aborts on malformed lifecycle JSON", async () => {
  const server = await startServer(standardHandshake());
  try {
    const watcher = await watchPickerFocus(server.path, PANE_ID);
    const socket = await server.connected;

    socket.write("{malformed}\n");
    await waitForAbort(watcher.signal);

    expect(watcher.signal.aborted).toBe(true);
  } finally {
    await server.close();
  }
});

test("aborts on a protocol error after setup", async () => {
  const server = await startServer(standardHandshake());
  try {
    const watcher = await watchPickerFocus(server.path, PANE_ID);
    const socket = await server.connected;

    socket.write(line({ id: "unexpected", error: { code: "failure", message: "secret detail" } }));
    await waitForAbort(watcher.signal);

    expect(watcher.signal.aborted).toBe(true);
    expect(String(watcher.signal.reason)).not.toContain("secret detail");
  } finally {
    await server.close();
  }
});

test("aborts when the active socket disconnects", async () => {
  const server = await startServer(standardHandshake());
  try {
    const watcher = await watchPickerFocus(server.path, PANE_ID);
    const socket = await server.connected;

    socket.end();
    await waitForAbort(watcher.signal);

    expect(watcher.signal.aborted).toBe(true);
  } finally {
    await server.close();
  }
});

test("rejects a setup protocol error", async () => {
  const server = await startServer((request, socket) => {
    socket.write(line({ id: request.id, error: { code: "failure", message: "secret detail" } }));
  });

  try {
    await expect(watchPickerFocus(server.path, PANE_ID)).rejects.toThrow();
  } finally {
    await server.close();
  }
});

test("rejects when the socket disconnects during setup", async () => {
  const server = await startServer((_request, socket) => socket.end());

  try {
    await expect(watchPickerFocus(server.path, PANE_ID)).rejects.toThrow();
  } finally {
    await server.close();
  }
});

test("rejects when setup times out", async () => {
  const server = await startServer(() => {});

  try {
    await expect(watchPickerFocus(server.path, PANE_ID)).rejects.toThrow();
  } finally {
    await server.close();
  }
});

test("rejects an oversized unterminated message", async () => {
  const oversized = "x".repeat(OVERSIZED_PAYLOAD_BYTES);
  const server = await startServer((_request, socket) => socket.write(oversized));

  try {
    await expect(watchPickerFocus(server.path, PANE_ID)).rejects.toThrow();
  } finally {
    await server.close();
  }
});
