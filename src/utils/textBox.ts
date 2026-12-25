/**
 * The keyboard decisions a text input has to make, as pure functions.
 *
 * These live apart from the `TextBox` component for the same reason
 * `commitGraph.ts` lives apart from `CommitGraph.tsx`: the component is a
 * thin shell, and the part that has actually been wrong in practice is the
 * decision, not the markup. Keeping it here means it is unit-tested without
 * pulling jsdom and a DOM testing library into a project that has stayed
 * deliberately thin on dependencies.
 */

import { isComposingEvent, type ComposableKeyEvent } from "./ime";

/** What a keydown on a text input means, once composition is accounted for. */
export type KeyIntent = "submit" | "cancel" | null;

/** The subset of a keyboard event these decisions read. Typed structurally so
 *  tests can pass a plain object and so both React's synthetic event and a
 *  native one satisfy it. */
export interface KeyLike extends ComposableKeyEvent {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

/**
 * Classify a keydown as submit, cancel, or neither.
 *
 * Every rule here exists because of a specific failure:
 *
 * - **Composition wins over everything.** The Enter that accepts an IME
 *   candidate and the Escape that dismisses the candidate popup both arrive
 *   as ordinary keydowns under WebKitGTK. Acting on either means a CJK user
 *   cannot type a branch name at all — the first Enter submits the raw
 *   romaji. See `ime.ts` for why `key === "Enter"` matches it.
 * - **A modified Enter is not a submit.** Ctrl/Cmd+Enter is the commit
 *   shortcut in `CommitArea`, and Alt+Enter is a WM binding on Linux. A
 *   single-line field that treated them as plain Enter would fire twice or
 *   steal the shortcut. Shift+Enter is excluded too: in a textarea it means
 *   newline, and being consistent across both is worth more than allowing it
 *   on inputs where it happens to be free.
 *
 * `multiline` flips Enter off entirely — a textarea's Enter inserts a
 * newline, and the caller wires its own modified-Enter shortcut.
 */
export function keyIntent(
  e: KeyLike,
  opts: { multiline?: boolean } = {}
): KeyIntent {
  if (isComposingEvent(e)) return null;
  if (e.key === "Escape") return "cancel";
  if (e.key !== "Enter" || opts.multiline) return null;
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return null;
  return "submit";
}

/**
 * Clamp a numeric string the way a `type="number"` field wants on commit.
 *
 * Returns `null` for anything that is not a number, which the caller reads
 * as "leave the stored value alone". That distinction is the whole point:
 * clamping an in-progress "1" to the minimum of 8 is what made every size
 * below 10 untypable in the diff-font field, because the clamped value
 * round-tripped through config and snapped the controlled input back. Commit
 * on blur, clamp then, and an empty or half-typed box is simply not a value
 * yet rather than a value of 8.
 */
export function clampNumeric(
  raw: string,
  min: number,
  max: number
): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, Math.round(n)));
}
