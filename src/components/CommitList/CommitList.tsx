import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, appErrorMessage, isLocalOverwriteError, parseAppError } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useRepo } from "../../contexts/RepoContext";
import { useToast } from "../../contexts/ToastContext";
import { useUI } from "../../contexts/UIContext";
import type {
  CommitSearchPage,
  CommitSummary,
  TagExistsOnRemoteFailure,
  TagInfo,
} from "../../types";
import { Avatar } from "../Avatar/Avatar";
import { useAvatarUrlForEmail } from "../../contexts/IdentityAvatarsContext";
import { formatCoAuthor, splitCommitBody } from "../../utils/commitMessage";
import { ContextMenu, type ContextMenuItem } from "../ContextMenu/ContextMenu";
import { ForceRevertDialog } from "../ForceRevertDialog/ForceRevertDialog";
import { PrivateEmail } from "../PrivateEmail/PrivateEmail";
import { UndoToast } from "../UndoToast/UndoToast";
import { CherryPickCommitsDialog } from "../CommitMultiOps/CherryPickCommitsDialog";
import { SquashCommitsDialog } from "../CommitMultiOps/SquashCommitsDialog";
import { ReorderCommitsDialog } from "../CommitMultiOps/ReorderCommitsDialog";
import { RebaseTodoDialog } from "../CommitMultiOps/RebaseTodoDialog";
import { ExportChangedFilesDialog } from "../CommitMultiOps/ExportChangedFilesDialog";
import { PromptModal } from "../PromptModal/PromptModal";
import { ConfirmDeleteTagDialog } from "../ConfirmDeleteTagDialog/ConfirmDeleteTagDialog";
import { PushTagConflictDialog } from "../PushTagConflictDialog/PushTagConflictDialog";
import { usePreferences } from "../../contexts/PreferencesContext";
import { formatAbsolute, displayTime } from "../../utils/time";
import { renderEmojiShortcodes } from "../../utils/emoji";
import { validateRefName } from "../../utils/refName";
import { parseConventionalCommit } from "../../utils/conventionalCommits";
import { assignLanes, type GraphRow } from "../../utils/commitGraph";
import {
  COMMIT_DRAG_MIME,
  commitDrag,
  commitDragBlocked,
  commitDropZone,
  resolveCommitDrop,
  type CommitDrop,
  type CommitDropZone,
} from "../../utils/commitDrag";
import { setDragGhost } from "../../utils/dragGhost";
import { CommitGraph, graphWidth } from "./CommitGraph";
import styles from "./CommitList.module.css";

