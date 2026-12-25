import { useEffect, useState } from "react";
import { api } from "../../api";
import type { MergePreflight } from "../../types";
import styles from "./MergeDialog.module.css";

interface Props {
  open: boolean;
  repoPath: string | null;
  /** Branch whose commits get merged in. */
  targetBranch: string;
  /** The branch they'll land on (HEAD). */
  currentBranch: string;
  /** True while Toolbar is running the chosen merge — disables the buttons. */
  busy: boolean;
  onMerge: () => void;
  onSquash: () => void;
  onCancel: () => void;
}

/**
 * Styled merge confirmation. Replaces the old `window.confirm` and runs the
 * `merge-tree` preflight itself (read-only) to show whether the merge is
 * clean or which files will conflict, then offers a real merge commit or a
 * squash merge. Lifted to the Toolbar (modal-overlap pattern) so BranchPopover
 * unmounts before it appears.
 */
export function MergeDialog({
  open,
  repoPath,
  targetBranch,
  currentBranch,
  busy,
  onMerge,
  onSquash,
  onCancel,
}: Props) {
  const [preflight, setPreflight] = useState<MergePreflight | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open || !repoPath || !targetBranch) {
      setPreflight(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setPreflight(null);
    api
      .mergePreflight(repoPath, targetBranch)
      .then((pf) => !cancelled && setPreflight(pf))
      .catch(() => {
        // Preview only — a failure (old git, odd refs) leaves us with the
        // plain question, never blocks the merge.
        if (!cancelled) setPreflight(null);
      })
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [open, repoPath, targetBranch]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        onCancel();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, busy, onCancel]);

  if (!open) return null;

  const conflicts =
    preflight?.known && !preflight.clean ? preflight.conflicted_files : [];
  const shown = conflicts.slice(0, 8);
  const more = conflicts.length - shown.length;

  return (
    <div className={styles.backdrop} onClick={() => !busy && onCancel()}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="merge-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.body}>
          <h2 id="merge-title" className={styles.title}>
            Merge <code>{targetBranch}</code> into <code>{currentBranch}</code>
          </h2>

          {loading && (
            <p className={styles.status}>Checking for conflicts…</p>
          )}
          {!loading && preflight?.known && preflight.clean && (
            <p className={`${styles.status} ${styles.clean}`}>
              No conflicts expected — this will merge cleanly.
            </p>
          )}
          {!loading && preflight?.known && !preflight.clean && (
            <div>
              <p className={`${styles.status} ${styles.conflict}`}>
                {conflicts.length}{" "}
                {conflicts.length === 1 ? "file" : "files"} will conflict —
                you'll resolve them in the Changes list:
              </p>
              <ul className={styles.fileList}>
                {shown.map((f) => (
                  <li key={f} className={styles.file}>
                    {f}
                  </li>
                ))}
                {more > 0 && (
                  <li className={styles.fileMore}>…and {more} more</li>
                )}
              </ul>
            </div>
          )}
          {!loading && !preflight?.known && (
            <p className={styles.status}>
              Merge the commits from <code>{targetBranch}</code> into your
              current branch.
            </p>
          )}

          <p className={styles.hint}>
            <strong>Squash &amp; merge</strong> combines all of{" "}
            {targetBranch}'s changes into one staged set for a single commit —
            no merge commit, and {targetBranch} itself isn't changed.
          </p>
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.btn}
            onClick={onCancel}
            disabled={busy}
          >
            Cancel
          </button>
          <button
            type="button"
            className={styles.btn}
            onClick={onSquash}
            disabled={busy}
          >
            Squash &amp; merge
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={onMerge}
            disabled={busy}
            autoFocus
          >
            {busy ? "Working…" : "Merge"}
          </button>
        </div>
      </div>
    </div>
  );
}
