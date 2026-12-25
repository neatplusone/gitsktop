import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { openPath } from "@tauri-apps/plugin-opener";
import { api, appErrorMessage } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useEffectiveEditor } from "../../hooks/useEffectiveEditor";
import { useRepo } from "../../contexts/RepoContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useToast } from "../../contexts/ToastContext";
import { useUI } from "../../contexts/UIContext";
import type { WorkingChange } from "../../types";
import { ContextMenu, type ContextMenuItem } from "../ContextMenu/ContextMenu";
import { ConfirmDiscardDialog } from "../ConfirmDiscardDialog/ConfirmDiscardDialog";
import { PromptModal } from "../PromptModal/PromptModal";
import { editorDisplayName } from "../../utils/editorLabels";
import styles from "./ChangesList.module.css";
import { joinRepoPath } from "../../utils/path";
import { matchesFileFilter } from "../../utils/fileFilter";
import { flattenRows, isNavKey, nextPath, pathAtIndex } from "../../utils/listNav";

function ancestorDirs(relPath: string): string[] {
  const parts = relPath.split("/").filter((p) => p.length > 0);
  parts.pop(); // drop filename
  const out: string[] = [];
  for (let i = parts.length; i > 0; i--) out.push(parts.slice(0, i).join("/"));
  return out; // deepest first
}

function extOf(relPath: string): string | null {
  const base = relPath.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  // Treat leading-dot dotfiles (e.g. .gitignore) as having no extension.
  if (dot <= 0) return null;
  const ext = base.slice(dot + 1);
  return ext.length > 0 ? ext : null;
}

function statusBadge(c: WorkingChange) {
  const ch =
    c.kind === "conflicted"
      ? c.index_status !== " "
        ? c.index_status
        : c.worktree_status
      : c.kind === "untracked"
      ? "?"
      : c.kind === "staged"
      ? c.index_status
      : c.kind === "staged_and_unstaged"
      ? c.index_status
      : c.worktree_status;
  const cls =
    {
      M: styles.statusM,
      A: styles.statusA,
      D: styles.statusD,
      R: styles.statusR,
      C: styles.statusC,
      U: styles.statusU,
      "?": styles.statusQ,
    }[ch] ?? styles.statusM;
  return { label: ch, cls };
}

function matches(c: WorkingChange, q: string) {
  return matchesFileFilter(c.path, c.old_path, q);
}

function isStaged(c: WorkingChange): boolean {
  return c.kind === "staged" || c.kind === "staged_and_unstaged";
}

function isDeleted(c: WorkingChange): boolean {
  return c.index_status === "D" || c.worktree_status === "D";
}

interface ConflictChoice {
  label: string;
  side: "ours" | "theirs";
}

/** Branch-labeled resolution choices for a conflicted file, with verbs that
 *  reflect the conflict subtype (delete/modify says Keep/Delete; the backend
 *  resolves correctly regardless via `git ls-files -u`). Labels are the
 *  backend-supplied branch/commit names — never raw "ours/theirs". */
function conflictChoices(
  c: WorkingChange,
  oursLabel: string,
  theirsLabel: string
): ConflictChoice[] {
  const code = c.index_status + c.worktree_status;
  switch (code) {
    case "DD": // both deleted — only resolution is to keep it deleted
      return [{ label: "Mark deleted", side: "ours" }];
    case "UD": // we modified, they deleted
      return [
        { label: `Keep the file (${oursLabel})`, side: "ours" },
        { label: `Delete the file (${theirsLabel} removed it)`, side: "theirs" },
      ];
    case "DU": // we deleted, they modified
      return [
        { label: `Delete the file (${oursLabel} removed it)`, side: "ours" },
        { label: `Keep the file (${theirsLabel})`, side: "theirs" },
      ];
    default: // UU / AA / AU / UA — both sides have content
      return [
        { label: `Use ${oursLabel}`, side: "ours" },
        { label: `Use ${theirsLabel}`, side: "theirs" },
      ];
  }
}

interface RowMenuDeps {
  busy: boolean;
  excluded: boolean;
  isStaged: boolean;
  editorCommand: string | null;
  activeRepoPath: string | null;
  onToggleStage: () => void;
  onPreview: () => void;
  onToggleExclude: () => void;
  onStashFile: () => void;
  onDiscard: () => void;
  onIgnorePatterns: (patterns: string[]) => void;
  showError: (message: string) => void;
}

