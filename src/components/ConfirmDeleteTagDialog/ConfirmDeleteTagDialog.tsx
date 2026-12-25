import { useEffect, useState } from "react";
import { api, appErrorMessage } from "../../api";
// Same visual language as deleting a branch — reuse its module styles.
import styles from "../ConfirmDeleteBranchDialog/ConfirmDeleteBranchDialog.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  open: boolean;
  repoPath: string | null;
  tagName: string | null;
  /** Short sha of the commit the tag points at (display only). */
  targetShortSha: string | null;
  onClose: () => void;
  /** Called after a successful delete so the parent can refresh. */
  onDone: () => void;
}

/** Delete a tag locally, optionally on the remote too. The remote option is
 *  load-bearing here (unlike GH Desktop, which only deletes unpushed tags):
 *  every Gitsktop fetch passes `--tags`, so a locally-deleted tag that still
 *  exists on the remote quietly comes back on the next fetch. */
export function ConfirmDeleteTagDialog({
  open,
  repoPath,
  tagName,
  targetShortSha,
  onClose,
  onDone,
}: Props) {
  const [alsoRemote, setAlsoRemote] = useState(false);
  const [remote, setRemote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setAlsoRemote(false);
      setRemote(null);
      setBusy(false);
      setError(null);
      return;
    }
    if (!repoPath) return;
    let cancelled = false;
    api
      .listRemotes(repoPath)
      .then((rs) => {
        if (cancelled) return;
        const name =
          rs.find((r) => r.name === "origin")?.name ?? rs[0]?.name ?? null;
        setRemote(name);
      })
      .catch(() => {
        if (!cancelled) setRemote(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open, repoPath]);

  useEscapeKey(open && !busy, onClose);

  if (!open || !repoPath || !tagName) return null;

  const handleConfirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteTag(repoPath, tagName);
      if (alsoRemote && remote) {
        try {
          await api.deleteRemoteTag(repoPath, remote, tagName);
        } catch (e) {
          // Local delete already happened — surface the remote failure but
          // refresh so the UI reflects the local state.
          setError(
            `Local tag deleted, but deleting it on ${remote} failed:\n${appErrorMessage(e)}`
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
          <h2 className={styles.title}>Delete tag</h2>
        </header>

        <div className={styles.body}>
          <p className={styles.prompt}>
            Delete tag <span className={styles.branchName}>"{tagName}"</span>
            {targetShortSha ? <> (points at {targetShortSha})</> : null}?
          </p>

          {remote && (
            <>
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
                  Also delete <code>{tagName}</code> on{" "}
                  <strong>{remote}</strong>
                </span>
              </label>
              {!alsoRemote && (
                <div className={styles.note}>
                  If this tag exists on {remote}, the next fetch will bring it
                  back unless you also delete it there.
                </div>
              )}
            </>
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
            disabled={busy}
          >
            {busy ? "Deleting…" : "Delete"}
          </button>
        </footer>
      </div>
    </div>
  );
}
