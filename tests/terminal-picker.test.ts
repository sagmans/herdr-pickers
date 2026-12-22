import { expect, test } from "bun:test";

import { parseConfig } from "../src/config/config.ts";
import type { PickerItem } from "../src/picker-row.ts";
import {
  AGENT_NOUN,
  FakeTerminal,
  TEST_ITEMS as ITEMS,
  NO_AGENTS_MESSAGE,
  plainFrameText as plain,
  runAdapterPicker,
  TEST_PICKER_STATE as STATE,
  VIEWPORT,
} from "./terminal-picker-test-support.ts";

const CONFIG_PATH = "/example/config.toml";
const KEY_CTRL_C = "\x03";
const KEY_CTRL_J = "\x0a";
const KEY_ENTER = "\r";
const KEY_ESCAPE = "\x1b";
const CSI_PREFIX = "\x1b[";
const KEY_UP_FINAL = "A";
const DELAYED_SEQUENCE_MILLISECONDS = 75;
const VIM_KEYMAP_TOML = '[keymap]\nup = ["up", "ctrl-k"]\ndown = ["down", "ctrl-j"]\n';
const AGENT_PICKER_OPTIONS = { noun: AGENT_NOUN, live: true, emptyMessage: NO_AGENTS_MESSAGE } as const;
test("positions the visible cursor at the first search character", async () => {
  const terminal = new FakeTerminal([], VIEWPORT, true);
  const run = runAdapterPicker({ ...AGENT_PICKER_OPTIONS, prompt: "agents › ", items: STATE.items, terminal });

  expect(terminal.writes.at(-1)).toEndWith("\x1b[6;10H\x1b[?25h");

  terminal.finish();
  await run;
});

test("restores terminal state after clicking the close button", async () => {
  const terminal = new FakeTerminal(["\x1b[<0;23;1M"]);

  expect(
    await runAdapterPicker({ ...AGENT_PICKER_OPTIONS, prompt: "agents> ", items: STATE.items, terminal }),
  ).toBeUndefined();

  expect(terminal.rawModes).toEqual([true, false]);
  const output = terminal.writes.join("");
  expect(output).toContain("\x1b[?1049h");
  expect(output).toContain("\x1b[?1006h");
  expect(output).toContain("\x1b[?1006l");
  expect(output).toContain("\x1b[?1049l");
});

test("ranks typed queries and accepts the selected full row", async () => {
  const terminal = new FakeTerminal(["p", "\r"]);
  const queries: string[] = [];
  const ranker = async (query: string, items: readonly PickerItem[]): Promise<PickerItem[]> => {
    queries.push(query);
    return items.filter((item) => item.searchText.includes("pi"));
  };

  const result = await runAdapterPicker({
    ...AGENT_PICKER_OPTIONS,
    prompt: "agents> ",
    items: STATE.items,
    terminal,
    ranker,
  });

  expect(queries).toEqual(["p"]);
  expect(result?.target).toBe("pane-1");
});

test("moves with a configured key before accepting", async () => {
  const terminal = new FakeTerminal([KEY_CTRL_J, KEY_ENTER]);
  const keymap = parseConfig(VIM_KEYMAP_TOML, CONFIG_PATH).keymap;

  const result = await runAdapterPicker({
    ...AGENT_PICKER_OPTIONS,
    prompt: "agents> ",
    items: STATE.items,
    terminal,
    keymap,
  });

  expect(result?.target).toBe("pane-2");
});

test("points at the focused row before any input", async () => {
  const terminal = new FakeTerminal(["\x03"]);

  await runAdapterPicker({
    ...AGENT_PICKER_OPTIONS,
    prompt: "agents> ",
    items: STATE.items,
    focusedId: "codex",
    terminal,
  });

  const frame = plain(terminal.writes.filter((write) => write.includes("\x1b[2J"))[0] ?? "").split("\r\n");
  const focusedLine = frame.find((line) => line.includes("feat ▸ codex")) ?? "";
  const otherLine = frame.find((line) => line.includes("main ▸ pi")) ?? "";
  expect(focusedLine).toContain("→");
  expect(otherLine).not.toContain("→");
});

