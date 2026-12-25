import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { api } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useRepo } from "../../contexts/RepoContext";
import type { CommitSummary } from "../../types";
import styles from "./CommitMultiOps.module.css";
import { useToast } from "../../contexts/ToastContext";

interface Props {
  open: boolean;
  /** Selected commits in log order (oldest first), or null when closed. */
  commits: CommitSummary[] | null;
  /** Start from this order rather than the log's, as a drag does. Still only a
   *  proposal: nothing runs until it's confirmed here. */
  initialOrder?: CommitSummary[] | null;
  onClose: () => void;
  /** Fired after a successful reorder with the pre-op tip (for undo) and
   *  the new tip sha. */
  onSuccess?: (r: { prevTip: string; resultSha: string }) => void;
}

export function ReorderCommitsDialog({ open, commits, initialOrder, onClose, onSuccess }: Props) {
  const { activeRepoPath } = useWorkspaces();
  const { showInfo } = useToast();
  // A rewrite that paused on a conflict used to offer no undo at all: the
  // dialog closed and the pre-rewrite tip went with it, so the run that most
  // needed a way back was the one that had none.
  const rememberRewrite = (prevTip: string | null, label: string) => {
    if (prevTip) setPendingRewrite({ prevTip, label });
  };
  const { refreshAll, status, setPendingRewrite } = useRepo();
  // Working copy of the commit order — index drives the permutation we
  // send to Rust. Resets to the log-order baseline whenever the dialog
  // re-opens.
  const [order, setOrder] = useState<CommitSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !commits) return;
    setOrder((initialOrder ?? commits).slice());
    setBusy(false);
    setError(null);
  }, [open, commits, initialOrder]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, busy, onClose]);

  if (!open || !commits || commits.length < 2) return null;

  const moveUp = (i: number) => {
    if (i === 0) return;
    setOrder((prev) => {
      const next = prev.slice();
      [next[i - 1], next[i]] = [next[i], next[i - 1]];
      return next;
    });
  };
  const moveDown = (i: number) => {
    setOrder((prev) => {
      if (i >= prev.length - 1) return prev;
      const next = prev.slice();
      [next[i + 1], next[i]] = [next[i], next[i + 1]];
      return next;
    });
  };

  const unchanged = order.every((c, i) => c.sha === commits[i].sha);

  const handleConfirm = async () => {
    if (!activeRepoPath || busy) return;
    if (unchanged) {
      setError("Order is unchanged — nothing to do.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const original = commits.map((c) => c.sha);
      const newOrder = order.map((c) => c.sha);
      const prevTip = await api.currentHeadSha(activeRepoPath);
      const outcome = await api.reorderCommits(
        activeRepoPath,
        original,
        newOrder
      );
      await refreshAll();
      onClose();
      // A conflict is a pause, not a completion. No undo toast: there is no
      // finished rewrite to undo, and offering one would invite the user to
      // "undo" their way into a half-applied sequencer. The banner that
      // appears after the refresh is what carries on from here.
      if (outcome.conflicted) {
        rememberRewrite(prevTip, `Reordered ${original.length} commits`);
        showInfo(
          "Reorder paused on a conflict. Resolve the files in the Changes tab, " +
            "then use Continue in the banner — or Abort to undo the whole reorder."
        );
        return;
      }
      if (outcome.head) onSuccess?.({ prevTip, resultSha: outcome.head });
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  };

  const dirty = status && !status.working_tree_clean;

  return (
    <div
      className={styles.backdrop}
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        className={`${styles.modal} ${styles.modalWarn}`}
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={`${styles.header} ${styles.headerWarn}`}>
          <h2 className={`${styles.title} ${styles.titleWarn}`}>
            Reorder {commits.length} commits ↯
          </h2>
          <div className={styles.subtitle}>
            Rewrites history. The selected commits stay at their original
            log positions but in the new order you set below. Non-selected
            commits don't move.
          </div>
        </header>

        <div className={styles.body}>
          <div className={styles.sectionLabel}>
            New order (top = oldest position, bottom = newest position)
          </div>
          <div className={styles.commitList}>
            {order.map((c, i) => (
              <div key={c.sha} className={styles.commitRow}>
                <span className={styles.commitOrder}>{i + 1}</span>
                <span className={styles.commitMsg} title={c.message}>
                  {c.message}
                </span>
                <span className={styles.moveButtons}>
                  <button
                    type="button"
                    className={styles.moveBtn}
                    title="Move up"
                    onClick={() => moveUp(i)}
                    disabled={busy || i === 0}
                    aria-label="Move up"
                  >
                    <ArrowUp size={12} strokeWidth={2} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className={styles.moveBtn}
                    title="Move down"
                    onClick={() => moveDown(i)}
                    disabled={busy || i === order.length - 1}
                    aria-label="Move down"
                  >
                    <ArrowDown size={12} strokeWidth={2} aria-hidden="true" />
                  </button>
                </span>
                <span className={styles.commitSha}>{c.short_sha}</span>
              </div>
            ))}
          </div>

          <div className={styles.warning}>
            The branch tip will move once the rebase replays the new order.
            If this branch is pushed, the next push will be a force-push.
          </div>

          {dirty && (
            <div className={styles.warning}>
              Working tree has uncommitted changes — the rebase will likely
              fail. Commit, stash, or discard them first.
            </div>
          )}

          {error && <div className={styles.error}>{error}</div>}
        </div>

        <footer className={styles.footer}>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnCancel}`}
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnWarn}`}
            onClick={handleConfirm}
            disabled={busy || unchanged}
          >
            {busy ? "Reordering…" : `Reorder ${commits.length} commits`}
          </button>
        </footer>
      </div>
    </div>
  );
}
