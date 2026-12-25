import { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../../api";
import type { DiscoveredRepo } from "../../types";
import styles from "./BulkAddDialog.module.css";

interface Props {
  /** Set of canonical absolute paths already registered in the chosen
   *  workspace. Locked rows in the scan result get pre-disabled + tagged. */
  alreadyInWorkspace: Set<string>;
  selectedPaths: Set<string>;
  onSelectedChange: (next: Set<string>) => void;
  disabled?: boolean;
}

export function LocalTab({
  alreadyInWorkspace,
  selectedPaths,
  onSelectedChange,
  disabled,
}: Props) {
  const [parent, setParent] = useState<string>("");
  const [maxDepth, setMaxDepth] = useState<number>(4);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [results, setResults] = useState<DiscoveredRepo[] | null>(null);

  // When the user changes the parent, blow away stale results so the
  // selection doesn't bleed between scans.
  useEffect(() => {
    setResults(null);
    setScanError(null);
    onSelectedChange(new Set());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parent]);

  const handleBrowse = async () => {
    const sel = await openDialog({
      directory: true,
      multiple: false,
      title: "Choose a parent folder to scan",
      defaultPath: parent || undefined,
    });
    if (sel && typeof sel === "string") setParent(sel);
  };

  const handleScan = async () => {
    if (!parent || scanning) return;
    setScanning(true);
    setScanError(null);
    try {
      const list = await api.discoverGitRepos(parent, maxDepth);
      setResults(list);
      // Pre-select everything that isn't already in the workspace.
      const initial = new Set<string>();
      for (const r of list) {
        if (!alreadyInWorkspace.has(r.path)) initial.add(r.path);
      }
      onSelectedChange(initial);
    } catch (e) {
      setScanError(String(e));
    } finally {
      setScanning(false);
    }
  };

  const togglePath = (path: string) => {
    const next = new Set(selectedPaths);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    onSelectedChange(next);
  };

  const selectAll = () => {
    if (!results) return;
    const next = new Set<string>();
    for (const r of results) {
      if (!alreadyInWorkspace.has(r.path)) next.add(r.path);
    }
    onSelectedChange(next);
  };

  const selectNone = () => onSelectedChange(new Set());

  const selectableCount =
    results?.filter((r) => !alreadyInWorkspace.has(r.path)).length ?? 0;

  return (
    <>
      <div className={styles.row}>
        <label className={styles.label} htmlFor="bulk-scan-parent">
          Parent folder to scan
        </label>
        <div className={styles.scanRow}>
          <input
            id="bulk-scan-parent"
            className={styles.input}
            value={parent}
            onChange={(e) => setParent(e.target.value)}
            placeholder="/home/you/Code"
            spellCheck={false}
            disabled={disabled || scanning}
          />
          <button
            type="button"
            className={styles.btn}
            onClick={handleBrowse}
            disabled={disabled || scanning}
          >
            Browse…
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={handleScan}
            disabled={disabled || scanning || !parent}
          >
            {scanning ? "Scanning…" : "Scan"}
          </button>
        </div>
        <div className={styles.helperLine}>
          Depth:{" "}
          <input
            type="number"
            value={maxDepth}
            min={1}
            max={6}
            onChange={(e) => setMaxDepth(Math.max(1, Math.min(6, Number(e.target.value) || 4)))}
            disabled={disabled || scanning}
            style={{ width: 48, fontSize: 11, padding: "1px 4px" }}
          />
          {" "}— `node_modules` / `target` / `.venv` are skipped automatically.
        </div>
      </div>

      {scanError && <div className={styles.warnLine}>{scanError}</div>}

      {results && (
        <div className={styles.row}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <span className={styles.label}>
              {selectedPaths.size} of {selectableCount} selected
              {results.length !== selectableCount && (
                <>
                  {" "}
                  · {results.length - selectableCount} already in workspace
                </>
              )}
            </span>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                className={styles.smallBtn}
                onClick={selectAll}
                disabled={disabled || selectableCount === 0}
              >
                Select all
              </button>
              <button
                type="button"
                className={styles.smallBtn}
                onClick={selectNone}
                disabled={disabled || selectedPaths.size === 0}
              >
                Select none
              </button>
            </div>
          </div>
          {results.length === 0 ? (
            <div className={styles.helperLine}>
              No git repositories found under {parent}.
            </div>
          ) : (
            <div className={styles.localList}>
              {results.map((r) => {
                const locked = alreadyInWorkspace.has(r.path);
                const checked = selectedPaths.has(r.path);
                return (
                  <label
                    key={r.path}
                    className={`${styles.localRow} ${locked ? styles.localRowDisabled : ""}`}
                  >
                    <input
                      type="checkbox"
                      className={styles.checkbox}
                      checked={checked}
                      onChange={() => togglePath(r.path)}
                      disabled={disabled || locked}
                    />
                    <div className={styles.localMain}>
                      <span className={styles.localPath} title={r.path}>
                        {r.path}
                      </span>
                      <span className={styles.localSub}>
                        {r.head_ref && <span>HEAD: {r.head_ref}</span>}
                        {r.origin_url && <span>origin: {r.origin_url}</span>}
                        {r.is_bare && <span className={styles.tag}>bare</span>}
                        {r.is_worktree && (
                          <span className={styles.tag}>worktree</span>
                        )}
                        {locked && (
                          <span className={styles.tag}>in workspace</span>
                        )}
                      </span>
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </div>
      )}

      {!results && !scanning && !scanError && (
        <div className={styles.helperLine}>
          Pick a parent folder and click <strong>Scan</strong>. Detected git
          repos will appear with checkboxes.
        </div>
      )}
    </>
  );
}