function classifyRef(r: string, tags: string[]): string {
  if (/^origin\//.test(r)) return "tagRemote";
  // Structured tag membership from `%d` decorations beats the old
  // v-prefix heuristic (kept as a fallback for odd refs).
  if (tags.includes(r)) return "tagVersion";
  if (/^v?\d/.test(r)) return "tagVersion";
  return "tagLocal";
}

/** CSS Module class for a conventional type, neutral for unknown types. */
function ccTypeClass(type: string): string {
  const key = `cc_${type}`;
  return (styles as Record<string, string>)[key] ?? styles.ccOther;
}

/** How long to sit on a keystroke before asking git. Long enough that
 *  typing a word is one search, short enough to feel immediate. */
const SEARCH_DEBOUNCE_MS = 250;
/** Results fetched per search. Generous: a search that needs paging is
 *  usually a query that wants refining instead. */
const SEARCH_PAGE = 200;

/** The gutter drawn for a row whose real lane is unknowable — a search
 *  result. One node, no lines, no claim about structure. */
const SOLO_LANE: GraphRow = {
  lane: 0,
  width: 1,
  through: [],
  branchOut: [],
  lineUp: false,
  lineDown: false,
  terminal: false,
};

function matchesFilter(c: CommitSummary, q: string): boolean {
  if (!q) return true;
  const lower = q.toLowerCase();
  return (
    c.message.toLowerCase().includes(lower) ||
    // The body carries the "why" this project's commit conventions ask for,
    // so it is the most valuable prose to search — and it was the one field
    // the filter never looked at.
    c.body.toLowerCase().includes(lower) ||
    c.sha.toLowerCase().includes(lower) ||
    c.short_sha.toLowerCase().includes(lower) ||
    c.author_name.toLowerCase().includes(lower) ||
    c.author_email.toLowerCase().includes(lower) ||
    c.refs.some((r) => r.toLowerCase().includes(lower)) ||
    // `refs` covers tags only approximately; `tags` is the structured field.
    c.tags.some((t) => t.toLowerCase().includes(lower))
  );
}

function CommitItem({
  c,
  active,
  unpushed,
  upstream,
  onClick,
  onContextMenu,
  showCcBadges,
  graph,
  graphGutter,
  graphDimmed,
  draggable,
  dropHint,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
}: {
  draggable: boolean;
  /** How this row would take the drag held over it. */
  dropHint: CommitDropZone | "refused" | null;
  onDragStart: (e: React.DragEvent) => void;
  onDragEnd: () => void;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (e: React.DragEvent) => void;
  c: CommitSummary;
  active: boolean;
  /** True when the commit exists locally but not on the upstream —
   * renders the ↑ marker next to the relative time. */
  unpushed: boolean;
  upstream: string | null;
  onClick: (e: React.MouseEvent) => void;
  onContextMenu: (x: number, y: number, e: React.MouseEvent) => void;
  showCcBadges: boolean;
  /** Lane data for the graph gutter, or null when the graph is off. */
  graph: GraphRow | null;
  /** Width every row reserves for the gutter, so the columns to its right
   *  stay aligned even though each row draws a different number of lanes. */
  graphGutter: number;
  /** Node-only rendering: search results are not a contiguous history, so
   *  connecting lines between them would be fiction. */
  graphDimmed: boolean;
}) {
  const avatarFor = useAvatarUrlForEmail();
  const coAuthors = useMemo(() => splitCommitBody(c.body).coAuthors, [c.body]);
  // A conventional prefix becomes a badge, so the subject reads as prose
  // instead of repeating the type on every row. Non-conventional messages
  // parse to null and render exactly as before.
  const conventional = useMemo(
    () => (showCcBadges ? parseConventionalCommit(c.message, c.body) : null),
    [showCcBadges, c.message, c.body]
  );
  // Author + co-author faces overlap in the fixed gutter; CSS caps the cluster
  // at 3 faces (author + 2) with a "+N" chip, and on hover the faces fan apart,
  // the hidden ones reveal, and the chip drops — mirroring GitHub Desktop's
  // AvatarStack. Tooltips come from each Avatar's `title`.
  const overflowCount = coAuthors.length > 2 ? coAuthors.length - 2 : 0;
  const coAuthorsTitle = coAuthors.map((co) => co.name || co.email).join(", ");
  return (
    <div
      className={`${styles.item} ${active ? styles.itemActive : ""} ${
        graph ? styles.itemWithGraph : ""
      } ${c.parents.length > 1 ? styles.itemMerge : ""} ${
        dropHint === "on"
          ? styles.itemDropOn
          : dropHint === "before"
            ? styles.itemDropBefore
            : dropHint === "after"
              ? styles.itemDropAfter
              : dropHint === "refused"
                ? styles.itemDropRefused
                : ""
      }`}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      style={
        graph
          ? ({ "--graph-gutter": `${graphGutter}px` } as React.CSSProperties)
          : undefined
      }
      role="button"
      tabIndex={0}
      onClick={onClick}
      onContextMenu={(e) => {
        e.preventDefault();
        onContextMenu(e.clientX, e.clientY, e);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick(e as unknown as React.MouseEvent);
        }
      }}
    >
      {graph && (
        <div className={styles.graphCell}>
          <CommitGraph
            row={graph}
            isMerge={c.parents.length > 1}
            dimmed={graphDimmed}
          />
        </div>
      )}
      <div className={styles.avatarCell}>
        <div
          className={`${styles.avatarStack} ${coAuthors.length > 0 ? styles.avatarStackMulti : ""}`}
        >
          <span className={styles.stackFace}>
            <Avatar
              name={c.author_name}
              email={c.author_email}
              url={avatarFor(c.author_email)}
              size={18}
            />
          </span>
          {coAuthors.map((co) => (
            <span key={`${co.email}:${co.name}`} className={styles.stackFace}>
              <Avatar
                name={co.name || co.email || "?"}
                email={co.email}
                url={avatarFor(co.email)}
                size={14}
              />
            </span>
          ))}
          {overflowCount > 0 && (
            <span className={styles.stackMore} title={coAuthorsTitle}>
              +{overflowCount}
            </span>
          )}
        </div>
      </div>
      <div className={styles.message} title={c.message}>
        {conventional ? (
          <>
            {conventional.prefixes.map((p, i) => (
              // fixup!/squash! markers stay ahead of the type badge — they
              // say what git will do with the commit, which outranks what
              // the commit is about.
              // Keyed by position: `git commit --fixup` on an existing
              // fixup writes "fixup! fixup! …", so the text repeats.
              <span
                key={`${i}-${p}`}
                className={styles.ccFixup}
                title="Autosquash marker"
              >
                {p}
              </span>
            ))}
            <span
              className={`${styles.ccBadge} ${ccTypeClass(conventional.type)} ${
                conventional.breaking ? styles.ccBreaking : ""
              }`}
              title={
                conventional.breaking
                  ? `${conventional.rawType}${conventional.scope ? `(${conventional.scope})` : ""} — breaking change`
                  : conventional.rawType
              }
            >
              {conventional.rawType}
              {conventional.scope ? `(${conventional.scope})` : ""}
              {conventional.breaking ? "!" : ""}
            </span>
            {renderEmojiShortcodes(conventional.subject)}
          </>
        ) : (
          renderEmojiShortcodes(c.message)
        )}
      </div>
      {/* Relative time reads faster; the exact timestamp lives in the
          tooltip, same treatment as BranchPopover's branch rows. */}
      <div className={styles.time} title={formatAbsolute(c.timestamp) ?? undefined}>
        {unpushed && (
          <span
            className={styles.unpushed}
            title={`Not yet pushed${upstream ? ` to ${upstream}` : ""}`}
          >
            ↑
          </span>
        )}
        {displayTime(c.timestamp)}
      </div>
      <div className={styles.authorLine} title={`${c.author_name} <${c.author_email}>`}>
        {c.author_name || <PrivateEmail>{c.author_email}</PrivateEmail>}
      </div>
      <div className={styles.hash}>{c.short_sha}</div>
      {c.refs.length > 0 && (
        <div className={styles.tagRow}>
          {c.refs.slice(0, 3).map((r) => (
            <span
              key={r}
              className={`${styles.tag} ${
                styles[classifyRef(r, c.tags) as keyof typeof styles] ?? ""
              }`}
            >
              {r}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function CommitList() {
  const { activeRepoPath } = useWorkspaces();
  const { showError, showGitError, showInfo } = useToast();
  const { prefs } = usePreferences();
  const { findRequest, requestCreateBranch } = useUI();
  const filterRef = useRef<HTMLInputElement | null>(null);

  // Edit → Find… / Ctrl+F focuses the filter of whichever tab is mounted.
  useEffect(() => {
    if (findRequest > 0) {
      filterRef.current?.focus();
      filterRef.current?.select();
    }
  }, [findRequest]);
  const {
    commits,
    totalCommits,
    hasMoreCommits,
    loadMoreCommits,
    loadingMoreCommits,
    selectedSha,
    selectCommit,
    selectCommitRange,
    loadingCommits,
    commitsError,
    refreshCommits,
    commitFilter,
    setCommitFilter,
    refreshAll,
    status,
    setPendingCommitDraft,
    setAmending,
    amendTargetRef,
    setTab,
    markHistoryRewritten,
    pendingRewrite,
    setPendingRewrite,
  } = useRepo();
  const [ctx, setCtx] = useState<{
    commit: CommitSummary;
    x: number;
    y: number;
    /** Snapshot of the multi-selection that was active when the menu
     *  opened, in newest-first display order. Empty / single = render
     *  the single-commit menu. */
    selection: CommitSummary[];
  } | null>(null);
  const [forceRevertOpen, setForceRevertOpen] = useState(false);
  const [forceRevertTarget, setForceRevertTarget] = useState<CommitSummary | null>(null);
  const [undoMessage, setUndoMessage] = useState<string | null>(null);
  const [undoTargetSha, setUndoTargetSha] = useState<string | null>(null);

  // Multi-select state. `selectedShas` is the active set; `anchorSha` is
  // the pivot for Shift+click range selection (= the last "plain click"
  // commit). Plain click resets both; Ctrl/Cmd+click toggles one;
  // Shift+click extends from anchor to the clicked row.
  const [selectedShas, setSelectedShas] = useState<Set<string>>(new Set());
  const [anchorSha, setAnchorSha] = useState<string | null>(null);

  // Exact membership of "commits upstream doesn't have" for the ↑ marker.
  // rev-list is authoritative — a positional first-`ahead`-rows heuristic
  // would mislabel merge-heavy histories, where git log's date order
  // interleaves pushed and unpushed commits. Keyed on `commits` so a
  // commit/push/fetch refresh recomputes it.
  const [unpushedShas, setUnpushedShas] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (
      !activeRepoPath ||
      !status?.upstream ||
      status.detached_head ||
      status.ahead === 0
    ) {
      setUnpushedShas(new Set());
      return;
    }
    let cancelled = false;
    api
      .revListPending(activeRepoPath, `${status.upstream}..HEAD`)
      .then((shas) => {
        if (!cancelled) setUnpushedShas(new Set(shas));
      })
      .catch(() => {
        if (!cancelled) setUnpushedShas(new Set());
      });
    return () => {
      cancelled = true;
    };
  }, [
    activeRepoPath,
    status?.upstream,
    status?.detached_head,
    status?.ahead,
    commits,
  ]);

  // Multi-op dialog state — single null|CommitSummary[] slot per dialog.
  // Commits are stored in log order (oldest first) so backend callers
  // get the order they need without re-sorting.
  // Tag actions (context menu). createTagFor hosts the PromptModal outside
  // the menu (modal-overlap pattern); the tags snapshot backs the duplicate
  // check in its validator.
  const [createTagFor, setCreateTagFor] = useState<CommitSummary | null>(null);
  const [existingTags, setExistingTags] = useState<TagInfo[]>([]);
  const [deleteTagTarget, setDeleteTagTarget] = useState<{
    name: string;
    shortSha: string;
  } | null>(null);
  const [pushTagConflict, setPushTagConflict] =
    useState<TagExistsOnRemoteFailure | null>(null);
  const [cherryPickFor, setCherryPickFor] = useState<CommitSummary[] | null>(
    null
  );
  const [squashFor, setSquashFor] = useState<CommitSummary[] | null>(null);
  const [reorderFor, setReorderFor] = useState<CommitSummary[] | null>(null);
  const [reorderOrder, setReorderOrder] = useState<CommitSummary[] | null>(null);
  const [cherryPickBranch, setCherryPickBranch] = useState<string | null>(null);
  const [dropHint, setDropHint] = useState<{
    sha: string;
    hint: CommitDropZone | "refused";
  } | null>(null);
  const [rebaseFor, setRebaseFor] = useState<CommitSummary[] | null>(null);
  const [exportFor, setExportFor] = useState<CommitSummary[] | null>(null);

  const filtered = useMemo(
    () => commits.filter((c) => matchesFilter(c, commitFilter)),
    [commits, commitFilter]
  );

  // Infinite scroll: auto-load the next page when a sentinel at the foot of
  // the list nears the viewport. Observed against the nearest scrollable
  // ancestor (Sidebar's .listScroll). The "Load more" button stays as a
  // manual fallback.
  //
  // `commits.length` is deliberately NOT a dependency. It used to be, which
  // made every loaded page tear the observer down and build a new one on a
  // node that was still intersecting — and IntersectionObserver always
  // delivers an initial observation for an already-intersecting target, so
  // the callback re-fired with no scroll. With a filter active and only a
  // few matching rows above the sentinel, that walked the whole history
  // unattended, each page costing a fresh full-prefix `git log`.
  //
  // The sentinel is held in state rather than a ref so the effect re-runs
  // when the node itself changes. It genuinely does: the row renders inside
  // `filtered.length > 0`, and every refresh flips `loadingCommits`, which
  // unmounts and remounts it. A plain ref would leave the observer watching
  // a detached node and auto-paging would quietly stop after the first
  // refresh. `loadingMoreCommits` gates the re-entrant case.
  // Whole-history search. The in-memory `filtered` list stays as the
  // instant first paint — it is what the user sees while typing — and the
  // backend result replaces it once it lands. Without this the filter only
  // ever saw the loaded page and reported a confident "No matches." for
  // anything older.
  const [searchPage, setSearchPage] = useState<CommitSearchPage | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchContents, setSearchContents] = useState(false);
  // Guards against an older, slower query overwriting a newer one.
  const searchGenRef = useRef(0);

  useEffect(() => {
    const q = commitFilter.trim();
    const gen = ++searchGenRef.current;
    if (!activeRepoPath || q.length < 2) {
      // One character matches most of a history; not worth the round trip.
      setSearchPage(null);
      setSearching(false);
      setSearchError(null);
      return;
    }
    setSearching(true);
    const t = setTimeout(() => {
      api
        .searchCommits(activeRepoPath, "HEAD", q, searchContents, SEARCH_PAGE)
        .then((page) => {
          if (searchGenRef.current !== gen) return;
          setSearchPage(page);
          setSearchError(null);
        })
        .catch((e) => {
          if (searchGenRef.current !== gen) return;
          setSearchPage(null);
          setSearchError(appErrorMessage(e));
        })
        .finally(() => {
          if (searchGenRef.current === gen) setSearching(false);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [activeRepoPath, commitFilter, searchContents]);

  // Rows actually rendered: backend results when we have them, otherwise
  // the in-memory pass over the loaded page.
  const rows = searchPage ? searchPage.commits : filtered;
  const searchActive = commitFilter.trim().length >= 2;

  // Graph lanes, computed over exactly the rows being rendered.
  //
  // Search results are deliberately excluded: they are not a contiguous
  // history, so most parents are absent from the set and every commit would
  // claim a fresh lane — a gutter of meaningless parallel lines. Those rows
  // get a node-only marker instead, which keeps the columns aligned.
  const graphRows = useMemo(() => {
    // Gate on the FILTER, not on whether a search page has arrived. `rows`
    // is a non-contiguous subsequence the moment anything is typed — during
    // the debounce, for a one-character query, and after a failed search —
    // and lanes over a subsequence are nonsense: most parents are missing,
    // so every commit claims a fresh lane and the gutter fills with
    // meaningless parallel lines.
    if (!prefs.commit_graph || commitFilter.trim() !== "") return null;
    return assignLanes(rows.map((c) => ({ sha: c.sha, parents: c.parents })));
  }, [prefs.commit_graph, commitFilter, rows]);

  const graphGutter = useMemo(() => {
    if (!prefs.commit_graph) return 0;
    if (!graphRows) return graphWidth(SOLO_LANE);
    return graphRows.reduce((w, r) => Math.max(w, graphWidth(r)), 0);
  }, [prefs.commit_graph, graphRows]);

  // ── Dragging. Every drop opens the dialog its menu item opens and nothing else,
  // so the confirmations are the same ones by construction.
  const dragBlocked = commitDragBlocked(commitFilter, !!status?.operation);

  const dragSelection = (c: CommitSummary): CommitSummary[] =>
    selectedShas.has(c.sha) && selectedShas.size >= 2
      ? rows.filter((x) => selectedShas.has(x.sha))
      : [c];

  const handleCommitDragStart = (c: CommitSummary, e: React.DragEvent) => {
    if (dragBlocked || !activeRepoPath) {
      e.preventDefault();
      return;
    }
    const moving = dragSelection(c);
    commitDrag.begin({ repoPath: activeRepoPath, commits: moving });
    e.dataTransfer.effectAllowed = "copyMove";
    e.dataTransfer.setData(COMMIT_DRAG_MIME, moving.map((x) => x.sha).join("\n"));
    const ghost = document.createElement("div");
    ghost.className = styles.commitDragGhost;
    ghost.textContent =
      moving.length === 1
        ? (c.message.split(/\r?\n/, 1)[0] ?? c.short_sha)
        : `${moving.length} commits`;
    setDragGhost(e.dataTransfer, ghost, 12, 12);
  };

  const commitDropAt = (c: CommitSummary, e: React.DragEvent): CommitDrop | null => {
    const drag = commitDrag.current();
    if (!drag || drag.repoPath !== activeRepoPath || dragBlocked) return null;
    const box = e.currentTarget.getBoundingClientRect();
    return resolveCommitDrop(
      rows,
      drag.commits.map((x) => x.sha),
      c.sha,
      commitDropZone(e.clientY, box.top, box.height)
    );
  };

  const handleCommitDragOver = (c: CommitSummary, e: React.DragEvent) => {
    const drop = commitDropAt(c, e);
    if (!drop) {
      setDropHint((h) => (h?.sha === c.sha ? null : h));
      return;
    }
    // A refusal still takes the drop, so that it can say why.
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const box = e.currentTarget.getBoundingClientRect();
    const hint = drop.kind === "refused" ? "refused" : commitDropZone(e.clientY, box.top, box.height);
    setDropHint((h) => (h?.sha === c.sha && h.hint === hint ? h : { sha: c.sha, hint }));
  };

  const handleCommitDrop = (c: CommitSummary, e: React.DragEvent) => {
    const drop = commitDropAt(c, e);
    setDropHint(null);
    commitDrag.end();
    if (!drop) return;
    e.preventDefault();
    if (drop.kind === "refused") showError(drop.reason);
    else if (drop.kind === "squash") setSquashFor(drop.commits);
    else {
      setReorderOrder(drop.order);
      setReorderFor(drop.commits);
    }
  };

  useEffect(
    () =>
      commitDrag.onBranchDrop((branch, drag) => {
        if (drag.repoPath !== activeRepoPathRef.current) return;
        setCherryPickBranch(branch);
        setCherryPickFor(drag.commits.slice().reverse());
      }),
    []
  );

  const [sentinel, setSentinel] = useState<HTMLDivElement | null>(null);
  const loadingMoreRef = useRef(loadingMoreCommits);
  useEffect(() => {
    loadingMoreRef.current = loadingMoreCommits;
  }, [loadingMoreCommits]);
  useEffect(() => {
    const node = sentinel;
    if (!node || !hasMoreCommits) return;
    let root: HTMLElement | null = node.parentElement;
    while (root) {
      const oy = getComputedStyle(root).overflowY;
      if (oy === "auto" || oy === "scroll") break;
      root = root.parentElement;
    }
    const obs = new IntersectionObserver(
      (entries) => {
        if (loadingMoreRef.current) return;
        if (entries.some((e) => e.isIntersecting)) void loadMoreCommits();
      },
      { root, rootMargin: "300px", threshold: 0 }
    );
    obs.observe(node);
    return () => obs.disconnect();
  }, [hasMoreCommits, loadMoreCommits, sentinel]);

  // Drive the diff pane from the current selection: a single commit shows its
  // own diff, 2+ commits show the combined range diff (oldest^..newest in
  // display order — the same span the selection covers).
  const applySelectionDiff = (next: Set<string>) => {
    if (next.size <= 1) {
      selectCommit(next.size === 1 ? [...next][0]! : null);
      return;
    }
    // The list is newest-first: the smallest index is the newest commit,
    // the largest the oldest. The range diff runs `oldest^..newest`.
    let newest: CommitSummary | null = null;
    let oldest: CommitSummary | null = null;
    let newestIdx = Infinity;
    let oldestIdx = -1;
    // `rows`, not `filtered`: a search result older than the loaded page is
    // rendered but absent from `filtered`, so scanning that would silently
    // drop it from the selection — blanking the diff pane under highlighted
    // rows, or running a multi-commit op over fewer commits than were
    // selected. `rows === filtered` whenever no search is active.
    rows.forEach((row, i) => {
      if (!next.has(row.sha)) return;
      if (i < newestIdx) {
        newestIdx = i;
        newest = row;
      }
      if (i > oldestIdx) {
        oldestIdx = i;
        oldest = row;
      }
    });
    if (newest && oldest) {
      selectCommitRange({
        from: (oldest as CommitSummary).sha,
        to: (newest as CommitSummary).sha,
        count: next.size,
      });
    } else {
      selectCommit(null);
    }
  };

  const activeRepoPathRef = useRef(activeRepoPath);
  activeRepoPathRef.current = activeRepoPath;

  const handleItemClick = (c: CommitSummary, e: React.MouseEvent) => {
    if (e.shiftKey && anchorSha) {
      // Range select from anchor to clicked row, inclusive, in display
      // order (newest first). Both endpoints must be in the filtered
      // list — if they aren't (filter just changed), fall back to a
      // plain single-select.
      const anchorIdx = rows.findIndex((x) => x.sha === anchorSha);
      const clickIdx = rows.findIndex((x) => x.sha === c.sha);
      if (anchorIdx >= 0 && clickIdx >= 0) {
        const [lo, hi] =
          anchorIdx <= clickIdx
            ? [anchorIdx, clickIdx]
            : [clickIdx, anchorIdx];
        const next = new Set<string>();
        for (let i = lo; i <= hi; i++) next.add(filtered[i].sha);
        setSelectedShas(next);
        applySelectionDiff(next);
        return;
      }
    }
    if (e.ctrlKey || e.metaKey) {
      // Toggle one. Anchor moves to this sha so the user can extend from
      // here on the next shift-click. Compute the next set outside the
      // updater so we can call selectCommit without a state-setter
      // side effect inside another updater.
      const next = new Set(selectedShas);
      if (next.has(c.sha)) next.delete(c.sha);
      else next.add(c.sha);
      setSelectedShas(next);
      setAnchorSha(c.sha);
      applySelectionDiff(next);
      return;
    }
    // Plain click — single select, reset anchor.
    const single = new Set<string>([c.sha]);
    setSelectedShas(single);
    setAnchorSha(c.sha);
    selectCommit(c.sha);
  };

  const handleContextMenu = (
    c: CommitSummary,
    x: number,
    y: number,
    _e: React.MouseEvent
  ) => {
    // If the right-clicked commit isn't already in the multi-selection,
    // collapse the selection onto just this commit before opening the
    // menu — users expect the menu's actions to operate on what they're
    // pointing at.
    let activeSel: Set<string>;
    if (selectedShas.has(c.sha) && selectedShas.size >= 2) {
      activeSel = selectedShas;
    } else {
      activeSel = new Set<string>([c.sha]);
      setSelectedShas(activeSel);
      setAnchorSha(c.sha);
      selectCommit(c.sha);
    }
    const snapshot =
      activeSel.size >= 2
        ? // newest-first display order; we'll log-order it when an
          // action fires
          rows.filter((x) => activeSel.has(x.sha))
        : [c];
    setCtx({ commit: c, x, y, selection: snapshot });
  };

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      console.warn("[CommitList] clipboard write failed", e);
    }
  };

  const handleOpenAtSha = async (sha: string) => {
    if (!activeRepoPath) return;
    try {
      const remotes = await api.listRemotes(activeRepoPath);
      const target = remotes.find((r) => r.web_url);
      if (!target?.web_url) {
        showError("No remote with a browsable URL.");
        return;
      }
      // Hosts vary: github/gitlab/gitea/codeberg/forgejo all use /commit/<sha>;
      // bitbucket uses /commits/<sha>. github also works with /commit/. Stick
      // with /commit/ as the safest generic.
      await openUrl(`${target.web_url}/commit/${sha}`);
    } catch (e) {
      showGitError(e);
    }
  };

  const handleRevertNew = async (c: CommitSummary) => {
    if (!activeRepoPath) return;
    const ok = window.confirm(
      `Revert commit ${c.short_sha} by creating a new inverse commit?`
    );
    if (!ok) return;
    try {
      const prevHead = await api.currentHeadSha(activeRepoPath);
      await api.revertCreateCommit(activeRepoPath, c.sha, null);
      await refreshAll();
      setUndoTargetSha(prevHead);
      setUndoMessage(`Created a revert commit for ${c.short_sha}`);
    } catch (e) {
      showGitError(e);
    }
  };

  const handleCheckoutSha = async (c: CommitSummary) => {
    if (!activeRepoPath) return;
    if (
      prefs.confirm_checkout_commit &&
      !window.confirm(
        `Checkout commit ${c.short_sha} into a detached HEAD? Your branch ref won't move.`
      )
    ) {
      return;
    }
    try {
      await api.checkoutSha(activeRepoPath, c.sha);
      await refreshAll();
    } catch (e) {
      // A dirty tree makes git refuse the checkout. Offer to carry the
      // changes onto the checked-out commit through a stash.
      if (
        isLocalOverwriteError(e) &&
        window.confirm(
          `Your uncommitted changes would be overwritten by checking out ${c.short_sha}. ` +
            `Stash them and carry them onto the commit?`
        )
      ) {
        try {
          const result = await api.checkoutShaStashed(activeRepoPath, c.sha);
          await refreshAll();
          if (result.outcome === "carried_with_conflicts") {
            showError(
              `Your changes conflict with ${c.short_sha}. The conflicts are in the Changes list; your original changes are also kept in a stash.`
            );
          }
        } catch (e2) {
          showGitError(e2);
        }
        return;
      }
      showGitError(e);
    }
  };

  const handleCherryPickSingle = async (c: CommitSummary) => {
    if (!activeRepoPath) return;
    const ok = window.confirm(
      `Cherry-pick commit ${c.short_sha} onto the current branch?`
    );
    if (!ok) return;
    try {
      await api.cherryPickCommit(activeRepoPath, c.sha, null);
      await refreshAll();
    } catch (e) {
      showGitError(e);
    }
  };

  const handleUndo = async () => {
    if (!activeRepoPath || !undoTargetSha) return;
    // reset --hard discards uncommitted work — warn when the tree is dirty.
    if (
      status &&
      !status.working_tree_clean &&
      !window.confirm(
        "You have uncommitted changes — undoing will discard them. Continue?"
      )
    ) {
      return;
    }
    try {
      // Exact captured sha, NOT reflog HEAD@{1}: a rebase writes many reflog
      // entries, so HEAD@{1} would land mid-rebase instead of the pre-op tip.
      await api.resetToSha(activeRepoPath, undoTargetSha);
      await refreshAll();
      // If the op was already force-pushed, undoing locally re-diverges from
      // the rewritten remote — re-flag so the banner returns. Harmless when
      // upstream already matches (behind == 0 gates the banner + auto-clears).
      markHistoryRewritten();
    } catch (e) {
      showGitError(e);
    } finally {
      setUndoTargetSha(null);
    }
  };

  // Success toast for the multi-commit ops. Squash/reorder rewrite history —
  // flag it so the persistent force-push banner shows while upstream still
  // holds the pre-rewrite commits.
  const handleMultiOpSuccess = (
    msg: string,
    prevTip: string | null,
    rewrote: boolean
  ) => {
    setUndoTargetSha(prevTip);
    setUndoMessage(msg);
    if (rewrote) markHistoryRewritten();
  };

  // A rewrite that paused on a conflict still deserves its undo offer once
  // the user finishes it. `pendingRewrite` survives the dialog closing; this
  // watches for the operation ending and hands it to the same toast a clean
  // run uses. An abort clears it instead, since the abort already put the
  // branch back.
  const opKind = status?.operation?.kind ?? null;
  const prevOpKind = useRef<string | null>(opKind);
  useEffect(() => {
    const was = prevOpKind.current;
    prevOpKind.current = opKind;
    if (was && !opKind && pendingRewrite) {
      handleMultiOpSuccess(pendingRewrite.label, pendingRewrite.prevTip, true);
      setPendingRewrite(null);
    }
    // handleMultiOpSuccess is stable enough for this: it only closes over
    // setState calls.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opKind, pendingRewrite, setPendingRewrite]);

  // ── Multi-action openers. They translate the snapshot in `ctx.selection`
  // (newest-first display order) into log order, then hand it to the
  // matching dialog. Closing the menu fires before opening the dialog
  // so the popover unmounts cleanly (mirrors the BranchPopover ↔
  // PromptModal pattern).
  const openCherryPickFor = (snapshot: CommitSummary[]) => {
    setCtx(null);
    setCherryPickFor(snapshot.slice().reverse());
  };
  const openSquashFor = (snapshot: CommitSummary[]) => {
    setCtx(null);
    setSquashFor(snapshot.slice().reverse());
  };
  const openReorderFor = (snapshot: CommitSummary[]) => {
    setCtx(null);
    setReorderFor(snapshot.slice().reverse());
  };
  const openRebaseFor = (snapshot: CommitSummary[]) => {
    setCtx(null);
    setRebaseFor(snapshot.slice().reverse());
  };
  const openExportFor = (snapshot: CommitSummary[]) => {
    setCtx(null);
    setExportFor(snapshot.slice().reverse());
  };

  const buildMultiMenu = (sel: CommitSummary[]) => {
    const n = sel.length;
    return [
      {
        label: `Cherry-pick ${n} commits…`,
        onClick: () => openCherryPickFor(sel),
      },
      {
        label: `Squash ${n} commits…`,
        onClick: () => openSquashFor(sel),
      },
      {
        label: `Reorder ${n} commits…`,
        onClick: () => openReorderFor(sel),
      },
      {
        // Squash and reorder are the two shapes people reach for most, so
        // they keep their own entries; this is everything else `rebase -i`
        // can do, including the mixed plans neither of those can express.
        label: `Edit, reword, drop ${n} commits…`,
        onClick: () => openRebaseFor(sel),
      },
      { separator: true } as const,
      {
        label: `Export ${n} commits' files…`,
        onClick: () => openExportFor(sel),
      },
      { separator: true } as const,
      {
        label: `Copy ${n} SHAs`,
        onClick: () =>
          handleCopy(
            // Oldest-first in clipboard so pasting into a `git`
            // command preserves apply order.
            sel.slice().reverse().map((c) => c.sha).join("\n")
          ),
      },
    ];
  };

  // Amend is only offered on the tip commit (rewriting anything deeper needs
  // an interactive rebase). Prefills CommitArea via the same one-shot draft
  // Undo uses, then flips RepoContext.amending; CommitArea does the rest.
  const handleAmendTip = (c: CommitSummary) => {
    const split = splitCommitBody(c.body);
    setPendingCommitDraft({
      summary: c.message.split(/\r?\n/, 1)[0] ?? "",
      description: split.description,
      coAuthors: split.coAuthors.map(formatCoAuthor).join("\n"),
    });
    if (activeRepoPath) {
      amendTargetRef.current = { path: activeRepoPath, sha: c.sha };
    }
    setAmending(true);
    setTab("changes");
  };

  const openCreateTag = (c: CommitSummary) => {
    if (!activeRepoPath) return;
    setExistingTags([]);
    api
      .listTags(activeRepoPath)
      .then(setExistingTags)
      .catch(() => setExistingTags([]));
    setCreateTagFor(c);
  };

  // The rules now live in utils/refName so the branch dialogs, which used to
  // validate emptiness only, share them.
  const validateTagName = (raw: string): string | null =>
    validateRefName(
      raw,
      "tag",
      existingTags.map((t) => t.name)
    );

  const handleCreateTag = async (name: string) => {
    const target = createTagFor;
    setCreateTagFor(null);
    if (!activeRepoPath || !target) return;
    try {
      await api.createTag(activeRepoPath, name.trim(), target.sha);
      await refreshAll();
    } catch (e) {
      showGitError(e);
    }
  };

  // Push one tag to origin (or the only remote). A remote tag of the same
  // name elsewhere comes back typed and opens the force-push confirm.
  const handlePushTag = async (name: string) => {
    if (!activeRepoPath) return;
    const path = activeRepoPath;
    try {
      const remotes = await api.listRemotes(path);
      const remote = remotes.find((r) => r.name === "origin")?.name ?? remotes[0]?.name;
      if (!remote) {
        showError("This repository has no remote to push the tag to.");
        return;
      }
      await api.pushTag(path, remote, name);
      showInfo(`Pushed tag ${name} to ${remote}.`);
    } catch (e) {
      const parsed = parseAppError(e);
      if (parsed.kind === "tag_exists_on_remote") setPushTagConflict(parsed);
      else showGitError(e);
    }
  };

  const buildTagMenuItems = (c: CommitSummary) => {
    const items: ContextMenuItem[] = [
      {
        label: "Create tag…",
        onClick: () => openCreateTag(c),
      },
    ];
    if (c.tags.length === 1) {
      const name = c.tags[0];
      items.push({
        label: `Push tag ${name}`,
        onClick: () => void handlePushTag(name),
      });
      items.push({
        label: `Delete tag ${name}…`,
        danger: true,
        onClick: () => setDeleteTagTarget({ name, shortSha: c.short_sha }),
      });
    } else if (c.tags.length > 1) {
      items.push({
        label: "Push tag",
        submenu: c.tags.map((name) => ({
          label: name,
          onClick: () => void handlePushTag(name),
        })),
      });
      items.push({
        label: "Delete tag",
        danger: true,
        submenu: c.tags.map((name) => ({
          label: `${name}…`,
          danger: true,
          onClick: () => setDeleteTagTarget({ name, shortSha: c.short_sha }),
        })),
      });
    }
    return items;
  };

  // "Reset to commit…" is offered only when it can't strand remote state:
  // on a branch, not the tip, and every commit that would be undone is
  // unpushed (exact via unpushedShas) — or the branch has no upstream at
  // all. The list is date-ordered so slice(0, idx) is approximate in
  // merge-heavy histories, but mixed reset never loses work either way.
  const canResetTo = (c: CommitSummary): boolean => {
    if (status?.detached_head) return false;
    const idx = commits.findIndex((x) => x.sha === c.sha);
    if (idx <= 0) return false;
    if (!status?.upstream) return true;
    return commits.slice(0, idx).every((x) => unpushedShas.has(x.sha));
  };

  const handleResetToCommit = async (c: CommitSummary) => {
    if (!activeRepoPath) return;
    const idx = commits.findIndex((x) => x.sha === c.sha);
    const removed = Math.max(idx, 1);
    const dirtyNote = status?.working_tree_clean
      ? ""
      : "\n\nYou have uncommitted changes — they stay in place, but the undone commits' edits will mix in with them.";
    const ok = window.confirm(
      `Reset ${status?.current_branch ?? "the branch"} to ${c.short_sha}?\n\nThe ${removed} newer commit${removed === 1 ? "" : "s"} will be undone; their changes come back as unstaged edits (nothing is deleted).${dirtyNote}`
    );
    if (!ok) return;
    try {
      await api.resetToCommit(activeRepoPath, c.sha);
      // The undone commits' diffs just landed as unstaged edits — show them.
      setTab("changes");
      await refreshAll();
    } catch (e) {
      showGitError(e, { prefix: "Couldn't reset" });
    }
  };

  const buildSingleMenu = (c: CommitSummary) => [
    {
      label: "Open in browser at commit",
      onClick: () => handleOpenAtSha(c.sha),
    },
    { separator: true } as const,
    {
      label: "Copy SHA",
      onClick: () => handleCopy(c.sha),
      shortcut: c.short_sha,
    },
    {
      label: "Copy short SHA",
      onClick: () => handleCopy(c.short_sha),
    },
    {
      label: "Copy commit message",
      onClick: () => handleCopy(c.message),
    },
    { separator: true } as const,
    ...(c.sha === commits[0]?.sha && !status?.detached_head
      ? [
          {
            label: "Amend commit…",
            onClick: () => handleAmendTip(c),
          },
        ]
      : []),
    ...buildTagMenuItems(c),
    { separator: true } as const,
    {
      label: "Create branch from this commit…",
      onClick: () => requestCreateBranch(c.sha, `Commit ${c.short_sha}`),
    },
    {
      label: "Checkout commit (detached HEAD)",
      onClick: () => handleCheckoutSha(c),
    },
    {
      label: "Cherry-pick",
      onClick: () => handleCherryPickSingle(c),
    },
    {
      label: "Export changed files…",
      onClick: () => openExportFor([c]),
    },
    { separator: true } as const,
    ...(canResetTo(c)
      ? [
          {
            label: "Reset to this commit…",
            onClick: () => handleResetToCommit(c),
          },
        ]
      : []),
    {
      label: "Revert (new commit)",
      onClick: () => handleRevertNew(c),
    },
    {
      label: "Revert (rewrite history) ↯",
      danger: true,
      onClick: () => {
        setForceRevertTarget(c);
        setForceRevertOpen(true);
      },
    },
  ];

  return (
    <>
      <div className={styles.filterRow}>
        <input
          ref={filterRef}
          className={styles.filterInput}
          placeholder="Search commits — message, body, SHA, author, ref"
          value={commitFilter}
          onChange={(e) => setCommitFilter(e.target.value)}
          spellCheck={false}
        />
        {searching && (
          <Loader2
            className={`${styles.spin} ${styles.searchSpinner}`}
            size={14}
            strokeWidth={1.8}
            aria-label="Searching"
          />
        )}
      </div>
      {searchActive && (
        <div className={styles.searchBar}>
          <span className={styles.searchCount}>
            {searching && !searchPage
              ? "Searching all history…"
              : searchPage
              ? searchPage.total > searchPage.commits.length
                ? // Don't advertise a total the list cannot reach. The
                  // sentinel is disabled during search, so these rows are
                  // all there is until the query narrows.
                  `Showing ${searchPage.commits.length} of ${searchPage.total}${
                    searchPage.truncated ? "+" : ""
                  } matches — narrow the search to see the rest`
                : `${searchPage.total}${searchPage.truncated ? "+" : ""} ${
                    searchPage.total === 1 ? "match" : "matches"
                  } in full history`
              : `${filtered.length} in the loaded page`}
          </span>
          <label
            className={styles.searchToggle}
            title="Also search what each commit changed (git log -S). Slower: it diffs every commit it walks."
          >
            <input
              type="checkbox"
              checked={searchContents}
              onChange={(e) => setSearchContents(e.target.checked)}
            />
            File contents
          </label>
        </div>
      )}
      {searchActive && searchPage?.truncated && (
        <div className={styles.searchNote}>
          Stopped after {searchPage.total} matches — narrow the search to see
          older ones.
        </div>
      )}
      {searchError && (
        <div className={styles.searchNote}>Search failed: {searchError}</div>
      )}
      {prefs.hint_mode && searchActive && (
        <code className={styles.searchHint} title="hint mode">
          {`git log --grep="${commitFilter.trim()}" -i --fixed-strings`}
          {searchContents ? ` -S"${commitFilter.trim()}"` : ""}
        </code>
      )}
      {loadingCommits && <div className={styles.loading}>Loading commits…</div>}
      {!loadingCommits && commitsError && (
        <div className={styles.empty}>
          <div>Error: {commitsError}</div>
          <button
            type="button"
            className={styles.retryBtn}
            onClick={() => void refreshCommits()}
          >
            Retry
          </button>
        </div>
      )}
      {!loadingCommits && !commitsError && rows.length === 0 && (
        <div className={styles.empty}>
          {commitFilter
            ? searching
              ? "Searching…"
              : // Only claim "nothing anywhere" once git has actually
                // looked; before that the honest answer is narrower.
                searchPage
                ? "No matches in this repository's history."
                : "No matches in the loaded commits."
            : "No commits."}
        </div>
      )}
      {!loadingCommits && !commitsError && rows.length > 0 && (
        <div className={styles.list}>
          {rows.map((c, i) => {
            const isInSelection = selectedShas.has(c.sha);
            // Visual rule: the row is "active" if it's in the multi-set
            // OR (when there's no multi-set) it's the single selected
            // sha that drives the diff pane.
            const isActive =
              selectedShas.size >= 2 ? isInSelection : c.sha === selectedSha;
            return (
              <CommitItem
                key={c.sha}
                c={c}
                active={isActive}
                unpushed={unpushedShas.has(c.sha)}
                upstream={status?.upstream ?? null}
                onClick={(e) => handleItemClick(c, e)}
                onContextMenu={(x, y, e) => handleContextMenu(c, x, y, e)}
                showCcBadges={prefs.conventional_commit_badges}
                graph={
                  prefs.commit_graph
                    ? (graphRows?.[i] ?? SOLO_LANE)
                    : null
                }
                graphGutter={graphGutter}
                graphDimmed={!graphRows}
                draggable={!dragBlocked}
                dropHint={dropHint?.sha === c.sha ? dropHint.hint : null}
                onDragStart={(e) => handleCommitDragStart(c, e)}
                onDragEnd={() => {
                  commitDrag.end();
                  setDropHint(null);
                }}
                onDragOver={(e) => handleCommitDragOver(c, e)}
                onDragLeave={() => setDropHint((h) => (h?.sha === c.sha ? null : h))}
                onDrop={(e) => handleCommitDrop(c, e)}
              />
            );
          })}
          {hasMoreCommits && !searchPage && (
            <div className={styles.loadMoreRow} ref={setSentinel}>
              {loadingMoreCommits && (
                <span className={styles.loadingMore}>
                  <Loader2
                    className={styles.spin}
                    size={14}
                    strokeWidth={1.8}
                    aria-hidden="true"
                  />
                  Loading more…
                </span>
              )}
              <button
                type="button"
                className={styles.loadMoreBtn}
                onClick={() => void loadMoreCommits()}
                disabled={loadingMoreCommits}
              >
                Load more — {commits.length} of {totalCommits}
              </button>
            </div>
          )}
        </div>
      )}
      {ctx && (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          onClose={() => setCtx(null)}
          items={
            ctx.selection.length >= 2
              ? buildMultiMenu(ctx.selection)
              : buildSingleMenu(ctx.commit)
          }
        />
      )}
      <ForceRevertDialog
        open={forceRevertOpen}
        target={forceRevertTarget}
        onClose={() => setForceRevertOpen(false)}
        onSuccess={(prevHead, msg) => {
          setUndoTargetSha(prevHead);
          setUndoMessage(msg);
        }}
      />
      <CherryPickCommitsDialog
        open={cherryPickFor !== null}
        commits={cherryPickFor}
        initialBranch={cherryPickBranch}
        onClose={() => {
          setCherryPickFor(null);
          setCherryPickBranch(null);
        }}
        onSuccess={({ prevTip, branch, undoable }) => {
          const n = cherryPickFor?.length ?? 0;
          handleMultiOpSuccess(
            `Cherry-picked ${n} commit${n === 1 ? "" : "s"} onto ${branch}`,
            undoable ? prevTip : null,
            false
          );
        }}
      />
      <SquashCommitsDialog
        open={squashFor !== null}
        commits={squashFor}
        onClose={() => setSquashFor(null)}
        onSuccess={({ prevTip, resultSha }) => {
          const n = squashFor?.length ?? 0;
          handleMultiOpSuccess(
            `Squashed ${n} commits into ${resultSha.slice(0, 7)}`,
            prevTip,
            true
          );
        }}
      />
      <ReorderCommitsDialog
        open={reorderFor !== null}
        commits={reorderFor}
        initialOrder={reorderOrder}
        onClose={() => {
          setReorderFor(null);
          setReorderOrder(null);
        }}
        onSuccess={({ prevTip, resultSha }) => {
          const n = reorderFor?.length ?? 0;
          handleMultiOpSuccess(
            `Reordered ${n} commits — tip is now ${resultSha.slice(0, 7)}`,
            prevTip,
            true
          );
        }}
      />
      <RebaseTodoDialog
        open={rebaseFor !== null}
        commits={rebaseFor ?? []}
        onClose={() => setRebaseFor(null)}
        onSuccess={({ prevTip }) => {
          const n = rebaseFor?.length ?? 0;
          handleMultiOpSuccess(
            `Rewrote ${n} ${n === 1 ? "commit" : "commits"}`,
            prevTip,
            true
          );
        }}
      />
      <ExportChangedFilesDialog
        open={exportFor !== null}
        commits={exportFor}
        onClose={() => setExportFor(null)}
      />
      <PromptModal
        open={createTagFor !== null}
        title="Create a tag"
        message={
          createTagFor
            ? `Annotated tag on ${createTagFor.short_sha} — ${createTagFor.message.split(/\r?\n/, 1)[0]}`
            : undefined
        }
        placeholder="v1.2.3"
        submitLabel="Create tag"
        validate={validateTagName}
        hint={
          prefs.hint_mode
            ? (v) =>
                createTagFor
                  ? `git tag -a -m '' ${v.trim() || "<name>"} ${createTagFor.short_sha}`
                  : null
            : undefined
        }
        onSubmit={handleCreateTag}
        onCancel={() => setCreateTagFor(null)}
      />
      <ConfirmDeleteTagDialog
        open={deleteTagTarget !== null}
        repoPath={activeRepoPath}
        tagName={deleteTagTarget?.name ?? null}
        targetShortSha={deleteTagTarget?.shortSha ?? null}
        onClose={() => setDeleteTagTarget(null)}
        onDone={() => void refreshAll()}
      />
      <PushTagConflictDialog
        repoPath={activeRepoPath}
        conflict={pushTagConflict}
        hintMode={!!prefs.hint_mode}
        onClose={() => setPushTagConflict(null)}
        onDone={(remote, name) => showInfo(`Force pushed tag ${name} to ${remote}.`)}
      />
      <UndoToast
        message={undoMessage}
        onUndo={undoTargetSha ? handleUndo : undefined}
        onDismiss={() => {
          setUndoTargetSha(null);
          setUndoMessage(null);
        }}
      />
    </>
  );
}
