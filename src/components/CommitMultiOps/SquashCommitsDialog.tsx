import { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useRepo } from "../../contexts/RepoContext";
import type { CommitSummary } from "../../types";
import styles from "./CommitMultiOps.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import { useToast } from "../../contexts/ToastContext";

interface Props {
  open: boolean;
  /** Selected commits in log order (oldest first), or null when closed. */
  commits: CommitSummary[] | null;
  onClose: () => void;
  /** Fired after a successful squash with the pre-op tip (for undo) and the
   *  sha of the squashed commit. */
  onSuccess?: (r: { prevTip: string; resultSha: string }) => void;
}

/// Concatenate the selected commit messages into a pre-populated combined
/// message. Newest-first order so the most-recent context lands on top —
/// users can edit freely; this is just a default. Each commit's message
/// is separated by a blank line.
function defaultCombinedMessage(commits: CommitSummary[]): string {
  return commits.map((c) => c.message.trim()).filter(Boolean).join("\n\n");
}

export function SquashCommitsDialog({ open, commits, onClose, onSuccess }: Props) {
  const { activeRepoPath } = useWorkspaces();
  const { showInfo } = useToast();
  // A rewrite that paused on a conflict used to offer no undo at all: the
  // dialog closed and the pre-rewrite tip went with it, so the run that most
  // needed a way back was the one that had none.
  const rememberRewrite = (prevTip: string | null, label: string) => {
    if (prevTip) setPendingRewrite({ prevTip, label });
  };
  const { refreshAll, status, setPendingRewrite } = useRepo();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !commits) return;
    setMessage(defaultCombinedMessage(commits));
    setBusy(false);
    setError(null);
  }, [open, commits]);

  useEscapeKey(open && !busy, onClose);

  const target = useMemo(
    () => (commits && commits.length > 0 ? commits[0] : null),
    [commits]
  );

  if (!open || !commits || commits.length < 2) return null;

  const handleConfirm = async () => {
    if (!activeRepoPath || busy) return;
    const trimmed = message.trim();
    if (!trimmed) {
      setError("Combined commit message can't be empty.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const shas = commits.map((c) => c.sha);
      const prevTip = await api.currentHeadSha(activeRepoPath);
      const outcome = await api.squashCommits(activeRepoPath, shas, trimmed);
      await refreshAll();
      onClose();
      // A conflict is a pause, not a completion. No undo toast: there is no
      // finished rewrite to undo, and offering one would invite the user to
      // "undo" their way into a half-applied sequencer. The banner that
      // appears after the refresh is what carries on from here.
      if (outcome.conflicted) {
        rememberRewrite(prevTip, `Squashed ${shas.length} commits`);
        showInfo(
          "Squash paused on a conflict. Resolve the files in the Changes tab, " +
            "then use Continue in the banner — or Abort to undo the whole squash."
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
            Squash {commits.length} commits ↯
          </h2>
          <div className={styles.subtitle}>
            Rewrites history. The oldest selected commit absorbs the rest;
            a force push will be needed if these have already been pushed.
          </div>
        </header>

        <div className={styles.body}>
          <div className={styles.sectionLabel}>
            Commits to squash ({commits.length}, oldest first)
          </div>
          <div className={styles.commitList}>
            {commits.map((c, i) => (
              <div
                key={c.sha}
                className={`${styles.commitRow} ${
                  i === 0 ? styles.commitTarget : ""
                }`}
                title={i === 0 ? "Squash target — absorbs the others" : ""}
              >
                <span className={styles.commitOrder}>{i + 1}</span>
                <span className={styles.commitMsg} title={c.message}>
                  {c.message}
                </span>
                <span style={{ fontSize: 10, color: "var(--text-subtle)" }}>
                  {i === 0 ? "target" : "→ squashed in"}
                </span>
                <span className={styles.commitSha}>{c.short_sha}</span>
              </div>
            ))}
          </div>

          <div className={styles.sectionLabel}>Combined commit message</div>
          <textarea
            className={styles.msgInput}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Commit message for the squashed commit"
            spellCheck={true}
            disabled={busy}
          />

          {target && (
            <div className={styles.warning}>
              The squashed commit will keep <strong>{target.short_sha}</strong>'s
              author/date, and will land at its position. The branch tip
              will move; if this branch is pushed, the next push will be a
              force-push.
            </div>
          )}

          {dirty && (
            <div className={styles.warning}>
              Working tree has uncommitted changes — the rebase will
              likely fail. Commit, stash, or discard them first.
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
            disabled={busy || !message.trim()}
          >
            {busy ? "Squashing…" : `Squash ${commits.length} commits`}
          </button>
        </footer>
      </div>
    </div>
  );
}
