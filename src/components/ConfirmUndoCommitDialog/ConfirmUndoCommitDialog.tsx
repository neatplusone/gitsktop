import styles from "./ConfirmUndoCommitDialog.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  open: boolean;
  commitSummary: string;
  /** Mirrors `prefs.confirm_undo_commit`. The dialog renders the checkbox
   * as the inverse — "Do not show this message again" — and bubbles the
   * resulting pref value back on submit. */
  confirmEnabled: boolean;
  onConfirmEnabledChange: (next: boolean) => void;
  onContinue: () => void;
  onCancel: () => void;
}

export function ConfirmUndoCommitDialog({
  open,
  commitSummary,
  confirmEnabled,
  onConfirmEnabledChange,
  onContinue,
  onCancel,
}: Props) {
  useEscapeKey(open, onCancel);

  if (!open) return null;

  return (
    <div className={styles.backdrop} onClick={onCancel}>
      <div
        className={styles.modal}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="undo-warning-title"
        aria-describedby="undo-warning-message"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.body}>
          <h2 id="undo-warning-title" className={styles.title}>
            Undo commit
          </h2>
          <p id="undo-warning-message" className={styles.message}>
            You have changes in progress. Undoing the commit might result
            in some of these changes being lost. Do you want to continue
            anyway?
          </p>
          {commitSummary && (
            <p className={styles.commitLine} title={commitSummary}>
              <span className={styles.commitLabel}>Commit:</span>{" "}
              {commitSummary}
            </p>
          )}
          <label className={styles.checkRow}>
            <input
              type="checkbox"
              checked={!confirmEnabled}
              onChange={(e) => onConfirmEnabledChange(!e.target.checked)}
            />
            <span>Do not show this message again</span>
          </label>
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnDanger}`}
            onClick={onContinue}
            autoFocus
          >
            Continue
          </button>
        </div>
      </div>
    </div>
  );
}