test("typing selects the best match and clearing returns to the focused row", async () => {
  const items: PickerItem[] = [
    { id: "zeta", searchText: "zeta", display: "zeta", target: "z" },
    { id: "alpha", searchText: "alpha", display: "alpha", target: "a" },
  ];
  const terminal = new FakeTerminal(["a", "\x1b", "\r"]);
  const ranker = async (query: string, ranked: readonly PickerItem[]): Promise<PickerItem[]> =>
    query.length === 0
      ? [...ranked]
      : ranked
          .filter((item) => item.searchText.includes(query))
          .toSorted((left, right) => left.id.localeCompare(right.id));

  const result = await runAdapterPicker({
    ...AGENT_PICKER_OPTIONS,
    prompt: "agents> ",
    items,
    focusedId: "zeta",
    terminal,
    ranker,
  });

  // "a" ranks alpha first, so typing must move the pointer off the focused
  // row; clearing the query hands it back to the focused row for Enter.
  expect(result?.target).toBe("z");
});

test("accepts a row on the second click", async () => {
  const click = "\x1b[<0;4;4M\x1b[<0;4;4m";
  const terminal = new FakeTerminal([click, click]);
  const times = [100, 250];

  const result = await runAdapterPicker({
    ...AGENT_PICKER_OPTIONS,
    prompt: "agents> ",
    items: STATE.items,
    terminal,
    now: () => times.shift() ?? 250,
  });

  expect(result?.target).toBe("pane-1");
});

test("preserves UTF-8 characters split across input chunks", async () => {
  const encoded = new TextEncoder().encode("π");
  const terminal = new FakeTerminal([encoded.slice(0, 1), encoded.slice(1), "\r"]);
  const queries: string[] = [];
  const ranker = async (query: string, items: readonly PickerItem[]): Promise<PickerItem[]> => {
    queries.push(query);
    return [...items];
  };

  await runAdapterPicker({ ...AGENT_PICKER_OPTIONS, prompt: "agents> ", items: STATE.items, terminal, ranker });

  expect(queries).toEqual(["π"]);
});
test("scrolls the visible rows with the mouse wheel", async () => {
  const wheelDown = "\x1b[<65;4;2M";
  const close = "\x1b[<0;23;1M";
  const terminal = new FakeTerminal([wheelDown, close], VIEWPORT);
  const items = Array.from(
    { length: 8 },
    (_, index): PickerItem => ({
      id: `row-${index}`,
      searchText: `row-${index}`,
      display: `row-${index}`,
      target: `pane-${index}`,
    }),
  );

  await runAdapterPicker({ ...AGENT_PICKER_OPTIONS, prompt: "agents> ", items, terminal });

  const redraw = plain(terminal.writes.at(-2) ?? "");
  expect(redraw).toContain("row-3");
  expect(redraw).not.toContain("row-0");
});

test("does not treat the same index after filtering as a double-click", async () => {
  const clickFirstRow = "\x1b[<0;4;3M\x1b[<0;4;3m";
  const clickFilteredRow = "\x1b[<0;4;4M\x1b[<0;4;4m";
  const items = ITEMS.map(({ group: _group, ...item }) => item);
  const terminal = new FakeTerminal([clickFirstRow, "z", clickFilteredRow, "\x03"]);
  const ranker = async (): Promise<PickerItem[]> => [items[1]!];
  const times = [100, 200];

  const result = await runAdapterPicker({
    ...AGENT_PICKER_OPTIONS,
    prompt: "agents> ",
    items,
    terminal,
    ranker,
    now: () => times.shift() ?? 200,
  });

  expect(result).toBeUndefined();
});

test("clears search on Escape and reloads rows on Ctrl-r", async () => {
  const terminal = new FakeTerminal(["p", "\x1b", "\x12", "\x03"]);
  const queries: string[] = [];
  let reloads = 0;

  await runAdapterPicker({
    ...AGENT_PICKER_OPTIONS,
    prompt: "agents> ",
    items: STATE.items,
    terminal,
    ranker: async (query, items) => {
      queries.push(query);
      return [...items];
    },
    reload: async () => {
      reloads += 1;
      return { items: STATE.items, focusedId: "pi" };
    },
  });

  expect(queries).toEqual(["p", "", ""]);
  expect(reloads).toBe(1);
});

