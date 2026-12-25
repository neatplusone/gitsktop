import { useEffect, useState } from "react";
import { api, appErrorMessage } from "../../api";
import type { ForkPreview } from "../../types";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import styles from "../PullStrategyDialog/PullStrategyDialog.module.css";

interface Props {
  path: string | null;
  onClose: () => void;
  /** After the fork and its retarget, so the caller can refresh. */
  onDone: () => void;
}

/** Everything the click will do, spelled out first. Origin is listed as unchanged
 *  because it is: only this branch's push destination moves. */
export function ForkDialog({ path, onClose, onDone }: Props) {
  const [preview, setPreview] = useState<ForkPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setPreview(null);
    setError(null);
    if (!path) return;
    let cancelled = false;
    api
      .forkPreview(path)
      .then((p) => !cancelled && setPreview(p))
      .catch((e) => !cancelled && setError(appErrorMessage(e)));
    return () => {
      cancelled = true;
    };
  }, [path]);

  useEscapeKey(path !== null && !busy, onClose);

  if (!path) return null;

  const run = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.forkAndRetarget(
        path,
        preview.owner,
        preview.name,
        preview.branch,
        preview.host,
        preview.origin_url,
        preview.account
      );
      // Publishing is what the user clicked for. The upstream stays origin's if
      // it has one; a branch with none gets the fork, which is the only place it is.
      const status = await api.getRepoStatus(path);
      await api.push(path, result.remote_name, result.branch, false, !status.upstream);
      onDone();
      onClose();
    } catch (e) {
      setError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.backdrop}>
      <div className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="fork-title">
        <div className={styles.body}>
          <h2 id="fork-title" className={styles.title}>
            Fork and push
          </h2>
          {!preview && !error && <p className={styles.message}>Checking…</p>}
          {preview && (
            <>
              <p className={styles.message}>
                Forks <strong>{preview.owner}/{preview.name}</strong> to{" "}
                <strong>{preview.account}</strong> on {preview.host}, then:
              </p>
              <p className={styles.message}>
                Adds remote <code>{preview.remote_name}</code> for the fork.
                <br />
                Pushes <code>{preview.branch}</code> there from now on.
                <br />
                Leaves <code>origin</code> as it is: <code>{preview.origin_url}</code>
              </p>
            </>
          )}
          {error && <p className={styles.message}>{error}</p>}
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className={styles.btn} onClick={() => void run()} disabled={busy || !preview}>
            {busy ? "Forking…" : "Fork and push"}
          </button>
        </div>
      </div>
    </div>
  );
}
