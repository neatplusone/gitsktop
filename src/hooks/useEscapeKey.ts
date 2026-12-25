import { useEffect } from "react";
import { isComposingEvent } from "../utils/ime";

/**
 * Close-on-Escape for a modal or popover, with the guard every hand-rolled
 * copy of this effect was missing.
 *
 * Escape is what dismisses an IME candidate popup. A document-level listener
 * sees that keypress too, so a dialog that closes on any Escape cannot be
 * typed into with a Japanese, Chinese or Korean input method: backing out of
 * a conversion throws away the dialog and everything entered in it. The same
 * effect had been written out by hand in twenty-odd components, none of them
 * guarded — which is the argument for a hook rather than a twenty-first copy.
 *
 * `enabled` folds in the conditions callers already had, so the busy-guard
 * variants (`open && !busy`) read the same as the plain ones. Passing `false`
 * removes the listener rather than installing a no-op, so a background dialog
 * never competes for the key.
 *
 * **`claim` is what a nested dismissable needs.** Two document-level
 * listeners both fire on the same keypress — bubble order does not help,
 * because they are on the same node — so a dropdown inside a modal closes
 * itself *and* the modal behind it, which is never what Escape means. Passing
 * `claim` registers in the capture phase and stops propagation, so the host's
 * listener never sees the key at all. Use it for anything that opens on top
 * of something else that also closes on Escape: a dropdown in a dialog, a
 * colour picker in a popover.
 *
 * The alternative, gating the *host* on whether a child is open, works too and
 * is right when the host already tracks that state — see
 * `WorkspaceManagePopover`, which knows about its colour picker. `claim` is
 * for the common case where the child knows and the host does not.
 */
export function useEscapeKey(
  enabled: boolean,
  onEscape: () => void,
  opts: { claim?: boolean } = {}
): void {
  const { claim = false } = opts;
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isComposingEvent(e)) return;
      if (claim) e.stopPropagation();
      e.preventDefault();
      onEscape();
    };
    document.addEventListener("keydown", onKey, claim);
    return () => document.removeEventListener("keydown", onKey, claim);
  }, [enabled, onEscape, claim]);
}
