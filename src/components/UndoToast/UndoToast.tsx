import { useEffect, useRef, useState } from "react";
import styles from "./UndoToast.module.css";

interface Props {
  /** Set to null to hide. */
  message: string | null;
  /** Called when user clicks Undo. Omit for a message-only success toast
   *  (e.g. cherry-pick onto another branch, which can't be undone by
   *  resetting the current one) — only Dismiss renders then. */
  onUndo?: () => void;
  /** Called when user dismisses (manual or auto). */
  onDismiss: () => void;
  /** Auto-dismiss after this many ms. Default 30000. */
  ttlMs?: number;
}

export function UndoToast({ message, onUndo, onDismiss, ttlMs = 30000 }: Props) {
  const [remaining, setRemaining] = useState(ttlMs);
  const [busy, setBusy] = useState(false);
  // Parents pass inline onDismiss closures that change identity every
  // render; keeping the callback in a ref (instead of the effect deps)
  // stops the countdown from resetting on every parent re-render.
  const onDismissRef = useRef(onDismiss);
  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  useEffect(() => {
    if (!message) return;
    setRemaining(ttlMs);
    setBusy(false);
    const start = Date.now();
    const interval = setInterval(() => {
      const elapsed = Date.now() - start;
      const r = Math.max(0, ttlMs - elapsed);
      setRemaining(r);
      if (r <= 0) {
        clearInterval(interval);
        onDismissRef.current();
      }
    }, 100);
    return () => clearInterval(interval);
  }, [message, ttlMs]);

  if (!message) return null;

  const handleUndo = async () => {
    if (!onUndo) return;
    setBusy(true);
    try {
      await onUndo();
    } finally {
      setBusy(false);
      onDismiss();
    }
  };

  const pct = (remaining / ttlMs) * 100;

  return (
    <div className={styles.toast} role="status" aria-live="polite">
      <span className={styles.message}>{message}</span>
      <div className={styles.actions}>
        {onUndo && (
          <button
            type="button"
            className={`${styles.btn} ${styles.btnUndo}`}
            onClick={handleUndo}
            disabled={busy}
          >
            {busy ? "Undoing…" : "Undo"}
          </button>
        )}
        <button
          type="button"
          className={styles.btn}
          onClick={onDismiss}
          disabled={busy}
        >
          Dismiss
        </button>
      </div>
      <div className={styles.progress} style={{ width: `${pct}%` }} />
    </div>
  );
}
