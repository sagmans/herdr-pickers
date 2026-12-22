// Mouse behaviour is not visible to the popup smoke path: Herdr renders popups
// itself, but the overlay picker owns a real pane whose PTY the probe can drive
// and read. The wheel, click, and double-click assertions below mirror the
// manual checks RELEASE.md requires before every release.
import type { SmokeRuntime } from "./smoke-runtime.ts";
import { KEY_ESCAPE } from "./smoke-support.ts";

// Mouse regression fixtures: the overlay picker renders one display row per
// result, and the tallest supported pane is the 40-row client itself (36 result
// rows). More workspaces than that guarantee a scrollable list everywhere.
const MOUSE_SCROLL_FIXTURE_COUNT = 40;
const MOUSE_SCROLL_FIXTURE_LABEL_PREFIX = "smoke-scroll-";
const MOUSE_SCROLL_FIXTURE_LABEL_DIGITS = 2;

// SGR mouse reports are the terminal protocol itself, so the picker receives
// them through ordinary pane input; the coordinates are 1-based pane cells.
const SGR_MOUSE_PREFIX = "\u001b[<";
const SGR_MOUSE_PRESS_SUFFIX = "M";
const SGR_MOUSE_RELEASE_SUFFIX = "m";
const SGR_BUTTON_LEFT = 0;
const SGR_BUTTON_WHEEL_UP = 64;
const SGR_BUTTON_WHEEL_DOWN = 65;
const MOUSE_CLICK_COLUMN = 3;
const MOUSE_WHEEL_ROW = 2;
// Wheel deltas clamp at the list edges, so the probe normalizes to the top
// with a burst and then compares single steps.
const MOUSE_WHEEL_NORMALIZE_EVENTS = 12;
const POINTER_GLYPH = "→";
// The picker dispatches a double click when both presses land inside its
// double-click window; one pane write keeps them far inside it even on a
// loaded runner.
const MOUSE_DOUBLE_CLICK_GAP_MILLISECONDS = 600;

function mouseScrollFixtureLabel(index: number): string {
  return `${MOUSE_SCROLL_FIXTURE_LABEL_PREFIX}${String(index).padStart(MOUSE_SCROLL_FIXTURE_LABEL_DIGITS, "0")}`;
}

function sgrMouseReport(button: number, row: number, released: boolean): string {
  return `${SGR_MOUSE_PREFIX}${button};${MOUSE_CLICK_COLUMN};${row}${released ? SGR_MOUSE_RELEASE_SUFFIX : SGR_MOUSE_PRESS_SUFFIX}`;
}

function sgrMouseClick(row: number): string {
  return sgrMouseReport(SGR_BUTTON_LEFT, row, false) + sgrMouseReport(SGR_BUTTON_LEFT, row, true);
}

function sgrMouseWheel(button: number, events: number): string {
  return Array.from({ length: events }, () => sgrMouseReport(button, MOUSE_WHEEL_ROW, false)).join("");
}

// The picker renders one result per display row, so a visible line match maps
// directly to the 1-based pane row a terminal would report for that cell.
function visibleRowOf(text: string, marker: string): number | undefined {
  const index = text.split("\n").findIndex((line) => line.includes(marker));
  return index < 0 ? undefined : index + 1;
}

function lineHasPointer(text: string, marker: string): boolean {
  const line = text.split("\n").find((row) => row.includes(marker));
  return line?.trimStart().startsWith(POINTER_GLYPH) ?? false;
}

function visibleScrollFixtureLabels(text: string): string[] {
  return text.split("\n").flatMap((line) => {
    const start = line.indexOf(MOUSE_SCROLL_FIXTURE_LABEL_PREFIX);
    if (start < 0) return [];
    return [line.slice(start, start + MOUSE_SCROLL_FIXTURE_LABEL_PREFIX.length + MOUSE_SCROLL_FIXTURE_LABEL_DIGITS)];
  });
}

function sameLabels(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((label, index) => label === right[index]);
}

function createWheelFixtures(rt: SmokeRuntime, repo: string): void {
  const failures: string[] = [];
  for (let index = 0; index < MOUSE_SCROLL_FIXTURE_COUNT; index += 1) {
    const label = mouseScrollFixtureLabel(index);
    const created = rt.cli(["workspace", "create", "--cwd", repo, "--label", label, "--no-focus"]);
    if (created.code !== 0) failures.push(`${label}: ${created.stderr.trim()}`);
  }
  rt.check("overlay wheel fixtures create", failures.length === 0, failures.join("; "));
}