test("closes from a standalone Escape without waiting for another input chunk", async () => {
  const terminal = new FakeTerminal(["\x1b"], VIEWPORT, true);
  const run = runAdapterPicker({ ...AGENT_PICKER_OPTIONS, prompt: "agents> ", items: STATE.items, terminal });

  const result = await Promise.race([run, Bun.sleep(100).then(() => "timed-out" as const)]);
  terminal.finish();
  await run;

  expect(result).toBeUndefined();
});

test("releases a pending input read when escape closes an overlay-style hang", async () => {
  const terminal = new FakeTerminal([KEY_ESCAPE], VIEWPORT, true);

  const result = await Promise.race([
    runAdapterPicker({ ...AGENT_PICKER_OPTIONS, prompt: "agents> ", items: STATE.items, terminal }),
    Bun.sleep(100).then(() => "timed-out" as const),
  ]);

  expect(result).toBeUndefined();
  expect(terminal.inputReturned).toBe(true);
});

test("combines an arrow sequence split across input chunks", async () => {
  const terminal = new FakeTerminal([KEY_ESCAPE, "[A", KEY_ENTER]);

  const result = await runAdapterPicker({
    ...AGENT_PICKER_OPTIONS,
    prompt: "agents> ",
    items: STATE.items,
    focusedId: "codex",
    terminal,
  });

  expect(result?.target).toBe("pane-1");
});

test("retains a fragmented arrow after the Escape timeout", async () => {
  const delayedTail = Bun.sleep(DELAYED_SEQUENCE_MILLISECONDS).then(() => KEY_UP_FINAL);
  const terminal = new FakeTerminal([CSI_PREFIX, delayedTail, KEY_ENTER]);

  const result = await runAdapterPicker({
    ...AGENT_PICKER_OPTIONS,
    prompt: "agents> ",
    items: STATE.items,
    focusedId: "codex",
    terminal,
  });

  expect(result?.target).toBe("pane-1");
});

test("keeps Escape and Ctrl-C fixed outside the configurable keymap", async () => {
  const delayedClose = Bun.sleep(DELAYED_SEQUENCE_MILLISECONDS).then(() => KEY_CTRL_C);
  const terminal = new FakeTerminal(["p", KEY_ESCAPE, delayedClose]);
  const queries: string[] = [];

  const result = await runAdapterPicker({
    ...AGENT_PICKER_OPTIONS,
    prompt: "agents> ",
    items: STATE.items,
    terminal,
    keymap: new Map<string, never>(),
    ranker: async (query, items) => {
      queries.push(query);
      return [...items];
    },
  });

  expect(result).toBeUndefined();
  expect(queries).toEqual(["p", ""]);
});

test("restores raw mode even when terminal cleanup output fails", async () => {
  const terminal = new FakeTerminal(["\x03"], VIEWPORT, false, true);

  expect(
    await runAdapterPicker({ ...AGENT_PICKER_OPTIONS, prompt: "agents> ", items: STATE.items, terminal }),
  ).toBeUndefined();
  expect(terminal.rawModes).toEqual([true, false]);
});

test("restores terminal state after ranker and reloader failures", async () => {
  const rankTerminal = new FakeTerminal(["p"]);
  const reloadTerminal = new FakeTerminal(["\x12"]);

  await expect(
    runAdapterPicker({
      ...AGENT_PICKER_OPTIONS,
      prompt: "agents> ",
      items: STATE.items,
      terminal: rankTerminal,
      ranker: async () => {
        throw new Error("rank failed");
      },
    }),
  ).rejects.toThrow("rank failed");
  await expect(
    runAdapterPicker({
      ...AGENT_PICKER_OPTIONS,
      prompt: "agents> ",
      items: STATE.items,
      terminal: reloadTerminal,
      reload: async () => {
        throw new Error("reload failed");
      },
    }),
  ).rejects.toThrow("reload failed");

  expect(rankTerminal.rawModes).toEqual([true, false]);
  expect(reloadTerminal.rawModes).toEqual([true, false]);
  expect(rankTerminal.writes.join("")).toContain("\x1b[?1049l");
  expect(reloadTerminal.writes.join("")).toContain("\x1b[?1049l");
});
