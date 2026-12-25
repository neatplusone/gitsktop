import { useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useRepo } from "../../contexts/RepoContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useAvatarUrlForEmail } from "../../contexts/IdentityAvatarsContext";
import type { CommitSummary } from "../../types";
import { Avatar } from "../Avatar/Avatar";
import styles from "./ForceRevertDialog.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  open: boolean;
  target: CommitSummary | null;
  onClose: () => void;
  /** Fires on a successful rewrite-history+push with the previous HEAD sha
   * so the caller can offer Undo. */
  onSuccess: (prevHeadSha: string, message: string) => void;
}

export function ForceRevertDialog({ open, target, onClose, onSuccess }: Props) {
  const { activeRepoPath } = useWorkspaces();
  const { status, commits, refreshAll } = useRepo();
  const { prefs } = usePreferences();
  const avatarFor = useAvatarUrlForEmail();
  const [typed, setTyped] = useState("");
  const [expectedRemoteSha, setExpectedRemoteSha] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<"confirm" | "executing">("confirm");

  useEffect(() => {
    if (!open) {
      setTyped("");
      setError(null);
      setPhase("confirm");
      setExpectedRemoteSha(null);
    }
  }, [open]);

  // Pre-flight: fetch + ls-remote so we know what we're about to overwrite.
  useEffect(() => {
    if (!open || !activeRepoPath || !target) return;
    if (!status?.upstream || !status.current_branch) return;
    const [remote] = status.upstream.split("/", 1);
    if (!remote) return;
    let cancelled = false;
    setBusy("Pre-flighting…");
    (async () => {
      try {
        await api.fetch(activeRepoPath, remote);
        const ref = `refs/heads/${status.current_branch}`;
        const sha = await api.lsRemoteSha(activeRepoPath, remote, ref);
        if (cancelled) return;
        setExpectedRemoteSha(sha);
      } catch (e) {
        if (cancelled) return;
        setError(`Pre-flight failed: ${e}`);
      } finally {
        if (!cancelled) setBusy(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, activeRepoPath, target, status?.upstream, status?.current_branch]);

  // Compute the commits that will disappear: target + everything between HEAD and target.
  const descendants = useMemo(() => {
    if (!target) return [];
    const idx = commits.findIndex((c) => c.sha === target.sha);
    if (idx < 0) return [];
    // commits is newest-first; everything from 0..=idx is in HEAD..target inclusive.
    return commits.slice(0, idx + 1);
  }, [commits, target]);

  useEscapeKey(open && !busy, onClose);

  if (!open || !target) return null;

  const remote = status?.upstream?.split("/", 1)[0] ?? "origin";
  const branch = status?.current_branch ?? "";
  const requiredShort = target.short_sha;
  const matches = typed.trim() === requiredShort;
  const canConfirm =
    matches &&
    !!status?.current_branch &&
    !!status?.upstream &&
    !!expectedRemoteSha &&
    busy === null;

  const handleConfirm = async () => {
    if (!canConfirm || !activeRepoPath || !branch || !expectedRemoteSha) return;
    setError(null);
    setPhase("executing");
    setBusy("Resetting + force-pushing…");
    try {
      // Capture HEAD before we destroy it so the caller can offer Undo.
      const prevHead = await api.currentHeadSha(activeRepoPath);
      await api.revertRewriteHistory(
        activeRepoPath,
        target.sha,
        remote,
        branch,
        expectedRemoteSha
      );
      await refreshAll();
      onSuccess(prevHead, `Removed ${descendants.length} commit${descendants.length === 1 ? "" : "s"} from ${branch}`);
      onClose();
    } catch (e) {
      setError(String(e));
      setPhase("confirm");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={styles.backdrop} onClick={() => !busy && onClose()}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 className={styles.title}>
            <span aria-hidden="true">↯</span>
            Revert (rewrite history)
          </h2>
        </header>
        <div className={styles.body}>
          <div className={styles.warn}>
            This <strong>permanently removes</strong> commits from history and
            force-pushes the result to the remote. Anyone with a clone of the
            old history will need to reset their copy. There's an Undo toast
            for ~30s after, but only for your local copy — the remote stays
            rewritten.
          </div>

          <div className={styles.commitBlock}>
            <Avatar
              name={target.author_name}
              email={target.author_email}
              url={avatarFor(target.author_email)}
              size={28}
            />
            <div>
              <div className={styles.commitMessage}>{target.message}</div>
              <div className={styles.commitMeta}>
                {target.author_name} · {target.short_sha}
              </div>
            </div>
          </div>

          {descendants.length > 1 && (
            <div className={styles.descendants}>
              <strong>
                {descendants.length} commits total will be dropped from{" "}
                <code>{branch}</code>:
              </strong>
              <ul className={styles.descendantsList}>
                {descendants.slice(0, 8).map((c) => (
                  <li key={c.sha}>
                    {c.short_sha} — {c.message}
                  </li>
                ))}
                {descendants.length > 8 && (
                  <li className={styles.descendantsMore}>
                    … and {descendants.length - 8} more
                  </li>
                )}
              </ul>
            </div>
          )}

          <div className={styles.targetRow}>
            <span className={styles.targetLabel}>Remote</span>
            <span className={styles.targetValue}>
              {status?.upstream ?? "(no upstream — can't force-push)"}
            </span>
          </div>
          <div className={styles.targetRow}>
            <span className={styles.targetLabel}>Lease</span>
            <span className={styles.targetValue}>
              {expectedRemoteSha
                ? `${expectedRemoteSha.slice(0, 7)} (will refuse if remote has moved)`
                : busy === "Pre-flighting…"
                ? "Fetching latest remote sha…"
                : "—"}
            </span>
          </div>

          <div className={styles.confirmRow}>
            <label className={styles.confirmLabel} htmlFor="force-revert-sha">
              Type the short SHA to confirm
            </label>
            <input
              id="force-revert-sha"
              className={styles.confirmInput}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={requiredShort}
              autoFocus
              spellCheck={false}
              disabled={busy !== null && phase === "executing"}
            />
            <span className={styles.confirmHint}>
              expected: <code>{requiredShort}</code>
            </span>
          </div>

          {prefs.hint_mode && status?.current_branch && expectedRemoteSha && (
            <div className={styles.hint}>
              git reset --hard {target.short_sha}^ &amp;&amp; git push
              --force-with-lease={branch}:{expectedRemoteSha.slice(0, 7)}{" "}
              {remote} {branch}
            </div>
          )}

          {error && <div className={styles.error}>{error}</div>}
        </div>
        <footer className={styles.footer}>
          <span className={styles.busy}>
            {busy ? busy : matches ? "Ready" : "Type the SHA to enable"}
          </span>
          <div>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnCancel}`}
              onClick={onClose}
              disabled={phase === "executing"}
            >
              Cancel
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnConfirm}`}
              onClick={handleConfirm}
              disabled={!canConfirm}
            >
              ↯ Rewrite history
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
