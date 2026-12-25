/** Keyboard resize for a split pane. Whole steps from the current size, stopping
 *  at the pane's limits. */
export const PANE_STEP = 16;
export const PANE_LARGE_STEP = 64;

export function nudgePane(size: number, delta: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, size + delta));
}

/** The change a key asks for, or null if the key isn't a resize. */
export function paneKeyDelta(key: string, shift: boolean): number | null {
  const step = shift ? PANE_LARGE_STEP : PANE_STEP;
  if (key === "ArrowLeft") return -step;
  if (key === "ArrowRight") return step;
  return null;
}