function buildRowMenuItems(c: WorkingChange, d: RowMenuDeps): ContextMenuItem[] {
  const editorLabel = editorDisplayName(d.editorCommand);
  const openInEditorLabel = editorLabel ? `Open in ${editorLabel}` : "Open in external editor";
  const deleted = isDeleted(c);
  const isGitignoreFile = c.path === ".gitignore" || c.path.endsWith("/.gitignore");
  const absolutePath = d.activeRepoPath ? joinRepoPath(d.activeRepoPath, c.path) : null;
  const ext = extOf(c.path);
  const ancestors = ancestorDirs(c.path);

  const items: ContextMenuItem[] = [
    {
      label: d.isStaged ? "Unstage" : "Stage",
      onClick: d.onToggleStage,
      disabled: d.busy || d.excluded,
    },
    {
      label: "Preview diff",
      onClick: d.onPreview,
      disabled: d.busy,
    },
    { separator: true },
    {
      label: "Stash this file…",
      onClick: d.onStashFile,
      // An excluded file is parked in the working tree on purpose; stashing
      // it would be the same disappearance the exclude list exists to avoid.
      disabled: d.busy || d.excluded,
    },
    {
      label: d.excluded ? "Include in commits" : "Exclude from commits…",
      onClick: d.onToggleExclude,
      disabled: d.busy,
    },
    { separator: true },
    {
      label: openInEditorLabel,
      onClick: () => {
        if (!d.editorCommand || !absolutePath) return;
        api
          .openInEditor(d.editorCommand, absolutePath)
          .catch((e) => d.showError(appErrorMessage(e)));
      },
      disabled: d.busy || deleted || !d.editorCommand || !absolutePath,
    },
    {
      label: "Show in your File Manager",
      onClick: () => {
        if (!absolutePath) return;
        openPath(absolutePath).catch((e) => d.showError(appErrorMessage(e)));
      },
      disabled: d.busy || deleted || !absolutePath,
    },
    { separator: true },
    {
      label: "Copy file path",
      onClick: () => {
        if (!absolutePath) return;
        navigator.clipboard.writeText(absolutePath).catch(() => {});
      },
      disabled: !absolutePath,
    },
    {
      label: "Copy relative file path",
      onClick: () => {
        navigator.clipboard.writeText(c.path).catch(() => {});
      },
    },
    { separator: true },
    {
      label: "Ignore file (add to .gitignore)",
      onClick: () => d.onIgnorePatterns([`/${c.path}`]),
      disabled: d.busy || isGitignoreFile,
    },
  ];

  if (ancestors.length > 0) {
    items.push({
      label: "Ignore folder",
      disabled: d.busy || isGitignoreFile,
      submenu: ancestors.map((dir) => ({
        label: dir,
        onClick: () => d.onIgnorePatterns([`/${dir}/`]),
        disabled: d.busy,
      })),
    });
  }

  if (ext) {
    items.push({
      label: `Ignore all *.${ext} files (add to .gitignore)`,
      onClick: () => d.onIgnorePatterns([`*.${ext}`]),
      disabled: d.busy || isGitignoreFile,
    });
  }

  items.push(
    { separator: true },
    {
      label: c.kind === "untracked" ? "Delete from disk…" : "Discard changes…",
      danger: true,
      onClick: d.onDiscard,
      disabled: d.busy,
    }
  );

  return items;
}

interface RowProps {
  c: WorkingChange;
  active: boolean;
  /** The list's one tab stop. */
  tabbable: boolean;
  onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  onFocus: () => void;
  onSelect: () => void;
  onToggleStage: () => void;
  onContextMenu: (x: number, y: number) => void;
  busy: boolean;
  /** Conflict resolution affordances, present only for conflicted rows while an
   *  operation is in progress. */
  conflict?: {
    choices: ConflictChoice[];
    canOpenEditor: boolean;
    canMergeTool: boolean;
    onResolve: (side: "ours" | "theirs") => void;
    onOpenEditor: () => void;
    onMergeTool: () => void;
    onMarkResolved: () => void;
  } | null;
}

