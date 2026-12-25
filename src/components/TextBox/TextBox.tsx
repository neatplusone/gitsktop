import { useState } from "react";
import { isComposingEvent } from "../../utils/ime";
import { keyIntent } from "../../utils/textBox";

/**
 * The controlled single-line text input every field in the app should use.
 *
 * It exists because the same three mistakes kept being made independently at
 * forty call sites:
 *
 * 1. **An unguarded Enter.** With an IME active, the keypress that accepts a
 *    candidate arrives as a plain Enter, so the handler runs on half-composed
 *    text — a Japanese user naming a branch got one named after the raw
 *    romaji. Worse inside a `<form>`, where there is no handler to guard: the
 *    browser submits implicitly. `TextBox` blocks a composing Enter whether
 *    or not the caller passed `onEnter`, which is the only way that second
 *    case can be fixed once rather than per form.
 * 2. **Normalizing on every keystroke.** Trimming or clamping in `onChange`
 *    round-trips the normalized value back into a controlled input and snaps
 *    it out from under the typist. It made "JetBrains Mono" unreachable in
 *    the diff-font field (the space was eaten each time) and every font size
 *    below 10 untypable. `commitOn="blur"` is the fix, as a mode rather than
 *    as hand-rolled draft state at each site.
 * 3. **Losing Escape to the IME.** Escape dismisses a candidate popup. A
 *    field that closes its dialog on that keypress cannot be typed into.
 *
 * Styling stays with the caller. `App.css` already gives every `input` the
 * app's border, background and focus ring, and each module then tweaks size
 * and width, so this component takes a `className` and imposes no CSS of its
 * own. It is a behaviour primitive, not a design-system component.
 *
 * `ref` is forwarded by simply spreading it onto the input — React 19 passes
 * it as an ordinary prop, so no `forwardRef` wrapper is needed. Callers that
 * focus or measure the field (the sidebar repo filter) keep working.
 */
export interface TextBoxProps
  extends Omit<
    React.ComponentPropsWithRef<"input">,
    "value" | "onChange" | "type"
  > {
  value: string;
  /** Called with the value, not the event — which is what every existing
   *  call site wanted, having written `(e) => setX(e.target.value)`. Under
   *  `commitOn="blur"` this fires on blur and on Enter, not per keystroke. */
  onValueChange?: (value: string) => void;
  /** A plain Enter. Never fires mid-composition, and never for Ctrl, Cmd,
   *  Alt or Shift chords — those belong to whoever bound the shortcut. Named
   *  for the key rather than the intent because the whole point of this
   *  component is being precise about which keypresses count as Enter. */
  onEnter?: (value: string) => void;
  /** Escape. Never fires mid-composition. */
  onEscape?: () => void;
  /** Select the existing text on focus. For a field pre-filled with a value
   *  the user usually replaces rather than edits, such as a rename dialog. */
  selectOnFocus?: boolean;
  /**
   * When to report a change. `"change"` (the default) is an ordinary
   * controlled input. `"blur"` holds what is typed locally and reports it on
   * blur or Enter, so the caller may normalize freely without fighting the
   * typist. If the caller declines the value, the box shows the unchanged
   * `value` again — no reset call needed.
   */
  commitOn?: "change" | "blur";
  /** Restricted on purpose. A colour, checkbox, radio, range or file input is
   *  a different control with different semantics, and routing one through a
   *  component whose whole job is text keyboard handling only obscures that. */
  type?: "text" | "password" | "email" | "url" | "search" | "number" | "tel";
}

export function TextBox({
  value,
  onValueChange,
  onEnter,
  onEscape,
  selectOnFocus,
  commitOn = "change",
  onKeyDown,
  onBlur,
  onFocus,
  type = "text",
  ...rest
}: TextBoxProps) {
  // `null` means "follow the value prop". Committing resets to null rather
  // than to a snapshot, which is what makes a declined value fall back to
  // the truth with no effect, no ref and no re-sync race.
  const [draft, setDraft] = useState<string | null>(null);
  const deferred = commitOn === "blur";
  const shown = deferred ? (draft ?? value) : value;

  const commit = () => {
    if (!deferred) return;
    if (draft !== null && draft !== value) onValueChange?.(draft);
    setDraft(null);
  };

  return (
    <input
      {...rest}
      type={type}
      value={shown}
      onChange={(e) => {
        const next = e.target.value;
        if (deferred) setDraft(next);
        else onValueChange?.(next);
      }}
      onFocus={(e) => {
        if (selectOnFocus) e.currentTarget.select();
        onFocus?.(e);
      }}
      onBlur={(e) => {
        commit();
        onBlur?.(e);
      }}
      onKeyDown={(e) => {
        // While an IME candidate window is open every keypress belongs to the
        // input method: Enter accepts a candidate, Escape dismisses the popup,
        // arrows move through it. None of them are the app's to act on. Enter
        // additionally gets a preventDefault, because inside a `<form>` it
        // submits implicitly with no handler involved — the one variant of
        // this bug that cannot be fixed at the call site.
        if (isComposingEvent(e)) {
          if (e.key === "Enter") e.preventDefault();
          return;
        }
        const intent = keyIntent(e);
        if (intent === "submit" && (onEnter || deferred)) {
          e.preventDefault();
          const v = shown;
          if (deferred) {
            if (draft !== null && draft !== value) onValueChange?.(v);
            setDraft(null);
          }
          onEnter?.(v);
          return;
        }
        if (intent === "cancel" && onEscape) {
          e.preventDefault();
          // A cancelled deferred field discards its draft rather than
          // committing it — Escape means "never mind", not "save and close".
          setDraft(null);
          onEscape();
          return;
        }
        onKeyDown?.(e);
      }}
    />
  );
}
