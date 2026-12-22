// Interactive picker loop: frames input, ranks rows, and redraws on a
// terminal leased from picker-terminal.ts. It never owns terminal modes, so
// cleanup stays with the lease owner on every exit path.
import { DEFAULT_PICKER_KEYMAP, type PickerKeymap } from "./config/config.ts";
import { rankRows } from "./fzf.ts";
import { arrangePickerItems, type PickerItem, type PickerRows } from "./picker-row.ts";
import { CURSOR_SHOW, type TerminalLease } from "./picker-terminal.ts";
import { type InputEvent, InputFramer } from "./terminal-picker-input.ts";
import { type InteractionState, reduceInteraction } from "./terminal-picker-state.ts";
import {
  fitSelection,
  initialSelection,
  type PickerState,
  renderFrame,
  type Viewport,
} from "./terminal-picker-view.ts";

const ESCAPE_SEQUENCE_TIMEOUT_MILLISECONDS = 25;
const LOADING_MESSAGE = "Loading…";
const CURSOR_HIDE = "\x1b[?25l";
const CLEAR_SCREEN = "\x1b[2J";
const CURSOR_HOME = "\x1b[H";
const CURSOR_POSITION_SUFFIX = "H";
const CSI_PREFIX = "\x1b[";
const FIRST_TERMINAL_CELL = 1;

/** Injectable interval clock so agent-catalog polling is testable without real time. */
export interface PickerTimers {
  readonly setInterval: (callback: () => void, milliseconds: number) => unknown;
  readonly clearInterval: (handle: unknown) => void;
}

const SYSTEM_TIMERS: PickerTimers = {
  setInterval: (callback, milliseconds) => setInterval(callback, milliseconds),
  clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
};

/** What a mode asks of the picker; the terminal is supplied separately by its owner. */
export interface PickerOptions extends PickerRows {
  readonly signal?: AbortSignal | undefined;
  readonly onAccept?: ((selection: PickerItem) => Promise<void>) | undefined;
  readonly prompt: string;
  readonly noun: string;
  readonly live?: boolean | undefined;
  readonly emptyMessage?: string | undefined;
  readonly keymap?: PickerKeymap | undefined;
  readonly ranker?: ((query: string, items: readonly PickerItem[]) => Promise<PickerItem[]>) | undefined;
  readonly reload?: (() => Promise<PickerRows>) | undefined;
  readonly loadOnStart?: boolean | undefined;
  readonly now?: (() => number) | undefined;
  readonly timers?: PickerTimers | undefined;
  readonly refreshIntervalMilliseconds?: number | undefined;
}

/** Mode options plus the borrowed terminal the picker draws on. */
export interface TerminalPickerOptions extends PickerOptions {
  /** Borrowed from PickerTerminal, which alone restores the device afterwards. */
  readonly terminal: TerminalLease;
}

type Outcome = { readonly done: false } | { readonly done: true; readonly selection?: PickerItem | undefined };
const CONTINUE: Outcome = { done: false };
const CLOSED: Outcome = { done: true };

class TerminalPickerRunner {
  private readonly ranker: (query: string, items: readonly PickerItem[]) => Promise<PickerItem[]>;
  private readonly now: () => number;
  private readonly timers: PickerTimers;
  private readonly framer: InputFramer;
  private readonly failure = failureChannel();
  private readonly intervalHandles: unknown[] = [];
  private readonly refresh: () => Promise<void>;
  private rows: PickerRows;
  private interaction: InteractionState;
  // "accepting" freezes the selected frame until the destination owns focus.
  private phase: "running" | "accepting" | "closed" = "running";
  private rankRevision = 0;
  private removeResizeListener = (): void => {};

  constructor(private readonly options: TerminalPickerOptions) {
    const keymap = options.keymap ?? DEFAULT_PICKER_KEYMAP;
    this.ranker = options.ranker ?? ((query, items) => rankRows(query, items, options.signal));
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? SYSTEM_TIMERS;
    this.framer = new InputFramer(options.terminal.inputState, keymap);
    this.rows = { items: [...options.items], focusedId: options.focusedId };
    this.interaction = {
      view: fitSelection(
        {
          prompt: options.prompt,
          noun: options.noun,
          live: options.live,
          emptyMessage: options.loadOnStart === true ? LOADING_MESSAGE : options.emptyMessage,
          query: "",
          items: arrangePickerItems(this.rows.items),
          sourceCount: this.rows.items.length,
          selected: initialSelection(this.rows.items, this.rows.focusedId),
          scrollTop: 0,
        },
        options.terminal.getViewport(),
      ),
    };
    this.refresh = coalesce(
      () => this.reloadRows(),
      () => this.phase !== "closed",
    );
  }