function Row({
  c,
  active,
  tabbable,
  onKeyDown,
  onFocus,
  onSelect,
  onToggleStage,
  onContextMenu,
  busy,
  conflict,
}: RowProps) {
  const b = statusBadge(c);
  const staged = isStaged(c);
  const indeterminate = c.kind === "staged_and_unstaged";
  const conflictTab = tabbable ? 0 : -1;
  return (
    <div
      className={`${styles.item} ${active ? styles.itemActive : ""}`}
      title={c.path}
      role="row"
      aria-selected={active}
      tabIndex={tabbable ? 0 : -1}
      data-change-row={c.path}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onContextMenu={(e) => {
        e.preventDefault();
        // The keyboard's menu key can arrive here with no pointer position.
        if (e.clientX === 0 && e.clientY === 0) {
          const r = e.currentTarget.getBoundingClientRect();
          onContextMenu(r.left + 16, r.bottom);
        } else {
          onContextMenu(e.clientX, e.clientY);
        }
      }}
    >
      <input
        type="checkbox"
        tabIndex={-1}
        className={styles.checkbox}
        checked={staged}
        ref={(el) => {
          if (el) el.indeterminate = indeterminate;
        }}
        disabled={busy}
        onClick={(e) => e.stopPropagation()}
        onChange={onToggleStage}
        aria-label={staged ? "Unstage" : "Stage"}
        title={staged ? "Click to unstage" : "Click to stage"}
      />
      <span className={`${styles.statusBadge} ${b.cls}`}>{b.label}</span>
      <button
        type="button"
        tabIndex={-1}
        className={styles.pathBtn}
        onClick={(e) => {
          onSelect();
          // So the arrow keys carry on from the row just clicked.
          e.currentTarget
            .closest<HTMLElement>("[data-change-row]")
            ?.focus();
        }}
        title="Click to preview the diff for this file"
      >
        {c.old_path ? `${c.old_path} → ` : ""}
        {c.path}
      </button>
      {conflict && (
        <div className={styles.conflictActions}>
          {conflict.choices.map((ch) => (
            <button
              key={ch.side + ch.label}
              type="button"
              tabIndex={conflictTab}
              className={styles.conflictBtn}
              disabled={busy}
              onClick={() => conflict.onResolve(ch.side)}
            >
              {ch.label}
            </button>
          ))}
          {conflict.canOpenEditor && (
            <button
              type="button"
              tabIndex={conflictTab}
              className={styles.conflictBtn}
              disabled={busy}
              onClick={conflict.onOpenEditor}
            >
              Open in editor
            </button>
          )}
          {conflict.canMergeTool && (
            <button
              type="button"
              tabIndex={conflictTab}
              className={styles.conflictBtn}
              disabled={busy}
              onClick={conflict.onMergeTool}
            >
              Resolve in merge tool
            </button>
          )}
          <button
            type="button"
            tabIndex={conflictTab}
            className={styles.conflictBtn}
            disabled={busy}
            onClick={conflict.onMarkResolved}
          >
            Mark resolved
          </button>
        </div>
      )}
    </div>
  );
}

