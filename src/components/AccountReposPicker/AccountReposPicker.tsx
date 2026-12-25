import { useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { RemoteRepoSummary } from "../../types";
import styles from "./AccountReposPicker.module.css";

/// Single-select: one Clone button per row (used by CloneDialog).
/// Multi-select: checkbox per row + select-all/none footer (used by
/// BulkAddDialog's From-account tab).
export type AccountReposPickerMode =
  | {
      kind: "single";
      onClone: (repo: RemoteRepoSummary) => void;
      cloneDisabled?: (repo: RemoteRepoSummary) => boolean;
      cloneTitle?: (repo: RemoteRepoSummary) => string;
    }
  | {
      kind: "multi";
      /** Set of clone_url values currently selected. clone_url is unique per
       *  repo and stable across re-fetches, unlike full_name (which can clash
       *  if two distinct hosts return the same `owner/repo`). */
      selected: Set<string>;
      onToggle: (repo: RemoteRepoSummary) => void;
      onSelectAll: (repos: RemoteRepoSummary[]) => void;
      onSelectNone: () => void;
      /** When set, rows whose `clone_url` is in this set render disabled with
       *  the given hint (e.g. "Already in workspace"). */
      lockedUrls?: Set<string>;
      lockedHint?: string;
    };

interface Props {
  /** Unique key per identity — when this changes, the picker resets its filter
   *  and visibility toggles so the user starts fresh per-account. */
  identityKey: string;
  host: string;
  list: RemoteRepoSummary[] | undefined;
  loading: boolean;
  error: string | null;
  /** When non-null, render this slot below the filter row instead of the
   *  default error line. Used by CloneDialog to swap the bare error for a
   *  full auth-recovery surface. */
  errorSlot?: React.ReactNode;
  onRefresh: () => void;
  disabled?: boolean;
  mode: AccountReposPickerMode;
  /** Optional element rendered above the list (e.g. selection summary in
   *  the bulk dialog). */
  headerSlot?: React.ReactNode;
}

export function AccountReposPicker({
  identityKey,
  host,
  list,
  loading,
  error,
  errorSlot,
  onRefresh,
  disabled,
  mode,
  headerSlot,
}: Props) {
  const [filter, setFilter] = useState("");
  const [hideForks, setHideForks] = useState(false);
  const [hideArchived, setHideArchived] = useState(true);

  // Reset filters when the active account changes so switching tabs in a
  // multi-account dialog doesn't carry over a stale query.
  useEffect(() => {
    setFilter("");
    setHideForks(false);
    setHideArchived(true);
  }, [identityKey]);

  const filtered = useMemo(() => {
    if (!list) return [] as RemoteRepoSummary[];
    const q = filter.trim().toLowerCase();
    return list.filter((r) => {
      if (hideForks && r.fork) return false;
      if (hideArchived && r.archived) return false;
      if (!q) return true;
      return (
        r.full_name.toLowerCase().includes(q) ||
        (r.description ?? "").toLowerCase().includes(q)
      );
    });
  }, [list, filter, hideForks, hideArchived]);

  const totalUnfiltered = list?.length ?? 0;
  const filteredCount = filtered.length;

  const isMulti = mode.kind === "multi";
  const lockedUrls = isMulti ? mode.lockedUrls : undefined;
  const lockedHint = isMulti ? mode.lockedHint : undefined;
  const selected = isMulti ? mode.selected : null;

  const selectableFiltered = useMemo(() => {
    if (!isMulti) return filtered;
    return lockedUrls
      ? filtered.filter((r) => !lockedUrls.has(r.clone_url))
      : filtered;
  }, [filtered, isMulti, lockedUrls]);

  const selectedCount = useMemo(() => {
    if (!selected) return 0;
    let n = 0;
    for (const r of selectableFiltered) {
      if (selected.has(r.clone_url)) n++;
    }
    return n;
  }, [selectableFiltered, selected]);

  const allSelected =
    selectableFiltered.length > 0 && selectedCount === selectableFiltered.length;

  return (
    <div className={styles.wrap}>
      <div className={styles.filterRow}>
        <input
          type="text"
          className={styles.input}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={`Filter ${host} repositories…`}
          spellCheck={false}
          disabled={disabled}
        />
        <div className={styles.filterToggles}>
          <button
            type="button"
            className={`${styles.toggleBtn} ${hideForks ? styles.toggleBtnActive : ""}`}
            onClick={() => setHideForks((v) => !v)}
            disabled={disabled}
            title={hideForks ? "Showing only non-forks" : "Hide forks"}
          >
            Hide forks
          </button>
          <button
            type="button"
            className={`${styles.toggleBtn} ${hideArchived ? styles.toggleBtnActive : ""}`}
            onClick={() => setHideArchived((v) => !v)}
            disabled={disabled}
            title={
              hideArchived ? "Showing only active repos" : "Hide archived"
            }
          >
            Hide archived
          </button>
        </div>
        <button
          type="button"
          className={styles.btn}
          onClick={onRefresh}
          disabled={disabled || loading}
          title={`Reload repositories from ${host}`}
        >
          <RefreshCw
            size={12}
            className={loading ? styles.refreshSpinning : ""}
            style={{ marginRight: 6, verticalAlign: -2 }}
          />
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {loading && (
        <div>
          <div
            className={`${styles.progressBar} ${styles.progressBarIndeterminate}`}
            role="progressbar"
            aria-label={`Loading repositories from ${host}`}
          >
            <div className={styles.progressFill} />
          </div>
          <div className={styles.busy}>
            Fetching repositories from {host}…
          </div>
        </div>
      )}

      {error && (errorSlot ?? <div className={styles.error}>{error}</div>)}

      {headerSlot}

      {isMulti && list && filteredCount > 0 && (
        <div className={styles.selectAllRow}>
          <span>
            {selectedCount} of {selectableFiltered.length} selected
            {filteredCount !== totalUnfiltered && (
              <> · {filteredCount} of {totalUnfiltered} shown</>
            )}
          </span>
          <div className={styles.selectAllActions}>
            <button
              type="button"
              className={styles.linkBtn}
              onClick={() => mode.onSelectAll(selectableFiltered)}
              disabled={disabled || allSelected || selectableFiltered.length === 0}
            >
              Select all
            </button>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              className={styles.linkBtn}
              onClick={() => mode.onSelectNone()}
              disabled={disabled || selectedCount === 0}
            >
              Select none
            </button>
          </div>
        </div>
      )}

      {!loading && !error && list && filteredCount === 0 && (
        <div className={styles.empty}>
          {totalUnfiltered === 0
            ? `No repositories visible to this account on ${host}.`
            : "No repositories match the filter."}
        </div>
      )}

      <div className={styles.list}>
        {filtered.map((r) => {
          const locked = lockedUrls?.has(r.clone_url) ?? false;
          const isSelected = selected?.has(r.clone_url) ?? false;
          const rowLabel = (
            <div
              className={`${styles.rowLabel} ${locked ? styles.rowLabelDisabled : ""}`}
            >
              <div className={styles.name}>
                {r.full_name}
                {r.private && <span className={styles.badge}>private</span>}
                {r.fork && <span className={styles.badgeMuted}>fork</span>}
                {r.archived && (
                  <span className={styles.badgeMuted}>archived</span>
                )}
                {locked && lockedHint && (
                  <span className={styles.badgeMuted}>{lockedHint}</span>
                )}
              </div>
              {r.description && (
                <div className={styles.desc}>{r.description}</div>
              )}
            </div>
          );
          if (isMulti) {
            const checkboxId = `arp-${identityKey}-${r.clone_url}`;
            return (
              <div key={r.clone_url} className={styles.row}>
                <input
                  id={checkboxId}
                  type="checkbox"
                  className={styles.rowCheckbox}
                  checked={isSelected}
                  onChange={() => mode.onToggle(r)}
                  disabled={disabled || locked}
                />
                <label htmlFor={checkboxId} style={{ minWidth: 0, flex: 1 }}>
                  {rowLabel}
                </label>
              </div>
            );
          }
          const singleMode = mode as Extract<
            AccountReposPickerMode,
            { kind: "single" }
          >;
          const cloneDisabled =
            disabled || (singleMode.cloneDisabled?.(r) ?? false);
          return (
            <div key={r.clone_url} className={styles.row}>
              {rowLabel}
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={cloneDisabled}
                onClick={() => singleMode.onClone(r)}
                title={singleMode.cloneTitle?.(r) ?? `Clone ${r.full_name}`}
              >
                Clone
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
