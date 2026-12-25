import { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useRepo } from "../../contexts/RepoContext";
import type { BranchInfo, CommitSummary } from "../../types";
import styles from "./CommitMultiOps.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import { useToast } from "../../contexts/ToastContext";

interface Props {
  open: boolean;
  /** Selected commits in log order (oldest first), or null when closed. */
  commits: CommitSummary[] | null;
  /** Preselected target, as a drop onto a branch gives. Defaults to the current. */
  initialBranch?: string | null;
  onClose: () => void;
  /** Fired after a successful pick. `undoable` is false when the picks
   *  landed on a *different* branch — resetting the current branch to
   *  prevTip wouldn't remove them. */
  onSuccess?: (r: {
    prevTip: string;
    resultSha: string;
    branch: string;
    undoable: boolean;
  }) => void;
}

export function CherryPickCommitsDialog({ open, commits, initialBranch, onClose, onSuccess }: Props) {
  const { activeRepoPath } = useWorkspaces();
  const { showInfo } = useToast();
  // A rewrite that paused on a conflict used to offer no undo at all: the
  // dialog closed and the pre-rewrite tip went with it, so the run that most
  // needed a way back was the one that had none.
  const rememberRewrite = (prevTip: string | null, label: string) => {
    if (prevTip) setPendingRewrite({ prevTip, label });
  };
  const { refreshAll, status, setPendingRewrite } = useRepo();
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [filter, setFilter] = useState("");
  const [selectedBranch, setSelectedBranch] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !activeRepoPath) return;
    setFilter("");
    setSelectedBranch(initialBranch ?? status?.current_branch ?? null);
    setBusy(false);
    setError(null);
    api
      .listBranches(activeRepoPath)
      .then((bs) => {
        // Local branches only — cherry-picking onto a remote ref isn't
        // meaningful (no working tree to switch onto). Match GitHub
        // Desktop's behaviour.
        setBranches(bs.filter((b) => !b.is_remote));
      })
      .catch((e) => setError(String(e)));
  }, [open, activeRepoPath, status?.current_branch, initialBranch]);

  useEscapeKey(open && !busy, onClose);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return branches;
    return branches.filter((b) => b.name.toLowerCase().includes(q));
  }, [branches, filter]);

  if (!open || !commits || commits.length === 0) return null;

  const currentBranch = status?.current_branch ?? null;
  const isCurrent = selectedBranch === currentBranch;

  const handleConfirm = async () => {
    if (!activeRepoPath || !selectedBranch || busy) return;
    setBusy(true);
    setError(null);
    try {
      const shas = commits.map((c) => c.sha);
      const prevTip = await api.currentHeadSha(activeRepoPath);
      const outcome = isCurrent
        ? await api.cherryPickCommits(activeRepoPath, shas)
        : await api.cherryPickCommitsToBranch(
            activeRepoPath,
            selectedBranch,
            shas
          );
      await refreshAll();
      onClose();
      // A conflict is a pause, not a completion. No undo toast: there is no
      // finished rewrite to undo, and offering one would invite the user to
      // "undo" their way into a half-applied sequencer. The banner that
      // appears after the refresh is what carries on from here.
      if (outcome.conflicted) {
        // Only when picking onto the branch we started on. A pick onto a
        // *different* branch leaves the user standing somewhere else, and
        // resetting a branch they are no longer on is not an undo.
        if (isCurrent) {
          rememberRewrite(prevTip, `Cherry-picked ${shas.length} commits`);
        }
        showInfo(
          `Cherry-pick paused on a conflict${
            isCurrent ? "" : ` — you are now on ${selectedBranch}`
          }. Resolve the files in the Changes tab, then Continue in the ` +
            "banner. Skip drops just the commit that will not apply; Abort " +
            "undoes the picks that already landed."
        );
        return;
      }
      if (outcome.head) {
        onSuccess?.({
          prevTip,
          resultSha: outcome.head,
          branch: selectedBranch,
          undoable: isCurrent,
        });
      }
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  };

  return (
    <div
      className={styles.backdrop}
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 className={styles.title}>
            Cherry-pick {commits.length}{" "}
            {commits.length === 1 ? "commit" : "commits"}
          </h2>
          <div className={styles.subtitle}>
            Applies each commit's changes onto the chosen branch in order.
          </div>
        </header>

        <div className={styles.body}>
          <div className={styles.sectionLabel}>
            Commits ({commits.length}, oldest first)
          </div>
          <div className={styles.commitList}>
            {commits.map((c, i) => (
              <div key={c.sha} className={styles.commitRow}>
                <span className={styles.commitOrder}>{i + 1}</span>
                <span className={styles.commitMsg} title={c.message}>
                  {c.message}
                </span>
                <span />
                <span className={styles.commitSha}>{c.short_sha}</span>
              </div>
            ))}
          </div>

          <div className={styles.sectionLabel}>Target branch</div>
          <input
            type="text"
            className={`${styles.input} ${styles.branchFilter}`}
            placeholder="Filter branches…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            spellCheck={false}
            disabled={busy}
          />
          <div className={styles.branchPicker}>
            {filtered.length === 0 && (
              <div style={{ padding: 12, fontSize: 12, color: "var(--text-muted)" }}>
                No matching branches.
              </div>
            )}
            {filtered.map((b) => {
              const isSelected = b.name === selectedBranch;
              return (
                <div
                  key={b.name}
                  className={`${styles.branchOption} ${
                    isSelected ? styles.branchOptionSelected : ""
                  }`}
                  onClick={() => setSelectedBranch(b.name)}
                >
                  <input
                    type="radio"
                    name="cherry-pick-branch"
                    checked={isSelected}
                    onChange={() => setSelectedBranch(b.name)}
                  />
                  <span className={styles.branchName} title={b.name}>
                    {b.name}
                  </span>
                  {b.is_current && (
                    <span className={styles.branchTag}>current</span>
                  )}
                </div>
              );
            })}
          </div>

          {!isCurrent && status && !status.working_tree_clean && (
            <div className={styles.warning}>
              Working tree has uncommitted changes. Commit, stash, or discard
              them before cherry-picking onto a different branch.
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
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={handleConfirm}
            disabled={
              busy ||
              !selectedBranch ||
              (!isCurrent && status?.working_tree_clean === false)
            }
          >
            {busy
              ? "Cherry-picking…"
              : `Cherry-pick to ${selectedBranch ?? "…"}`}
          </button>
        </footer>
      </div>
    </div>
  );
}
