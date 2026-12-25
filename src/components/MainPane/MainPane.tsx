import { useEffect, useRef, useState, type RefObject } from "react";
import { api, appErrorMessage } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useRepo } from "../../contexts/RepoContext";
import { useUI } from "../../contexts/UIContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useToast } from "../../contexts/ToastContext";
import { CommitDetail } from "../CommitDetail/CommitDetail";
import { MissingRepoBanner } from "../MissingRepoBanner/MissingRepoBanner";
import { PromptModal } from "../PromptModal/PromptModal";
import { WorkspaceOverview } from "../WorkspaceOverview/WorkspaceOverview";
import { DiffView } from "../DiffView/DiffView";
import { CompareView } from "../CompareView/CompareView";
import { useEffectiveEditor } from "../../hooks/useEffectiveEditor";
import type { HunkAction, LineActionKind } from "../DiffView/DiffView";
import { ConfirmDiscardDialog } from "../ConfirmDiscardDialog/ConfirmDiscardDialog";
import { UndoToast } from "../UndoToast/UndoToast";
import type { DiscardBackup, HunkLineSelection } from "../../types";
import { editorDisplayName } from "../../utils/editorLabels";
import styles from "./MainPane.module.css";

/** A line discard the toast can still take back. */
interface DiscardUndo {
  repoPath: string;
  file: string;
  backup: DiscardBackup;
  message: string;
}

/** Holds the undo above the pane's early returns: discarding the last change
 * in a repository switches to the "No local changes" return, and the toast has
 * to outlive that, because that is the case most worth undoing. */
