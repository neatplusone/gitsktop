import { useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import { useUI } from "../../contexts/UIContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useEscapeKey } from "../../hooks/useEscapeKey";
import { isComposingEvent } from "../../utils/ime";
import { buildRepoEntries, searchRepos, type RepoHit } from "../../utils/repoSearch";
import { recentHits } from "../../utils/recentRepos";
import { FuzzyHighlight } from "../FuzzyHighlight/FuzzyHighlight";
import { TextBox } from "../TextBox/TextBox";
import styles from "./GlobalSearch.module.css";

/** Rows rendered per group. A workspace set large enough to pass this is
 *  better narrowed by typing than scrolled. */
const MAX_ROWS = 50;

/**
 * Ctrl+K quick-open, from the titlebar. Searches repositories in every
 * workspace — the one search that does not depend on which view is showing.
 *
 * Results are a list of groups so branches and commits can join as further
 * groups later; keyboard navigation runs over the flattened rows.
 * Only repositories exist today, and the group heading is still shown so the
 * shape is visible before the second group arrives.
 */
export function GlobalSearch() {
  const { globalSearchOpen, closeGlobalSearch } = useUI();
  useEscapeKey(globalSearchOpen, closeGlobalSearch);
  if (!globalSearchOpen) return null;
  // Mounted fresh on every open, so the query and highlight start empty.
  return <GlobalSearchPanel onClose={closeGlobalSearch} />;
}

function GlobalSearchPanel({ onClose }: { onClose: () => void }) {
  const { workspaces, activeWorkspaceId, activeRepoPath, openRepo, recentRepos } =
    useWorkspaces();
  const { openClone, openAddLocal } = useUI();
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  const entries = useMemo(() => buildRepoEntries(workspaces), [workspaces]);
  const hits = useMemo(
    () => searchRepos(entries, query, activeWorkspaceId),
    [entries, query, activeWorkspaceId]
  );
  // Recent first when nothing is typed. Keyboard navigation runs over this flat
  // list, so a repository can appear in both groups as two separate rows.
  const recent = useMemo(
    () =>
      query.trim()
        ? []
        : recentHits(entries, recentRepos, {
            workspaceId: activeWorkspaceId,
            path: activeRepoPath,
          }),
    [query, entries, recentRepos, activeWorkspaceId, activeRepoPath]
  );
  const shownRepos = hits.slice(0, MAX_ROWS);
  const shown = [...recent, ...shownRepos];

  useEffect(() => setHighlight(0), [query]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-row="${highlight}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [highlight]);

  const choose = (hit: RepoHit | undefined) => {
    if (!hit) return;
    onClose();
    void openRepo(hit.ws.id, hit.repo.path);
  };

  // Arrows and Home/End live on the container so they work wherever focus
  // is. Enter is the TextBox's — handling it here too would open twice,
  // since TextBox's preventDefault does not stop propagation.
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (isComposingEvent(e)) return;
    const last = shown.length - 1;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlight((h) => (h >= last ? 0 : h + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => (h <= 0 ? last : h - 1));
    } else if (e.key === "Home" && e.ctrlKey) {
      e.preventDefault();
      setHighlight(0);
    } else if (e.key === "End" && e.ctrlKey) {
      e.preventDefault();
      setHighlight(last);
    }
  };

  const renderRow = (hit: RepoHit, i: number, group: string) => {
    const current =
      hit.ws.id === activeWorkspaceId && hit.repo.path === activeRepoPath;
    return (
      <div
        key={`${group}/${hit.ws.id}/${hit.repo.path}`}
        id={`global-search-row-${i}`}
        data-row={i}
        role="option"
        aria-selected={i === highlight}
        className={`${styles.row} ${i === highlight ? styles.rowActive : ""}`}
        onMouseMove={() => i !== highlight && setHighlight(i)}
        onClick={() => choose(hit)}
        title={hit.repo.path}
      >
        <span
          className={styles.dot}
          style={{ background: hit.ws.color }}
          aria-hidden="true"
        />
        <span className={styles.name}>
          <FuzzyHighlight text={hit.name} positions={hit.positions} />
        </span>
        {current && <span className={styles.current}>current</span>}
        <span className={styles.workspace}>{hit.ws.name}</span>
        <span className={styles.path}>{hit.repo.path}</span>
      </div>
    );
  };

  return (
    <div className={styles.backdrop} onMouseDown={onClose}>
      <div
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-label="Search"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <div className={styles.inputRow}>
          <Search size={14} strokeWidth={1.8} aria-hidden="true" />
          <TextBox
            className={styles.input}
            value={query}
            onValueChange={setQuery}
            onEnter={() => choose(shown[highlight])}
            placeholder="Search repositories in every workspace…"
            autoFocus
            spellCheck={false}
            aria-controls="global-search-results"
            aria-activedescendant={
              shown.length > 0 ? `global-search-row-${highlight}` : undefined
            }
          />
        </div>

        <div
          ref={listRef}
          id="global-search-results"
          className={styles.results}
          role="listbox"
        >
          {entries.length === 0 ? (
            <div className={styles.empty}>
              No repositories yet.{" "}
              <button
                type="button"
                className={styles.link}
                onClick={() => {
                  onClose();
                  openClone();
                }}
              >
                Clone one
              </button>{" "}
              or{" "}
              <button
                type="button"
                className={styles.link}
                onClick={() => {
                  onClose();
                  openAddLocal();
                }}
              >
                add a local one
              </button>
              .
            </div>
          ) : shown.length === 0 ? (
            <div className={styles.empty}>No repository matches “{query}”.</div>
          ) : (
            <>
              {recent.length > 0 && (
                <section>
                  <div className={styles.groupTitle}>Recent</div>
                  {recent.map((hit, i) => renderRow(hit, i, "recent"))}
                </section>
              )}
            <section>
              <div className={styles.groupTitle}>Repositories</div>
              {shownRepos.map((hit, i) => renderRow(hit, recent.length + i, "repo"))}
              {hits.length > shownRepos.length && (
                <div className={styles.more}>
                  +{hits.length - shownRepos.length} more — keep typing to narrow
                </div>
              )}
            </section>
            </>
          )}
        </div>

        <div className={styles.footer}>
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> move
          </span>
          <span>
            <kbd>Enter</kbd> open
          </span>
          <span>
            <kbd>Esc</kbd> close
          </span>
        </div>
      </div>
    </div>
  );
}