async function verifyWheelRoundTrip(rt: SmokeRuntime, paneId: string): Promise<void> {
  // The picker opens scrolled to the current workspace, and wheel deltas clamp
  // at the list edges, so normalize to the list top before measuring single
  // steps; only then is one step down and one step up a true round trip.
  await rt.sendPaneInput(
    paneId,
    "overlay wheel input reaches the picker",
    sgrMouseWheel(SGR_BUTTON_WHEEL_UP, MOUSE_WHEEL_NORMALIZE_EVENTS),
  );
  const normalizedFrame = await rt.waitForSettledFrame("overlay wheel normalizes to the list top", paneId);
  const normalizedLabels = visibleScrollFixtureLabels(normalizedFrame);

  // Comparing the whole visible sequence matters: the list also holds other
  // workspace rows, so a scroll can move every fixture while leaving the first
  // one in place.
  await rt.sendPaneInput(paneId, "overlay wheel down reaches the picker", sgrMouseWheel(SGR_BUTTON_WHEEL_DOWN, 1));
  await rt.poll("overlay wheel scrolls the fixture list", () => {
    const text = rt.visiblePaneText(paneId);
    return text !== undefined && !sameLabels(visibleScrollFixtureLabels(text), normalizedLabels) ? text : undefined;
  });
  rt.check("overlay wheel scrolls the fixture list", true);

  await rt.sendPaneInput(paneId, "overlay wheel up reaches the picker", sgrMouseWheel(SGR_BUTTON_WHEEL_UP, 1));
  await rt.poll("overlay wheel restores the fixture list", () => {
    const text = rt.visiblePaneText(paneId);
    return text !== undefined && sameLabels(visibleScrollFixtureLabels(text), normalizedLabels) ? text : undefined;
  });
  rt.check("overlay wheel restores the fixture list", true);
}

async function verifyClickAndDoubleClickDispatch(rt: SmokeRuntime, paneId: string): Promise<boolean> {
  const clickFrame = await rt.waitForSettledFrame("overlay mouse click frame settles", paneId);
  // The wheel round trip leaves a selection somewhere in the list, and clicking
  // an already selected row would prove nothing about row mapping; the last
  // unselected fixture row also covers the bottom of the viewport.
  const clickCandidates = visibleScrollFixtureLabels(clickFrame).filter((label) => !lineHasPointer(clickFrame, label));
  const clickLabel = clickCandidates[clickCandidates.length - 1];
  if (clickLabel === undefined) {
    rt.check("overlay mouse click target resolves", false, "no unselected fixture row is visible");
    return false;
  }
  const clickRow = visibleRowOf(clickFrame, clickLabel);
  if (clickRow === undefined) {
    rt.check("overlay mouse click row resolves", false, clickLabel);
    return false;
  }
  await rt.sendPaneInput(paneId, `overlay click reaches the picker (${clickLabel})`, sgrMouseClick(clickRow));
  await rt.poll(`overlay click selects ${clickLabel}`, () => {
    const text = rt.visiblePaneText(paneId);
    return text !== undefined && lineHasPointer(text, clickLabel) ? "selected" : undefined;
  });
  rt.check(`overlay click selects ${clickLabel}`, true);

  const clickedWorkspaceId = rt.workspaceIdForLabel(clickLabel);
  if (clickedWorkspaceId === undefined) {
    rt.check("overlay double-click target resolves to a workspace", false, clickLabel);
    return false;
  }
  // The select click already opened the double-click window, so wait it out
  // before sending the dispatch pair; both presses then travel in one pane
  // write, far inside the picker's own window even on a loaded runner.
  await Bun.sleep(MOUSE_DOUBLE_CLICK_GAP_MILLISECONDS);
  await rt.sendPaneInput(
    paneId,
    `overlay double click reaches the picker (${clickLabel})`,
    sgrMouseClick(clickRow) + sgrMouseClick(clickRow),
  );
  await rt.poll(`overlay double click dispatches ${clickLabel}`, () =>
    rt.focusedWorkspaceId() === clickedWorkspaceId ? clickedWorkspaceId : undefined,
  );
  rt.check(`overlay double click dispatches ${clickLabel}`, true);
  await rt.waitForPaneRemoval("overlay double click closes the picker pane", paneId);
  rt.check("client stays attached after overlay mouse input", rt.attach?.exitCode === null);
  return true;
}

/** Exercises wheel scroll, click selection, double-click dispatch, and escape recovery in an overlay picker pane. */
export async function runOverlayMouseSmoke(rt: SmokeRuntime, repo: string): Promise<void> {
  createWheelFixtures(rt, repo);

  const opened = rt.invokeAction("workspaces");
  rt.check("overlay mouse picker opens", opened.code === 0, opened.stderr.trim());
  const paneId = await rt.waitForOverlayPicker();
  const initialFrame = await rt.waitForSettledFrame("overlay mouse picker settles", paneId);
  const visibleFixtures = visibleScrollFixtureLabels(initialFrame);
  // Without clipping there is nothing to scroll, and the wheel assertions
  // would pass or fail for the wrong reason.
  rt.check(
    "overlay wheel fixtures overflow the picker viewport",
    visibleFixtures.length < MOUSE_SCROLL_FIXTURE_COUNT,
    `visible fixtures ${visibleFixtures.length} of ${MOUSE_SCROLL_FIXTURE_COUNT}`,
  );

  await verifyWheelRoundTrip(rt, paneId);
  const dispatched = await verifyClickAndDoubleClickDispatch(rt, paneId);
  if (!dispatched) return;

  // Reopening after the mouse traffic proves the pane still accepts input and
  // that the picker restored the terminal state it enabled for mouse tracking.
  const reopened = rt.invokeAction("workspaces");
  rt.check("overlay picker reopens after mouse input", reopened.code === 0, reopened.stderr.trim());
  const reopenedPaneId = await rt.waitForOverlayPicker();
  rt.sendInput(rt.attach, KEY_ESCAPE);
  await rt.waitForPaneRemoval("overlay escape still closes after mouse input", reopenedPaneId);
}
