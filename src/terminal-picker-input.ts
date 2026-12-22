// Decodes raw terminal bytes into picker key and mouse events. Partial
// escape sequences are kept as a remainder so chunk splits and mode
// handoffs never leak stray control bytes into the query.
import { DEFAULT_PICKER_KEYMAP, type PickerKeyAction, type PickerKeymap } from "./config/config.ts";
import { ESCAPE_KEY_SEQUENCE, KEY_BACKSPACE, KEY_CTRL_C } from "./terminal-keys.ts";

const MOUSE_PATTERN = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
const CSI_PATTERN = /^\x1b\[[0-9;?]*[ -/]*[@-~]/;
const C1_CSI_PATTERN = /^\u009b[0-9;?]*[ -/]*[@-~]/;
const MOUSE_PREFIX = "\x1b[<";
const CSI_PREFIX = "\x1b[";
const MOUSE_LEFT = 0;
const MOUSE_WHEEL_UP = 64;
const MOUSE_WHEEL_DOWN = 65;
const PRINTABLE_CODE_MIN = 0x20;
const DELETE_CODE = 0x7f;
const C1_CONTROL_MAX = 0x9f;
const SINGLE_CHARACTER_LENGTH = 1;
const MIN_CSI_SEQUENCE_LENGTH = 3;

/** SGR mouse report; column and row are 1-based terminal cells. */
export interface MouseEvent {
  readonly type: "mouse";
  readonly button: "left" | "wheel-up" | "wheel-down" | "other";
  readonly column: number;
  readonly row: number;
  readonly released: boolean;
}

/** Terminal-independent input vocabulary consumed by the interaction reducer. */
export type InputEvent =
  | MouseEvent
  | { readonly type: "up" }
  | { readonly type: "down" }
  | { readonly type: "accept" }
  | { readonly type: "escape" }
  | { readonly type: "close" }
  | { readonly type: "reload" }
  | { readonly type: "backspace" }
  | { readonly type: "text"; readonly value: string };

/** Events decoded so far plus an incomplete trailing sequence to retry with more input. */
export interface ParsedInput {
  readonly events: readonly InputEvent[];
  readonly remainder: string;
}

function decodeSingleCharacter(character: string, keymap: PickerKeymap): InputEvent | undefined {
  if (character === KEY_BACKSPACE) return { type: "backspace" };
  if (character === ESCAPE_KEY_SEQUENCE) return { type: "escape" };
  if (character === KEY_CTRL_C) return { type: "close" };
  const mapped = mappedKeyEvent(character, keymap);
  if (mapped !== undefined) return mapped;
  return isPrintable(character) ? { type: "text", value: character } : undefined;
}

type SequenceStep =
  | { readonly kind: "incomplete" }
  | { readonly kind: "consumed"; readonly length: number; readonly event?: InputEvent };

function matchLeadingSequence(
  remaining: string,
  mappedSequences: readonly string[],
  keymap: PickerKeymap,
): SequenceStep | undefined {
  const mouse = MOUSE_PATTERN.exec(remaining);
  if (mouse) {
    return {
      kind: "consumed",
      length: mouse[0].length,
      event: {
        type: "mouse",
        button: mouseButton(Number(mouse[1])),
        column: Number(mouse[2]),
        row: Number(mouse[3]),
        released: mouse[4] === "m",
      },
    };
  }
  if (remaining.startsWith(MOUSE_PREFIX) || remaining === ESCAPE_KEY_SEQUENCE) {
    return { kind: "incomplete" };
  }
  const mappedSequence = mappedSequences.find((sequence) => remaining.startsWith(sequence));
  if (mappedSequence !== undefined) {
    const mappedEvent = mappedKeyEvent(mappedSequence, keymap);
    return mappedEvent === undefined
      ? { kind: "consumed", length: mappedSequence.length }
      : { kind: "consumed", length: mappedSequence.length, event: mappedEvent };
  }
  if (mappedSequences.some((sequence) => sequence.startsWith(remaining))) {
    return { kind: "incomplete" };
  }
  const csi = CSI_PATTERN.exec(remaining) ?? C1_CSI_PATTERN.exec(remaining);
  if (csi) return { kind: "consumed", length: csi[0].length };
  if (remaining.startsWith(CSI_PREFIX) && remaining.length < MIN_CSI_SEQUENCE_LENGTH) {
    return { kind: "incomplete" };
  }
  return undefined;
}

/**
 * Never emits events for unknown escape sequences. Events from the first
 * `stalePrefixLength` characters are dropped as leftovers of a previous mode.
 */
export function parseInput(
  data: string,
  keymap: PickerKeymap = DEFAULT_PICKER_KEYMAP,
  stalePrefixLength = 0,
): ParsedInput {
  const events: InputEvent[] = [];
  const mappedSequences = [...keymap.keys()]
    .filter((sequence) => sequence.length > SINGLE_CHARACTER_LENGTH)
    .toSorted((left, right) => right.length - left.length);
  let remaining = data;

  while (remaining.length > 0) {
    const sequenceStart = data.length - remaining.length;
    const step = matchLeadingSequence(remaining, mappedSequences, keymap);
    if (step !== undefined) {
      if (step.kind === "incomplete") return { events, remainder: remaining };
      if (step.event !== undefined && sequenceStart >= stalePrefixLength) events.push(step.event);
      remaining = remaining.slice(step.length);
      continue;
    }
    const character = Array.from(remaining)[0];
    if (character === undefined) break;
    remaining = remaining.slice(character.length);
    const charEvent = decodeSingleCharacter(character, keymap);
    if (charEvent !== undefined && sequenceStart >= stalePrefixLength) events.push(charEvent);
  }

  return { events, remainder: "" };
}

/** Resolves a user-configurable key binding; undefined means the sequence is unbound. */
export function mappedKeyEvent(sequence: string, keymap: PickerKeymap): InputEvent | undefined {
  const action = keymap.get(sequence);
  if (action === undefined) return undefined;
  return actionEvent(action);
}

function actionEvent(action: PickerKeyAction): InputEvent {
  switch (action) {
    case "up":
    case "down":
    case "accept":
    case "reload":
      return { type: action };
    default: {
      const exhaustive: never = action;
      return exhaustive;
    }
  }
}

function mouseButton(code: number): MouseEvent["button"] {
  switch (code) {
    case MOUSE_LEFT:
      return "left";
    case MOUSE_WHEEL_UP:
      return "wheel-up";
    case MOUSE_WHEEL_DOWN:
      return "wheel-down";
    default:
      return "other";
  }
}

function isPrintable(value: string): boolean {
  const code = value.codePointAt(0);
  return code !== undefined && code >= PRINTABLE_CODE_MIN && (code < DELETE_CODE || code > C1_CONTROL_MAX);
}

const ESCAPE_INPUT_EVENT: InputEvent = { type: "escape" };

/**
 * Frames decoded terminal text into events across chunk boundaries. The
 * remainder lives in shared state so a replacement mode inherits, and then
 * discards, a key sequence its predecessor only half received.
 */
export class InputFramer {
  private pending: string;
  private discardFragment: boolean;

  constructor(
    private readonly shared: { remainder: string },
    private readonly keymap: PickerKeymap,
  ) {
    this.pending = shared.remainder;
    this.discardFragment = this.pending.length > 0;
  }

  /** True while a buffered Escape may still be the start of a longer sequence. */
  get awaitingEscape(): boolean {
    return this.pending.startsWith(ESCAPE_KEY_SEQUENCE);
  }

  feed(chunk: string): readonly InputEvent[] {
    const stalePrefixLength = this.discardFragment ? this.pending.length : 0;
    this.pending += chunk;
    const parsed = parseInput(this.pending, this.keymap, stalePrefixLength);
    this.discardFragment = stalePrefixLength > this.pending.length - parsed.remainder.length;
    this.pending = parsed.remainder;
    return parsed.events;
  }

  /**
   * Called when no continuation arrived in time: a lone Escape becomes a key
   * press unless it belonged to the predecessor mode.
   */
  expireEscape(): readonly InputEvent[] {
    if (this.pending !== ESCAPE_KEY_SEQUENCE) return [];
    this.pending = "";
    if (this.discardFragment) {
      this.discardFragment = false;
      return [];
    }
    return [ESCAPE_INPUT_EVENT];
  }

  /**
   * Input ended: a lone Escape still counts, but stays buffered so a successor
   * mode treats it as stale rather than replaying it.
   */
  finalEvents(): readonly InputEvent[] {
    return this.pending === ESCAPE_KEY_SEQUENCE && !this.discardFragment ? [ESCAPE_INPUT_EVENT] : [];
  }

  /** Hands the unparsed tail to whichever mode reads next. */
  save(): void {
    this.shared.remainder = this.pending;
  }
}
