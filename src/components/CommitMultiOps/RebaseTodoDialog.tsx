import { useEffect, useState } from "react";
import { api } from "../../api";
import { useRepo } from "../../contexts/RepoContext";
import { useToast } from "../../contexts/ToastContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import type { CommitSummary, TodoAction, TodoEntry } from "../../types";
import {
  MELDS,
  NEEDS_MESSAGE,
  planProblem,
  planSummary,
  todoPreview,
} from "../../utils/rebasePlan";
import styles from "./CommitMultiOps.module.css";
import own from "./RebaseTodoDialog.module.css";

/**
 * The interactive-rebase todo editor: one action per commit, applied in a
 * single pass.
 *
 * `git rebase -i` in a terminal is a text file you edit and a series of
 * editor windows you then have to fill in. Here the whole plan — including
 * every new message — is stated up front and runs without an editor opening
 * at all. See `git_cli::rebase_todo` for how that is done; the short version
 * is that `reword` and `squash` become a `fixup` plus an amend, because git
 * gives an editor no way to know which of several commits it is being run
 * for.
 *
 * `edit` is the exception that cannot be pre-stated, and does not need to be:
 * it pauses the rebase, and a paused rebase is a state the conflict banner
 * already knows how to drive.
 */

const ACTIONS: { value: TodoAction; label: string; hint: string }[] = [
  { value: "pick", label: "Pick", hint: "Keep it as it is" },
  { value: "reword", label: "Reword", hint: "Keep it, change the message" },
  {
    value: "edit",
    label: "Edit",
    hint: "Stop here so you can change the files, then Continue in the banner",
  },
  {
    value: "squash",
    label: "Squash",
    hint: "Meld into the commit above, and set that commit's message",
  },
  {
    value: "fixup",
    label: "Fixup",
    hint: "Meld into the commit above, discarding this message",
  },
  { value: "drop", label: "Drop", hint: "Remove it from history" },
];

interface Row {
  commit: CommitSummary;
  action: TodoAction;
  message: string;
}