  private idle(): boolean {
    return this.phase !== "running" || this.options.signal?.aborted === true;
  }

  private draw(): void {
    if (!this.idle()) drawFrame(this.options.terminal, this.interaction.view);
  }

  private close(): void {
    if (this.phase === "closed") return;
    this.phase = "closed";
    this.rankRevision++;
    for (const handle of this.intervalHandles) {
      try {
        this.timers.clearInterval(handle);
      } catch {}
    }
    try {
      this.removeResizeListener();
    } catch {}
  }

  private readonly failFromBackground = (error: unknown): void => {
    // An accepted handoff ignores late refresh errors unless cancellation intervened.
    if (this.phase === "closed" || (this.phase === "accepting" && !this.options.signal?.aborted)) return;
    this.failure.fail(error);
  };

  private async applyQuery(query: string): Promise<void> {
    if (this.idle()) return;
    // An unchanged query is a live refresh: keep the pointer where the user
    // put it. A changed query is typing: best match wins, and an empty query
    // returns to the focused/current row.
    const preserveSelection = query === this.interaction.view.query;
    this.interaction = { view: { ...this.interaction.view, query } };
    const revision = ++this.rankRevision;
    let items: PickerItem[];
    try {
      items = arrangePickerItems(await this.ranker(query, this.rows.items));
    } catch (error) {
      if (revision !== this.rankRevision || this.phase === "closed") return;
      throw error;
    }
    if (revision !== this.rankRevision || this.phase === "closed") return;
    const view = this.interaction.view;
    let selected = query.length === 0 ? initialSelection(items, this.rows.focusedId) : items.length === 0 ? -1 : 0;
    if (preserveSelection) {
      const selectedItem = view.items[view.selected];
      const previous = selectedItem === undefined ? -1 : items.findIndex((item) => item.id === selectedItem.id);
      if (previous >= 0) selected = previous;
    }
    this.interaction = {
      ...this.interaction,
      view: fitSelection({ ...view, query, items, selected }, this.options.terminal.getViewport()),
    };
  }

  private async reloadRows(): Promise<void> {
    if (!this.options.reload || this.idle()) return;
    const loaded = await this.options.reload();
    if (this.idle()) return;
    this.rows = { items: [...loaded.items], focusedId: loaded.focusedId };
    // Loading copy is placeholder-only: once rows arrive, emptiness is real.
    this.interaction = {
      ...this.interaction,
      view: { ...this.interaction.view, emptyMessage: this.options.emptyMessage, sourceCount: this.rows.items.length },
    };
    await this.applyQuery(this.interaction.view.query);
    this.draw();
  }

  private async handleEvents(events: readonly InputEvent[]): Promise<Outcome> {
    for (const event of events) {
      if (this.phase === "closed" || this.options.signal?.aborted) return CLOSED;
      const step = reduceInteraction(this.interaction, event, {
        viewport: this.options.terminal.getViewport(),
        now: this.now,
      });
      this.interaction = step.state;
      const { effect } = step;
      switch (effect.type) {
        case "none":
          break;
        case "close":
          return CLOSED;
        case "accept":
          this.phase = "accepting";
          this.rankRevision++;
          await this.options.onAccept?.(effect.selection);
          return { done: true, selection: effect.selection };
        case "query":
          await this.applyQuery(effect.query);
          break;
        case "reload":
          await this.refresh();
          break;
        default: {
          const exhaustive: never = effect;
          return exhaustive;
        }
      }
      this.draw();
    }
    return CONTINUE;
  }

