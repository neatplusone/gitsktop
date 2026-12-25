import { useEffect } from "react";
import styles from "./PullStrategyDialog.module.css";

export type PullStrategy = "merge" | "rebase" | "ff-only";

interface Props {
  open: boolean;
  ahead: number;
  behind: number;
  onChoose: (strategy: PullStrategy) => void;
  onCancel: () => void;
}

/** Shown when Pull is invoked on a diverged branch (ahead AND behind). git
 *  refuses `git pull` without a reconcile strategy in that state; this lets the
 *  user pick one instead of hitting the raw "need to specify how to reconcile"
 *  error. */
export function PullStrategyDialog({
  open,
  ahead,
  behind,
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
        role="dialog"
        aria-modal="true"
        aria-labelledby="pull-strategy-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.body}>
          <h2 id="pull-strategy-title" className={styles.title}>
            Branches have diverged
          </h2>
          <p className={styles.message}>
            Your branch is <strong>{ahead}</strong> ahead and{" "}
            <strong>{behind}</strong> behind its upstream. Choose how to
            reconcile — git won't pull without one.
          </p>
          <div className={styles.choices}>
            <button
              type="button"
              className={styles.choice}
              onClick={() => onChoose("merge")}
            >
              <span className={styles.choiceName}>Merge</span>
              <span className={styles.choiceHint}>
                git pull --no-rebase — a merge commit joins the two histories.
              </span>
            </button>
            <button
              type="button"
              className={styles.choice}
              onClick={() => onChoose("rebase")}
            >
              <span className={styles.choiceName}>Rebase</span>
              <span className={styles.choiceHint}>
                git pull --rebase — replay your {ahead} commit
                {ahead === 1 ? "" : "s"} on top of upstream. Linear history.
              </span>
            </button>
            <button
              type="button"
              className={styles.choice}
              onClick={() => onChoose("ff-only")}
            >
              <span className={styles.choiceName}>Fast-forward only</span>
              <span className={styles.choiceHint}>
                git pull --ff-only — refuses unless it can fast-forward (it
                can't while ahead; useful to just check).
              </span>
            </button>
          </div>
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
