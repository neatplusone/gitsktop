import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, RefreshCw, X } from "lucide-react";
import { api, appErrorMessage } from "../../api";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useRepo } from "../../contexts/RepoContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { compareNotices, pickCompareFile } from "../../utils/branchCompare";
import type { BranchCompare, CommitSummary } from "../../types";
import { DiffView } from "../DiffView/DiffView";
import { SearchableDropdown } from "../SearchableDropdown/SearchableDropdown";
import { HSplit } from "../Splitter/Splitter";
import styles from "./CompareView.module.css";

type Pane = "files" | "ahead" | "behind";

function CommitRows({ commits, empty }: { commits: CommitSummary[]; empty: string }) {
  if (commits.length === 0) return <div className={styles.listEmpty}>{empty}</div>;
  return (
    <>
      {commits.map((c) => (
        <div key={c.sha} className={styles.commit} title={c.message}>
          <span className={styles.commitMessage}>{c.message}</span>
          <span className={styles.commitMeta}>
            <code>{c.short_sha}</code> · {c.author_name}
          </span>
        </div>
      ))}
    </>
  );
}

/** Two refs, compared the way a pull request would be. Read-only. */
export function CompareView({ base, head }: { base: string; head: string }) {
  const { activeRepoPath } = useWorkspaces();
  const { branches, commits, status, openCompare, closeCompare } = useRepo();
  const { prefs } = usePreferences();
  const [result, setResult] = useState<BranchCompare | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [pane, setPane] = useState<Pane>("files");
  const [filePath, setFilePath] = useState<string | null>(null);
  const hideWhitespace = prefs.hide_whitespace_in_diffs;
  const generation = useRef(0);

  const load = useCallback(async () => {
    if (!activeRepoPath) return;
    const gen = ++generation.current;
    setLoading(true);
    setError(null);
    try {
      const next = await api.getBranchCompare(activeRepoPath, base, head, hideWhitespace);
      if (gen !== generation.current) return;
      setResult(next);
      setFilePath((cur) =>
        pickCompareFile(next.diff.files.map((f) => f.path), cur)
      );
    } catch (e) {
      if (gen !== generation.current) return;
      // A ref deleted while viewing lands here, with a sentence that says so.
      setResult(null);
      setError(appErrorMessage(e));
    } finally {
      if (gen === generation.current) setLoading(false);
    }
  }, [activeRepoPath, base, head, hideWhitespace]);

  // The tip of history moving covers a commit, pull or branch switch here.
  const tip = commits[0]?.sha;
  useEffect(() => {
    void load();
  }, [load, tip]);

  const options = useMemo(() => {
    const names = branches.map((b) => b.name);
    // A ref outside the list (HEAD when detached, one just deleted) still has
    // to display as the current choice.
    for (const name of [base, head]) if (!names.includes(name)) names.unshift(name);
    return [...new Set(names)].map((name) => ({ value: name, label: name }));
  }, [branches, base, head]);

  const files = result?.diff.files ?? [];
  const activeFile = files.find((f) => f.path === filePath) ?? null;
  const notices = result ? compareNotices(result, base, head) : [];

  const tabs: { id: Pane; label: string }[] = [
    { id: "files", label: `Files ${files.length}` },
    { id: "ahead", label: `Ahead ${result?.ahead_total ?? 0}` },
    { id: "behind", label: `Behind ${result?.behind_total ?? 0}` },
  ];

  const list = (
    <div className={styles.side}>
      <div className={styles.tabs} role="tablist" aria-label="Comparison">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={pane === t.id}
            className={`${styles.tab} ${pane === t.id ? styles.tabActive : ""}`}
            onClick={() => setPane(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className={styles.list}>
        {pane === "files" &&
          (files.length === 0 ? (
            <div className={styles.listEmpty}>No file differences.</div>
          ) : (
            files.map((f) => (
              <button
                key={f.path}
                type="button"
                title={f.path}
                className={`${styles.file} ${f.path === filePath ? styles.fileActive : ""}`}
                onClick={() => setFilePath(f.path)}
              >
                {f.path}
              </button>
            ))
          ))}
        {pane === "ahead" && (
          <CommitRows commits={result?.ahead ?? []} empty={`Nothing on ${head} that isn't on ${base}.`} />
        )}
        {pane === "behind" && (
          <CommitRows commits={result?.behind ?? []} empty={`Nothing on ${base} that isn't on ${head}.`} />
        )}
      </div>
    </div>
  );

  const diff = activeFile && activeRepoPath && result?.merge_base && (
    <DiffView
      file={activeFile}
      imagePreview={{
        repoPath: activeRepoPath,
        spec: result.head_sha,
        beforeSpec: result.merge_base,
      }}
    />
  );

  return (
    <div className={styles.root}>
      <header className={styles.header}>
        <div className={styles.picker}>
          <SearchableDropdown
            ariaLabel="Base branch"
            options={options}
            value={base}
            onChange={(next) => openCompare(next, head)}
          />
        </div>
        <button
          type="button"
          className={styles.iconBtn}
          title="Swap base and head"
          aria-label="Swap base and head"
          onClick={() => openCompare(head, base)}
        >
          <ArrowLeftRight size={14} aria-hidden="true" />
        </button>
        <div className={styles.picker}>
          <SearchableDropdown
            ariaLabel="Head branch"
            options={options}
            value={head}
            onChange={(next) => openCompare(base, next)}
          />
        </div>
        <span className={styles.spacer} />
        {status?.current_branch && head === status.current_branch && (
          <span className={styles.current}>current branch</span>
        )}
        <button
          type="button"
          className={styles.iconBtn}
          title="Refresh"
          aria-label="Refresh"
          disabled={loading}
          onClick={() => void load()}
        >
          <RefreshCw size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={styles.iconBtn}
          title="Close comparison"
          aria-label="Close comparison"
          onClick={closeCompare}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </header>
      {notices.map((n) => (
        <div key={n} className={styles.notice}>
          {n}
        </div>
      ))}
      {error ? (
        <div className={styles.message} role="alert">
          {error}
        </div>
      ) : !result ? (
        <div className={styles.message}>Comparing…</div>
      ) : (
        <div className={styles.body}>
          <HSplit
            first={list}
            second={
              <div className={styles.diff}>
                {diff || <div className={styles.message}>No file selected.</div>}
              </div>
            }
            initialFirstSize={260}
            minFirst={160}
            maxFirst={560}
            storageKey="gitsktop.compareView.listWidth"
          />
        </div>
      )}
    </div>
  );
}