export function ChangesList() {
  const {
    activeRepoPath,
    activeWorkspace,
    activeWorkspaceId,
    setRepoExcludedPaths,
  } = useWorkspaces();
  const {
    changes,
    changesFilter,
    setChangesFilter,
    loadingChanges,
    error,
    status,
    refreshChanges,
    refreshStatus,
    refreshStashes,
    selectedChange,
    selectChange,
  } = useRepo();
  const { prefs, updatePrefs } = usePreferences();
  const editor = useEffectiveEditor(activeRepoPath);
  const { showError, showGitError } = useToast();
  const { findRequest, discardAllRequest, clearDiscardAllRequest } = useUI();
  const filterRef = useRef<HTMLInputElement | null>(null);

  // Edit → Find… / Ctrl+F focuses the filter of whichever tab is mounted
  // (this one or CommitList's — never both, the sidebar renders one tab).
  useEffect(() => {
    if (findRequest > 0) {
      filterRef.current?.focus();
      filterRef.current?.select();
    }
  }, [findRequest]);
  const [busy, setBusy] = useState(false);
  const [ctx, setCtx] = useState<{ c: WorkingChange; x: number; y: number } | null>(
    null
  );
  const [discardTarget, setDiscardTarget] = useState<WorkingChange | null>(null);
  // Bulk discard (section-header context menu). Split by mechanism up front:
  // tracked → git restore (permanent), untracked → Trash (recoverable).
  const [bulkDiscardTarget, setBulkDiscardTarget] = useState<{
    tracked: string[];
    untracked: string[];
  } | null>(null);
  const [sectionCtx, setSectionCtx] = useState<{
    items: WorkingChange[];
    title: string;
    x: number;
    y: number;
  } | null>(null);
  const [showExcluded, setShowExcluded] = useState(false);

  // Single-file stash target. Lifted out of the context menu so the menu
  // closes before the prompt opens (the modal-overlap rule).
  const [stashFile, setStashFile] = useState<WorkingChange | null>(null);

  const activeRepo = useMemo(
    () =>
      activeWorkspace?.repositories.find((r) => r.path === activeRepoPath) ?? null,
    [activeWorkspace, activeRepoPath]
  );
  const excludedSet = useMemo(
    () => new Set(activeRepo?.excluded_paths ?? []),
    [activeRepo]
  );

  // Partition: visible vs excluded.
  const { visible, excludedChanges } = useMemo(() => {
    const ok: WorkingChange[] = [];
    const ex: WorkingChange[] = [];
    for (const c of changes) {
      if (excludedSet.has(c.path)) ex.push(c);
      else if (matches(c, changesFilter)) ok.push(c);
    }
    return { visible: ok, excludedChanges: ex };
  }, [changes, changesFilter, excludedSet]);

  const filtered = visible;

  const handleToggleStage = async (c: WorkingChange) => {
    if (!activeRepoPath) return;
    setBusy(true);
    try {
      if (isStaged(c)) {
        // For staged_and_unstaged, unstaging removes the staged portion;
        // the unstaged changes remain in the working tree (matches git's behaviour).
        await api.unstageFile(activeRepoPath, c.path);
      } else {
        await api.stageFile(activeRepoPath, c.path);
      }
      await refreshChanges();
    } catch (e) {
      showGitError(e);
    } finally {
      setBusy(false);
    }
  };

  // Conflict resolution. Labels come from the backend-derived operation state
  // (branch/commit names, inversion-corrected) — never raw ours/theirs.
  const oursLabel = status?.operation?.ours_label ?? "current";
  const theirsLabel = status?.operation?.theirs_label ?? "incoming";

  const handleResolveConflict = async (
    c: WorkingChange,
    side: "ours" | "theirs"
  ) => {
    if (!activeRepoPath) return;
    setBusy(true);
    try {
      await api.resolveConflictSide(activeRepoPath, c.path, side);
      await refreshChanges();
      await refreshStatus();
    } catch (e) {
      showGitError(e);
    } finally {
      setBusy(false);
    }
  };

  const handleMarkResolved = async (c: WorkingChange) => {
    if (!activeRepoPath) return;
    setBusy(true);
    try {
      if (await api.hasConflictMarkers(activeRepoPath, c.path)) {
        showError(
          `"${c.path}" still contains conflict markers (<<<<<<<). Edit it in your editor and remove them before marking it resolved.`
        );
        return;
      }
      await api.stageFile(activeRepoPath, c.path);
      await refreshChanges();
      await refreshStatus();
    } catch (e) {
      showGitError(e);
    } finally {
      setBusy(false);
    }
  };

  const handleOpenConflictInEditor = (c: WorkingChange) => {
    if (!editor || !activeRepoPath) return;
    api
      .openInEditor(editor, joinRepoPath(activeRepoPath, c.path))
      .catch((e) => showError(appErrorMessage(e)));
  };

  const handleResolveInMergeTool = (c: WorkingChange) => {
    if (!prefs.diff_tool || !activeRepoPath) return;
    // Fire-and-forget: git mergetool runs the GUI + stages on save; the
    // window-focus refresh picks up the resolution when the user returns.
    api
      .mergeWithTool(activeRepoPath, c.path, prefs.diff_tool)
      .catch((e) => showGitError(e));
  };

  // Performs the actual discard. Gated by `handleDiscard` either directly
  // (when the confirmation pref is off) or via the ConfirmDiscardDialog.
  const runDiscard = async (c: WorkingChange) => {
    if (!activeRepoPath) return;
    setBusy(true);
    try {
      await api.discardFileChanges(
        activeRepoPath,
        c.path,
        c.kind === "untracked"
      );
      await refreshChanges();
      await refreshStatus();
      if (selectedChange?.path === c.path) selectChange(null);
    } catch (e) {
      const msg = appErrorMessage(e);
      // The Trash move can fail on locked files, permission walls, or
      // mounts with no Trash dir. Offer the explicit unrecoverable path
      // instead of dead-ending — but only for untracked files, and only
      // behind its own warning.
      if (c.kind === "untracked" && msg.includes("to trash")) {
        const ok = window.confirm(
          `Couldn't move "${c.path}" to the Trash:\n${msg}\n\nPermanently delete it instead? This cannot be undone.`
        );
        if (ok) {
          try {
            await api.discardUntrackedPermanently(activeRepoPath, c.path);
            await refreshChanges();
            await refreshStatus();
            if (selectedChange?.path === c.path) selectChange(null);
          } catch (e2) {
            showGitError(e2);
          }
        }
      } else {
        showGitError(e);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDiscard = (c: WorkingChange) => {
    if (!activeRepoPath) return;
    if (prefs.confirm_discard_changes) {
      setDiscardTarget(c);
      return;
    }
    void runDiscard(c);
  };

  const runBulkDiscard = async (tracked: string[], untracked: string[]) => {
    if (!activeRepoPath || tracked.length + untracked.length === 0) return;
    setBusy(true);
    try {
      await api.discardChangesBulk(activeRepoPath, tracked, untracked);
      await refreshChanges();
      await refreshStatus();
      if (
        selectedChange &&
        (tracked.includes(selectedChange.path) ||
          untracked.includes(selectedChange.path))
      ) {
        selectChange(null);
      }
    } catch (e) {
      showGitError(e);
    } finally {
      setBusy(false);
    }
  };

  const handleBulkDiscard = (items: WorkingChange[]) => {
    if (!activeRepoPath || items.length === 0) return;
    const tracked = items
      .filter((c) => c.kind !== "untracked")
      .map((c) => c.path);
    const untracked = items
      .filter((c) => c.kind === "untracked")
      .map((c) => c.path);
    if (prefs.confirm_discard_changes) {
      setBulkDiscardTarget({ tracked, untracked });
      return;
    }
    void runBulkDiscard(tracked, untracked);
  };

  // Repository → Discard all goes through the same confirm as the section menu.
  // Private excludes stay out because they're parked on purpose, and a conflicted
  // file is in the middle of an operation that has its own banner.
  useEffect(() => {
    if (!discardAllRequest) return;
    clearDiscardAllRequest();
    const items = changes.filter(
      (c) =>
        !excludedSet.has(c.path) && c.kind !== "conflicted" && c.kind !== "ignored"
    );
    if (items.length === 0) {
      showError("Nothing to discard.");
      return;
    }
    handleBulkDiscard(items);
    // Only the request itself should run this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [discardAllRequest]);

  const toggleExclude = async (c: WorkingChange) => {
    if (!activeWorkspaceId || !activeRepoPath) return;
    const current = activeRepo?.excluded_paths ?? [];
    const next = excludedSet.has(c.path)
      ? current.filter((p) => p !== c.path)
      : [...current, c.path];
    setBusy(true);
    try {
      await setRepoExcludedPaths(activeWorkspaceId, activeRepoPath, next);
    } catch (e) {
      showError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const handleIgnorePatterns = async (patterns: string[]) => {
    if (!activeRepoPath || patterns.length === 0) return;
    setBusy(true);
    try {
      await api.appendGitignorePatterns(activeRepoPath, patterns);
      await refreshChanges();
      await refreshStatus();
    } catch (e) {
      showError(appErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const handleSelectAll = async (stage: boolean) => {
    await applyStageToSet(filtered, stage);
  };

  const applyStageToSet = async (items: WorkingChange[], stage: boolean) => {
    if (!activeRepoPath || items.length === 0) return;
    setBusy(true);
    try {
      for (const c of items) {
        if (stage && !isStaged(c)) {
          await api.stageFile(activeRepoPath, c.path);
        } else if (!stage && isStaged(c)) {
          await api.unstageFile(activeRepoPath, c.path);
        }
      }
      await refreshChanges();
    } catch (e) {
      showGitError(e);
    } finally {
      setBusy(false);
    }
  };

  const grouped = useMemo(() => {
    const buckets = {
      conflicted: [] as WorkingChange[],
      staged: [] as WorkingChange[],
      stagedAndUnstaged: [] as WorkingChange[],
      unstaged: [] as WorkingChange[],
      untracked: [] as WorkingChange[],
    };
    for (const c of filtered) {
      switch (c.kind) {
        case "conflicted":
          buckets.conflicted.push(c);
          break;
        case "staged":
          buckets.staged.push(c);
          break;
        case "staged_and_unstaged":
          buckets.stagedAndUnstaged.push(c);
          break;
        case "unstaged":
          buckets.unstaged.push(c);
          break;
        case "untracked":
          buckets.untracked.push(c);
          break;
        default:
          break;
      }
    }
    return buckets;
  }, [filtered]);

  // Keyboard. The list is one tab stop: the selected row, else the row at the
  // index focus last had, which is the first row until something has been focused.
  const order = useMemo(() => flattenRows(grouped), [grouped]);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const focusedPathRef = useRef<string | null>(null);
  const lastIndexRef = useRef(0);
  const listHadFocusRef = useRef(false);
  const selectedPath = selectedChange?.path ?? null;
  const tabbablePath =
    selectedPath !== null && order.includes(selectedPath)
      ? selectedPath
      : pathAtIndex(order, lastIndexRef.current);

  const focusRow = (path: string) => {
    for (const el of gridRef.current?.querySelectorAll<HTMLElement>(
      "[data-change-row]"
    ) ?? []) {
      if (el.dataset.changeRow === path) {
        el.focus();
        return;
      }
    }
  };

  // A click anywhere else means focus has left for good. Blur alone can't say
  // so: a row removed from the DOM may or may not report one, depending on the
  // webview, and leaving for a non-focusable area has no relatedTarget either.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!gridRef.current?.contains(e.target as Node)) {
        listHadFocusRef.current = false;
      }
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, []);

  // Staging moves a row to another section, and the refresh unmounts the list
  // altogether, so the focused element is gone. Put focus back by path, or at the
  // same index if the row itself went. Only if it was in here to begin with.
  useLayoutEffect(() => {
    if (!listHadFocusRef.current || loadingChanges || order.length === 0) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const path = focusedPathRef.current;
    const target =
      path !== null && order.includes(path)
        ? path
        : pathAtIndex(order, lastIndexRef.current);
    if (target !== null) focusRow(target);
  }, [order, loadingChanges]);

  const handleRowKeyDown = (
    e: ReactKeyboardEvent<HTMLDivElement>,
    c: WorkingChange
  ) => {
    // A key pressed on a checkbox or a conflict button belongs to that control.
    if (e.target !== e.currentTarget) return;
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      setCtx({ c, x: r.left + 16, y: r.bottom });
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === " ") {
      e.preventDefault();
      // Staging a conflicted file marks it resolved and skips the marker check
      // that "Mark resolved" runs, so Space does nothing there.
      if (e.repeat || busy || c.kind === "conflicted") return;
      void handleToggleStage(c);
      return;
    }
    if (isNavKey(e.key)) {
      e.preventDefault();
      const next = nextPath(order, c.path, e.key);
      if (next === null || next === c.path) return;
      const row = filtered.find((x) => x.path === next);
      if (row) selectChange(row);
      focusRow(next);
    }
  };

  const stagedCount = filtered.filter(isStaged).length;
  const totalCount = filtered.length;
  const allStaged = totalCount > 0 && stagedCount === totalCount;
  const noneStaged = stagedCount === 0;

  return (
    <div className={styles.root}>
      <div className={styles.filterRow}>
        <input
          type="checkbox"
          className={styles.selectAll}
          checked={allStaged}
          ref={(el) => {
            if (el) el.indeterminate = !allStaged && !noneStaged;
          }}
          onChange={(e) => handleSelectAll(e.target.checked)}
          disabled={busy || totalCount === 0}
          title={allStaged ? "Unstage all" : "Stage all"}
          aria-label={allStaged ? "Unstage all" : "Stage all"}
        />
        <input
          ref={filterRef}
          className={styles.filterInput}
          placeholder="Filter files — path"
          value={changesFilter}
          onChange={(e) => setChangesFilter(e.target.value)}
          spellCheck={false}
        />
        <span className={styles.filterCount}>
          {changesFilter
            ? `${filtered.length}/${changes.length}`
            : totalCount > 0
            ? `${stagedCount}/${totalCount}`
            : "0"}
        </span>
        <button
          type="button"
          className={styles.refreshBtn}
          onClick={() => {
            refreshChanges();
            refreshStatus();
          }}
          disabled={loadingChanges}
          title="Refresh (re-read working tree)"
          aria-label="Refresh"
        >
          <RefreshCw size={12} strokeWidth={1.6} aria-hidden="true" />
        </button>
      </div>
      {loadingChanges && <div className={styles.loading}>Loading changes…</div>}
      {!loadingChanges && error && (
        <div className={styles.empty}>Error: {error}</div>
      )}
      {!loadingChanges && !error && changes.length === 0 && (
        <div className={styles.clean}>
          <div className={styles.cleanTitle}>
            {status?.working_tree_clean ? "Working tree is clean." : "No changes."}
          </div>
          {status?.current_branch && (
            <div>
              On <code>{status.current_branch}</code>
              {status.ahead > 0 ? ` · ${status.ahead} ahead` : ""}
              {status.behind > 0 ? ` · ${status.behind} behind` : ""}
            </div>
          )}
        </div>
      )}
      {!loadingChanges && !error && changes.length > 0 && filtered.length === 0 && (
        <div className={styles.empty}>No matches.</div>
      )}
      {!loadingChanges && !error && filtered.length > 0 && (
        <div
          ref={gridRef}
          role="grid"
          aria-label="Changed files"
          onFocus={() => {
            listHadFocusRef.current = true;
          }}
          onBlur={(e) => {
            const to = e.relatedTarget as Node | null;
            if (to && !e.currentTarget.contains(to)) {
              listHadFocusRef.current = false;
            }
          }}
        >
          {(["conflicted", "staged", "stagedAndUnstaged", "unstaged", "untracked"] as const).map(
            (key) => {
              const items = grouped[key];
              if (items.length === 0) return null;
              const title = {
                conflicted: "Conflicts",
                staged: "Staged",
                stagedAndUnstaged: "Staged + unstaged",
                unstaged: "Unstaged",
                untracked: "Untracked",
              }[key];
              const sectionStaged = items.filter(isStaged).length;
              const sectionAllStaged = sectionStaged === items.length;
              const sectionNoneStaged = sectionStaged === 0;
              const sectionIndeterminate =
                !sectionAllStaged && !sectionNoneStaged;
              return (
                <section key={key} className={styles.section} role="rowgroup">
                  <header
                    className={styles.sectionHeader}
                    role="row"
                    onContextMenu={(e) => {
                      // Staged-only: `git restore` restores worktree from the
                      // index, a no-op for fully staged files — offer nothing.
                      // Conflicts: bulk discard mid-merge is a footgun.
                      if (key === "staged" || key === "conflicted") return;
                      e.preventDefault();
                      setSectionCtx({
                        items,
                        title: title.toLowerCase(),
                        x: e.clientX,
                        y: e.clientY,
                      });
                    }}
                  >
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 8,
                      }}
                    >
                      <input
                        type="checkbox"
                        tabIndex={-1}
                        className={styles.checkbox}
                        checked={sectionAllStaged}
                        ref={(el) => {
                          if (el) el.indeterminate = sectionIndeterminate;
                        }}
                        disabled={busy}
                        onChange={(e) =>
                          applyStageToSet(items, e.target.checked)
                        }
                        onClick={(e) => e.stopPropagation()}
                        title={
                          sectionAllStaged
                            ? `Unstage all ${title.toLowerCase()}`
                            : `Stage all ${title.toLowerCase()}`
                        }
                        aria-label={
                          sectionAllStaged
                            ? `Unstage all ${title}`
                            : `Stage all ${title}`
                        }
                      />
                      {title}
                    </span>
                    <span className={styles.sectionCount}>{items.length}</span>
                  </header>
                  {items.map((c) => (
                    <Row
                      key={c.path}
                      c={c}
                      active={selectedChange?.path === c.path}
                      tabbable={tabbablePath === c.path}
                      onKeyDown={(e) => handleRowKeyDown(e, c)}
                      onFocus={() => {
                        focusedPathRef.current = c.path;
                        lastIndexRef.current = order.indexOf(c.path);
                      }}
                      onSelect={() => selectChange(c)}
                      onToggleStage={() => handleToggleStage(c)}
                      onContextMenu={(x, y) => setCtx({ c, x, y })}
                      busy={busy}
                      conflict={
                        c.kind === "conflicted"
                          ? {
                              choices: conflictChoices(c, oursLabel, theirsLabel),
                              canOpenEditor:
                                !!editor && !isDeleted(c),
                              canMergeTool:
                                !!prefs.diff_tool &&
                                c.index_status + c.worktree_status !== "DD",
                              onResolve: (side) =>
                                handleResolveConflict(c, side),
                              onOpenEditor: () => handleOpenConflictInEditor(c),
                              onMergeTool: () => handleResolveInMergeTool(c),
                              onMarkResolved: () => handleMarkResolved(c),
                            }
                          : null
                      }
                    />
                  ))}
                </section>
              );
            }
          )}
        </div>
      )}
      {excludedChanges.length > 0 && (
        <section className={styles.section}>
          <header
            className={styles.sectionHeader}
            style={{ cursor: "pointer" }}
            onClick={() => setShowExcluded((v) => !v)}
            title={showExcluded ? "Hide excluded list" : "Show excluded list"}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              {showExcluded ? (
                <ChevronDown size={10} strokeWidth={1.6} aria-hidden="true" />
              ) : (
                <ChevronRight size={10} strokeWidth={1.6} aria-hidden="true" />
              )}
              Excluded (private)
            </span>
            <span className={styles.sectionCount}>{excludedChanges.length}</span>
          </header>
          {showExcluded &&
            excludedChanges.map((c) => {
              const b = statusBadge(c);
              return (
                <div
                  key={c.path}
                  className={styles.item}
                  style={{ opacity: 0.65 }}
                  title={`${c.path} — excluded from commits (private to this Gitsktop install)`}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setCtx({ c, x: e.clientX, y: e.clientY });
                  }}
                >
                  <span style={{ width: 14 }} />
                  <span className={`${styles.statusBadge} ${b.cls}`}>{b.label}</span>
                  <span className={styles.pathBtn} style={{ cursor: "default" }}>
                    {c.path}
                  </span>
                </div>
              );
            })}
        </section>
      )}
      {ctx && (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          onClose={() => setCtx(null)}
          items={buildRowMenuItems(ctx.c, {
            busy,
            excluded: excludedSet.has(ctx.c.path),
            isStaged: isStaged(ctx.c),
            editorCommand: editor,
            activeRepoPath,
            onToggleStage: () => handleToggleStage(ctx.c),
            onPreview: () => selectChange(ctx.c),
            onToggleExclude: () => toggleExclude(ctx.c),
            onStashFile: () => setStashFile(ctx.c),
            onDiscard: () => handleDiscard(ctx.c),
            onIgnorePatterns: handleIgnorePatterns,
            showError,
          })}
        />
      )}
      {sectionCtx && (
        <ContextMenu
          x={sectionCtx.x}
          y={sectionCtx.y}
          onClose={() => setSectionCtx(null)}
          items={[
            {
              label:
                sectionCtx.items.every((c) => c.kind === "untracked")
                  ? `Move all ${sectionCtx.items.length} untracked files to Trash…`
                  : `Discard all ${sectionCtx.items.length} ${sectionCtx.title} changes…`,
              danger: true,
              disabled: busy,
              onClick: () => handleBulkDiscard(sectionCtx.items),
            },
          ]}
        />
      )}
      <PromptModal
        open={stashFile !== null}
        title="Stash this file"
        message={
          stashFile
            ? `Saves your changes to ${stashFile.path} and restores it from HEAD. Everything else in the working tree is left alone.`
            : ""
        }
        placeholder="Optional message — describes the stash"
        submitLabel="Stash file"
        validate={() => null}
        hint={
          prefs.hint_mode && stashFile
            ? (v) =>
                v.trim()
                  ? `git stash push -u -m "${v.trim()}" -- ${stashFile.path}`
                  : `git stash push -u -- ${stashFile.path}`
            : undefined
        }
        onSubmit={async (message) => {
          const target = stashFile;
          setStashFile(null);
          if (!activeRepoPath || !target) return;
          try {
            const created = await api.stashPush(
              activeRepoPath,
              message || null,
              true,
              [],
              // Both halves of a rename go in the same stash entry.
              // Sending only the new path stashes the rename but leaves the
              // old path staged-deleted in the tree — the opposite of what
              // the dialog promises.
              target.old_path
                ? [target.old_path, target.path]
                : [target.path]
            );
            await Promise.all([refreshChanges(), refreshStashes()]);
            if (!created) {
              showError(`Nothing to stash in ${target.path}.`);
            }
          } catch (e) {
            showGitError(e, { prefix: `Couldn't stash ${target.path}` });
          }
        }}
        onCancel={() => setStashFile(null)}
      />
      <ConfirmDiscardDialog
        open={discardTarget !== null || bulkDiscardTarget !== null}
        tracked={
          bulkDiscardTarget?.tracked ??
          (discardTarget && discardTarget.kind !== "untracked"
            ? [discardTarget.path]
            : [])
        }
        untracked={
          bulkDiscardTarget?.untracked ??
          (discardTarget?.kind === "untracked" ? [discardTarget.path] : [])
        }
        confirmEnabled={prefs.confirm_discard_changes}
        onConfirmEnabledChange={(next) => {
          updatePrefs({ confirm_discard_changes: next }).catch((e) =>
            console.error("[prefs] confirm_discard_changes save failed", e)
          );
        }}
        onCancel={() => {
          setDiscardTarget(null);
          setBulkDiscardTarget(null);
        }}
        onContinue={() => {
          const single = discardTarget;
          const bulk = bulkDiscardTarget;
          setDiscardTarget(null);
          setBulkDiscardTarget(null);
          if (bulk) void runBulkDiscard(bulk.tracked, bulk.untracked);
          else if (single) void runDiscard(single);
        }}
      />
    </div>
  );
}
