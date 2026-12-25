import { useEffect, useState } from "react";
import { api, appErrorMessage } from "../../api";
import { useGitHealth } from "../../contexts/GitHealthContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import type { LfsStatus } from "../../types";
import { lfsBannerMode, lfsInstallHint } from "../../utils/lfs";
import styles from "../GitMissingBanner/GitMissingBanner.module.css";

/** A repository using LFS on a machine or checkout that can't. Guidance only:
 *  installing git-lfs is left to the user, and setup takes a click and is
 *  `--local`. Re-reads when the health probe does, which is on window focus, so
 *  coming back from a terminal install clears it. */
export function LfsBanner() {
  const { activeRepoPath } = useWorkspaces();
  const { status, distro, featureBlockedReason, refresh } = useGitHealth();
  const [lfs, setLfs] = useState<{ path: string; value: LfsStatus } | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!activeRepoPath) {
      setLfs(null);
      return;
    }
    let cancelled = false;
    setError(null);
    api
      .lfsStatus(activeRepoPath)
      .then((value) => {
        if (!cancelled) setLfs({ path: activeRepoPath, value });
      })
      .catch(() => {
        if (!cancelled) setLfs(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeRepoPath, status]);

  const current = lfs && lfs.path === activeRepoPath ? lfs.value : null;
  const mode = lfsBannerMode(current, featureBlockedReason("lfs"));
  if (!mode || !activeRepoPath || dismissed === activeRepoPath) return null;

  const setUp = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.lfsInstallLocal(activeRepoPath);
      setLfs({ path: activeRepoPath, value: await api.lfsStatus(activeRepoPath) });
    } catch (e) {
      setError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.banner} role="status">
      <div className={styles.row}>
        <div className={styles.head}>
          <span className={styles.label}>
            {mode === "missing"
              ? "This repository uses Git LFS, which isn't installed"
              : "Git LFS isn't set up in this checkout"}
          </span>
          <span className={styles.detail}>
            {mode === "missing"
              ? `Tracked files stay as small pointer files, and large files can't upload. ${lfsInstallHint(distro?.family ?? "unknown")}`
              : "Files it tracks could be committed whole, or never uploaded when you push."}
          </span>
        </div>
        <div className={styles.actions}>
          {mode === "setup" ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={setUp}
              disabled={busy}
              title="Runs git lfs install --local, which only changes this repository"
            >
              {busy ? "Setting up…" : "Set up for this repository"}
            </button>
          ) : (
            <button type="button" className={styles.btn} onClick={() => void refresh()}>
              Re-check
            </button>
          )}
          <button
            type="button"
            className={styles.btn}
            onClick={() => setDismissed(activeRepoPath)}
          >
            Dismiss
          </button>
        </div>
      </div>
      {error && <div className={styles.detail}>{error}</div>}
    </div>
  );
}
