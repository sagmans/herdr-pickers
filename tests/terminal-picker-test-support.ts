import { POPUP_SURFACE } from "../src/client/popup.ts";
import type { PickerGroup, PickerItem } from "../src/picker-row.ts";
import { withPickerSurface } from "../src/picker-surface.ts";
import type { TerminalAdapter } from "../src/picker-terminal.ts";
import { type PickerOptions, type PickerTimers, runTerminalPicker } from "../src/terminal-picker.ts";
import type { PickerState, Viewport } from "../src/terminal-picker-view.ts";

export const VIEWPORT: Viewport = { columns: 24, rows: 6 };
export const TALL_VIEWPORT: Viewport = { columns: 24, rows: 8 };
const ANSI_ESCAPE = "\x1b";
export const ANSI_PATTERN = new RegExp(`${ANSI_ESCAPE}\\[[0-?]*[ -/]*[@-~]`, "g");
export const AGENT_NOUN = "agents";
export const NO_AGENTS_MESSAGE = "No agents found.";
export const SAMPLE_REPO_GROUP: PickerGroup = { key: "sample-repo", label: "sample-repo", display: "▾ sample-repo" };
export const HERDR_GROUP: PickerGroup = { key: "herdr", label: "herdr", display: "▾ herdr" };
export const TEST_ITEMS: readonly PickerItem[] = [
  { id: "pi", searchText: "sample-repo main pi", display: "  ✓ main ▸ pi", target: "pane-1", group: SAMPLE_REPO_GROUP },
  { id: "codex", searchText: "herdr feat codex", display: "  ● feat ▸ codex", target: "pane-2", group: HERDR_GROUP },
];
export const TEST_PICKER_STATE: PickerState = {
  prompt: "agents › ",
  noun: AGENT_NOUN,
  live: true,
  emptyMessage: NO_AGENTS_MESSAGE,
  query: "pi",
  items: TEST_ITEMS,
  sourceCount: TEST_ITEMS.length,
  selected: 0,
  scrollTop: 0,
};

export function plainFrameText(value: string): string {
  return value.replaceAll(ANSI_PATTERN, "");
}

export class FakeTerminal implements TerminalAdapter {
  readonly writes: string[] = [];
  readonly rawModes: boolean[] = [];
  readonly input: AsyncIterable<string | Uint8Array>;
  inputReturned = false;
  private finishInput: (() => void) | undefined;

  constructor(
    chunks: readonly (string | Uint8Array | Promise<string | Uint8Array>)[],
    private viewport: Viewport = VIEWPORT,
    hangAfterInput = false,
    private failStopWrite = false,
  ) {
    let finishInput: (() => void) | undefined;
    const generator = (async function* () {
      for (const chunk of chunks) yield await chunk;
      if (hangAfterInput) {
        await new Promise<void>((resolve) => {
          finishInput = resolve;
        });
      }
    })();
    const terminal = this;
    this.input = {
      [Symbol.asyncIterator](): AsyncIterator<string | Uint8Array> {
        return {
          next: () => generator.next(),
          return: async () => {
            terminal.inputReturned = true;
            finishInput?.();
            return await generator.return(undefined);
          },
        };
      },
    };
    this.finishInput = () => finishInput?.();
  }

  write(value: string): void {
    this.writes.push(value);
    if (this.failStopWrite && value.includes("\x1b[?1049l")) throw new Error("stop write failed");
  }

  setRawMode(enabled: boolean): void {
    this.rawModes.push(enabled);
  }

  getViewport(): Viewport {
    return this.viewport;
  }

  // No test drives resize events, so the fake keeps no listener; the no-op unsubscribe keeps the adapter contract.
  onResize(_listener: () => void): () => void {
    return () => {};
  }

  finish(): void {
    this.finishInput?.();
  }
}

export class FakeTimers implements PickerTimers {
  private readonly intervals: Array<{ readonly callback: () => void; readonly milliseconds: number; active: boolean }> =
    [];

  readonly setInterval = (callback: () => void, milliseconds: number): unknown => {
    const interval = { callback, milliseconds, active: true };
    this.intervals.push(interval);
    return interval;
  };

  readonly clearInterval = (handle: unknown): void => {
    const interval = handle as { active?: boolean };
    interval.active = false;
  };

  fire(milliseconds: number): void {
    for (const interval of this.intervals) {
      if (interval.active && interval.milliseconds === milliseconds) interval.callback();
    }
  }

  activeCount(): number {
    return this.intervals.filter((interval) => interval.active).length;
  }
}

/**
 * Runs one picker on a raw adapter through the production surface owner, so
 * tests observe the same start, restore, and dismissal ordering as the pane.
 */
export function runAdapterPicker(
  options: PickerOptions & { readonly terminal: TerminalAdapter; readonly dismiss?: () => Promise<void> },
): Promise<PickerItem | undefined> {
  const { terminal, dismiss, ...picker } = options;
  return withPickerSurface(
    POPUP_SURFACE,
    undefined,
    terminal,
    (owner) => runTerminalPicker({ ...picker, terminal: owner.lease(picker.signal) }),
    dismiss,
  );
}