export function MainPane() {
  const { changes, refreshChanges, refreshStatus, selectedChange, selectChange } =
    useRepo();
  const { showGitError } = useToast();
  const [undo, setUndo] = useState<DiscardUndo | null>(null);

  // RepoContext reloads the diff when the selected change's identity changes,
  // and it only swaps that object when the kind changes. Acting on some lines
  // of a file usually leaves the kind alone, which would leave the old diff on
  // screen with indices that no longer match. So hand it the fresh entry once
  // the list has refreshed. A changed kind is RepoContext's own to handle.
  const reloadDiffOfRef = useRef<string | null>(null);
  useEffect(() => {
    const path = reloadDiffOfRef.current;
    if (!path) return;
    reloadDiffOfRef.current = null;
    const fresh = changes.find((c) => c.path === path);
    if (fresh && selectedChange?.path === path && fresh.kind === selectedChange.kind) {
      selectChange(fresh);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changes]);

  return (
    <>
      <MainPaneBody onLinesDiscarded={setUndo} reloadDiffOfRef={reloadDiffOfRef} />
      <UndoToast
        // A second discard is a new promise, with its own 30 seconds.
        key={undo ? JSON.stringify(undo.backup) : "none"}
        message={undo?.message ?? null}
        onDismiss={() => setUndo(null)}
        onUndo={
          undo
            ? async () => {
                try {
                  await api.restoreDiscard(undo.repoPath, undo.file, undo.backup);
                  reloadDiffOfRef.current = undo.file;
                  await refreshChanges();
                  await refreshStatus();
                } catch (e) {
                  showGitError(e, { prefix: "Couldn't undo the discard" });
                }
              }
            : undefined
        }
      />
    </>
  );
}

function MainPaneBody({
  onLinesDiscarded,
  reloadDiffOfRef,
}: {
  onLinesDiscarded: (undo: DiscardUndo) => void;
  reloadDiffOfRef: RefObject<string | null>;
}) {
  const {
    workspaces,
    activeWorkspace,
    activeRepoPath,
    createWorkspace,
  } = useWorkspaces();
  const {
    compare,
    selectedSha,
    tab,
    changes,
    status,
    loadingChanges,
    refreshChanges,
    refreshStatus,
    selectedChange,
    selectedChangeDiff,
    loadingChangeDiff,
    repoMissing,
    repoUntrusted,
    networkOp,
    hasRemote,
    requestPull,
    doPush,
  } = useRepo();
  const { openClone, openNewRepo, openAddLocal, openPublish } = useUI();
  const { prefs } = usePreferences();
  const editor = useEffectiveEditor(activeRepoPath);
  const { showError, showGitError } = useToast();
  const [namePromptOpen, setNamePromptOpen] = useState(false);
  const [busyHunk, setBusyHunk] = useState<number | null>(null);
  const [busyLines, setBusyLines] = useState(false);
  const [pendingDiscard, setPendingDiscard] = useState<{
    repoPath: string;
    file: string;
    selection: HunkLineSelection[];
    counts: { added: number; removed: number };
  } | null>(null);

  const handleSubmitWorkspace = async (name: string) => {
    setNamePromptOpen(false);
    if (!name) return;
    try {
      await createWorkspace(name, "#1d9e75");
    } catch (e) {
      showError(appErrorMessage(e));
    }
  };

  function RepoSourceCards() {
    return (
      <div className={styles.actionsStack}>
        <button
          type="button"
          className={styles.actionCard}
          onClick={openClone}
        >
          <span className={styles.actionCardTitle}>Clone a repository</span>
          <span className={styles.actionCardSubtitle}>
            From GitHub, GitLab, Codeberg, Gitea, or any git URL.
          </span>
        </button>
        <button
          type="button"
          className={styles.actionCard}
          onClick={openAddLocal}
        >
          <span className={styles.actionCardTitle}>
            Add an existing local repository
          </span>
          <span className={styles.actionCardSubtitle}>
            Point Gitsktop at a folder that's already a git repo.
          </span>
        </button>
        <button
          type="button"
          className={styles.actionCard}
          onClick={openNewRepo}
        >
          <span className={styles.actionCardTitle}>
            Create a new repository
          </span>
          <span className={styles.actionCardSubtitle}>
            Name + README + <code>.gitignore</code> + license, all in one
            step.
          </span>
        </button>
      </div>
    );
  }

  if (workspaces.length === 0) {
    return (
      <main className={styles.pane}>
        <div className={styles.empty}>
          <h2>Welcome to Gitsktop</h2>
          <p>
            Add your first repository — clone it, point at a folder you
            already have, or initialize git in any folder. Gitsktop will
            start with an "Inbox" workspace; you can rename it or split your
            repos into more workspaces later.
          </p>
          <RepoSourceCards />
          <p className={styles.subtle}>
            Or{" "}
            <button
              type="button"
              className={styles.textLink}
              onClick={() => setNamePromptOpen(true)}
            >
              create an empty workspace first
            </button>
            .
          </p>
        </div>
        <PromptModal
          open={namePromptOpen}
          title="Name your first workspace"
          message="Pick something that describes a project context — Personal, Day job, Open source, Freelance."
          placeholder="e.g. Personal"
          submitLabel="Create"
          validate={(v) => (!v ? "Name is required" : null)}
          onSubmit={handleSubmitWorkspace}
          onCancel={() => setNamePromptOpen(false)}
        />
      </main>
    );
  }

  if (activeWorkspace && activeWorkspace.repositories.length === 0) {
    return (
      <main className={styles.pane}>
        <div className={styles.empty}>
          <h2>"{activeWorkspace.name}" is empty</h2>
          <p>Add a repository to this workspace.</p>
          <RepoSourceCards />
        </div>
      </main>
    );
  }

  if (!activeRepoPath) {
    return (
      <main className={styles.pane}>
        <WorkspaceOverview />
      </main>
    );
  }

  if (repoMissing && activeRepoPath) {
    // Take over the pane with the recovery card so the user's attention is
    // on fixing the missing repo. Once Check again / Locate / Clone again
    // resolves it (or Remove drops it), normal modes take over again.
    return (
      <main className={styles.pane}>
        <MissingRepoBanner />
      </main>
    );
  }

  if (compare && activeRepoPath && !repoUntrusted) {
    return (
      <main className={styles.pane}>
        <CompareView base={compare.base} head={compare.head} />
      </main>
    );
  }

  if (repoUntrusted && activeRepoPath) {
    // git refuses every operation on a repo owned by another uid until it's
    // on the global safe.directory list. One explicit click applies the fix
    // (audit-logged global-gitconfig write) and refreshes.
    return (
      <main className={styles.pane}>
        <div className={styles.empty}>
          <h2>Repository owned by another user</h2>
          <p>
            Git refuses to operate on{" "}
            <code>{activeRepoPath}</code> because the folder is owned by a
            different user account (common on external drives, shared
            folders, and sudo-created checkouts).
          </p>
          <p>
            If you trust this repository, add it to git's{" "}
            <code>safe.directory</code> list. This writes one entry to your
            global git config.
          </p>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={() => {
              api
                .trustRepoDirectory(activeRepoPath)
                .then(() => refreshStatus())
                .then(() => refreshChanges())
                .catch((e) => showGitError(e, { prefix: "Couldn't trust repository" }));
            }}
            title={
              prefs.hint_mode
                ? `git config --global --add safe.directory ${activeRepoPath}`
                : undefined
            }
          >
            Trust this repository
          </button>
        </div>
      </main>
    );
  }

  if (tab === "changes") {
    if (loadingChanges && changes.length === 0) {
      return (
        <main className={styles.pane}>
          <div className={styles.empty}>
            <p>Loading working tree…</p>
          </div>
        </main>
      );
    }
    if (changes.length === 0) {
      const branch = status?.current_branch;
      const busy = networkOp !== null;
      // Suggested next actions on a clean tree, mirroring the Toolbar's
      // push/pull/publish logic but surfaced as prominent cards (GHD's
      // clean-changes empty state). Only the unambiguous cases show a card —
      // a diverged branch (ahead AND behind) is left to the Toolbar's
      // reconcile chooser rather than guessing a strategy here.
      const editorLabel = editorDisplayName(editor);
      const cards: {
        key: string;
        title: string;
        detail: string;
        onClick: () => void;
      }[] = [];
      if (status && !status.detached_head && branch) {
        if (!status.upstream) {
          cards.push({
            key: "publish",
            title: hasRemote ? "Publish branch" : "Publish repository",
            detail: hasRemote
              ? `Push ${branch} to origin and set its upstream`
              : `Create a repository on a host and push ${branch} to it`,
            onClick: () =>
              hasRemote
                ? doPush()
                : activeRepoPath && openPublish(activeRepoPath),
          });
        } else {
          if (status.behind > 0 && status.ahead === 0) {
            cards.push({
              key: "pull",
              title: `Pull ${status.behind} ${status.behind === 1 ? "commit" : "commits"}`,
              detail: `Bring in changes from ${status.upstream}`,
              onClick: () => requestPull(),
            });
          }
          if (status.ahead > 0 && status.behind === 0) {
            cards.push({
              key: "push",
              title: `Push ${status.ahead} ${status.ahead === 1 ? "commit" : "commits"}`,
              detail: `Send your commits to ${status.upstream}`,
              onClick: () => doPush(),
            });
          }
        }
      }
      if (editorLabel && activeRepoPath) {
        cards.push({
          key: "editor",
          title: `Open in ${editorLabel}`,
          detail: "Open this repository in your external editor",
          onClick: () => {
            api
              .openInEditor(editor!, activeRepoPath)
              .catch((e) => showError(appErrorMessage(e)));
          },
        });
      }
      return (
        <main className={styles.pane}>
          <div className={styles.empty}>
            <h2>No local changes</h2>
            <p>
              The working tree is clean
              {branch ? <> on <code>{branch}</code></> : null}
              {status && status.ahead > 0 ? <> · {status.ahead} ahead</> : null}
              {status && status.behind > 0 ? <> · {status.behind} behind</> : null}
              . When you edit files in this repo, they'll show up here.
            </p>
            {cards.length > 0 && (
              <div className={styles.suggestCards}>
                {cards.map((c) => (
                  <button
                    key={c.key}
                    type="button"
                    className={styles.suggestCard}
                    disabled={busy}
                    onClick={c.onClick}
                  >
                    <span className={styles.suggestCardTitle}>{c.title}</span>
                    <span className={styles.suggestCardDetail}>{c.detail}</span>
                  </button>
                ))}
              </div>
            )}
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.btn}
                onClick={() => {
                  refreshChanges();
                  refreshStatus();
                }}
              >
                Refresh
              </button>
            </div>
          </div>
        </main>
      );
    }
    // Changes exist — show the selected file's diff if any is selected.
    if (!selectedChange) {
      return (
        <main className={styles.pane}>
          <div className={styles.empty}>
            <h2>{changes.length} {changes.length === 1 ? "change" : "changes"}</h2>
            <p>Click a file on the left to preview its diff.</p>
          </div>
        </main>
      );
    }
    if (loadingChangeDiff && !selectedChangeDiff) {
      return (
        <main className={styles.pane}>
          <div className={styles.empty}>Loading diff…</div>
        </main>
      );
    }
    if (!selectedChangeDiff) {
      return (
        <main className={styles.pane}>
          <div className={styles.empty}>
            <p>Couldn't load a diff for "{selectedChange.path}".</p>
          </div>
        </main>
      );
    }
    // Per-hunk staging — only for tracked text files. Untracked + conflicted
    // are whole-file only; binary files have no hunks. Note that for
    // "staged_and_unstaged" the RepoContext fetches the *unstaged* side
    // (see RepoContext.tsx — `staged = c.kind === "staged"`), so the action
    // is Stage hunk, not Unstage.
    // Hidden while hide-whitespace is on: the on-screen hunk indices come
    // from a `-w` diff and would not match the plain diff that
    // stage_hunks/unstage_hunks re-fetch — staging the wrong hunk.
    const hunkable =
      !selectedChangeDiff.is_binary &&
      selectedChange.kind !== "untracked" &&
      selectedChange.kind !== "conflicted" &&
      !prefs.hide_whitespace_in_diffs &&
      activeRepoPath !== null;
    const stageMode =
      selectedChange.kind === "staged" ? "unstage" : "stage";

    const runHunk = async (idx: number) => {
      if (!activeRepoPath) return;
      setBusyHunk(idx);
      try {
        if (stageMode === "stage") {
          await api.stageHunks(activeRepoPath, selectedChange.path, [idx]);
        } else {
          await api.unstageHunks(activeRepoPath, selectedChange.path, [idx]);
        }
        reloadDiffOfRef.current = selectedChange.path;
        await refreshChanges();
        await refreshStatus();
      } catch (e) {
        showGitError(e, { prefix: `${stageMode === "stage" ? "Stage" : "Unstage"} hunk failed` });
      } finally {
        setBusyHunk(null);
      }
    };

    // Lines also work on an untracked file, which has no hunk button. The
    // other gates are the same, for the same reasons. Discard is only ever on
    // the unstaged side: a staged line has nothing in the working tree to lose.
    const lineable =
      !selectedChangeDiff.is_binary &&
      selectedChange.kind !== "conflicted" &&
      !prefs.hide_whitespace_in_diffs;
    const lineActions: LineActionKind[] =
      stageMode === "stage" ? ["stage", "discard"] : ["unstage"];

    const refreshAfterLines = async (file: string) => {
      reloadDiffOfRef.current = file;
      await refreshChanges();
      await refreshStatus();
    };

    const runLines = async (
      kind: LineActionKind,
      selection: HunkLineSelection[],
      counts: { added: number; removed: number }
    ) => {
      if (!activeRepoPath) return;
      const file = selectedChange.path;
      if (kind === "discard") {
        setPendingDiscard({ repoPath: activeRepoPath, file, selection, counts });
        return;
      }
      setBusyLines(true);
      try {
        if (kind === "stage") {
          await api.stageLines(activeRepoPath, file, selection);
        } else {
          await api.unstageLines(activeRepoPath, file, selection);
        }
        await refreshAfterLines(file);
      } catch (e) {
        showGitError(e, {
          prefix: `${kind === "stage" ? "Stage" : "Unstage"} lines failed`,
        });
      } finally {
        setBusyLines(false);
      }
    };

    const confirmDiscard = async () => {
      const pending = pendingDiscard;
      if (!pending) return;
      setPendingDiscard(null);
      setBusyLines(true);
      try {
        const backup = await api.discardLines(
          pending.repoPath,
          pending.file,
          pending.selection
        );
        const total = pending.counts.added + pending.counts.removed;
        onLinesDiscarded({
          repoPath: pending.repoPath,
          file: pending.file,
          backup,
          message: `Discarded ${total} ${total === 1 ? "line" : "lines"} in ${pending.file}`,
        });
        if (backup.warning) showGitError(backup.warning);
        await refreshAfterLines(pending.file);
      } catch (e) {
        showGitError(e, { prefix: "Discard lines failed" });
      } finally {
        setBusyLines(false);
      }
    };

    const hunkAction: HunkAction | undefined = lineable
      ? {
          ...(hunkable
            ? {
                label: stageMode === "stage" ? "Stage hunk" : "Unstage hunk",
                onAct: runHunk,
                busy: busyHunk,
              }
            : {}),
          lineActions,
          onActLines: runLines,
          linesBusy: busyLines || pendingDiscard !== null,
        }
      : undefined;

    const subtitle =
      (selectedChange.kind === "staged"
        ? "staged"
        : selectedChange.kind === "staged_and_unstaged"
        ? "staged + unstaged · showing unstaged"
        : selectedChange.kind === "untracked"
        ? "untracked · new file"
        : "unstaged") +
      (prefs.hide_whitespace_in_diffs
        ? " · whitespace hidden — hunk and line staging off"
        : "");

    return (
      <main className={styles.pane}>
        <header className={styles.diffHeader}>
          <span className={styles.diffPath}>{selectedChange.path}</span>
          <span className={styles.diffSubtle}>{subtitle}</span>
        </header>
        <div style={{ flex: 1, overflow: "auto" }}>
          <DiffView
            file={selectedChangeDiff}
            hunkAction={hunkAction}
            imagePreview={{
              repoPath: activeRepoPath,
              // Staged-only previews show the staged blob; everything else
              // (unstaged, staged+unstaged showing the unstaged side,
              // untracked, conflicted) shows the working-tree file.
              spec: selectedChange.kind === "staged" ? "INDEX" : "WORK",
              // A conflicted path has no stage 0 to compare against.
              beforeSpec: selectedChange.kind === "conflicted" ? "HEAD" : undefined,
            }}
          />
        </div>
        <ConfirmDiscardDialog
          open={pendingDiscard !== null}
          tracked={pendingDiscard ? [pendingDiscard.file] : []}
          untracked={[]}
          confirmEnabled
          onConfirmEnabledChange={() => {}}
          lineCounts={pendingDiscard?.counts}
          onContinue={confirmDiscard}
          onCancel={() => setPendingDiscard(null)}
        />
      </main>
    );
  }

  // History tab.
  if (!selectedSha) {
    return (
      <main className={styles.pane}>
        <div className={styles.empty}>
          <h2>Select a commit</h2>
          <p>Pick one from the history list on the left.</p>
        </div>
      </main>
    );
  }

  return (
    <main className={styles.pane}>
      <CommitDetail />
    </main>
  );
}
