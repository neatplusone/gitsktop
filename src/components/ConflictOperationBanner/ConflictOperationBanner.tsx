import { useState } from "react";
import { appErrorMessage } from "../../api";
import { useRepo } from "../../contexts/RepoContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import type { OperationKind } from "../../types";
import styles from "./ConflictOperationBanner.module.css";

const OP_NOUN: Record<OperationKind, string> = {
  merge: "merge",
  cherry_pick: "cherry-pick",
  revert: "revert",
  rebase: "rebase",
};

// Maps the op kind to the value `continue_operation`/`abort_operation` expect
// in their `--continue`/`--abort` git invocations and the hint text.
const CONTINUE_HINT: Record<OperationKind, string> = {
  merge: "git commit --no-edit",
  cherry_pick: "git cherry-pick --continue",
  revert: "git revert --continue",
  rebase: "git rebase --continue",
};
const ABORT_HINT: Record<OperationKind, string> = {
  merge: "git merge --abort",
  cherry_pick: "git cherry-pick --abort",
  revert: "git revert --abort",
  rebase: "git rebase --abort",
};
/** `null` for merge: a merge is one commit, so skipping it *is* aborting it.
 *  Offering both would be a lie about what the button does. */
const SKIP_HINT: Record<OperationKind, string | null> = {
  merge: null,
  cherry_pick: "git cherry-pick --skip",
  revert: "git revert --skip",
  rebase: "git rebase --skip",
};

export function ConflictOperationBanner() {
  const { status, changes, continueOperation, skipOperation, abortOperation } =
    useRepo();
  const { prefs } = usePreferences();
  const [busy, setBusy] = useState(false);
  // One slot rather than a boolean each: the two confirmations are mutually
  // exclusive and a pair of booleans can represent a state that cannot happen.
  const [confirm, setConfirm] = useState<"abort" | "skip" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Lingering note after an abort that left an autostash (the op is gone by then,
  // so the banner shows a small info strip instead of unmounting silently).
  const [note, setNote] = useState<string | null>(null);

  const op = status?.operation;

  if (!op) {
    if (!note) return null;
    return (
      <div className={`${styles.banner} ${styles.info}`} role="status">
        <div className={styles.row}>
          <span className={styles.label}>{note}</span>
          <button
            type="button"
            className={styles.dismiss}
            onClick={() => setNote(null)}
            aria-label="Dismiss"
          >
            ✕
          </button>
        </div>
      </div>
    );
  }

  const unresolved = changes.filter((c) => c.kind === "conflicted").length;
  const hasConflicts = status?.has_conflicts ?? unresolved > 0;
  const noun = OP_NOUN[op.kind];

  const header =
    op.kind === "merge"
      ? `Merging ${op.theirs_label} into ${op.ours_label}`
      : op.kind === "cherry_pick"
        ? `Cherry-picking ${op.theirs_label}`
        : op.kind === "revert"
          ? `Revert in progress — ${op.theirs_label}`
          : `Rebasing ${op.theirs_label} onto ${op.ours_label}`;

  const step = op.step ? ` · commit ${op.step.current} of ${op.step.total}` : "";
  const canSkip = SKIP_HINT[op.kind] !== null;

  const body = hasConflicts
    ? `${unresolved} ${unresolved === 1 ? "file" : "files"} with conflicts — resolve them in the Changes list, then continue.`
    : `All conflicts resolved — continue to finish, or abort to undo everything.`;

  const runContinue = async () => {
    setBusy(true);
    setError(null);
    try {
      await continueOperation();
    } catch (e) {
      setError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const runSkip = async () => {
    setBusy(true);
    setError(null);
    try {
      await skipOperation();
    } catch (e) {
      setError(appErrorMessage(e));
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };

  const runAbort = async () => {
    setBusy(true);
    setError(null);
    try {
      const n = await abortOperation();
      setNote(n);
    } catch (e) {
      setError(appErrorMessage(e));
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };

  return (
    <div className={`${styles.banner} ${styles.conflict}`} role="alert">
      <div className={styles.row}>
        <span className={styles.label}>
          {header}
          {step}
        </span>
      </div>
      <div className={styles.body}>{body}</div>
      {error && <div className={styles.error}>{error}</div>}

      {confirm === "abort" ? (
        <div className={styles.actions}>
          <span className={styles.confirmText}>
            Abort this {noun}? Your conflict resolutions will be discarded and the
            working tree restored.
          </span>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnDanger}`}
            onClick={runAbort}
            disabled={busy}
          >
            Abort {noun}
          </button>
          <button
            type="button"
            className={styles.btn}
            onClick={() => setConfirm(null)}
            disabled={busy}
          >
            Keep going
          </button>
        </div>
      ) : confirm === "skip" ? (
        <div className={styles.actions}>
          {/* Named rather than generic: "skip this commit" is ambiguous about
              *which* one when a run is several commits deep, and the whole
              reason to skip is that you recognise the commit as already
              applied. The reassurance is real — abort still restores
              everything, which is what makes one click enough here. */}
          <span className={styles.confirmText}>
            Drop <strong>{op.theirs_label}</strong> from this {noun} and carry
            on with the rest? Its changes will not be applied. Aborting later
            still restores everything.
          </span>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={runSkip}
            disabled={busy}
          >
            {busy ? "Skipping…" : "Drop it"}
          </button>
          <button
            type="button"
            className={styles.btn}
            onClick={() => setConfirm(null)}
            disabled={busy}
          >
            Keep it
          </button>
        </div>
      ) : (
        <div className={styles.actions}>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={runContinue}
            disabled={busy || hasConflicts}
            title={
              hasConflicts ? "Resolve all conflicts to continue" : undefined
            }
          >
            {busy ? "Working…" : `Continue ${noun}`}
          </button>
          {/* Skip is for the commit that will not apply *because it is
              already applied* — every hunk conflicts against itself, so
              continue has nothing to resolve and abort throws away the
              commits that did land. Without it that situation needs a
              terminal. Placed after Continue and styled plainly: it drops a
              commit, which is not the first thing to reach for. */}
          {canSkip && (
            <button
              type="button"
              className={styles.btn}
              onClick={() => setConfirm("skip")}
              disabled={busy}
              title={`Drop this commit and carry on with the rest of the ${noun}`}
            >
              Skip this commit
            </button>
          )}
          <button
            type="button"
            className={styles.btn}
            onClick={() => setConfirm("abort")}
            disabled={busy}
          >
            Abort {noun}
          </button>
        </div>
      )}

      {prefs.hint_mode && (
        <div className={styles.hintCmds}>
          <code>{CONTINUE_HINT[op.kind]}</code>
          {canSkip && <code>{SKIP_HINT[op.kind]}</code>}
          <code>{ABORT_HINT[op.kind]}</code>
        </div>
      )}
    </div>
  );
}
