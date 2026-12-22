import { expect, test } from "bun:test";

import type { PickerItem } from "../src/picker-row.ts";
import {
  AGENT_NOUN,
  FakeTerminal,
  FakeTimers,
  TEST_ITEMS as ITEMS,
  NO_AGENTS_MESSAGE,
  plainFrameText as plain,
  runAdapterPicker,
  TEST_PICKER_STATE as STATE,
  TALL_VIEWPORT,
  VIEWPORT,
} from "./terminal-picker-test-support.ts";

const REFRESH_INTERVAL_MILLISECONDS = 1000;
const BACKGROUND_FAILURE_TIMEOUT_MILLISECONDS = 100;
const AGENT_PICKER_OPTIONS = { noun: AGENT_NOUN, live: true, emptyMessage: NO_AGENTS_MESSAGE } as const;

test("renders the full list without scheduling an animation interval", async () => {
  const terminal = new FakeTerminal([], TALL_VIEWPORT, true);
  const timers = new FakeTimers();
  const run = runAdapterPicker({ ...AGENT_PICKER_OPTIONS, prompt: "agents> ", items: STATE.items, terminal, timers });

  expect(plain(terminal.writes.at(-1) ?? "")).toContain("main ▸ pi");
  expect(plain(terminal.writes.at(-1) ?? "")).toContain("feat ▸ codex");
  expect(timers.activeCount()).toBe(0);
  terminal.finish();
  await run;
});

test("coalesces overlapping periodic reloads", async () => {
  const terminal = new FakeTerminal([], VIEWPORT, true);
  const timers = new FakeTimers();
  const resolvers: Array<(rows: { readonly items: readonly PickerItem[] }) => void> = [];
  let reloads = 0;
  const run = runAdapterPicker({
    ...AGENT_PICKER_OPTIONS,
    prompt: "agents> ",
    items: STATE.items,
    terminal,
    timers,
    refreshIntervalMilliseconds: REFRESH_INTERVAL_MILLISECONDS,
    reload: async () => {
      reloads += 1;
      return new Promise((resolve) => resolvers.push(resolve));
    },
  });

  timers.fire(REFRESH_INTERVAL_MILLISECONDS);
  timers.fire(REFRESH_INTERVAL_MILLISECONDS);
  timers.fire(REFRESH_INTERVAL_MILLISECONDS);
  expect(reloads).toBe(1);

  resolvers.shift()?.({ items: STATE.items });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(reloads).toBe(2);

  resolvers.shift()?.({ items: STATE.items });
  await Promise.resolve();
  terminal.finish();
  await run;
  expect(timers.activeCount()).toBe(0);
});

test("redraws immediately after a periodic reload", async () => {
  const terminal = new FakeTerminal([], VIEWPORT, true);
  const timers = new FakeTimers();
  let resolveReload!: (rows: { readonly items: readonly PickerItem[] }) => void;
  const run = runAdapterPicker({
    ...AGENT_PICKER_OPTIONS,
    prompt: "agents> ",
    items: STATE.items,
    terminal,
    timers,
    refreshIntervalMilliseconds: REFRESH_INTERVAL_MILLISECONDS,
    reload: () =>
      new Promise((resolve) => {
        resolveReload = resolve;
      }),
  });

  timers.fire(REFRESH_INTERVAL_MILLISECONDS);
  resolveReload({ items: [{ ...ITEMS[0]!, display: "  ✓ main ▸ refreshed" }] });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  expect(plain(terminal.writes.at(-1) ?? "")).toContain("main ▸ refreshed");

  terminal.finish();
  await run;
});

test("discards stale query results after a periodic reload", async () => {
  const terminal = new FakeTerminal(["p", "\x03"]);
  const timers = new FakeTimers();
  const oldItem: PickerItem = { id: "agent", searchText: "pi", display: "old pi", target: "old-pane" };
  const refreshedItem: PickerItem = { id: "agent", searchText: "pi", display: "refreshed pi", target: "new-pane" };
  let resolveOldRank!: (items: PickerItem[]) => void;
  let markOldRankStarted!: () => void;
  const oldRankStarted = new Promise<void>((resolve) => {
    markOldRankStarted = resolve;
  });
  const run = runAdapterPicker({
    ...AGENT_PICKER_OPTIONS,
    prompt: "agents> ",
    items: [oldItem],
    terminal,
    timers,
    refreshIntervalMilliseconds: REFRESH_INTERVAL_MILLISECONDS,
    reload: async () => ({ items: [refreshedItem] }),
    ranker: async (query, items) => {
      if (query === "p" && items[0]?.target === oldItem.target) {
        markOldRankStarted();
        return new Promise((resolve) => {
          resolveOldRank = resolve;
        });
      }
      return [...items];
    },
  });

  await oldRankStarted;
  timers.fire(REFRESH_INTERVAL_MILLISECONDS);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  resolveOldRank([oldItem]);
  await run;
  const latestFrame = terminal.writes.filter((write) => write.includes("\x1b[2J")).at(-1) ?? "";

  expect(plain(latestFrame)).toContain("refreshed pi");
  expect(plain(latestFrame)).not.toContain("old pi");
});

