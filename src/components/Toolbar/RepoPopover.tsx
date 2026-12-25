import { useEffect, useMemo, useRef, useState } from "react";
import { Check } from "lucide-react";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useUI } from "../../contexts/UIContext";
import type { Workspace } from "../../types";
import styles from "./RepoPopover.module.css";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import { buildRepoEntries, searchRepos, type RepoHit } from "../../utils/repoSearch";
import { recentHits } from "../../utils/recentRepos";

interface Props {
  anchor: DOMRect;
  onClose: () => void;
}

export function RepoPopover({ anchor, onClose }: Props) {
  const {
    workspaces,
    activeWorkspaceId,
    activeRepoPath,
    openRepo,
    recentRepos,
  } = useWorkspaces();
  const { openClone, openAddLocal, openNewRepo } = useUI();
  const [filter, setFilter] = useState("");
  const ref = useRef<HTMLDivElement | null>(null);

  // Escape and outside-click used to share one effect. Escape moved to the
  // hook for its IME guard; the effect below keeps the click half.
  useEscapeKey(true, onClose);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      if (ref.current && ref.current.contains(t)) return;
      if (t.closest("[data-repo-chip]")) return;
      onClose();
    };
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  const entries = useMemo(() => buildRepoEntries(workspaces), [workspaces]);

  // Same matcher as the Ctrl+K search, so the two agree on what matches.
  // Grouped below in workspace order, so the ranking only orders rows
  // within each workspace here.
  const filtered = useMemo(
    () => searchRepos(entries, filter, activeWorkspaceId),
    [entries, filter, activeWorkspaceId]
  );

  // Only with no filter: once you're typing, the ranked results are what you want.
  const recent = useMemo(
    () =>
      filter.trim()
        ? []
        : recentHits(entries, recentRepos, {
            workspaceId: activeWorkspaceId,
            path: activeRepoPath,
          }),
    [filter, entries, recentRepos, activeWorkspaceId, activeRepoPath]
  );

  const grouped = useMemo(() => {
    const map = new Map<string, { ws: Workspace; items: RepoHit[] }>();
    for (const ws of workspaces) map.set(ws.id, { ws, items: [] });
    for (const e of filtered) {
      const cur = map.get(e.ws.id) ?? { ws: e.ws, items: [] };
      cur.items.push(e);
      map.set(e.ws.id, cur);
    }
    return Array.from(map.values()).filter((g) => g.items.length > 0);
  }, [filtered, workspaces]);

  const handleSelect = async (ws: Workspace, path: string) => {
    await openRepo(ws.id, path);
    onClose();
  };

  const top = anchor.bottom + 4;
  const left = Math.max(8, anchor.left);

  return (
    <div
      ref={ref}
      className={styles.popover}
      style={{ top, left }}
      role="dialog"
      aria-label="Repositories"
    >
      <div className={styles.filterRow}>
        <input
          className={styles.filterInput}
          placeholder="Filter or jump to repository…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          autoFocus
          spellCheck={false}
        />
      </div>
      <div className={styles.list}>
        {filtered.length === 0 ? (
          <div className={styles.empty}>
            {entries.length === 0
              ? "No repositories yet. Use the buttons below to add one."
              : "No matches."}
          </div>
        ) : (
          <>
          {recent.length > 0 && (
            <div>
              <div className={styles.sectionHeader}>
                <span className={styles.workspaceName}>Recent</span>
              </div>
              {recent.map(({ ws, repo, name }) => (
                <button
                  key={`recent/${ws.id}/${repo.path}`}
                  type="button"
                  className={styles.item}
                  onClick={() => handleSelect(ws, repo.path)}
                  title={`${repo.path} (${ws.name})`}
                >
                  <span className={styles.check}>
                    <span
                      className={styles.workspaceDot}
                      style={{ background: ws.color }}
                    />
                  </span>
                  <span className={styles.repoName}>{name}</span>
                  <span className={styles.repoPath}>{repo.path}</span>
                </button>
              ))}
            </div>
          )}
          {grouped.map(({ ws, items }) => (
            <div key={ws.id}>
              <div className={styles.sectionHeader}>
                <span
                  className={styles.workspaceDot}
                  style={{ background: ws.color }}
                />
                <span className={styles.workspaceName}>{ws.name}</span>
              </div>
              {items.map(({ repo, name }) => {
                const isActive =
                  repo.path === activeRepoPath && ws.id === activeWorkspaceId;
                return (
                  <button
                    key={`${ws.id}/${repo.path}`}
                    type="button"
                    className={`${styles.item} ${isActive ? styles.itemActive : ""}`}
                    onClick={() => handleSelect(ws, repo.path)}
                    title={repo.path}
                  >
                    <span className={styles.check}>
                      {isActive && (
                        <Check size={12} strokeWidth={1.8} aria-hidden="true" />
                      )}
                    </span>
                    <span className={styles.repoName}>{name}</span>
                    <span className={styles.repoPath}>{repo.path}</span>
                  </button>
                );
              })}
            </div>
          ))}
          </>
        )}
      </div>
      <div className={styles.footer}>
        <button
          type="button"
          className={styles.footerBtn}
          onClick={() => {
            openClone();
            onClose();
          }}
        >
          Clone…
        </button>
        <button
          type="button"
          className={styles.footerBtn}
          onClick={() => {
            openAddLocal();
            onClose();
          }}
        >
          Add local…
        </button>
        <button
          type="button"
          className={styles.footerBtn}
          onClick={() => {
            openNewRepo();
            onClose();
          }}
        >
          Create new…
        </button>
      </div>
    </div>
  );
}
