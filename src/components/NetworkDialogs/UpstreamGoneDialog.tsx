import { useEffect, useState } from "react";
import { api, appErrorMessage } from "../../api";
import type { DefaultBranch } from "../../types";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import styles from "../PullStrategyDialog/PullStrategyDialog.module.css";

interface Props {
  target: { path: string; branch: string } | null;
  onClose: () => void;
  /** Runs after a successful switch: the pull the user originally asked for. */
  onSwitched: () => void;
}

/** A pull found the branch it tracks has been deleted on the remote, usually
 *  because its pull request merged. Nothing is deleted locally. */
export function UpstreamGoneDialog({ target, onClose, onSwitched }: Props) {
  const [resolved, setResolved] = useState<DefaultBranch | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const path = target?.path ?? null;

  useEffect(() => {
    setResolved(null);
    setError(null);
    if (!path) return;
    let cancelled = false;
    api
      .resolveDefaultBranch(path)
      .then((r) => !cancelled && setResolved(r))
      .catch((e) => !cancelled && setError(appErrorMessage(e)));
    return () => {
      cancelled = true;
    };
  }, [path]);

  useEscapeKey(target !== null && !busy, onClose);

  if (!target) return null;
  const branch = resolved?.branch ?? null;
  const onDefault = branch === target.branch;

  const switchAndPull = async () => {
    if (!branch) return;
    setBusy(true);
    try {
      await api.switchBranch(target.path, branch);
      onClose();
      onSwitched();
    } catch (e) {
      // Local changes that would be overwritten, most often. git's words say which.
      setError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.backdrop}>
      <div className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="gone-title">
        <div className={styles.body}>
          <h2 id="gone-title" className={styles.title}>
            {target.branch} no longer exists on the remote
          </h2>
          <p className={styles.message}>
            There's nothing to pull for it. Your local branch and its commits stay as
            they are.
          </p>
          {resolved && !branch && <p className={styles.message}>{resolved.reason}</p>}
          {error && <p className={styles.message}>{error}</p>}
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={onClose} disabled={busy}>
            Stay here
          </button>
          {branch && !onDefault && (
            <button type="button" className={styles.btn} onClick={() => void switchAndPull()} disabled={busy}>
              Switch to {branch} and pull
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
