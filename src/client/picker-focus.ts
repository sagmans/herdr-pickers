// Overlay focus observation over Herdr's native event socket. Overlay pickers
// must cancel when focus leaves them and must reconfirm focus before dispatch;
// popups need none of this. Wire messages are parsed in ./types.ts.
import { createConnection, type Socket } from "node:net";

import { readPickerSnapshot } from "./picker-snapshot.ts";

import { type PickerFocusLifecycleMessage, parsePickerFocusLifecycleMessage } from "./types.ts";

// Snapshots travel over their own native-client connection, so the
// subscription socket only ever answers this one request.
const SUBSCRIBE_REQUEST_ID = "herdr-pickers:focus-subscribe";
const REQUEST_METHODS = {
  subscribe: "events.subscribe",
} as const;
const FOCUS_SUBSCRIPTIONS = [{ type: "pane.focused" }, { type: "tab.focused" }, { type: "workspace.focused" }] as const;
const MAX_MESSAGE_BUFFER_BYTES = 64 * 1024;
const SETUP_TIMEOUT_MS = 1_000;
const NEWLINE_BYTE = 0x0a;
const SETUP_FAILURE_MESSAGE = "Failed to establish picker focus observation";
const WATCH_FAILURE_MESSAGE = "Picker focus observation failed";
const FOCUS_DEPARTURE_MESSAGE = "Focus left the picker";

/** Focus left the picker: ordinary cancellation, distinct from observer failure. */
export class PickerFocusDeparture extends Error {
  constructor() {
    super(FOCUS_DEPARTURE_MESSAGE);
  }
}

type FocusEvent = Exclude<
  PickerFocusLifecycleMessage,
  { readonly kind: "subscription-started" } | { readonly kind: "snapshot" }
>;

interface FocusOwner {
  readonly paneId: string;
  readonly tabId: string;
  readonly workspaceId: string;
}

/** A caller waiting for focus to be reconfirmed before it dispatches. */
interface PendingDispatch {
  resolve(): void;
  reject(error: Error): void;
}

/**
 * Observer lifecycle. `confirming` waits for the first snapshot to prove focus;
 * `reverifying` re-proves it after a departure or during dispatch. `stale` marks
 * a snapshot that focus events may already have outdated.
 */
type FocusStage =
  | { readonly kind: "connecting" }
  | { readonly kind: "subscribing" }
  | { readonly kind: "confirming"; readonly stale: boolean }
  | {
      readonly kind: "reverifying";
      readonly owner: FocusOwner;
      readonly stale: boolean;
      readonly dispatch: PendingDispatch | undefined;
    }
  | { readonly kind: "watching"; readonly owner: FocusOwner }
  | { readonly kind: "stopped" }
  | { readonly kind: "failed" };

/** Side effects the driver performs after a transition. */
type FocusEffect =
  | { readonly kind: "none" }
  | { readonly kind: "terminate" }
  | { readonly kind: "depart" }
  | { readonly kind: "request-snapshot" }
  | { readonly kind: "established"; readonly reverify: boolean }
  | { readonly kind: "confirm-dispatch"; readonly dispatch: PendingDispatch };

interface FocusStep {
  readonly stage: FocusStage;
  readonly effect: FocusEffect;
}

const NO_EFFECT: FocusEffect = { kind: "none" };
const TERMINATE: FocusEffect = { kind: "terminate" };

/** Pure protocol transition for one Herdr message; the driver owns sockets and timers. */
function advanceFocus(stage: FocusStage, message: PickerFocusLifecycleMessage, paneId: string): FocusStep {
  switch (message.kind) {
    case "subscription-started":
      if (stage.kind !== "subscribing") return { stage, effect: TERMINATE };
      return { stage: confirming(), effect: { kind: "request-snapshot" } };
    case "snapshot": {
      if (!awaitingSnapshot(stage) || message.paneId !== paneId) return { stage, effect: TERMINATE };
      if (!message.globallyFocused) return { stage, effect: { kind: "depart" } };
      const owner = { paneId: message.paneId, tabId: message.tabId, workspaceId: message.workspaceId };
      // Focus moved while this snapshot was in flight; only a fresh one can confirm it.
      if (stage.stale)
        return { stage: reverifying(owner, pendingDispatch(stage)), effect: { kind: "established", reverify: true } };
      const dispatch = pendingDispatch(stage);
      if (dispatch) return { stage: { kind: "stopped" }, effect: { kind: "confirm-dispatch", dispatch } };
      return { stage: { kind: "watching", owner }, effect: { kind: "established", reverify: false } };
    }
    case "pane-focused":
    case "tab-focused":
    case "workspace-focused":
      return advanceOnFocusEvent(stage, message);
    default: {
      const exhaustive: never = message;
      return exhaustive;
    }
  }
}