test("preserves navigation while periodic ranking is in flight", async () => {
  let sendDown!: (value: string) => void;
  let sendClose!: (value: string) => void;
  const downInput = new Promise<string>((resolve) => {
    sendDown = resolve;
  });
  const closeInput = new Promise<string>((resolve) => {
    sendClose = resolve;
  });
  const terminal = new FakeTerminal([downInput, closeInput]);
  const timers = new FakeTimers();
  const oldItems: PickerItem[] = [
    { id: "alpha", searchText: "alpha", display: "old alpha", target: "old-alpha" },
    { id: "beta", searchText: "beta", display: "old beta", target: "old-beta" },
  ];
  const refreshedItems: PickerItem[] = [
    { id: "alpha", searchText: "alpha", display: "new alpha", target: "new-alpha" },
    { id: "beta", searchText: "beta", display: "new beta", target: "new-beta" },
  ];
  let resolveRefreshRank!: (items: PickerItem[]) => void;
  let markRefreshRankStarted!: () => void;
  const refreshRankStarted = new Promise<void>((resolve) => {
    markRefreshRankStarted = resolve;
  });
  const run = runAdapterPicker({
    ...AGENT_PICKER_OPTIONS,
    prompt: "agents> ",
    items: oldItems,
    terminal,
    timers,
    refreshIntervalMilliseconds: REFRESH_INTERVAL_MILLISECONDS,
    reload: async () => ({ items: refreshedItems }),
    ranker: async (_query, items) => {
      if (items[0]?.target === refreshedItems[0]?.target) {
        markRefreshRankStarted();
        return new Promise((resolve) => {
          resolveRefreshRank = resolve;
        });
      }
      return [...items];
    },
  });

  timers.fire(REFRESH_INTERVAL_MILLISECONDS);
  await refreshRankStarted;
  sendDown("\x1b[B");
  // Input crosses the shared terminal owner, so drain every queued hop rather than counting microtasks.
  await Bun.sleep(0);
  resolveRefreshRank(refreshedItems);
  await Bun.sleep(0);
  const latestFrame = plain(terminal.writes.filter((write) => write.includes("\x1b[2J")).at(-1) ?? "");

  expect(latestFrame).toContain("→ new beta");
  expect(latestFrame).not.toContain("→ new alpha");

  sendClose("\x03");
  await run;
});

test("keeps input responsive while the initial reload is pending", async () => {
  let sendQuery!: (value: string) => void;
  let sendAccept!: (value: string) => void;
  let resolveReload!: (rows: { readonly items: readonly PickerItem[]; readonly focusedId?: string }) => void;
  let markEmptyQueryRanked!: () => void;
  let markLoadedQueryRanked!: () => void;
  const queryInput = new Promise<string>((resolve) => {
    sendQuery = resolve;
  });
  const acceptInput = new Promise<string>((resolve) => {
    sendAccept = resolve;
  });
  const emptyQueryRanked = new Promise<void>((resolve) => {
    markEmptyQueryRanked = resolve;
  });
  const loadedQueryRanked = new Promise<void>((resolve) => {
    markLoadedQueryRanked = resolve;
  });
  const terminal = new FakeTerminal([queryInput, acceptInput]);
  const loaded: PickerItem = {
    id: "workspace:beta",
    searchText: "beta",
    display: "beta",
    target: "workspace:beta",
  };

  const run = runAdapterPicker({
    prompt: "workspaces › ",
    noun: "workspaces",
    emptyMessage: "No workspaces found.",
    items: [],
    loadOnStart: true,
    terminal,
    reload: () =>
      new Promise((resolve) => {
        resolveReload = resolve;
      }),
    ranker: async (query, items) => {
      if (query === "beta" && items.length === 0) markEmptyQueryRanked();
      if (query === "beta" && items.length === 1) markLoadedQueryRanked();
      return items.filter((item) => item.searchText.includes(query));
    },
  });

  expect(plain(terminal.writes.at(-1) ?? "")).toContain("Loading…");
  sendQuery("beta");
  await emptyQueryRanked;
  resolveReload({ items: [loaded], focusedId: loaded.id });
  await loadedQueryRanked;
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  sendAccept("\r");

  expect((await run)?.target).toBe(loaded.target);
});

test("replaces loading copy with the configured empty message", async () => {
  const terminal = new FakeTerminal([], VIEWPORT, true);
  const run = runAdapterPicker({
    prompt: "workspaces › ",
    noun: "workspaces",
    emptyMessage: "No workspaces found.",
    items: [],
    loadOnStart: true,
    terminal,
    reload: async () => ({ items: [] }),
  });

  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  const latestFrame = plain(terminal.writes.filter((write) => write.includes("\x1b[2J")).at(-1) ?? "");
  expect(latestFrame).toContain("No workspaces found.");
  expect(latestFrame).not.toContain("Loading…");

  terminal.finish();
  await run;
});

test("restores terminal state after an initial reload failure", async () => {
  const terminal = new FakeTerminal([], VIEWPORT, true);
  const run = runAdapterPicker({
    prompt: "workspaces › ",
    noun: "workspaces",
    emptyMessage: "No workspaces found.",
    items: [],
    loadOnStart: true,
    terminal,
    reload: async () => {
      throw new Error("initial load failed");
    },
  });
  const outcome = await Promise.race([
    run.then(
      () => ({ type: "resolved" as const }),
      (error: unknown) => ({ type: "rejected" as const, error }),
    ),
    Bun.sleep(BACKGROUND_FAILURE_TIMEOUT_MILLISECONDS).then(() => ({ type: "timed-out" as const })),
  ]);

  terminal.finish();
  await run.catch(() => {});
  expect(outcome.type).toBe("rejected");
  if (outcome.type !== "rejected") throw new Error("picker did not reject");
  expect(outcome.error).toBeInstanceOf(Error);
  expect((outcome.error as Error).message).toBe("initial load failed");
  expect(terminal.rawModes).toEqual([true, false]);
  expect(terminal.writes.join("")).toContain("\x1b[?1049l");
});
