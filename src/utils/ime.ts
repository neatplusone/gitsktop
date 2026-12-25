/**
 * Guard against acting on an Enter that is confirming an IME candidate.
 *
 * With a Japanese, Chinese, Korean or Vietnamese-telex input method, the
 * keypress that accepts a candidate from the conversion popup arrives as a
 * regular `keydown` with `key === "Enter"`. Under WebKitGTK and Chromium it
 * is NOT reported as "Process" the way Gecko reports it, so a plain
 * `e.key === "Enter"` check matches it exactly — and the handler runs on
 * half-composed text. In practice that means the first Enter while naming a
 * branch creates a branch named after the raw romaji, and the dialog closes
 * before the user has finished typing.
 *
 * `nativeEvent.isComposing` is the modern signal; `keyCode === 229` is the
 * long-standing fallback that older WebKit still reports.
 */
export function isComposingEvent(e: ComposableKeyEvent): boolean {
  const native = e.nativeEvent ?? e;
  return native.isComposing === true || native.keyCode === 229;
}

/**
 * The two fields composition state can arrive on, typed structurally rather
 * than as `React.KeyboardEvent | KeyboardEvent`.
 *
 * React's synthetic event nests the native one; a listener added with
 * `addEventListener` gets the native event directly. Both satisfy this, and
 * so does a plain object — which is what lets `utils/textBox.ts` be tested
 * without a DOM.
 */
export interface ComposableKeyEvent {
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
  isComposing?: boolean;
  keyCode?: number;
}