function advanceOnFocusEvent(stage: FocusStage, event: FocusEvent): FocusStep {
  switch (stage.kind) {
    case "confirming":
      // Focus is not confirmed yet, so any event may have moved it elsewhere.
      return { stage: { ...stage, stale: true }, effect: NO_EFFECT };
    case "reverifying":
      return focusDeparted(event, stage.owner)
        ? { stage: { ...stage, stale: true }, effect: NO_EFFECT }
        : { stage, effect: NO_EFFECT };
    case "watching":
      // Herdr replays old focus events, so only current focus can prove departure.
      return focusDeparted(event, stage.owner)
        ? { stage: reverifying(stage.owner, undefined), effect: { kind: "request-snapshot" } }
        : { stage, effect: NO_EFFECT };
    case "connecting":
    case "subscribing":
      return { stage, effect: TERMINATE };
    case "stopped":
    case "failed":
      return { stage, effect: NO_EFFECT };
    default: {
      const exhaustive: never = stage;
      return exhaustive;
    }
  }
}

/** Dispatch confirmation: watching starts a fresh snapshot; an in-flight one is marked stale. */
function advanceOnDispatch(stage: FocusStage, dispatch: PendingDispatch): FocusStep | undefined {
  switch (stage.kind) {
    case "watching":
      return { stage: reverifying(stage.owner, dispatch), effect: { kind: "request-snapshot" } };
    case "reverifying":
      return stage.dispatch ? undefined : { stage: { ...stage, stale: true, dispatch }, effect: NO_EFFECT };
    case "confirming":
    case "connecting":
    case "subscribing":
    case "stopped":
    case "failed":
      return undefined;
    default: {
      const exhaustive: never = stage;
      return exhaustive;
    }
  }
}

function confirming(): FocusStage {
  return { kind: "confirming", stale: false };
}

function reverifying(owner: FocusOwner, dispatch: PendingDispatch | undefined): FocusStage {
  return { kind: "reverifying", owner, stale: false, dispatch };
}

/** True once a snapshot has confirmed focus, i.e. setup has resolved. */
function established(stage: FocusStage): boolean {
  return stage.kind === "reverifying" || stage.kind === "watching";
}

/** A snapshot is in flight exactly while a stage is waiting to be re-proven. */
function awaitingSnapshot(
  stage: FocusStage,
): stage is Extract<FocusStage, { readonly kind: "confirming" | "reverifying" }> {
  return stage.kind === "confirming" || stage.kind === "reverifying";
}

function pendingDispatch(stage: FocusStage): PendingDispatch | undefined {
  return stage.kind === "reverifying" ? stage.dispatch : undefined;
}

function finished(stage: FocusStage): boolean {
  return stage.kind === "stopped" || stage.kind === "failed";
}

class FocusWatchSession {
  private stage: FocusStage = { kind: "connecting" };
  // Partial newline-delimited message carried between socket chunks.
  private pending = Buffer.alloc(0);
  // Bounds each setup step or snapshot; restarted for every snapshot request.
  private stepTimer: ReturnType<typeof setTimeout>;
  // Bounds the whole dispatch confirmation so replayed events cannot extend it forever.
  private dispatchTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly snapshots = new AbortController();
  private readonly controller = new AbortController();
  private settled = false;
  private readonly onAbortSignal = (): void => this.terminate();

  constructor(
    private readonly socket: Socket,
    private readonly socketPath: string,
    private readonly paneId: string,
    private readonly signal: AbortSignal | undefined,
    private readonly resolveWatch: (watcher: {
      signal: AbortSignal;
      stop(): void;
      prepareDispatch(): Promise<void>;
    }) => void,
    private readonly rejectWatch: (error: Error) => void,
  ) {
    this.stepTimer = setTimeout(() => this.terminate(), SETUP_TIMEOUT_MS);
    signal?.addEventListener("abort", this.onAbortSignal, { once: true });
    socket.once("connect", () => this.onConnect());
    socket.on("data", (chunk: Buffer) => this.handleData(chunk));
    socket.once("error", this.onAbortSignal);
    socket.once("end", this.onAbortSignal);
    socket.once("close", this.onAbortSignal);
  }

  private readonly handle = {
    get signal(): AbortSignal {
      return this.owner.controller.signal;
    },
    owner: this,
    prepareDispatch: (): Promise<void> =>
      new Promise((resolveDispatch, rejectDispatch) => {
        const step = advanceOnDispatch(this.stage, { resolve: resolveDispatch, reject: rejectDispatch });
        if (!step) return rejectDispatch(new Error(WATCH_FAILURE_MESSAGE));
        this.dispatchTimer = setTimeout(() => this.terminate(), SETUP_TIMEOUT_MS);
        this.apply(step);
      }),
    stop: (): void => {
      if (!established(this.stage)) return;
      const dispatch = pendingDispatch(this.stage);
      this.stage = { kind: "stopped" };
      dispatch?.reject(new Error(WATCH_FAILURE_MESSAGE));
      this.cleanup();
    },
  };

  private terminate(): void {
    this.finish(new Error(established(this.stage) ? WATCH_FAILURE_MESSAGE : SETUP_FAILURE_MESSAGE));
  }

