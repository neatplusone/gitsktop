import { useCallback, useEffect, useMemo, useState } from "react";
import { api, appErrorMessage } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useRepo } from "../../contexts/RepoContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useUI } from "../../contexts/UIContext";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import type { MovePlan } from "../../types";
import { basename } from "../../utils/path";
import {
  folderFromWorkspaceName,
  normalizeWorkspaceFolder,
  validateWorkspaceFolder,
  workspaceFolderPath,
} from "../../utils/workspaceFolder";
import { TextBox } from "../TextBox/TextBox";
import styles from "./dialogs.module.css";

type Outcome = { ok: true; to: string } | { ok: false; why: string };

/**
 * "Move into workspace folder" for one checkout or several. Every check runs
 * in the backend (`preflight_repo_move`) and runs again under the config lock
 * when the move happens; this dialog only shows the answer and refuses to
 * offer a move the backend has already said no to.
 *
 * Moves run one at a time. They are renames on one disk, so each is quick,
 * and sequential means a failure halfway leaves a clear list of which moved.
 */
export function RepoMoveDialog() {
  const { repoMove, closeRepoMove } = useUI();
  const { workspaces, activeRepoPath, setActiveRepoPath, refresh } = useWorkspaces();
  const { networkOp, refreshAll } = useRepo();
  const { prefs } = usePreferences();

  const workspace = useMemo(
    () => workspaces.find((w) => w.id === repoMove?.workspaceId) ?? null,
    [workspaces, repoMove]
  );
  const [baseDir, setBaseDir] = useState<string | null>(null);
  const [plans, setPlans] = useState<MovePlan[] | null>(null);
  const [folderDraft, setFolderDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcomes, setOutcomes] = useState<Map<string, Outcome> | null>(null);

  const open = repoMove !== null;
  useEscapeKey(open && !busy, closeRepoMove);

  const loadPlans = useCallback(async () => {
    if (!repoMove) return;
    setPlans(null);
    try {
      setPlans(
        await Promise.all(
          repoMove.paths.map((p) => api.preflightRepoMove(p, repoMove.workspaceId))
        )
      );
    } catch (e) {
      setError(appErrorMessage(e));
    }
  }, [repoMove]);

  useEffect(() => {
    if (!open) {
      setPlans(null);
      setOutcomes(null);
      setError(null);
      setBusy(false);
      return;
    }
    void api.resolveReposBaseDir(prefs.repos_base_dir).then(setBaseDir);
    void loadPlans();
  }, [open, loadPlans, prefs.repos_base_dir]);

  useEffect(() => {
    if (workspace && !workspace.folder) {
      setFolderDraft(folderFromWorkspaceName(workspace.name));
    }
  }, [workspace]);

  if (!open || !repoMove || !workspace) return null;

  // The backend refuses a checkout with an operation running, but the plans are
  // read once on opening. This catches one started in the active repository
  // since then, so the button doesn't offer a move that would be refused.
  const clientBlocker = (p: MovePlan) =>
    p.source === activeRepoPath && networkOp
      ? `A ${networkOp} is running in this repository. Wait for it to finish.`
      : null;
  const movable = (plans ?? []).filter((p) => p.blockers.length === 0 && !clientBlocker(p));

  const folderError = validateWorkspaceFolder(folderDraft);
  const target = workspaceFolderPath(baseDir, workspace.folder);

  const handleSetFolder = async () => {
    const next = normalizeWorkspaceFolder(folderDraft);
    if (!next || folderError) return;
    setBusy(true);
    setError(null);
    try {
      await api.setWorkspaceFolder(workspace.id, next);
      await refresh();
      await loadPlans();
    } catch (e) {
      setError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const handleMove = async () => {
    if (busy || movable.length === 0) return;
    setBusy(true);
    setError(null);
    const results = new Map<string, Outcome>();
    let activeMovedTo: string | null = null;
    for (const p of movable) {
      try {
        const to = await api.moveRepoToWorkspaceFolder(p.source, workspace.id);
        results.set(p.source, { ok: true, to });
        if (p.source === activeRepoPath) activeMovedTo = to;
      } catch (e) {
        results.set(p.source, { ok: false, why: appErrorMessage(e) });
      }
    }
    await refresh();
    if (activeMovedTo) setActiveRepoPath(activeMovedTo);
    await refreshAll();
    setOutcomes(results);
    setBusy(false);
  };

  const done = outcomes !== null;
  const movedCount = done ? [...outcomes.values()].filter((o) => o.ok).length : 0;

  return (
    <div className={styles.backdrop} onClick={() => !busy && closeRepoMove()}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label="Move into workspace folder"
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <h2 className={styles.title}>
            Move into “{workspace.name}” folder
          </h2>
          <p className={styles.subtitle}>
            {target ? (
              <>
                To <span className={styles.path}>{target}</span>
              </>
            ) : (
              "This workspace has no folder yet."
            )}
          </p>
        </header>

        <div className={styles.body}>
          {!workspace.folder && (
            <div className={styles.field}>
              <span>
                Folder for this workspace, inside{" "}
                <span className={styles.path}>{baseDir ?? "the repositories folder"}</span>
              </span>
              <div className={styles.fieldRow}>
                <TextBox
                  value={folderDraft}
                  onValueChange={setFolderDraft}
                  onEnter={() => void handleSetFolder()}
                  disabled={busy}
                  spellCheck={false}
                />
                <button
                  type="button"
                  className={styles.btn}
                  onClick={() => void handleSetFolder()}
                  disabled={busy || !folderDraft.trim() || !!folderError}
                >
                  Use this folder
                </button>
              </div>
              {folderError && <p className={styles.note}>{folderError}</p>}
            </div>
          )}

          {plans === null ? (
            <p className={styles.note}>Checking…</p>
          ) : (
            <div className={styles.list}>
              {plans.map((p) => {
                const extra = clientBlocker(p);
                const blockers = extra ? [...p.blockers, extra] : p.blockers;
                const outcome = outcomes?.get(p.source);
                return (
                  <div key={p.source} className={styles.row}>
                    <div className={styles.rowHead}>
                      <span className={styles.rowName}>{basename(p.source)}</span>
                      {outcome ? (
                        <span className={`${styles.badge} ${outcome.ok ? styles.badgeOk : styles.badgeBad}`}>
                          {outcome.ok ? "moved" : "failed"}
                        </span>
                      ) : blockers.length ? (
                        <span className={`${styles.badge} ${styles.badgeBad}`}>won't move</span>
                      ) : (
                        <span className={`${styles.badge} ${styles.badgeInfo}`}>ready</span>
                      )}
                    </div>
                    <span className={styles.path}>
                      {p.source}
                      {p.destination && !blockers.length && <> → {p.destination}</>}
                    </span>
                    {outcome && !outcome.ok && <div className={styles.blocker}>{outcome.why}</div>}
                    {!outcome &&
                      blockers.map((b) => (
                        <div key={b} className={styles.blocker}>{b}</div>
                      ))}
                    {!outcome &&
                      !blockers.length &&
                      p.warnings.map((w) => (
                        <div key={w} className={styles.warning}>{w}</div>
                      ))}
                  </div>
                );
              })}
            </div>
          )}

          {!done && (
            <p className={styles.note}>
              Each repository is renamed in place on the same disk, and every
              workspace that lists it follows. Nothing inside the repository
              changes. Close terminals and editors that have it open first.
            </p>
          )}
          {error && <div className={styles.error}>{error}</div>}
        </div>

        <footer className={styles.footer}>
          {done ? (
            <>
              <span className={styles.footerNote}>
                Moved {movedCount} of {outcomes.size}.
              </span>
              <button type="button" className={`${styles.btn} ${styles.btnPrimary}`} onClick={closeRepoMove}>
                Done
              </button>
            </>
          ) : (
            <>
              <button type="button" className={styles.btn} onClick={closeRepoMove} disabled={busy}>
                Cancel
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={() => void handleMove()}
                disabled={busy || movable.length === 0}
              >
                {busy
                  ? "Moving…"
                  : movable.length === 1
                    ? "Move repository"
                    : `Move ${movable.length} repositories`}
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}