  async run(): Promise<PickerItem | undefined> {
    const { terminal, signal } = this.options;
    let iterator: AsyncIterator<string> | undefined;
    const abort = (): void => this.failFromBackground(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      this.removeResizeListener = terminal.onResize(() => {
        this.interaction = { ...this.interaction, view: fitSelection(this.interaction.view, terminal.getViewport()) };
        this.draw();
      });
      if (this.options.reload && this.options.refreshIntervalMilliseconds !== undefined) {
        this.intervalHandles.push(
          this.timers.setInterval(() => {
            void this.refresh().catch(this.failFromBackground);
          }, this.options.refreshIntervalMilliseconds),
        );
      }
      this.draw();
      // First frame must precede discovery; loading failures ride the same
      // failure channel as timer refreshes so cleanup stays on one path.
      if (this.options.loadOnStart === true) void this.refresh().catch(this.failFromBackground);

      iterator = terminal.input[Symbol.asyncIterator]();
      return await this.drainInput(iterator);
    } catch (error) {
      if (signal?.aborted) return undefined;
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      this.framer.save();
      this.close();
      // A pending Escape read must not delay teardown.
      try {
        void iterator?.return?.();
      } catch {}
    }
  }

  private async drainInput(iterator: AsyncIterator<string>): Promise<PickerItem | undefined> {
    let nextInput = iterator.next();
    while (true) {
      const raced = await Promise.race([
        nextInput.then((result) => ({ type: "input" as const, result })),
        // A buffered Escape is ambiguous until its continuation arrives or this window lapses.
        ...(this.framer.awaitingEscape
          ? [Bun.sleep(ESCAPE_SEQUENCE_TIMEOUT_MILLISECONDS).then(() => ({ type: "timeout" as const }))]
          : []),
        this.failure.promise,
      ]);
      const events =
        raced.type === "timeout"
          ? this.framer.expireEscape()
          : raced.result.done
            ? this.framer.finalEvents()
            : this.framer.feed(raced.result.value);
      const outcome =
        events.length > 0 ? await Promise.race([this.handleEvents(events), this.failure.promise]) : CONTINUE;
      if (outcome.done) return outcome.selection;
      if (raced.type === "input") {
        if (raced.result.done) return undefined;
        nextInput = iterator.next();
      }
    }
  }
}

/**
 * Runs one picker mode on a borrowed terminal until selection, dismissal, or
 * cancellation. Terminal modes are not touched here: leaving the frame drawn
 * lets the owner dismiss the surface before the primary screen returns.
 */
export async function runTerminalPicker(options: TerminalPickerOptions): Promise<PickerItem | undefined> {
  if (options.signal?.aborted) return undefined;
  return new TerminalPickerRunner(options).run();
}

/** One-shot rejection that lets background work interrupt the foreground loop. */
function failureChannel(): { readonly promise: Promise<never>; fail(error: unknown): void } {
  let raised = false;
  let reject!: (error: unknown) => void;
  const promise = new Promise<never>((_resolve, rejectPromise) => {
    reject = rejectPromise;
  });
  return {
    promise,
    fail: (error) => {
      if (raised) return;
      raised = true;
      reject(error);
    },
  };
}

/**
 * Single-flight with one trailing rerun: overlapping timer ticks and Ctrl-r
 * presses share a reload instead of stacking Herdr queries.
 */
function coalesce(task: () => Promise<void>, active: () => boolean): () => Promise<void> {
  let running: Promise<void> | undefined;
  let again = false;
  return () => {
    if (running) {
      again = true;
      return running;
    }
    const run = (async (): Promise<void> => {
      try {
        do {
          again = false;
          await task();
        } while (again && active());
      } finally {
        running = undefined;
      }
    })();
    running = run;
    return run;
  };
}

function drawFrame(terminal: TerminalLease, state: PickerState): void {
  const viewport = terminal.getViewport();
  const frame = renderFrame(state, viewport);
  terminal.write(
    `${CURSOR_HIDE}${CLEAR_SCREEN}${CURSOR_HOME}${frame.join("\r\n")}${searchCursorPosition(state, viewport)}${CURSOR_SHOW}`,
  );
}

function searchCursorPosition(state: PickerState, viewport: Viewport): string {
  const row = Math.max(FIRST_TERMINAL_CELL, viewport.rows);
  const lastColumn = Math.max(FIRST_TERMINAL_CELL, viewport.columns);
  const column = Math.min(lastColumn, Bun.stringWidth(state.prompt + state.query) + FIRST_TERMINAL_CELL);
  return `${CSI_PREFIX}${row};${column}${CURSOR_POSITION_SUFFIX}`;
}
