import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DragEvent } from "react";
import { ChevronDown, Pin, Plus, Search, Settings2, X } from "lucide-react";
import { openPath, openUrl } from "@tauri-apps/plugin-opener";
import { api, appErrorMessage } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useRepo } from "../../contexts/RepoContext";
import { useToast } from "../../contexts/ToastContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useUI } from "../../contexts/UIContext";
import { CommitList } from "../CommitList/CommitList";
import { TextBox } from "../TextBox/TextBox";
import { ChangesList } from "../ChangesList/ChangesList";
import { AddRepoMenu } from "./AddRepoMenu";
import { CommitArea } from "./CommitArea";
import { WorkspaceManagePopover } from "./WorkspaceManagePopover";
import { ContextMenu } from "../ContextMenu/ContextMenu";
import { PromptModal } from "../PromptModal/PromptModal";
import { PrivateEmail } from "../PrivateEmail/PrivateEmail";
import { RepoVisibilityBadges } from "../RepoVisibilityBadges/RepoVisibilityBadges";
import { findRepoEntry, resolveEditor } from "../../utils/effectiveEditor";
import { editorDisplayName } from "../../utils/editorLabels";
import { shellDisplayName } from "../../utils/shellLabels";
import type {
  CheckoutInfo,
  EffectiveIdentity,
  Identity,
  WorkspaceRepo,
} from "../../types";
import { nestCheckouts } from "../../utils/nestCheckouts";
import { setDragGhost } from "../../utils/dragGhost";
import { moveBefore, resolveRepoDrop } from "../../utils/repoReorder";
import type { DropPos } from "../../utils/repoReorder";
import styles from "./Sidebar.module.css";
import { isInWorkspaceFolder } from "../../utils/workspaceFolder";
import { basename } from "../../utils/path";
import { useRepoStatuses } from "../../contexts/RepoStatusesContext";
import { useMoveReposToWorkspace } from "../../hooks/useMoveReposToWorkspace";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import { clickSelect, NO_SELECTION } from "../../utils/repoSelection";
import { RepoStatusBadges } from "../RepoStatusBadges/RepoStatusBadges";

export const REPO_DRAG_MIME = "application/x-gitsktop-repo";

function initials(name: string) {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .map((p) => p[0]!.toUpperCase())
      .slice(0, 2)
      .join("") || "?"
  );
}

const REPO_SECTION_LS_KEY = "gitsktop.sidebar.repoSectionExpanded";
const REPO_SECTION_HEIGHT_LS_KEY = "gitsktop.sidebar.repoSectionHeight";
/** Minimum height for the repo list and for the region below it (tabs + list
 * + commit area) when resizing the divider between them. */
const REPO_SECTION_MIN = 80;
const REPO_SECTION_BOTTOM_MIN = 160;

