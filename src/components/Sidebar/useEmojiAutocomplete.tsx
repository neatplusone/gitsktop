import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { applyEmoji, emojiQueryAt, searchEmoji } from "../../utils/emoji";
import { isComposingEvent } from "../../utils/ime";
import styles from "./CommitArea.module.css";

type Field = HTMLInputElement | HTMLTextAreaElement;

/**
 * `:shortcode` completion for one text field. Spread `fieldProps` onto it and
 * render `popup` beside it. Only touches keys while the list is open, so Enter in
 * the summary still does nothing and Ctrl+Enter still commits.
 */
export function useEmojiAutocomplete(value: string, setValue: (v: string) => void) {
  const elRef = useRef<Field | null>(null);
  const [caret, setCaret] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  // The query's position, so Escape holds until that word is finished with.
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const pendingCaret = useRef<number | null>(null);

  const query = caret === null ? null : emojiQueryAt(value, caret);
  const matches = useMemo(() => (query ? searchEmoji(query.query) : []), [query?.query]);
  const open = !!query && matches.length > 0 && dismissedAt !== query.start;
  const highlighted = Math.min(active, Math.max(matches.length - 1, 0));

  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    elRef.current?.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  }, [value]);

  const pick = (code: string) => {
    if (!query || caret === null) return;
    const next = applyEmoji(value, caret, query, code);
    pendingCaret.current = next.caret;
    setValue(next.text);
    setCaret(next.caret);
    setActive(0);
  };

  const sync = (el: Field) => {
    const at = el.selectionStart;
    setCaret(at);
    setActive(0);
    if (at === null || !emojiQueryAt(el.value, at)) setDismissedAt(null);
  };

  const fieldProps = {
    onSelect: (e: React.SyntheticEvent<Field>) => {
      elRef.current = e.currentTarget;
      sync(e.currentTarget);
    },
    onInput: (e: React.FormEvent<Field>) => {
      elRef.current = e.currentTarget;
      sync(e.currentTarget);
    },
    onBlur: () => setCaret(null),
    onKeyDown: (e: React.KeyboardEvent<Field>) => {
      if (!open || isComposingEvent(e) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : matches.length - 1;
        setActive((highlighted + step) % matches.length);
      } else if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(matches[highlighted].code);
      } else if (e.key === "Escape") {
        e.preventDefault();
        setDismissedAt(query.start);
      }
    },
  };

  let popup = null;
  if (open && elRef.current) {
    const r = elRef.current.getBoundingClientRect();
    // Above the field and fixed: the commit form sits at the foot of the sidebar,
    // inside a scroller that would clip anything hanging below it.
    popup = (
      <div
        className={styles.emojiList}
        role="listbox"
        aria-label="Emoji"
        style={{ left: r.left, bottom: window.innerHeight - r.top + 4 }}
      >
        {matches.map((m, i) => (
          <div
            key={m.code}
            role="option"
            aria-selected={i === highlighted}
            className={`${styles.emojiItem} ${i === highlighted ? styles.emojiItemActive : ""}`}
            // On mousedown, and kept from blurring the field, which would close this.
            onMouseDown={(e) => {
              e.preventDefault();
              pick(m.code);
            }}
          >
            <span aria-hidden="true">{m.emoji}</span> :{m.code}:
          </div>
        ))}
      </div>
    );
  }
  return { fieldProps, popup };
}
