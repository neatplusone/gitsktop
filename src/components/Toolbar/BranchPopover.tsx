import { commitDrag } from "../../utils/commitDrag";
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Unlink } from "lucide-react";
import { trackingMarker } from "../../utils/trackingMarker";
import { api } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useRepo } from "../../contexts/RepoContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { ContextMenu } from "../ContextMenu/ContextMenu";
import type { BranchInfo } from "../../types";
import { displayTime, formatAbsolute } from "../../utils/time";
import { fuzzyMatch } from "../../utils/fuzzy";
import { FuzzyHighlight } from "../FuzzyHighlight/FuzzyHighlight";
import styles from "./BranchPopover.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";

interface Props {
  anchor: DOMRect;
  onClose: () => void;
  /** Fires when the user clicks "+ Create new branch…" (or the
   * create-from-filter CTA, which passes the typed text as `seed`).
   * Parent should open its own PromptModal — keeping the create dialog at
   * a higher level lets BranchPopover unmount cleanly so the two never
   * overlap. */
  onCreateNew: (seed?: string) => void;
  /** Fires when the user picks "Rename…" from the right-click menu. Parent
   * lifts the rename PromptModal for the same overlap reason. */
  onRequestRename: (current: string) => void;
  /** Fires when the user picks "Delete…". Parent lifts the
   * ConfirmDeleteBranchDialog (same modal-overlap reason as create/rename). */
  onRequestDelete: (branch: BranchInfo) => void;
  /** Fires when the user switches with uncommitted changes. Parent
   * consults the branch_switch_dirty_strategy pref: "ask" opens the
   * lifted SwitchBranchDialog, the always-* strategies run directly.
   * `target` is the local short name to switch to. */
  onRequestDirtySwitch: (target: string) => void;
  /** Fires when the user picks "Merge into <current>…". Parent lifts the
   * MergeDialog (preflight + merge/squash choice) for the overlap reason.
   * `branchName` is the branch to merge in (local name or `<remote>/<name>`). */
  onRequestMerge: (branchName: string) => void;
  /** Fires when the user picks "Rebase <current> onto…". Parent confirms
   * (with the replay count) and runs it; a conflict pauses for the existing
   * continue/abort surface. `branchName` is the branch to rebase onto. */
  onRequestRebase: (branchName: string) => void;
}

