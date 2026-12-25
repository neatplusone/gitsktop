import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, Clipboard } from "lucide-react";
import { openPath } from "@tauri-apps/plugin-opener";
import { api, appErrorMessage } from "../../api";
import { useRepo } from "../../contexts/RepoContext";
import { useToast } from "../../contexts/ToastContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useEffectiveEditor } from "../../hooks/useEffectiveEditor";
import { useAvatarUrlForEmail } from "../../contexts/IdentityAvatarsContext";
import type { FileDiff } from "../../types";
import { Avatar } from "../Avatar/Avatar";
import { ContextMenu, type ContextMenuItem } from "../ContextMenu/ContextMenu";
import { DiffView } from "../DiffView/DiffView";
import { PrivateEmail } from "../PrivateEmail/PrivateEmail";
import { HSplit } from "../Splitter/Splitter";
import { TextBox } from "../TextBox/TextBox";
import { matchesFileFilter } from "../../utils/fileFilter";
import { editorDisplayName } from "../../utils/editorLabels";
import { splitCommitBody } from "../../utils/commitMessage";
import { renderEmojiShortcodes } from "../../utils/emoji";
import { formatAbsolute } from "../../utils/time";
import styles from "./CommitDetail.module.css";
import { joinRepoPath } from "../../utils/path";
import { diffSource } from "../../utils/diffTokens";

// Keep in sync with `.description` max-height in CommitDetail.module.css — the
// "Show more" toggle only appears once the body exceeds this collapsed height.
const DESC_COLLAPSED_MAX = 140;

type CollaboratorRole = "author" | "co-author" | "committer";
interface Collaborator {
  name: string;
  email: string;
  role: CollaboratorRole;
}

const ROLE_LABEL: Record<CollaboratorRole, string> = {
  author: "Author",
  "co-author": "Co-author",
  committer: "Committed by",
};

function statusBadge(f: FileDiff): { label: string; cls: string; title: string } {
  const from = f.old_path ? ` from ${f.old_path}` : "";
  switch (f.status) {
    case "added":
      return { label: "A", cls: styles.statusAdded, title: "Added" };
    case "modified":
      return { label: "M", cls: styles.statusModified, title: "Modified" };
    case "deleted":
      return { label: "D", cls: styles.statusDeleted, title: "Deleted" };
    case "renamed":
      return { label: "R", cls: styles.statusRenamed, title: `Renamed${from}` };
    case "copied":
      // git's copy-detection (-C) flags new content cloned from an existing
      // file. GitHub Desktop colors copies green like additions — match it.
      return { label: "C", cls: styles.statusCopied, title: `Copied${from}` };
    case "type_changed":
      return { label: "T", cls: styles.statusModified, title: "Type changed" };
    default:
      return { label: "?", cls: styles.statusModified, title: "Changed" };
  }
}

function ClipboardIcon() {
  return <Clipboard size={12} strokeWidth={1.5} aria-hidden="true" />;
}

function CheckIcon() {
  return <Check size={12} strokeWidth={1.6} aria-hidden="true" />;
}

function ShaWithCopy({ full, short }: { full: string; short: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(full);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch (e) {
      console.warn("[CommitDetail] clipboard write failed", e);
    }
  };
  return (
    <span className={styles.shaGroup}>
      <span className={styles.sha} title={full}>
        {short}
      </span>
      <button
        type="button"
        className={styles.copyBtn}
        onClick={handleCopy}
        disabled={copied}
        title={copied ? "Copied full SHA" : "Copy full SHA to clipboard"}
        aria-label="Copy commit SHA"
      >
        {copied ? <CheckIcon /> : <ClipboardIcon />}
      </button>
      {copied && <span className={styles.copiedFlash}>Copied</span>}
    </span>
  );
}