  private finish(error: Error): void {
    if (finished(this.stage)) return;
    const dispatch = pendingDispatch(this.stage);
    this.stage = { kind: "failed" };
    this.controller.abort(error);
    dispatch?.reject(error);
    this.cleanup();
    if (!this.settled) {
      this.settled = true;
      this.rejectWatch(error);
    }
  }

  private cleanup(): void {
    dispose(this.socket, this.stepTimer);
    clearTimeout(this.dispatchTimer);
    this.signal?.removeEventListener("abort", this.onAbortSignal);
    this.snapshots.abort();
    this.pending = Buffer.alloc(0);
  }

  private requestSnapshot(): void {
    clearTimeout(this.stepTimer);
    this.stepTimer = setTimeout(() => this.terminate(), SETUP_TIMEOUT_MS);
    void readPickerSnapshot(this.socketPath, this.paneId, this.snapshots.signal)
      .then((message) => {
        if (awaitingSnapshot(this.stage)) this.handleMessage(message);
      })
      .catch(() => this.terminate());
  }

  private apply(step: FocusStep): void {
    const { effect } = step;
    switch (effect.kind) {
      case "none":
        this.stage = step.stage;
        return;
      case "terminate":
        this.terminate();
        return;
      case "depart":
        this.finish(new PickerFocusDeparture());
        return;
      case "request-snapshot":
        this.stage = step.stage;
        this.requestSnapshot();
        return;
      case "established":
        this.stage = step.stage;
        clearTimeout(this.stepTimer);
        if (!this.settled) {
          this.settled = true;
          this.resolveWatch({
            signal: this.controller.signal,
            stop: () => this.handle.stop(),
            prepareDispatch: () => this.handle.prepareDispatch(),
          });
        }
        if (effect.reverify) this.requestSnapshot();
        return;
      case "confirm-dispatch":
        // Stop before resolving so no late event can abort an accepted dispatch.
        this.stage = step.stage;
        this.cleanup();
        effect.dispatch.resolve();
        return;
      default: {
        const exhaustive: never = effect;
        // biome-ignore lint/correctness/noVoidTypeReturn: returning the `never` value is this repo's compile-time exhaustiveness guard (AGENTS.md); it can never run.
        return exhaustive;
      }
    }
  }

  private handleMessage(message: PickerFocusLifecycleMessage): void {
    this.apply(advanceFocus(this.stage, message, this.paneId));
  }

  private handleData(chunk: Buffer): void {
    const budget = MAX_MESSAGE_BUFFER_BYTES;
    let buffer = Buffer.concat([this.pending, chunk]);
    let newline = buffer.indexOf(NEWLINE_BYTE);
    while (newline >= 0) {
      if (newline > budget) {
        this.terminate();
        return;
      }
      const raw = buffer.subarray(0, newline).toString("utf8");
      buffer = buffer.subarray(newline + 1);
      try {
        this.handleMessage(parsePickerFocusLifecycleMessage(raw, SUBSCRIBE_REQUEST_ID));
      } catch {
        this.terminate();
      }
      if (finished(this.stage)) return;
      newline = buffer.indexOf(NEWLINE_BYTE);
    }
    if (buffer.length > budget) {
      this.terminate();
      return;
    }
    if (!this.socket.destroyed) this.pending = buffer;
  }

  private onConnect(): void {
    if (this.stage.kind !== "connecting") return;
    this.stage = { kind: "subscribing" };
    this.socket.write(
      `${JSON.stringify({
        id: SUBSCRIBE_REQUEST_ID,
        method: REQUEST_METHODS.subscribe,
        params: { subscriptions: FOCUS_SUBSCRIPTIONS },
      })}\n`,
    );
  }
}

/**
 * Resolves once a snapshot confirms the pane holds focus; rejects if setup fails
 * or times out. Afterwards the returned signal aborts on departure or breakage.
 */
export async function watchPickerFocus(
  socketPath: string,
  paneId: string,
  signal?: AbortSignal,
): Promise<{ signal: AbortSignal; stop(): void; prepareDispatch(): Promise<void> }> {
  signal?.throwIfAborted();
  const socket = createConnection(socketPath);
  socket.unref();
  return new Promise((resolve, reject) => {
    new FocusWatchSession(socket, socketPath, paneId, signal, resolve, reject);
  });
}

function focusDeparted(event: FocusEvent, owner: FocusOwner): boolean {
  switch (event.kind) {
    case "pane-focused":
      return event.paneId !== owner.paneId || event.workspaceId !== owner.workspaceId;
    case "tab-focused":
      return event.tabId !== owner.tabId || event.workspaceId !== owner.workspaceId;
    case "workspace-focused":
      return event.workspaceId !== owner.workspaceId;
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

function dispose(socket: Socket, stepTimer: ReturnType<typeof setTimeout>): void {
  clearTimeout(stepTimer);
  socket.removeAllListeners();
  socket.destroy();
}
