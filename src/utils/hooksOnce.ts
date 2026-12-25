/**
 * "Run hooks this once", armed in the hooks dialog and spent by the next commit
 * or push in that repository. Holds the fingerprint the user was shown: the
 * backend refuses if the hooks changed since, so an armed run can't carry over
 * to code nobody looked at.
 */
export type HooksOnceOp = "commit" | "push";

export interface HooksOnce {
  path: string;
  fingerprint: string;
  op: HooksOnceOp;
}

let armed: HooksOnce | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

export function armHooksOnce(next: HooksOnce): void {
  armed = next;
  emit();
}

export function clearHooksOnce(): void {
  if (armed === null) return;
  armed = null;
  emit();
}

export function peekHooksOnce(): HooksOnce | null {
  return armed;
}

/** The fingerprint to pass, once. Any other repository or operation leaves it armed. */
export function takeHooksOnce(path: string, op: HooksOnceOp): string | null {
  if (!armed || armed.path !== path || armed.op !== op) return null;
  const fp = armed.fingerprint;
  armed = null;
  emit();
  return fp;
}

export function subscribeHooksOnce(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