export function RebaseTodoDialog({
  open,
  commits,
  onClose,
  onSuccess,
}: {
  open: boolean;
  /** Apply order — oldest first, the same order the todo is written in. */
  commits: CommitSummary[];
  onClose: () => void;
  onSuccess?: (info: { prevTip: string | null }) => void;
}) {
  const { activeRepoPath } = useWorkspaces();
  const { status, refreshAll, setPendingRewrite } = useRepo();
  const { showInfo } = useToast();
  // A rewrite that paused on a conflict used to offer no undo at all: the
  // dialog closed and the pre-rewrite tip went with it, so the run that most
  // needed a way back was the one that had none.
  const rememberRewrite = (prevTip: string | null, label: string) => {
    if (prevTip) setPendingRewrite({ prevTip, label });
  };
  const { prefs } = usePreferences();
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEscapeKey(open && !busy, onClose);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setRows(
      commits.map((c) => ({
        commit: c,
        action: "pick" as TodoAction,
        // Seeded with the existing message so switching to Reword is an edit
        // rather than a retype, and so Squash starts from something real
        // rather than an empty box.
        message: c.body ? `${c.message}\n\n${c.body}`.trim() : c.message,
      }))
    );
  }, [open, commits]);

  const setRow = (i: number, patch: Partial<Row>) =>
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  // Plan arithmetic and the refusals live in `utils/rebasePlan` — they gate a
  // destructive button, so they are unit tested rather than reachable only
  // through four contexts and a rendered dialog.
  const plan = rows.map((r) => ({
    action: r.action,
    message: r.message,
    shortSha: r.commit.short_sha,
    subject: r.commit.message,
  }));
  const { melded, dropped, resulting, stops } = planSummary(plan);
  // A root commit has no parents, so nothing can meld into it.
  const oldestIsRoot = (commits[0]?.parents.length ?? 1) === 0;
  const problem = planProblem(plan, oldestIsRoot);
  const preview = todoPreview(plan);

  const dirty = status && !status.working_tree_clean;

  const handleConfirm = async () => {
    if (!activeRepoPath || problem || busy) return;
    setBusy(true);
    setError(null);
    try {
      const prevTip = await api.currentHeadSha(activeRepoPath);
      const entries: TodoEntry[] = rows.map((r) => ({
        sha: r.commit.sha,
        action: r.action,
        message: NEEDS_MESSAGE.includes(r.action) ? r.message.trim() : null,
      }));
      const outcome = await api.rebaseTodo(activeRepoPath, entries);
      await refreshAll();
      onClose();
      if (outcome.conflicted) {
        rememberRewrite(prevTip, `Rewrote ${rows.length} commits`);
        // Either an Edit entry doing its job or a genuine conflict. The two
        // are the same state and the banner drives both, so the wording has
        // to cover the case where the user asked for the stop.
        showInfo(
          rows.some((r) => r.action === "edit")
            ? "Rebase stopped so you can change the files. Commit or amend as you like, then Continue in the banner."
            : "Rebase paused on a conflict. Resolve the files in the Changes tab, then Continue in the banner."
        );
        return;
      }
      onSuccess?.({ prevTip });
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  };

  if (!open) return null;

  return (
    <div
      className={styles.backdrop}
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        className={`${styles.modal} ${styles.modalWarn} ${own.modal}`}
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={`${styles.header} ${styles.headerWarn}`}>
          <h2 className={`${styles.title} ${styles.titleWarn}`}>
            Rewrite {rows.length} commits ↯
          </h2>
          <div className={styles.subtitle}>
            One action each, applied in a single pass. Rewrites history, so a
            force push will be needed if these have already been pushed.
          </div>
        </header>

        <div className={styles.body}>
          <div className={styles.sectionLabel}>
            Oldest first, the order they will be applied
          </div>

          <div className={own.rows}>
            {rows.map((r, i) => {
              const meldsIntoNothing = i === 0 && MELDS.includes(r.action);
              return (
                <div
                  key={r.commit.sha}
                  className={`${own.row} ${
                    r.action === "drop" ? own.rowDropped : ""
                  }`}
                >
                  <div className={own.rowMain}>
                    <select
                      className={own.action}
                      value={r.action}
                      disabled={busy}
                      aria-label={`Action for ${r.commit.short_sha}`}
                      title={
                        ACTIONS.find((a) => a.value === r.action)?.hint ?? ""
                      }
                      onChange={(e) =>
                        setRow(i, { action: e.target.value as TodoAction })
                      }
                    >
                      {ACTIONS.map((a) => (
                        <option key={a.value} value={a.value}>
                          {a.label}
                        </option>
                      ))}
                    </select>
                    <code className={styles.commitSha}>
                      {r.commit.short_sha}
                    </code>
                    <span className={own.subject} title={r.commit.message}>
                      {r.commit.message}
                    </span>
                  </div>

                  {meldsIntoNothing && (
                    <div className={own.rowNote}>
                      Melds into the commit before this selection, which stays
                      as it is.
                    </div>
                  )}

                  {NEEDS_MESSAGE.includes(r.action) && (
                    <textarea
                      className={own.message}
                      value={r.message}
                      disabled={busy}
                      rows={3}
                      spellCheck
                      aria-label={
                        r.action === "reword"
                          ? `New message for ${r.commit.short_sha}`
                          : `Message for the commit ${r.commit.short_sha} melds into`
                      }
                      placeholder={
                        r.action === "reword"
                          ? "New message"
                          : "Message for the combined commit"
                      }
                      onChange={(e) => setRow(i, { message: e.target.value })}
                    />
                  )}
                </div>
              );
            })}
          </div>

          <div className={own.summary}>
            {resulting} {resulting === 1 ? "commit" : "commits"} after this
            {melded > 0 && `, ${melded} melded`}
            {dropped > 0 && `, ${dropped} dropped`}
            {stops && ", stopping to edit"}
          </div>

          {dirty && (
            <div className={styles.warning}>
              You have uncommitted changes. A rebase needs a clean working
              tree — commit or stash them first.
            </div>
          )}
          {problem && <div className={styles.warning}>{problem}</div>}
          {error && <div className={styles.error}>{error}</div>}

          {prefs.hint_mode && (
            <>
              <div className={styles.sectionLabel}>
                The equivalent <code>git rebase -i</code> todo
              </div>
              <pre className={own.hint}>{preview}</pre>
            </>
          )}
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
            className={`${styles.btn} ${styles.btnWarn}`}
            onClick={() => void handleConfirm()}
            disabled={busy || !!problem || !!dirty}
          >
            {busy ? "Rewriting…" : "Rewrite history ↯"}
          </button>
        </footer>
      </div>
    </div>
  );
}
