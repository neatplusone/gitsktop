import { useEffect, useMemo, useState } from "react";
import { api, appErrorMessage, isLocalOverwriteError } from "../../api";
import type { BranchInfo } from "../../types";
import styles from "./ConfirmDeleteBranchDialog.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  open: boolean;
  repoPath: string | null;
  /** The local branch the user asked to delete. */
  branch: BranchInfo | null;
  onClose: () => void;
  /** Called after a successful delete so the parent can refresh repo state. */
  onDone: () => void;
}

/** Split an upstream ref like `origin/feat/x` into remote + server-side
 *  branch name. Splits on the FIRST slash so branch names with slashes
 *  survive. Returns null if it doesn't look like `<remote>/<branch>`. */
function parseUpstream(
  upstream: string
): { remote: string; branch: string } | null {
  const i = upstream.indexOf("/");
  if (i <= 0 || i >= upstream.length - 1) return null;
  return { remote: upstream.slice(0, i), branch: upstream.slice(i + 1) };
}

/** Prefer a sensible long-lived branch to land on after deleting the one
 *  we're standing on; otherwise the first other local branch. */
function pickSwitchTarget(locals: string[], deleting: string): string | null {
  const others = locals.filter((n) => n !== deleting);
  const preferred = ["main", "master", "develop", "trunk"];
  for (const p of preferred) if (others.includes(p)) return p;
  return others[0] ?? null;
}

export function ConfirmDeleteBranchDialog({
  open,
  repoPath,
  branch,
  onClose,
  onDone,
}: Props) {
  const [alsoRemote, setAlsoRemote] = useState(false);
  const [busy, setBusy] = useState(false);
  // Set true after git refuses with "not fully merged" — flips the action
  // to a force delete and shows a stronger warning.
  const [forceNeeded, setForceNeeded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [switchTarget, setSwitchTarget] = useState<string | null>(null);
  const [targetsLoaded, setTargetsLoaded] = useState(false);

  const isCurrent = branch?.is_current ?? false;
  const upstream = useMemo(
    () => (branch?.upstream ? parseUpstream(branch.upstream) : null),
    [branch?.upstream]
  );

  // Reset transient state whenever the dialog opens/closes.
  useEffect(() => {
    if (!open) {
      setAlsoRemote(false);
      setBusy(false);
      setForceNeeded(false);
      setError(null);
      setSwitchTarget(null);
      setTargetsLoaded(false);
      return;
    }
    // Default the remote checkbox on when an upstream exists (mirrors the
    // "delete it there too" intent) — but NOT when git reports it `[gone]`.
    // A merged-and-deleted branch is the most common reason to be in this
    // dialog, and asking git to delete a ref that is already gone just fails
    // with "remote ref does not exist" after the local delete succeeded.
    setAlsoRemote(!!upstream && !branch?.upstream_gone);
    if (!isCurrent || !repoPath || !branch) {
      setTargetsLoaded(true);
      return;
    }
    let cancelled = false;
    api
      .listBranches(repoPath)
      .then((bs) => {
        if (cancelled) return;
        const locals = bs.filter((b) => !b.is_remote).map((b) => b.name);
        setSwitchTarget(pickSwitchTarget(locals, branch.name));
      })
      .catch(() => {
        if (!cancelled) setSwitchTarget(null);
      })
      .finally(() => {
        if (!cancelled) setTargetsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open, isCurrent, repoPath, branch, upstream]);

  // Escape closes when idle.
  useEscapeKey(open && !busy, onClose);

  if (!open || !branch || !repoPath) return null;

  // Can't delete the only branch: deleting the current one with nowhere to
  // land is impossible.
  const blockedNoTarget = isCurrent && targetsLoaded && !switchTarget;

  const handleConfirm = async () => {
    if (busy || blockedNoTarget) return;
    setBusy(true);
    setError(null);
    try {
      // 1. If we're on the branch, hop off it first (git won't delete HEAD).
      if (isCurrent && switchTarget) {
        try {
          await api.switchBranch(repoPath, switchTarget);
        } catch (e) {
          // A dirty tree refuses the switch. Carry the uncommitted work onto
          // the branch we're landing on (Bring), so deleting the current
          // branch doesn't strand the user's changes.
          if (isLocalOverwriteError(e)) {
            await api.switchBranchDirty(repoPath, switchTarget, "bring");
          } else {
            throw e;
          }
        }
      }
      // 2. Delete the local branch. Escalate to force on "not fully merged".
      try {
        await api.deleteBranch(repoPath, branch.name, forceNeeded);
      } catch (e) {
        const msg = appErrorMessage(e);
        if (!forceNeeded && msg.toLowerCase().includes("not fully merged")) {
          setForceNeeded(true);
          setBusy(false);
          return;
        }
        throw e;
      }
      // 3. Optionally delete the upstream branch on the remote.
      if (alsoRemote && upstream) {
        try {
          await api.deleteRemoteBranch(
            repoPath,
            upstream.remote,
            upstream.branch
          );
        } catch (e) {
          // Local delete already succeeded — surface the remote failure but
          // refresh so the now-gone local branch disappears from the UI.
          setError(
            `Local branch deleted, but deleting it on ${upstream.remote} failed:\n${appErrorMessage(e)}`
          );
          setBusy(false);
          onDone();
          return;
        }
      }
      onDone();
      onClose();
    } catch (e) {
      setError(appErrorMessage(e));
      setBusy(false);
    }
  };

  const confirmLabel = busy
    ? "Deleting…"
    : forceNeeded
    ? "Force delete"
    : "Delete";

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
          <h2 className={styles.title}>Delete branch</h2>
        </header>

        <div className={styles.body}>
          <p className={styles.prompt}>
            Delete branch <span className={styles.branchName}>"{branch.name}"</span>?
          </p>

          {isCurrent && switchTarget && (
            <div className={styles.note}>
              This is the branch you're on, so Gitsktop will switch to{" "}
              <strong>{switchTarget}</strong> first, then delete it.
            </div>
          )}

          {blockedNoTarget && (
            <div className={styles.warn}>
              This is the only branch and it's currently checked out — there's
              nowhere to switch to, so it can't be deleted.
            </div>
          )}

          {forceNeeded ? (
            <div className={styles.warn}>
              <strong>"{branch.name}"</strong> has commits that aren't merged
              anywhere. Force-deleting will discard them permanently.
            </div>
          ) : (
            <div className={styles.note}>This cannot be undone.</div>
          )}

          {upstream && branch?.upstream_gone && (
            <div className={styles.checkboxRow}>
              <span>
                <code>{upstream.branch}</code> is already gone from{" "}
                <strong>{upstream.remote}</strong> — deleting here only
                removes the local branch.
              </span>
            </div>
          )}

          {upstream && !branch?.upstream_gone && (
            <label
              className={`${styles.checkboxRow} ${busy ? styles.disabled : ""}`}
            >
              <input
                type="checkbox"
                checked={alsoRemote}
                disabled={busy}
                onChange={(e) => setAlsoRemote(e.target.checked)}
              />
              <span>
                Also delete <code>{upstream.branch}</code> on{" "}
                <strong>{upstream.remote}</strong>
              </span>
            </label>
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
            className={`${styles.btn} ${styles.btnConfirm}`}
            onClick={handleConfirm}
            disabled={busy || blockedNoTarget}
          >
            {confirmLabel}
          </button>
        </footer>
      </div>
    </div>
  );
}