export function Sidebar() {
  const {
    workspaces,
    activeWorkspace,
    activeWorkspaceId,
    activeRepoPath,
    setActiveRepoPath,
    reorderRepos,
    refresh,
  } = useWorkspaces();
  const moveReposToWorkspace = useMoveReposToWorkspace();
  const {
    status,
    refreshChanges,
    refreshCommits,
    changes,
    commits,
    loadingCommits,
    totalCommits,
    tab,
    setTab,
  } = useRepo();
  const { statuses: repoStatuses } = useRepoStatuses();
  const { showError } = useToast();
  const { prefs, openPreferences } = usePreferences();
  const { openIdentities, openRepositorySettings, openRemoveRepo, openRepoMove } = useUI();
  // For "already in the workspace folder" on the repo menu. The base, not the
  // home-folder fallback: workspace folders only ever hang off a real base.
  const [reposBaseDir, setReposBaseDir] = useState<string | null>(null);
  useEffect(() => {
    void api.resolveReposBaseDir(prefs.repos_base_dir).then(setReposBaseDir);
  }, [prefs.repos_base_dir]);
  const identityName = activeWorkspace?.name ?? "No workspace";
  const repos = activeWorkspace?.repositories ?? [];

  // Which repository each row is a checkout of, so worktrees can nest under
  // their parent. Fetched once per repo list rather than on focus: unlike
  // status, this answer does not change for a given path.
  const [checkoutInfos, setCheckoutInfos] = useState<
    Record<string, CheckoutInfo | null>
  >({});
  const repoPathsKey = repos.map((r) => r.path).join("\u0000");
  useEffect(() => {
    const paths = repos.map((r) => r.path);
    if (paths.length === 0) {
      setCheckoutInfos({});
      return;
    }
    let cancelled = false;
    api
      .getCheckoutInfos(paths)
      .then((list) => {
        if (cancelled) return;
        const next: Record<string, CheckoutInfo | null> = {};
        paths.forEach((p, i) => {
          next[p] = list[i] ?? null;
        });
        setCheckoutInfos(next);
      })
      // Nesting is a nicety. Failing to work out parentage means a flat list,
      // which is exactly what shipped before, so it is not worth a toast.
      .catch(() => setCheckoutInfos({}));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoPathsKey]);
  // The active repo's persistent override id — re-resolve the effective identity
  // whenever it changes (e.g. set from Repository Settings).
  const activeRepoOverrideId =
    (activeRepoPath ? repos.find((r) => r.path === activeRepoPath) : undefined)
      ?.identity_override_id ?? null;
  const [draggingPaths, setDraggingPaths] = useState<string[]>([]);
  const [selection, setSelection] = useState(NO_SELECTION);
  useEffect(() => setSelection(NO_SELECTION), [activeWorkspaceId]);
  // `over` is the row under the cursor, which is not always the row the line
  // is on: over a parent, the line can sit under its last worktree.
  const [dropLine, setDropLine] = useState<{
    path: string;
    pos: DropPos;
    over: string;
  } | null>(null);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  // Repo whose display alias is being edited (context menu → Change alias…).
  const [aliasEditRepo, setAliasEditRepo] = useState<WorkspaceRepo | null>(null);
  const [manageOpen, setManageOpen] = useState(false);
  const manageBtnRef = useRef<HTMLButtonElement | null>(null);
  const [defaultIdentity, setDefaultIdentity] = useState<Identity | null>(null);
  // The identity actually in effect for the active repo (override resolved).
  // Null while no repo is selected or while the resolve is in flight.
  const [effective, setEffective] = useState<EffectiveIdentity | null>(null);
  const [repoFilter, setRepoFilter] = useState("");
  const [repoFilterOpen, setRepoFilterOpen] = useState(false);
  const [repoCtx, setRepoCtx] = useState<{
    repo: WorkspaceRepo;
    x: number;
    y: number;
  } | null>(null);
  const addBtnRef = useRef<HTMLButtonElement | null>(null);
  const repoFilterRef = useRef<HTMLInputElement | null>(null);
  const [repoSectionExpanded, setRepoSectionExpanded] = useState<boolean>(() => {
    const v = localStorage.getItem(REPO_SECTION_LS_KEY);
    return v === null ? true : v === "1";
  });
  // null = no explicit size yet, fall back to the CSS max-height default.
  const [repoSectionHeight, setRepoSectionHeight] = useState<number | null>(() => {
    const v = Number(localStorage.getItem(REPO_SECTION_HEIGHT_LS_KEY));
    return Number.isFinite(v) && v > 0 ? v : null;
  });
  const [resizing, setResizing] = useState(false);
  const asideRef = useRef<HTMLElement | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const repoListRef = useRef<HTMLUListElement | null>(null);

  // The list can shrink in place too (filtering, removing a repository), and a
  // scroll offset outliving the rows it was for hides the ones that are left.
  // Switching workspace needs no help here: the list is keyed on the workspace.
  useLayoutEffect(() => {
    if (repoListRef.current) repoListRef.current.scrollTop = 0;
  }, [repoFilter, repos.length]);

  const repoFilterQuery = repoFilter.trim().toLowerCase();
  const repoRows = nestCheckouts(
    repos
      .filter((r) => {
        if (!repoFilterQuery) return true;
        return (
          basename(r.path).toLowerCase().includes(repoFilterQuery) ||
          r.path.toLowerCase().includes(repoFilterQuery) ||
          (r.display_alias ?? "").toLowerCase().includes(repoFilterQuery)
        );
      })
      // Pinned repos float to the top; everything else keeps the
      // workspace's own order, so unpinning restores where a repo
      // was rather than dropping it at the end.
      .slice()
      .sort((a, b) => Number(b.pinned) - Number(a.pinned)),
    // Worktrees are tucked under the checkout they belong to,
    // after the filter and sort so all three compose.
    checkoutInfos
  );

  // Only rows on screen: a filter, or a repository leaving the workspace, must
  // not leave a hidden one inside the next move.
  const selectedPaths = repoRows
    .map((row) => row.repo.path)
    .filter((p) => selection.paths.includes(p));
  // The menu has its own Escape, and closing it should keep the selection.
  useEscapeKey(selectedPaths.length > 0 && !repoCtx, () =>
    setSelection(NO_SELECTION)
  );

  const moveToWorkspace = (toWorkspaceId: string, paths: string[]) => {
    if (!activeWorkspaceId) return;
    moveReposToWorkspace(activeWorkspaceId, toWorkspaceId, paths).catch((e) =>
      showError(appErrorMessage(e))
    );
  };

  // Several rows only drop on a workspace: they need not sit together, so there
  // is no one place in the list for them to land.
  const draggingPath = draggingPaths.length === 1 ? draggingPaths[0]! : null;

  // Null while a filter is on: hiding a parent promotes its worktrees to the
  // top level, so a drop accepted there could vanish when the filter clears.
  // `draggingPath` rather than dataTransfer, which is unreadable until the drop.
  const resolveRowDrop = (e: DragEvent<HTMLLIElement>, overPath: string) => {
    if (!draggingPath || repoFilterQuery) return null;
    const rect = e.currentTarget.getBoundingClientRect();
    const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
    return resolveRepoDrop(repoRows, draggingPath, overPath, pos);
  };

  const onRowDragOver = (e: DragEvent<HTMLLIElement>, overPath: string) => {
    const target = resolveRowDrop(e, overPath);
    if (!target) {
      setDropLine(null);
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setDropLine((cur) =>
      cur?.path === target.lineRow && cur.pos === target.pos && cur.over === overPath
        ? cur
        : { path: target.lineRow, pos: target.pos, over: overPath }
    );
  };

  const onRowDrop = async (e: DragEvent<HTMLLIElement>, overPath: string) => {
    const target = resolveRowDrop(e, overPath);
    setDropLine(null);
    if (!target || !draggingPath || !activeWorkspaceId) return;
    e.preventDefault();
    const current = repos.map((r) => r.path);
    // Against the full stored list, not the rows on screen, so a pinned row
    // keeps its place to return to when it is unpinned.
    const next = moveBefore(current, draggingPath, target.anchor, target.pos);
    if (!next.some((p, i) => p !== current[i])) return;
    try {
      await reorderRepos(activeWorkspaceId, next);
    } catch (err) {
      showError(appErrorMessage(err));
    }
  };

  useEffect(() => {
    if (tab === "changes" && activeRepoPath) {
      refreshChanges();
    }
  }, [tab, activeRepoPath, refreshChanges]);

  // Opening History with nothing loaded retries, so a failed read does not sit
  // there until the next window focus. Deliberately not on every visit: a
  // refresh unmounts the rows, and a loaded list should not flash. Keyed on the
  // tab alone because opening it is the only reason to retry; switching repo
  // already loads the new repo's history.
  useEffect(() => {
    if (
      tab === "history" &&
      activeRepoPath &&
      commits.length === 0 &&
      !loadingCommits
    ) {
      void refreshCommits();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  useEffect(() => {
    localStorage.setItem(REPO_SECTION_LS_KEY, repoSectionExpanded ? "1" : "0");
  }, [repoSectionExpanded]);

  useEffect(() => {
    if (repoSectionHeight == null) return;
    localStorage.setItem(REPO_SECTION_HEIGHT_LS_KEY, String(repoSectionHeight));
  }, [repoSectionHeight]);

  // Draggable divider between the repo list and the tabs below it. Mirrors the
  // pointer handling in Splitter's HSplit, but vertical (row-resize).
  const onResizeMove = useCallback((e: PointerEvent) => {
    const aside = asideRef.current;
    const section = sectionRef.current;
    if (!aside || !section) return;
    const asideRect = aside.getBoundingClientRect();
    const sectionRect = section.getBoundingClientRect();
    const max = Math.max(
      REPO_SECTION_MIN,
      asideRect.bottom - sectionRect.top - REPO_SECTION_BOTTOM_MIN
    );
    const next = Math.min(max, Math.max(REPO_SECTION_MIN, e.clientY - sectionRect.top));
    setRepoSectionHeight(next);
  }, []);

  const onResizeUp = useCallback(() => {
    setResizing(false);
    document.removeEventListener("pointermove", onResizeMove);
    document.removeEventListener("pointerup", onResizeUp);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }, [onResizeMove]);

  const onResizeDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    setResizing(true);
    document.addEventListener("pointermove", onResizeMove);
    document.addEventListener("pointerup", onResizeUp);
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
  };

  // Resolve workspace default identity for display.
  useEffect(() => {
    const idId = activeWorkspace?.default_identity_id ?? null;
    if (!idId) {
      setDefaultIdentity(null);
      return;
    }
    let cancelled = false;
    api
      .listIdentities()
      .then((list) => {
        if (cancelled) return;
        setDefaultIdentity(list.find((i) => i.id === idId) ?? null);
      })
      .catch(() => setDefaultIdentity(null));
    return () => {
      cancelled = true;
    };
  }, [activeWorkspace?.default_identity_id]);

  // Resolve the identity actually in effect for the active repo (per-repo
  // override → workspace default). This is what the top row should show — the
  // workspace-default-only display hid active overrides, so a repo could push
  // as a different identity (and host) than the row implied. No remote here:
  // this is the repo-level (authorship) identity; the push host-mismatch guard
  // resolves per-remote separately.
  useEffect(() => {
    if (!activeRepoPath) {
      setEffective(null);
      return;
    }
    let cancelled = false;
    api
      .resolveEffectiveIdentity(activeRepoPath, null)
      .then((e) => {
        if (!cancelled) setEffective(e);
      })
      .catch(() => {
        if (!cancelled) setEffective(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeRepoPath, activeRepoOverrideId, activeWorkspace?.default_identity_id]);

  // The repo list is shown when the section is expanded, or when filtering is
  // active (an open/non-empty filter forces it visible regardless of collapse).
  // When it's hidden, the section shrinks to just its header — so we must not
  // apply the persisted fixed height (it would leave a gap above the tabs) and
  // there's nothing to resize, so the drag handle is hidden too.
  const repoListVisible =
    !!activeWorkspace &&
    repos.length > 0 &&
    (repoSectionExpanded || repoFilterOpen || repoFilter.trim().length > 0);

  // Top identity row: show the effective identity for the active repo (once
  // resolved), else the workspace default (the overview / loading case).
  const rowIdentity =
    (activeRepoPath
      ? effective != null
        ? effective.identity
        : defaultIdentity
      : defaultIdentity) ?? null;
  // An override is only worth flagging when it lands somewhere else. Keying
  // off the resolution *path* alone badged repos whose override happens to
  // name the identity the workspace would have chosen anyway — a warning
  // about nothing.
  const rowIsOverride =
    !!activeRepoPath &&
    effective != null &&
    (effective.source === "repo_override" ||
      effective.source === "remote_override") &&
    effective.identity?.id !== (activeWorkspace?.default_identity_id ?? null);
  const rowIsHostMatch =
    !!activeRepoPath && effective?.source === "host_match";
  const overrideHost = effective?.identity_host ?? null;
  const overrideAccount = effective?.identity_account ?? null;

  return (
    <aside ref={asideRef} className={styles.sidebar}>
      <div className={styles.identityBar}>
        <button
          type="button"
          className={styles.identityMain}
          onClick={() => activeWorkspace && setActiveRepoPath(null)}
          disabled={!activeWorkspace}
          title={activeWorkspace ? "Workspace overview" : undefined}
        >
          <div
            className={styles.avatar}
            style={{ background: activeWorkspace?.color ?? "var(--accent)" }}
          >
            {activeWorkspace?.logo ? (
              <img
                src={activeWorkspace.logo}
                alt=""
                className={styles.avatarLogo}
                draggable={false}
              />
            ) : (
              initials(identityName)
            )}
          </div>
          <div className={styles.identityText}>
            <div className={styles.identityName}>{identityName}</div>
            <div className={styles.identityEmail}>
              {repos.length} {repos.length === 1 ? "repository" : "repositories"}
            </div>
          </div>
        </button>
        {activeWorkspace && (
          <button
            ref={manageBtnRef}
            type="button"
            className={styles.manageBtn}
            data-workspace-manage-trigger
            onClick={() => setManageOpen((v) => !v)}
            title="Workspace settings — rename, colour, logo"
            aria-label="Workspace settings"
          >
            <Settings2 size={14} strokeWidth={1.6} aria-hidden="true" />
          </button>
        )}
      </div>

      {activeWorkspace && (
        <button
          type="button"
          className={styles.identityRow}
          onClick={() => openIdentities("identities")}
          title="Manage identities and pick the default for this workspace"
        >
          <div className={styles.identityRowText}>
            {rowIdentity ? (
              <>
                <span className={styles.identityRowName}>
                  {rowIdentity.display_name}
                </span>
                <span className={styles.identityRowEmail}>
                  {rowIdentity.needs_reauth ? (
                    <span style={{ color: "var(--warn)" }}>
                      ⚠ Session expired — click to re-sign-in
                    </span>
                  ) : (
                    <PrivateEmail>{rowIdentity.email}</PrivateEmail>
                  )}
                </span>
                {rowIsOverride && (
                  <span
                    className={styles.identityRowOverride}
                    title={
                      overrideHost
                        ? `This repo overrides the workspace identity${
                            overrideAccount ? ` · @${overrideAccount}` : ""
                          } on ${overrideHost}`
                        : "This repo overrides the workspace identity"
                    }
                  >
                    ⚡ override
                    {overrideHost
                      ? ` · ${
                          overrideAccount ? `@${overrideAccount} on ` : ""
                        }${overrideHost}`
                      : ""}
                  </span>
                )}
                {rowIsHostMatch && (
                  <span
                    className={styles.identityRowOverride}
                    title={
                      "The workspace default can't authenticate to this repo's remote, so the signed-in account matching its host is used" +
                      (overrideHost ? ` (${overrideHost})` : "")
                    }
                  >
                    ⚡ host match{overrideHost ? ` · ${overrideHost}` : ""}
                  </span>
                )}
              </>
            ) : (
              <>
                <span
                  className={`${styles.identityRowName} ${styles.identityRowNone}`}
                >
                  No identity set
                </span>
                <span className={styles.identityRowEmail}>
                  Click to choose one for "{activeWorkspace.name}"
                </span>
              </>
            )}
          </div>
          <ChevronDown
            className={styles.identityRowChevron}
            size={12}
            strokeWidth={1.6}
            aria-hidden="true"
          />
        </button>
      )}

      {activeWorkspace && (
        <section
          ref={sectionRef}
          className={styles.repoSection}
          style={
            repoListVisible && repoSectionHeight != null
              ? {
                  height: repoSectionHeight,
                  maxHeight: "none",
                  // Shrinks rather than holding its height. The saved height is
                  // only limited during a drag, so after the window shrinks a
                  // rigid section squeezed the list below it to nothing.
                  flexShrink: 1,
                  minHeight: REPO_SECTION_MIN,
                }
              : undefined
          }
        >
          <div className={styles.repoSectionHeader}>
            {repoFilterOpen ? (
              <TextBox
                ref={repoFilterRef}
                className={styles.searchInput}
                placeholder="Filter repos in this workspace…"
                value={repoFilter}
                onValueChange={setRepoFilter}
                onBlur={() => {
                  if (!repoFilter) setRepoFilterOpen(false);
                }}
                // Was a bare `key === "Escape"` check, which also fired for
                // the Escape that dismisses an IME candidate popup — so the
                // filter closed and threw away the text mid-conversion.
                onEscape={() => {
                  setRepoFilter("");
                  setRepoFilterOpen(false);
                }}
                autoFocus
                spellCheck={false}
              />
            ) : (
              <button
                type="button"
                className={styles.repoSectionToggle}
                onClick={() => setRepoSectionExpanded((v) => !v)}
                title={repoSectionExpanded ? "Collapse list" : "Expand list"}
              >
                <ChevronDown
                  className={`${styles.chevron} ${
                    repoSectionExpanded ? "" : styles.chevronCollapsed
                  }`}
                  size={12}
                  strokeWidth={1.6}
                  aria-hidden="true"
                />
                <span>Repositories</span>
                <span className={styles.repoCount}>{repos.length}</span>
              </button>
            )}
            <button
              type="button"
              className={styles.searchBtn}
              onClick={() => {
                if (repoFilterOpen) {
                  setRepoFilter("");
                  setRepoFilterOpen(false);
                } else {
                  // Opening the filter while the repo section is
                  // collapsed would hide every typed result. Force
                  // the section open so users can see what they match.
                  setRepoSectionExpanded(true);
                  setRepoFilterOpen(true);
                }
              }}
              title="Filter repos in this workspace"
              aria-label="Filter repos"
            >
              {repoFilterOpen ? (
                <X size={12} strokeWidth={1.6} aria-hidden="true" />
              ) : (
                <Search size={12} strokeWidth={1.6} aria-hidden="true" />
              )}
            </button>
            <button
              ref={addBtnRef}
              type="button"
              className={styles.addRepoBtn}
              data-add-repo-trigger
              onClick={() => setAddMenuOpen((v) => !v)}
              title="Add a repository"
              aria-label="Add a repository"
            >
              <Plus size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
          {repoListVisible && (
            // Keyed so each workspace gets its own scroller. Reusing one kept
            // the offset from a longer list: WebKitGTK left the first rows
            // scrolled out of view above a list that no longer overflowed,
            // with no scrollbar to say so.
            <ul
              key={activeWorkspaceId ?? ""}
              ref={repoListRef}
              className={`${styles.repoList} ${draggingPaths.length > 0 ? styles.repoListDragging : ""}`}
            >
              {repoRows.map(({ repo: r, depth }) => {
                const isActive = r.path === activeRepoPath;
                const isSelected = selectedPaths.includes(r.path);
                // While rows are picked, only they are filled in. The open one
                // may have been left out, and must not look like it's going.
                const rowClass = isSelected
                  ? styles.repoItemSelected
                  : isActive && selectedPaths.length > 0
                    ? styles.repoItemActiveUnselected
                    : "";
                const linePos = dropLine?.path === r.path ? dropLine.pos : null;
                return (
                  <li
                    key={r.path}
                    className={`${styles.repoItem} ${depth > 0 ? styles.repoItemNested : ""} ${isActive ? styles.repoItemActive : ""} ${rowClass} ${draggingPaths.includes(r.path) ? styles.repoItemDragging : ""}`}
                    draggable
                    data-reorder-before={linePos === "before" ? "true" : undefined}
                    data-reorder-after={linePos === "after" ? "true" : undefined}
                    data-selected={isSelected ? "true" : undefined}
                    onClick={(e) => {
                      if (e.ctrlKey || e.metaKey || e.shiftKey) {
                        const range = e.shiftKey;
                        const rows = repoRows.map((row) => row.repo.path);
                        setSelection((cur) =>
                          clickSelect(cur, rows, activeRepoPath, r.path, range)
                        );
                        return;
                      }
                      setSelection(NO_SELECTION);
                      setActiveRepoPath(r.path);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      if (!isSelected) setSelection(NO_SELECTION);
                      setRepoCtx({ repo: r, x: e.clientX, y: e.clientY });
                    }}
                    onDragStart={(e) => {
                      // Cancel outright rather than beginning a drag with an
                      // empty dataTransfer — that leaves a ghost drag no drop
                      // target can ever accept.
                      if (!activeWorkspaceId) {
                        e.preventDefault();
                        return;
                      }
                      const paths = isSelected ? selectedPaths : [r.path];
                      if (!isSelected) setSelection(NO_SELECTION);
                      // Ctrl is often still down from picking the rows, which
                      // makes the system offer a copy. It is a move either way.
                      e.dataTransfer.effectAllowed = "copyMove";
                      e.dataTransfer.setData(
                        REPO_DRAG_MIME,
                        JSON.stringify({
                          fromWorkspaceId: activeWorkspaceId,
                          paths,
                        })
                      );
                      e.dataTransfer.setData("text/plain", paths.join("\n"));
                      const ghost = document.createElement("div");
                      ghost.className = styles.repoDragGhost ?? "";
                      ghost.textContent =
                        paths.length > 1
                          ? `${paths.length} repositories`
                          : r.display_alias ?? basename(r.path);
                      setDragGhost(e.dataTransfer, ghost, 12, 12);
                      setDraggingPaths(paths);
                    }}
                    onDragEnd={() => {
                      setDraggingPaths([]);
                      setDropLine(null);
                    }}
                    onDragEnter={(e) => onRowDragOver(e, r.path)}
                    onDragOver={(e) => onRowDragOver(e, r.path)}
                    onDragLeave={() =>
                      // Scoped: the next row's dragenter has already fired by
                      // the time this one's dragleave does.
                      setDropLine((cur) => (cur?.over === r.path ? null : cur))
                    }
                    onDrop={(e) => void onRowDrop(e, r.path)}
                    title={r.path}
                  >
                    <span
                      className={`${styles.repoDot} ${isActive ? styles.repoDotActive : ""}`}
                    />
                    <span className={styles.repoName}>
                      {r.display_alias ?? basename(r.path)}
                    </span>
                    <span className={styles.repoMeta}>
                      {r.pinned && (
                        <Pin
                          size={11}
                          strokeWidth={1.8}
                          className={styles.repoPin}
                          aria-label="Pinned"
                        />
                      )}
                      <RepoVisibilityBadges path={r.path} />
                      {/* The active row reads from RepoContext rather than
                          from the shared cache: that status is refreshed on
                          every local write, so committing must not leave a
                          dirty dot sitting on the row you just cleaned while
                          the background sweep waits out its throttle. */}
                      <RepoStatusBadges
                        status={isActive ? status : repoStatuses[r.path]}
                      />
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {repoListVisible && (
        <div
          className={`${styles.repoResizeHandle} ${resizing ? styles.repoResizeHandleDragging : ""}`}
          onPointerDown={onResizeDown}
          role="separator"
          aria-orientation="horizontal"
          title="Drag to resize"
        />
      )}

      <div className={styles.tabs}>
        <button
          type="button"
          className={`${styles.tab} ${tab === "changes" ? styles.tabActive : ""}`}
          onClick={() => setTab("changes")}
        >
          Changes {changes.length > 0 ? `· ${changes.length}` : ""}
        </button>
        <button
          type="button"
          className={`${styles.tab} ${tab === "history" ? styles.tabActive : ""}`}
          onClick={() => setTab("history")}
        >
          History {totalCommits > 0 ? `· ${totalCommits}` : ""}
        </button>
      </div>

      {/* Keyed for the same reason as the repo list: a reused scroller carried
          its offset onto a shorter list and showed nothing at all, since the
          search box scrolls away with the rows. */}
      <div key={`${activeRepoPath}:${tab}`} className={styles.listScroll}>
        {activeRepoPath ? (
          tab === "changes" ? <ChangesList /> : <CommitList />
        ) : (
          <div className={styles.empty}>No repository selected.</div>
        )}
      </div>
      {tab === "changes" && activeRepoPath && <CommitArea />}

      {manageOpen && activeWorkspace && manageBtnRef.current && (
        <WorkspaceManagePopover
          workspace={activeWorkspace}
          anchor={manageBtnRef.current.getBoundingClientRect()}
          onClose={() => setManageOpen(false)}
          onChanged={refresh}
        />
      )}
      {addMenuOpen && addBtnRef.current && (
        <AddRepoMenu
          anchor={addBtnRef.current.getBoundingClientRect()}
          onClose={() => setAddMenuOpen(false)}
        />
      )}
      {repoCtx && (
        <ContextMenu
          x={repoCtx.x}
          y={repoCtx.y}
          onClose={() => setRepoCtx(null)}
          items={(() => {
            const repoPath = repoCtx.repo.path;
            const otherWorkspaces = workspaces.filter(
              (w) => w.id !== activeWorkspaceId
            );
            if (selectedPaths.length > 1 && selectedPaths.includes(repoPath)) {
              const count = selectedPaths.length;
              return [
                {
                  label: `Move ${count} repositories to workspace`,
                  disabled: otherWorkspaces.length === 0,
                  submenu: otherWorkspaces.map((w) => ({
                    label: w.name,
                    onClick: () => moveToWorkspace(w.id, selectedPaths),
                  })),
                },
                {
                  label: `Move ${count} into workspace folder…`,
                  disabled: selectedPaths.every((p) =>
                    isInWorkspaceFolder(p, reposBaseDir, activeWorkspace?.folder ?? null)
                  ),
                  onClick: () => {
                    if (activeWorkspaceId) {
                      openRepoMove({
                        workspaceId: activeWorkspaceId,
                        paths: selectedPaths,
                      });
                    }
                  },
                },
                { separator: true },
                {
                  label: "Clear selection",
                  shortcut: "Esc",
                  onClick: () => setSelection(NO_SELECTION),
                },
              ];
            }
            const repoName = basename(repoPath);
            // The row's repository, which need not be the active one.
            const editor = resolveEditor(
              prefs,
              findRepoEntry(workspaces, activeWorkspaceId, repoPath)
            );
            const editorLabel = editorDisplayName(editor);
            const shellLabel = shellDisplayName(prefs.shell);
            const openInEditorLabel = editorLabel
              ? `Open in ${editorLabel}`
              : "Open in external editor (set one in Preferences)";
            const openInShellLabel = shellLabel
              ? `Open in ${shellLabel}`
              : "Open in shell (set one in Preferences)";
            return [
              {
                label: "Make active",
                onClick: () => setActiveRepoPath(repoPath),
                disabled: repoPath === activeRepoPath,
              },
              {
                label: repoCtx.repo.pinned ? "Unpin" : "Pin to top",
                onClick: async () => {
                  if (!activeWorkspaceId) return;
                  try {
                    await api.setRepoPinned(
                      activeWorkspaceId,
                      repoPath,
                      !repoCtx.repo.pinned
                    );
                    await refresh();
                  } catch (e) {
                    showError(`Couldn't pin repository: ${appErrorMessage(e)}`);
                  }
                },
              },
              { separator: true },
              {
                label: "Copy repo name",
                onClick: () => {
                  navigator.clipboard.writeText(repoName).catch(() => {});
                },
              },
              {
                label: "Copy repo path",
                onClick: () => {
                  navigator.clipboard.writeText(repoPath).catch(() => {});
                },
              },
              {
                label: repoCtx.repo.display_alias
                  ? "Change alias…"
                  : "Set alias…",
                onClick: () => setAliasEditRepo(repoCtx.repo),
              },
              {
                // Drag-free path to the same backend move the WorkspaceRail
                // drop handler performs. Keyboard- and touch-reachable, and
                // the only route when the rail is scrolled out of reach.
                label: "Move to workspace",
                disabled: !activeWorkspaceId || otherWorkspaces.length === 0,
                submenu: otherWorkspaces.map((w) => ({
                  label: w.name,
                  onClick: () => moveToWorkspace(w.id, [repoPath]),
                })),
              },
              {
                // Explicit, previewed, and every workspace listing the repo
                // follows — see repo_move.rs for why this is not automatic.
                label: "Move into workspace folder…",
                disabled:
                  !activeWorkspaceId ||
                  isInWorkspaceFolder(repoPath, reposBaseDir, activeWorkspace?.folder ?? null),
                onClick: () => {
                  if (activeWorkspaceId) {
                    openRepoMove({ workspaceId: activeWorkspaceId, paths: [repoPath] });
                  }
                },
              },
              { separator: true },
              {
                label: "Open in browser",
                onClick: async () => {
                  try {
                    const remotes = await api.listRemotes(repoPath);
                    const target = remotes.find((r) => r.web_url);
                    if (target && target.web_url) {
                      await openUrl(target.web_url);
                    } else {
                      showError(
                        "No remote with a browsable URL. Add one in Repository settings."
                      );
                    }
                  } catch (e) {
                    showError(appErrorMessage(e));
                  }
                },
              },
              {
                label: openInShellLabel,
                disabled: !prefs.shell,
                onClick: async () => {
                  if (!prefs.shell) {
                    openPreferences();
                    return;
                  }
                  try {
                    await api.openInShell(prefs.shell, repoPath);
                  } catch (e) {
                    showError(appErrorMessage(e));
                  }
                },
              },
              {
                label: "Show in your File Manager",
                onClick: async () => {
                  try {
                    await openPath(repoPath);
                  } catch (e) {
                    showError(appErrorMessage(e));
                  }
                },
              },
              {
                label: openInEditorLabel,
                disabled: !editor,
                onClick: async () => {
                  if (!editor) {
                    openPreferences();
                    return;
                  }
                  try {
                    await api.openInEditor(editor, repoPath);
                  } catch (e) {
                    showError(appErrorMessage(e));
                  }
                },
              },
              { separator: true },
              {
                label: "Repository settings…",
                onClick: () => openRepositorySettings(repoPath),
              },
              { separator: true },
              {
                label: "Remove…",
                shortcut: "Ctrl+Backspace",
                danger: true,
                onClick: () => openRemoveRepo(repoPath),
              },
            ];
          })()}
        />
      )}
      <PromptModal
        open={aliasEditRepo !== null}
        title={`Alias for ${aliasEditRepo ? basename(aliasEditRepo.path) : ""}`}
        message="Display name for this repo in this workspace only — the folder and git remotes are untouched. Leave blank to clear."
        placeholder={aliasEditRepo ? basename(aliasEditRepo.path) : ""}
        initialValue={aliasEditRepo?.display_alias ?? ""}
        submitLabel="Save"
        onSubmit={async (value) => {
          const repo = aliasEditRepo;
          setAliasEditRepo(null);
          if (!repo || !activeWorkspaceId) return;
          try {
            await api.setRepoAlias(
              activeWorkspaceId,
              repo.path,
              value.trim() || null
            );
            await refresh();
          } catch (e) {
            showError(`Couldn't save alias: ${appErrorMessage(e)}`);
          }
        }}
        onCancel={() => setAliasEditRepo(null)}
      />
    </aside>
  );
}