export function BranchPopover({
  anchor,
  onClose,
  onCreateNew,
  onRequestRename,
  onRequestDelete,
  onRequestDirtySwitch,
  onRequestMerge,
  onRequestRebase,
}: Props) {
  const [dropBranch, setDropBranch] = useState<string | null>(null);
  const { activeRepoPath } = useWorkspaces();
  const {
    status,
    branches,
    loadingBranches,
    refreshAll,
    refreshBranches,
    changes,
    openCompare,
  } = useRepo();
  const { prefs } = usePreferences();
  void refreshAll;
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ctxRef = useRef<HTMLDivElement | null>(null);
  const [ctx, setCtx] = useState<{ b: BranchInfo; x: number; y: number } | null>(null);
  const [recent, setRecent] = useState<string[]>([]);
  // name → {ahead, behind} vs the current branch, for the row badges.
  const [divergence, setDivergence] = useState<
    Record<string, { ahead: number; behind: number }>
  >({});
  const ref = useRef<HTMLDivElement | null>(null);

  // Current branch as head, so "ahead" reads as what you'd be proposing.
  const compareItem = (b: BranchInfo) => ({
    label: `Compare ${status?.current_branch ?? "HEAD"} with this`,
    disabled: b.is_current,
    onClick: () => {
      onClose();
      openCompare(b.name, status?.current_branch ?? "HEAD");
    },
  });

  useEffect(() => {
    refreshBranches();
  }, [refreshBranches]);

  // Reflog-derived recent-checkout order, for the "Recent" shortcut section.
  // Best-effort — a repo with no reflog just shows no Recent section.
  useEffect(() => {
    if (!activeRepoPath) return;
    let cancelled = false;
    api
      .recentBranches(activeRepoPath, 6)
      .then((r) => !cancelled && setRecent(r))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeRepoPath]);

  // Ahead/behind of each local branch vs the current one, for the row badges.
  // Best-effort and non-blocking — badges just don't render if it fails.
  useEffect(() => {
    const base = status?.current_branch;
    if (!activeRepoPath || !base) {
      setDivergence({});
      return;
    }
    let cancelled = false;
    api
      .branchDivergence(activeRepoPath, base)
      .then((rows) => {
        if (cancelled) return;
        const map: Record<string, { ahead: number; behind: number }> = {};
        for (const r of rows) map[r.name] = { ahead: r.ahead, behind: r.behind };
        setDivergence(map);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeRepoPath, status?.current_branch]);

  // Escape and outside-click used to share one effect. Escape moved to the
  // hook for its IME guard; the effect below keeps the click half.
  useEscapeKey(true, onClose);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      // The right-click menu renders beside the popover, not in it. Closing on
      // its mousedown would unmount it before the click lands on an item.
      if (ctxRef.current?.contains(target)) return;
      if (ref.current && !ref.current.contains(target)) {
        onClose();
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  const q = filter.trim();

  // Fuzzy subsequence match on the branch name, carrying the matched-char
  // positions so the rows can highlight them. Empty query keeps every branch
  // in its natural (name/date) order; a live query ranks by match score.
  const scored = useMemo(() => {
    const out: { b: BranchInfo; positions: number[]; score: number }[] = [];
    for (const b of branches) {
      const m = fuzzyMatch(b.name, q);
      if (m) out.push({ b, positions: m.positions, score: m.score });
    }
    if (q) {
      out.sort((a, b) => b.score - a.score);
    } else if (prefs.branch_sort === "name") {
      out.sort((a, b) =>
        a.b.name.localeCompare(b.b.name, undefined, { sensitivity: "base" })
      );
    } else {
      // Recently active first. Branches with no timestamp sink to the
      // bottom rather than sorting as the epoch.
      out.sort((a, b) => {
        const at = a.b.last_commit_timestamp
          ? Date.parse(a.b.last_commit_timestamp)
          : -Infinity;
        const bt = b.b.last_commit_timestamp
          ? Date.parse(b.b.last_commit_timestamp)
          : -Infinity;
        return bt - at;
      });
    }
    return out;
  }, [branches, q, prefs.branch_sort]);

  const locals = scored.filter((s) => !s.b.is_remote);
  const remotes = scored.filter((s) => s.b.is_remote);
  const matchCount = scored.length;

  // Recent-checkout shortcuts (no filter only): reflog order, intersected with
  // live local branches, current branch dropped (you're already on it).
  const recentItems = useMemo(() => {
    if (q) return [];
    const byName = new Map(
      branches.filter((b) => !b.is_remote).map((b) => [b.name, b])
    );
    const seen = new Set<string>();
    const items: BranchInfo[] = [];
    for (const name of recent) {
      const b = byName.get(name);
      if (b && !b.is_current && !seen.has(name)) {
        seen.add(name);
        items.push(b);
      }
      if (items.length >= 5) break;
    }
    return items;
  }, [recent, branches, q]);

  const handleSwitch = async (b: BranchInfo) => {
    if (!activeRepoPath || b.is_current) {
      onClose();
      return;
    }
    const target = b.is_remote
      ? b.name.replace(/^[^/]+\//, "") // strip remote prefix to get local short name
      : b.name;
    // git refuses to check a branch out in two places at once, and its own
    // message reads like a failure. Saying which worktree already has it
    // turns that into something actionable.
    //
    // This runs BEFORE the dirty-tree bail-out on purpose: having
    // uncommitted changes is the ordinary state, so behind that branch the
    // guard would almost never fire and the user would get git's raw
    // refusal from the stash-and-switch path instead. It is a pure read and
    // needs no clean tree.
    setBusy(b.name);
    setError(null);
    const elsewhere = await api
      .branchCheckedOutElsewhere(activeRepoPath, target)
      .catch(() => null);
    if (elsewhere) {
      setBusy(null);
      setError(
        `"${target}" is already checked out in another worktree (${elsewhere}). ` +
          `A branch can only be checked out in one place at a time — switch to that worktree, or pick a different branch here.`
      );
      return;
    }

    // Dirty tree → the parent decides (ask-dialog or always-* strategy).
    // The popover closes first so the dialog never overlaps it.
    if (changes.length > 0) {
      setBusy(null);
      onClose();
      onRequestDirtySwitch(target);
      return;
    }
    try {
      await api.switchBranch(activeRepoPath, target);
      await refreshAll();
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const handleCopyName = (b: BranchInfo) => {
    void navigator.clipboard.writeText(b.name).catch(() => {});
  };

  // Remote-only branch deletion (`git push <remote> --delete <short>`).
  // Local branches go through the lifted ConfirmDeleteBranchDialog; this
  // covers rows that exist only under the Remote section.
  const handleDeleteRemote = async (b: BranchInfo) => {
    if (!activeRepoPath) return;
    const slash = b.name.indexOf("/");
    if (slash <= 0) return;
    const remote = b.name.slice(0, slash);
    const shortName = b.name.slice(slash + 1);
    const ok = window.confirm(
      `Delete "${shortName}" on ${remote}?\n\nThis removes the branch on the server for everyone using that remote.`
    );
    if (!ok) return;
    setBusy(b.name);
    setError(null);
    try {
      await api.deleteRemoteBranch(activeRepoPath, remote, shortName);
      await refreshBranches();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  // Merge (and squash-merge) run in the lifted MergeDialog — see the
  // Toolbar. The popover just closes and hands the parent the target so the
  // dialog can take focus with its own preflight (modal-overlap pattern).
  const requestMerge = (b: BranchInfo) => {
    onClose();
    onRequestMerge(b.name);
  };

  const requestRebase = (b: BranchInfo) => {
    onClose();
    onRequestRebase(b.name);
  };

  // Delete every local branch fully merged into HEAD in one go (protected
  // names + the current branch are already filtered out by the backend).
  const handlePruneMerged = async () => {
    if (!activeRepoPath) return;
    setError(null);
    let merged: string[];
    try {
      merged = await api.mergedBranches(activeRepoPath);
    } catch (e) {
      setError(String(e));
      return;
    }
    if (merged.length === 0) {
      setError("No merged branches to prune.");
      return;
    }
    const list = merged.map((b) => `  • ${b}`).join("\n");
    const ok = window.confirm(
      `Delete ${merged.length} merged ${merged.length === 1 ? "branch" : "branches"}?\n\n${list}\n\n` +
        `These are fully merged into "${status?.current_branch ?? "the current branch"}", so nothing is lost. The remotes aren't touched.`
    );
    if (!ok) return;
    setBusy("__prune__");
    try {
      for (const name of merged) {
        await api.deleteBranch(activeRepoPath, name, false);
      }
      await refreshBranches();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  // A local-branch row, shared by the Recent and Local sections. `positions`
  // highlights the fuzzy-matched characters (empty in the Recent section,
  // which only shows with no active filter).
  const renderLocalItem = (
    b: BranchInfo,
    positions: number[],
    keyPrefix: string
  ) => (
    <button
      key={`${keyPrefix}/${b.name}`}
      type="button"
      className={`${styles.item} ${b.is_current ? styles.itemCurrent : ""} ${dropBranch === b.name ? styles.itemDropTarget : ""}`}
      disabled={busy !== null}
      onClick={() => handleSwitch(b)}
      onDragOver={(e) => {
        if (!commitDrag.current()) return;
        e.preventDefault();
        setDropBranch(b.name);
      }}
      onDragLeave={() => setDropBranch((n) => (n === b.name ? null : n))}
      onDrop={(e) => {
        if (!commitDrag.current()) return;
        e.preventDefault();
        setDropBranch(null);
        // Opens the cherry-pick dialog aimed at this branch, which does the asking.
        commitDrag.dropOnBranch(b.name);
        onClose();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        setCtx({ b, x: e.clientX, y: e.clientY });
      }}
      title={
        b.is_current
          ? "current branch"
          : prefs.hint_mode
          ? `git switch ${b.name}`
          : `Switch to ${b.name} — right-click for more`
      }
    >
      <span className={styles.check}>
        {b.is_current && (
          <Check size={12} strokeWidth={1.8} aria-hidden="true" />
        )}
      </span>
      <span className={styles.branchName} title={b.name}>
        <FuzzyHighlight text={b.name} positions={positions} />
        {(() => {
          const marker = trackingMarker(b);
          if (!marker) return null;
          return (
            <span
              className={`${styles.trackingMarker} ${
                marker.gone ? styles.trackingMarkerGone : ""
              }`}
              title={marker.title}
              aria-label={marker.title}
            >
              <Unlink size={11} strokeWidth={1.6} aria-hidden="true" />
            </span>
          );
        })()}
      </span>
      {(() => {
        const d = divergence[b.name];
        if (!d || (d.ahead === 0 && d.behind === 0)) return null;
        return (
          <span
            className={styles.diverge}
            title={`${d.ahead} ahead, ${d.behind} behind ${status?.current_branch ?? "current"}`}
          >
            {d.ahead > 0 && <span className={styles.ahead}>↑{d.ahead}</span>}
            {d.behind > 0 && <span className={styles.behind}>↓{d.behind}</span>}
          </span>
        );
      })()}
      {b.upstream && (
        <span
          className={
            b.upstream_gone
              ? `${styles.upstream} ${styles.upstreamGone}`
              : styles.upstream
          }
          title={
            b.upstream_gone
              ? `${b.upstream} no longer exists on the remote — it was probably merged and deleted there. The local branch is safe to delete.`
              : b.upstream
          }
        >
          {b.upstream}
          {b.upstream_gone && " (gone)"}
        </span>
      )}
      {b.last_commit_timestamp && (
        <span
          className={styles.branchTime}
          title={formatAbsolute(b.last_commit_timestamp) ?? undefined}
        >
          {displayTime(b.last_commit_timestamp)}
        </span>
      )}
    </button>
  );

  // Position the popover under the pill, but clamp so it stays on-screen.
  const top = anchor.bottom + 4;
  const left = Math.max(8, anchor.left);

  return (
    <>
      <div
        ref={ref}
        className={styles.popover}
        style={{ top, left }}
        role="dialog"
        aria-label="Branches"
      >
        <div className={styles.filterRow}>
          <input
            className={styles.filterInput}
            placeholder="Filter or jump to branch…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            autoFocus
            spellCheck={false}
          />
        </div>
        <div className={styles.list}>
          {loadingBranches && <div className={styles.loading}>Loading branches…</div>}
          {!loadingBranches && matchCount === 0 && (
            <div className={styles.empty}>
              No branches match.
              {filter.trim() && (
                <button
                  type="button"
                  className={styles.createFromFilterBtn}
                  onClick={() => {
                    onClose();
                    onCreateNew(filter.trim());
                  }}
                  title={
                    prefs.hint_mode
                      ? `git switch -c ${filter.trim()}`
                      : undefined
                  }
                >
                  + Create branch “{filter.trim()}”
                </button>
              )}
            </div>
          )}
          {error && <div className={styles.error}>{error}</div>}
          {!loadingBranches && recentItems.length > 0 && (
            <>
              <div className={styles.sectionHeader}>Recent</div>
              {recentItems.map((b) => renderLocalItem(b, [], "Recent"))}
            </>
          )}
          {!loadingBranches && locals.length > 0 && (
            <>
              <div className={styles.sectionHeader}>Local</div>
              {locals.map(({ b, positions }) =>
                renderLocalItem(b, positions, "L")
              )}
            </>
          )}
          {!loadingBranches && remotes.length > 0 && (
            <>
              <div className={styles.sectionHeader}>Remote</div>
              {remotes.map(({ b, positions }) => {
                const localName = b.name.replace(/^[^/]+\//, "");
                return (
                  <button
                    key={`R/${b.name}`}
                    type="button"
                    className={styles.item}
                    disabled={busy !== null}
                    onClick={() => handleSwitch(b)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setCtx({ b, x: e.clientX, y: e.clientY });
                    }}
                    title={
                      prefs.hint_mode
                        ? `git switch ${localName}`
                        : `Check out as local branch tracking ${b.name} — right-click for more`
                    }
                  >
                    <span className={styles.check}></span>
                    <span className={styles.branchName} title={b.name}>
                      <FuzzyHighlight text={b.name} positions={positions} />
                    </span>
                    {b.last_commit_timestamp && (
                      <span
                        className={styles.branchTime}
                        title={formatAbsolute(b.last_commit_timestamp) ?? undefined}
                      >
                        {displayTime(b.last_commit_timestamp)}
                      </span>
                    )}
                  </button>
                );
              })}
            </>
          )}
        </div>
        <div className={styles.footer}>
          <button
            type="button"
            className={styles.footerBtn}
            onClick={() => {
              onClose();
              onCreateNew();
            }}
          >
            + Create new branch…
          </button>
          <button
            type="button"
            className={styles.footerBtn}
            disabled={busy !== null}
            onClick={handlePruneMerged}
            title="Delete local branches already merged into the current branch"
          >
            Prune merged…
          </button>
        </div>
      </div>
      <div ref={ctxRef} style={{ display: "contents" }}>
        {ctx && !ctx.b.is_remote && (
          <ContextMenu
            x={ctx.x}
            y={ctx.y}
            onClose={() => setCtx(null)}
            items={[
              {
                label: `Merge into ${status?.current_branch ?? "current"}…`,
                onClick: () => requestMerge(ctx.b),
                disabled: ctx.b.is_current || !status?.current_branch,
              },
              {
                label: `Rebase ${status?.current_branch ?? "current"} onto this…`,
                onClick: () => requestRebase(ctx.b),
                disabled: ctx.b.is_current || !status?.current_branch,
              },
              compareItem(ctx.b),
              {
                label: "Rename…",
                onClick: () => {
                  onClose();
                  onRequestRename(ctx.b.name);
                },
              },
              {
                label: "Copy branch name",
                onClick: () => handleCopyName(ctx.b),
              },
              { separator: true },
              {
                label: "Delete…",
                danger: true,
                // Allowed even for the current branch — the delete dialog
                // switches off it first. Lift the dialog to the parent so the
                // popover unmounts cleanly (modal-overlap pattern).
                onClick: () => {
                  onClose();
                  onRequestDelete(ctx.b);
                },
              },
            ]}
          />
        )}
        {ctx && ctx.b.is_remote && (
          <ContextMenu
            x={ctx.x}
            y={ctx.y}
            onClose={() => setCtx(null)}
            items={[
              {
                label: `Merge into ${status?.current_branch ?? "current"}…`,
                onClick: () => requestMerge(ctx.b),
                disabled: !status?.current_branch,
              },
              {
                label: `Rebase ${status?.current_branch ?? "current"} onto this…`,
                onClick: () => requestRebase(ctx.b),
                disabled: !status?.current_branch,
              },
              compareItem(ctx.b),
              {
                label: "Copy branch name",
                onClick: () => handleCopyName(ctx.b),
              },
              { separator: true },
              {
                label: "Delete on remote…",
                danger: true,
                onClick: () => handleDeleteRemote(ctx.b),
              },
            ]}
          />
        )}
      </div>
    </>
  );
}
