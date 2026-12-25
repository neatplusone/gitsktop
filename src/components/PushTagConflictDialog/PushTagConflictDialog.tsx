import { useEffect, useState } from "react";
import { api, appErrorMessage } from "../../api";
import type { TagExistsOnRemoteFailure } from "../../types";
import { classifyPushRejection } from "../../utils/pushRejection";
// Same visual language as the delete dialogs.
import base from "../ConfirmDeleteBranchDialog/ConfirmDeleteBranchDialog.module.css";
import styles from "./PushTagConflictDialog.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  repoPath: string | null;
  /** The refusal from `api.pushTag`; null keeps the dialog closed. */
  conflict: TagExistsOnRemoteFailure | null;
  hintMode: boolean;
  onClose: () => void;
  /** Called after the force push lands, with the remote it went to. */
  onDone: (remote: string, name: string) => void;
}

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "unknown");

/** The git command the force push runs, for hint mode. */
export function forcePushTagCommand(c: TagExistsOnRemoteFailure): string {
  const ref = `refs/tags/${c.name}`;
  const lease = c.remote_sha ? `--force-with-lease=${ref}:${c.remote_sha}` : "--force-with-lease";
  return `git push ${lease} ${c.remote} ${ref}:${ref}`;
}

/** Shown when a tag push is refused because the remote has the tag on another
 *  commit. Force pushing is a lease on the remote sha shown here, so if the
 *  remote tag moves again while this is open, nothing is overwritten. */
export function PushTagConflictDialog({ repoPath, conflict, hintMode, onClose, onDone }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setBusy(false);
    setError(null);
  }, [conflict]);

  const open = !!conflict && !!repoPath;
  useEscapeKey(open && !busy, onClose);

  if (!open) return null;

  const handleForce = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.pushTag(repoPath, conflict.remote, conflict.name, true, conflict.remote_sha);
      onDone(conflict.remote, conflict.name);
      onClose();
    } catch (e) {
      const msg = appErrorMessage(e);
      setError(
        classifyPushRejection(msg)?.kind === "stale_lease"
          ? `The tag on ${conflict.remote} changed after this dialog opened, so nothing was overwritten. Close this and push the tag again to see where it points now.`
          : msg
      );
      setBusy(false);
    }
  };

  const sameCommit =
    !!conflict.local_commit && conflict.local_commit === conflict.remote_commit;

  return (
    <div className={base.backdrop} onClick={() => !busy && onClose()}>
      <div
        className={base.modal}
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={base.header}>
          <h2 className={base.title}>Tag already on {conflict.remote}</h2>
        </header>

        <div className={base.body}>
          <p className={base.prompt}>
            <span className={base.branchName}>"{conflict.name}"</span> already
            exists on <strong>{conflict.remote}</strong>
            {sameCommit
              ? " on the same commit, as a different tag object."
              : " and points at a different commit."}
          </p>
          <dl className={styles.shas}>
            <dt>Local</dt>
            <dd>{short(conflict.local_commit)}</dd>
            <dt>{conflict.remote}</dt>
            <dd>{short(conflict.remote_commit)}</dd>
          </dl>
          <div className={base.note}>
            Force pushing replaces the tag on {conflict.remote}. Anyone who
            already fetched the old tag keeps it until they fetch with{" "}
            <code>--force</code>.
          </div>
          {hintMode && <div className={styles.hint}>{forcePushTagCommand(conflict)}</div>}
          {error && <div className={base.error}>{error}</div>}
        </div>

        <footer className={base.footer}>
          <button
            type="button"
            className={`${base.btn} ${base.btnCancel}`}
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </button>
          <button
            type="button"
            className={`${base.btn} ${base.btnConfirm}`}
            onClick={handleForce}
            disabled={busy}
          >
            {busy ? "Pushing…" : "Force push tag"}
          </button>
        </footer>
      </div>
    </div>
  );
}
