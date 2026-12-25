export interface NetworkProgressEvent {
  path: string;
  operation: "fetch" | "pull" | "push";
  title: string;
  percent: number | null;
}

/** The toolbar's label for a running operation. git's own phase names, because
 *  they say what's actually slow; `remote:` is dropped since "remote: Compressing
 *  objects" is too long for a button and the tooltip has it in full. */
export function networkProgressLabel(
  base: string,
  event: NetworkProgressEvent | null
): string {
  if (!event || event.percent === null) return base;
  return `${base} ${event.percent}%`;
}

export function networkProgressTitle(
  base: string,
  event: NetworkProgressEvent | null
): string {
  if (!event) return base;
  const name = event.title.replace(/^remote:\s*/, "");
  return event.percent === null ? name : `${name}: ${event.percent}%`;
}
