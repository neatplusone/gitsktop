import { useEffect } from "react";
import styles from "./SwitchBranchDialog.module.css";

interface Props {
  open: boolean;
  /** Branch the user is switching away from (label only). */
  sourceBranch: string;
  /** Branch the user asked to switch to. */
  targetBranch: string;
  /** "bring" carries the changes to the target; "leave" stashes them on
   * the source branch. */
  onChoose: (action: "bring" | "leave") => void;
  onCancel: () => void;
}

/**
 * Shown when the user switches branches with uncommitted changes and the
 * `branch_switch_dirty_strategy` preference is "ask" (the default). The
 * always-bring / always-leave preference lives in Options → Prompts.
 */
export function SwitchBranchDialog({
  open,
  sourceBranch,
  targetBranch,
  onChoose,
  onCancel,
}: Props) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onCancel]);

  if (!open) return null;

  return (
    <div className={styles.backdrop} onClick={onCancel}>
      <div
        className={styles.modal}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="switch-branch-title"
        aria-describedby="switch-branch-message"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.body}>
          <h2 id="switch-branch-title" className={styles.title}>
            Switch to {targetBranch}
          </h2>
          <p id="switch-branch-message" className={styles.message}>
            You have uncommitted changes. What should happen to them?
          </p>
          <p className={styles.hint}>
            Leaving them keeps the changes in a stash for {sourceBranch}, and
            you'll be offered them back when you return. Bringing them carries the
            changes onto {targetBranch}; if some conflict with that branch,
            they stay safe in a stash and the conflicts appear in Changes.
            Always do one or the other? Options → Prompts.
          </p>
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={styles.btn}
            onClick={() => onChoose("leave")}
          >
            Leave on {sourceBranch}
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={() => onChoose("bring")}
            autoFocus
          >
            Bring to {targetBranch}
          </button>
        </div>
      </div>
    </div>
  );
}
