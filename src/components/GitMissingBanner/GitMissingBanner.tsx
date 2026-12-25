import { useState } from "react";
import { api } from "../../api";
import { useGitHealth } from "../../contexts/GitHealthContext";
import type { DistroFamily, PkexecInstallResult } from "../../types";
import styles from "./GitMissingBanner.module.css";

const PACKAGE_LABEL: Record<DistroFamily, string> = {
  debian: "Install git (apt)",
  fedora: "Install git (dnf)",
  arch: "Install git (pacman)",
  suse: "Install git (zypper)",
  unknown: "",
};

export function GitMissingBanner() {
  const { status, distro, initialProbeDone, dismissed, dismiss, refresh } =
    useGitHealth();
  const [installing, setInstalling] = useState(false);
  const [installResult, setInstallResult] = useState<
    PkexecInstallResult | null
  >(null);
  const [installError, setInstallError] = useState<string | null>(null);

  // Hide until the first probe lands so the banner doesn't flash on
  // launch, and when the user dismissed it for this session.
  if (!initialProbeDone) return null;
  if (dismissed) return null;

  const missing = status?.ok === false;
  const tooOld = status?.too_old === true;
  const limited = (status?.unsupported.length ?? 0) > 0;
  if (!missing && !tooOld && !limited) return null;

  const family = distro?.family ?? "unknown";
  // Only for the missing case. On a too-old git the distro's own package is
  // usually the old version — that is how it got there — so the button would
  // ask for a password and change nothing.
  const canInstall = missing && family !== "unknown";

  const onInstall = async () => {
    if (!canInstall) return;
    setInstalling(true);
    setInstallError(null);
    setInstallResult(null);
    try {
      const result = await api.installGitPackages(family);
      setInstallResult(result);
      // Re-probe so the banner hides if the install succeeded. On
      // failure the result detail expands automatically.
      await refresh();
    } catch (e) {
      setInstallError(String(e));
    } finally {
      setInstalling(false);
    }
  };

  const installFailed =
    installResult !== null && installResult.exit_code !== 0;
  const detailToShow = installError
    ? installError
    : installFailed
    ? `${installResult?.command}\n\n${installResult?.stderr || installResult?.stdout || "(no output)"}`
    : status?.reason ?? null;

  return (
    <div className={styles.banner} role="alert">
      <div className={styles.row}>
        <div className={styles.head}>
          <span className={styles.label}>
            {missing
              ? "⚠ Git isn’t installed"
              : tooOld
                ? `⚠ Your git is older than ${status?.min_version}`
                : "Some features need a newer git"}
          </span>
          <span className={styles.detail}>
            {missing
              ? "clone, fetch, and push won’t work without it"
              : tooOld
                ? // Below the floor `git switch` does not exist, and it is used
                  // everywhere with no fallback, so this is not a partial
                  // degradation — most of the app cannot work.
                  `most operations will fail — ${status?.version ?? "this version"}`
                : `${status?.unsupported
                    .map((f) => f.label)
                    .join(", ")} need git ${status?.unsupported[0]?.needs} or newer — ${
                    status?.version ?? "yours is older"
                  }`}
            {distro?.pretty_name ? ` · ${distro.pretty_name}` : ""}
          </span>
        </div>
        <div className={styles.actions}>
          {canInstall && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={onInstall}
              disabled={installing}
              title="Runs pkexec — you’ll be asked for your password"
            >
              {installing ? "Installing…" : PACKAGE_LABEL[family]}
            </button>
          )}
          <button
            type="button"
            className={styles.btn}
            onClick={() => void refresh()}
          >
            Re-check
          </button>
          <button
            type="button"
            className={styles.dismiss}
            onClick={dismiss}
            aria-label="Dismiss for this session"
            title="Hide for this session — the banner returns on next launch if nothing changed"
          >
            ✕
          </button>
        </div>
      </div>
      {detailToShow && (
        <details className={styles.details} open={installFailed}>
          <summary className={styles.summary}>Details</summary>
          <pre className={styles.raw}>{detailToShow}</pre>
        </details>
      )}
    </div>
  );
}
