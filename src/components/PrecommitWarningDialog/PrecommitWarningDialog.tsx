import { useEffect, useState } from "react";
import { api, appErrorMessage } from "../../api";
import { useGitHealth } from "../../contexts/GitHealthContext";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import type { LfsTrackPreview, PrecommitWarnings } from "../../types";
import { lfsInstallHint, lfsTrackCommands, needsUnstagedConsent } from "../../utils/lfs";
import styles from "./PrecommitWarningDialog.module.css";

const SHOWN = 5;

function FileList({ lines }: { lines: string[] }) {
  return (
    <ul className={styles.files}>
      {lines.slice(0, SHOWN).map((l) => (
        <li key={l}>{l}</li>
      ))}
      {lines.length > SHOWN && <li>…and {lines.length - SHOWN} more</li>}
    </ul>
  );
}

interface Props {
  repoPath: string;
  warnings: PrecommitWarnings;
  onCancel: () => void;
  onCommitAnyway: () => void;
  /** The index changed, so the warnings need reading again. */
  onTracked: () => void;
}

/** The commit-time warning, with the way out of the size one. Tracking changes
 *  what's staged, so it has its own confirmation rather than happening on the
 *  button that offers it. */
export function PrecommitWarningDialog({
  repoPath,
  warnings,
  onCancel,
  onCommitAnyway,
  onTracked,
}: Props) {
  const { distro, featureBlockedReason } = useGitHealth();
  const [confirming, setConfirming] = useState(false);
  const [preview, setPreview] = useState<LfsTrackPreview | null>(null);
  const [consented, setConsented] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const oversized = warnings.oversized_files;
  const files = oversized.map((f) => f.path);
  const blocked = featureBlockedReason("lfs");

  useEscapeKey(!busy, onCancel);

  useEffect(() => {
    // A rerun with warnings left starts over rather than reusing the old answer.
    setConfirming(false);
    setPreview(null);
    setConsented(false);
    setError(null);
  }, [warnings]);

  const startTrack = async () => {
    setBusy(true);
    setError(null);
    try {
      setPreview(await api.lfsTrackPreview(repoPath, files));
      setConfirming(true);
    } catch (e) {
      setError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const track = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      await api.lfsTrackFiles(repoPath, files, needsUnstagedConsent(preview) && consented);
      onTracked();
    } catch (e) {
      setError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const needsConsent = preview ? needsUnstagedConsent(preview) : false;
  const unstagedFiles = preview?.files.filter((f) => f.unstaged).map((f) => f.path) ?? [];

  return (
    <div className={styles.backdrop} onClick={busy ? undefined : onCancel}>
      <div
        className={styles.modal}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="precommit-title"
        onClick={(e) => e.stopPropagation()}
      >
        {!confirming ? (
          <div className={styles.body}>
            <h2 id="precommit-title" className={styles.title}>
              Some staged files look problematic
            </h2>
            {warnings.conflict_marker_files.length > 0 && (
              <>
                <p className={styles.message}>Still contain conflict markers (&lt;&lt;&lt;&lt;&lt;&lt;&lt;):</p>
                <FileList lines={warnings.conflict_marker_files} />
              </>
            )}
            {oversized.length > 0 && (
              <>
                <p className={styles.message}>
                  Larger than 100 MB. GitHub rejects these at push:
                </p>
                <FileList
                  lines={oversized.map(
                    (f) => `${f.path} (${Math.round(f.bytes / 1024 / 1024)} MB)`
                  )}
                />
                {blocked && (
                  <p className={styles.warn}>
                    {blocked} {lfsInstallHint(distro?.family ?? "unknown")}
                  </p>
                )}
              </>
            )}
            {error && <p className={styles.error}>{error}</p>}
          </div>
        ) : (
          <div className={styles.body}>
            <h2 id="precommit-title" className={styles.title}>
              Track with Git LFS
            </h2>
            <p className={styles.message}>
              These files will be committed as small pointers, with their
              content uploaded to LFS storage when you push:
            </p>
            <FileList lines={files} />
            <pre className={styles.commands}>{lfsTrackCommands(files).join("\n")}</pre>
            <p className={styles.message}>
              Commits already made don't change. Pointers don't rewrite history,
              so a large file already in an earlier commit still counts against
              the server's limit.
            </p>
            {needsConsent && (
              <>
                {unstagedFiles.length > 0 && (
                  <>
                    <p className={styles.warn}>
                      These have unstaged changes, and re-adding them stages
                      those too:
                    </p>
                    <FileList lines={unstagedFiles} />
                  </>
                )}
                {preview?.attributes_unstaged && (
                  <p className={styles.warn}>
                    .gitattributes has edits that aren't staged, and they'll be
                    staged with the new rule.
                  </p>
                )}
                <label className={styles.checkRow}>
                  <input
                    type="checkbox"
                    checked={consented}
                    onChange={(e) => setConsented(e.target.checked)}
                    disabled={busy}
                  />
                  <span>Stage those changes as well</span>
                </label>
              </>
            )}
            {error && <p className={styles.error}>{error}</p>}
          </div>
        )}
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          {!confirming ? (
            <>
              <button type="button" className={styles.btn} onClick={onCommitAnyway} disabled={busy}>
                Commit anyway
              </button>
              {oversized.length > 0 && (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  onClick={startTrack}
                  disabled={busy || !!blocked}
                  title={blocked ?? undefined}
                >
                  Track with LFS…
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={track}
              disabled={busy || (needsConsent && !consented)}
            >
              {busy ? "Tracking…" : "Track and continue"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