export function CommitDetail() {
  const {
    commits,
    selectedSha,
    selectedRange,
    selectedDiff,
    selectedFilePath,
    selectFile,
    loadingDiff,
    diffError,
  } = useRepo();
  const { activeRepoPath } = useWorkspaces();
  const editor = useEffectiveEditor(activeRepoPath);
  const { showError, showGitError } = useToast();
  const avatarFor = useAvatarUrlForEmail();
  const [ctx, setCtx] = useState<{ f: FileDiff; x: number; y: number } | null>(
    null
  );

  const summary = useMemo(
    () => commits.find((c) => c.sha === selectedSha) ?? null,
    [commits, selectedSha]
  );

  const { description, coAuthors } = useMemo(
    () => (summary ? splitCommitBody(summary.body) : { description: "", coAuthors: [] }),
    [summary]
  );

  // Author → co-authors → committer-when-different. Mirrors the participant
  // ordering GitHub Desktop uses for its commit avatar stack.
  const collaborators = useMemo<Collaborator[]>(() => {
    if (!summary) return [];
    const sameEmail = (a: string, b: string) =>
      !!a && !!b && a.toLowerCase() === b.toLowerCase();
    const list: Collaborator[] = [
      { name: summary.author_name, email: summary.author_email, role: "author" },
    ];
    for (const c of coAuthors) {
      list.push({ name: c.name, email: c.email, role: "co-author" });
    }
    const committerIsAuthor = summary.committer_email
      ? sameEmail(summary.committer_email, summary.author_email)
      : summary.committer_name === summary.author_name;
    const committerInCoAuthors = coAuthors.some((c) =>
      sameEmail(c.email, summary.committer_email)
    );
    if (summary.committer_name && !committerIsAuthor && !committerInCoAuthors) {
      list.push({
        name: summary.committer_name,
        email: summary.committer_email,
        role: "committer",
      });
    }
    return list;
  }, [summary, coAuthors]);

  // Only surface the collaborators block when someone beyond the sole author is
  // involved — a plain single-author commit already shows its author in the
  // header, so repeating it would be noise.
  const showCollaborators = collaborators.length > 1;

  const descRef = useRef<HTMLDivElement>(null);
  const [descExpanded, setDescExpanded] = useState(false);
  const [descOverflows, setDescOverflows] = useState(false);
  useLayoutEffect(() => {
    setDescExpanded(false);
    const el = descRef.current;
    // scrollHeight is the full content height regardless of the collapsed
    // max-height clamp, so this check is valid in either expanded state.
    setDescOverflows(!!el && el.scrollHeight > DESC_COLLAPSED_MAX + 4);
  }, [description]);

  const activeFile: FileDiff | null = useMemo(() => {
    if (!selectedDiff || !selectedFilePath) return selectedDiff?.files[0] ?? null;
    return selectedDiff.files.find((f) => f.path === selectedFilePath) ?? null;
  }, [selectedDiff, selectedFilePath]);

  const [fileFilter, setFileFilter] = useState("");
  const allFiles = useMemo(() => selectedDiff?.files ?? [], [selectedDiff]);
  const visibleFiles = useMemo(
    () => allFiles.filter((f) => matchesFileFilter(f.path, f.old_path, fileFilter)),
    [allFiles, fileFilter]
  );

  // Where each of the commit's files sits in the working tree today, null for
  // one that can't be opened. A commit's status can't answer this: a file it
  // modified may have been deleted since. Undefined means not read yet.
  const [worktreeFiles, setWorktreeFiles] = useState<
    Record<string, string | null>
  >({});
  useEffect(() => {
    setWorktreeFiles({});
    if (!activeRepoPath || allFiles.length === 0) return;
    let cancelled = false;
    const paths = allFiles.map((f) => f.path);
    api
      .resolveWorktreeFiles(activeRepoPath, paths)
      .then((resolved) => {
        if (cancelled) return;
        setWorktreeFiles(
          Object.fromEntries(paths.map((p, i) => [p, resolved[i] ?? null]))
        );
      })
      .catch((e) => console.warn("[CommitDetail] resolving files failed", e));
    return () => {
      cancelled = true;
    };
  }, [activeRepoPath, allFiles]);

  // Resolves again rather than trusting the map, which only reflects the
  // moment the commit was selected: a checkout since may have added or removed
  // the file. A file already showing the tooltip stays quiet.
  const openCommitFile = async (path: string) => {
    if (!activeRepoPath || !editor) return;
    try {
      const [target] = await api.resolveWorktreeFiles(activeRepoPath, [path]);
      const knownMissing = worktreeFiles[path] === null;
      setWorktreeFiles((prev) => ({ ...prev, [path]: target ?? null }));
      if (target) {
        await api.openInEditor(editor, target);
      } else if (!knownMissing) {
        showError(`${path} is no longer in the working tree.`);
      }
    } catch (e) {
      showGitError(e);
    }
  };

  const fileTitle = (path: string) => {
    if (worktreeFiles[path] === null) {
      return `${path}\nCan't open: this file is no longer in the working tree`;
    }
    return editor
      ? `${path}\nDouble-click to open the working tree copy`
      : path;
  };

  const fileListPane = (
    <div className={styles.fileList}>
      <div className={styles.fileHeader}>
        Changed files ·{" "}
        {fileFilter
          ? `${visibleFiles.length}/${allFiles.length}`
          : allFiles.length}
      </div>
      {allFiles.length > 0 && (
        <div className={styles.fileFilterRow}>
          <TextBox
            className={styles.fileFilterInput}
            placeholder="Filter files — path"
            value={fileFilter}
            onValueChange={setFileFilter}
            spellCheck={false}
          />
        </div>
      )}
      {allFiles.length > 0 && visibleFiles.length === 0 && (
        <div className={styles.fileEmpty}>No matches.</div>
      )}
      {visibleFiles.map((f) => {
        const b = statusBadge(f);
        const isActive = f.path === activeFile?.path;
        return (
          <div
            key={f.path}
            className={`${styles.fileItem} ${isActive ? styles.fileItemActive : ""}`}
            onClick={() => selectFile(f.path)}
            onDoubleClick={() => void openCommitFile(f.path)}
            onContextMenu={(e) => {
              e.preventDefault();
              setCtx({ f, x: e.clientX, y: e.clientY });
            }}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                selectFile(f.path);
              }
            }}
          >
            <span className={`${styles.statusBadge} ${b.cls}`} title={b.title}>{b.label}</span>
            <span className={styles.fileName} title={fileTitle(f.path)}>
              {f.path}
            </span>
          </div>
        );
      })}
    </div>
  );

  const editorLabel = editorDisplayName(editor);
  const ctxItems: ContextMenuItem[] = ctx
    ? (() => {
        const f = ctx.f;
        const absolutePath = activeRepoPath ? joinRepoPath(activeRepoPath, f.path) : null;
        const deleted = f.status === "deleted";
        const openInEditorLabel = editorLabel
          ? `Open in ${editorLabel}`
          : "Open in external editor";
        return [
          {
            label: openInEditorLabel,
            onClick: () => {
              if (!editor || !absolutePath) return;
              api
                .openInEditor(editor, absolutePath)
                .catch((e) => showError(appErrorMessage(e)));
            },
            disabled: deleted || !editor || !absolutePath,
          },
          {
            label: "Show in your File Manager",
            onClick: () => {
              if (!absolutePath) return;
              openPath(absolutePath).catch((e) => showError(appErrorMessage(e)));
            },
            disabled: deleted || !absolutePath,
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
              navigator.clipboard.writeText(f.path).catch(() => {});
            },
          },
        ];
      })()
    : [];

  const diffPane = (
    <div className={styles.diffWrap}>
      {loadingDiff && <div className={styles.diffLoading}>Loading diff…</div>}
      {!loadingDiff && !activeFile && (
        <div className={styles.diffEmpty}>
          {diffError ? `Couldn't load this commit: ${diffError}` : "No file selected."}
        </div>
      )}
      {!loadingDiff && activeFile && (
        <DiffView
          file={activeFile}
          imagePreview={
            activeRepoPath && selectedSha
              ? selectedRange
                ? {
                    repoPath: activeRepoPath,
                    spec: selectedRange.to,
                    beforeSpec: `${selectedRange.from}^`,
                  }
                : { repoPath: activeRepoPath, spec: selectedSha }
              : undefined
          }
          source={
            activeRepoPath && selectedRange
              ? diffSource.range(activeRepoPath, selectedRange.from, selectedRange.to)
              : undefined
          }
        />
      )}
    </div>
  );

  const shortOf = (sha: string) =>
    commits.find((c) => c.sha === sha)?.short_sha ?? sha.slice(0, 8);

  return (
    <div className={styles.root}>
      {selectedRange && (
        <header className={styles.header}>
          <div className={styles.info}>
            <div className={styles.message}>
              {selectedRange.count} commits combined
            </div>
            <div className={styles.meta}>
              <span className={styles.rangeRefs}>
                {shortOf(selectedRange.from)}…{shortOf(selectedRange.to)}
              </span>
              <span>·</span>
              <span>combined diff of the selected commits</span>
            </div>
          </div>
        </header>
      )}
      {!selectedRange && (
      <>
      <header className={styles.header}>
        <Avatar
          name={summary?.author_name ?? "?"}
          email={summary?.author_email}
          url={avatarFor(summary?.author_email)}
          size={34}
        />
        <div className={styles.info}>
          <div className={styles.message}>
            {summary?.message ? renderEmojiShortcodes(summary.message) : "—"}
          </div>
          <div className={styles.meta}>
            <span>{summary?.author_name}</span>
            {summary?.author_email && (
              <>
                <span>·</span>
                <PrivateEmail>{summary.author_email}</PrivateEmail>
              </>
            )}
            {summary?.sha && summary?.short_sha && (
              <>
                <span>·</span>
                <ShaWithCopy full={summary.sha} short={summary.short_sha} />
              </>
            )}
            {summary?.timestamp &&
              (() => {
                const display = formatAbsolute(summary.timestamp);
                return display ? (
                  <>
                    <span>·</span>
                    <span className={styles.timestamp} title={summary.timestamp}>
                      {display}
                    </span>
                  </>
                ) : null;
              })()}
          </div>
        </div>
      </header>

      {(description || showCollaborators) && (
        <div className={styles.detailMeta}>
          {description && (
            <div className={styles.descriptionWrap}>
              <div
                ref={descRef}
                className={`${styles.description} ${
                  descExpanded ? styles.descriptionExpanded : ""
                }`}
              >
                {renderEmojiShortcodes(description)}
              </div>
              {descOverflows && (
                <button
                  type="button"
                  className={styles.descToggle}
                  onClick={() => setDescExpanded((v) => !v)}
                >
                  {descExpanded ? "Show less" : "Show more"}
                </button>
              )}
            </div>
          )}

          {showCollaborators && (
            <div className={styles.collaborators}>
              {collaborators.map((p) => (
                <div
                  key={`${p.role}:${p.email || p.name}`}
                  className={styles.collaborator}
                >
                  <Avatar
                    name={p.name || p.email || "?"}
                    email={p.email}
                    url={avatarFor(p.email)}
                    size={20}
                  />
                  <span className={styles.collabRole}>{ROLE_LABEL[p.role]}</span>
                  <span className={styles.collabName}>{p.name}</span>
                  {p.email && (
                    <PrivateEmail className={styles.collabEmail}>
                      {p.email}
                    </PrivateEmail>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      </>
      )}

      <div className={styles.splitWrap}>
        <HSplit
          first={fileListPane}
          second={diffPane}
          initialFirstSize={220}
          minFirst={140}
          maxFirst={520}
          storageKey="gitsktop.commitDetail.fileListWidth"
        />
      </div>
      {ctx && (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          onClose={() => setCtx(null)}
          items={ctxItems}
        />
      )}
    </div>
  );
}
