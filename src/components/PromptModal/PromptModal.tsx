import { useEffect, useRef, useState, type ReactNode } from "react";
import styles from "./PromptModal.module.css";
import { TextBox } from "../TextBox/TextBox";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  open: boolean;
  title: string;
  message?: string;
  placeholder?: string;
  initialValue?: string;
  submitLabel?: string;
  cancelLabel?: string;
  validate?: (value: string) => string | null;
  /** Optional hint rendered as a monospace <code>-styled block under the
   * input. Can be a static string or a function of the current value so
   * the hint updates as the user types. Return null/empty to hide. */
  hint?: string | ((value: string) => string | null | undefined);
  /** Extra controls under the input, such as the create-branch base picker. */
  extra?: ReactNode;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}

export function PromptModal({
  open,
  title,
  message,
  placeholder,
  initialValue = "",
  submitLabel = "OK",
  cancelLabel = "Cancel",
  validate,
  hint,
  extra,
  onSubmit,
  onCancel,
}: Props) {
  const [value, setValue] = useState(initialValue);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setValue(initialValue);
      setError(null);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open, initialValue]);

  useEscapeKey(open, onCancel);

  if (!open) return null;

  const submit = () => {
    const trimmed = value.trim();
    const v = validate?.(trimmed);
    if (v) {
      setError(v);
      return;
    }
    setError(null);
    onSubmit(trimmed);
  };

  return (
    <div className={styles.backdrop} onClick={onCancel}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="prompt-title"
        onClick={(e) => e.stopPropagation()}
      >
        <form
          className={styles.body}
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <h2 id="prompt-title" className={styles.title}>
            {title}
          </h2>
          {message && <p className={styles.message}>{message}</p>}
          <TextBox
            ref={inputRef}
            className={styles.input}
            value={value}
            onValueChange={(v) => {
              setValue(v);
              setError(null);
            }}
            onEnter={submit}
            placeholder={placeholder}
            autoComplete="off"
            spellCheck={false}
          />
          {(() => {
            const resolved =
              typeof hint === "function" ? hint(value) : hint;
            if (!resolved) return null;
            return (
              <code className={styles.hint} title="hint mode">
                {resolved}
              </code>
            );
          })()}
          {extra}
          {error && <p className={styles.error}>{error}</p>}
        </form>
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={submit}
            disabled={!value.trim()}
          >
            {submitLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
