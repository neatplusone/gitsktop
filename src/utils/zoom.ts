/** Webview zoom steps. Named steps rather than a free multiplier so zooming in
 *  and back out returns exactly where it started. */
export const ZOOM_STEPS = [0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;

/** A stored value that no longer makes sense must not render an unusable window. */
export function sanitizeZoom(level: number): number {
  if (!Number.isFinite(level)) return 1;
  return Math.min(ZOOM_STEPS[ZOOM_STEPS.length - 1], Math.max(ZOOM_STEPS[0], level));
}

export function zoomIn(level: number): number {
  const l = sanitizeZoom(level);
  return ZOOM_STEPS.find((s) => s > l + 0.001) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
}

export function zoomOut(level: number): number {
  const l = sanitizeZoom(level);
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i--) {
    if (ZOOM_STEPS[i] < l - 0.001) return ZOOM_STEPS[i];
  }
  return ZOOM_STEPS[0];
}

export function zoomLabel(level: number): string {
  return `${Math.round(sanitizeZoom(level) * 100)}%`;
}
