import { useEffect, useMemo, useState } from "react";
import { api, appErrorMessage } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useToast } from "../../contexts/ToastContext";
import type { Identity, RepoStatus, WorkspaceRepo } from "../../types";
import { Avatar } from "../Avatar/Avatar";
import { PrivateEmail } from "../PrivateEmail/PrivateEmail";
import { RepoVisibilityBadges } from "../RepoVisibilityBadges/RepoVisibilityBadges";
import styles from "./WorkspaceOverview.module.css";
import { basename } from "../../utils/path";
import { operationLabel } from "../../utils/operationLabels";
import { useRepoStatuses } from "../../contexts/RepoStatusesContext";
import { useRepo } from "../../contexts/RepoContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useUI } from "../../contexts/UIContext";
import { findLooseRepos, workspaceDirOnDisk } from "../../utils/workspaceFolder";
import { useOpenWorkspaceFolder } from "../../hooks/useOpenWorkspaceFolder";

/** Dismissal is per workspace *and* per set of loose repositories, so a new
 *  checkout landing loose in the mixed folder brings the nudge back. Browser
 *  storage on purpose: it is a per-machine convenience, not configuration. */
function dismissKey(workspaceId: string) {
  return `gitsktop.looseRepos.dismissed.${workspaceId}`;
}
function readDismissed(workspaceId: string): string | null {
  try {
    return localStorage.getItem(dismissKey(workspaceId));
  } catch {
    return null;
  }
}

function StatusTags({ st }: { st: RepoStatus }) {
  const tags: { label: string; cls: string }[] = [];
  if (st.operation) {
    tags.push({ label: operationLabel(st.operation.kind), cls: styles.tagConflict });
  }
  if (st.has_conflicts) tags.push({ label: "merge conflict", cls: styles.tagConflict });
  if (st.ahead > 0) tags.push({ label: `↑ ${st.ahead} ahead`, cls: styles.tagAhead });
  if (st.behind > 0) tags.push({ label: `↓ ${st.behind} behind`, cls: styles.tagBehind });
  if (!st.working_tree_clean && !st.has_conflicts) {
    tags.push({ label: "uncommitted", cls: styles.tagDirty });
  }
  if (tags.length === 0) tags.push({ label: "clean", cls: styles.tagClean });
  return (
    <>
      {tags.map((t, i) => (
        <span key={i} className={`${styles.tag} ${t.cls}`}>
          {t.label}
        </span>
      ))}
    </>
  );
}

export function WorkspaceOverview() {
  const { activeWorkspace, workspaces, setActiveRepoPath } = useWorkspaces();
  const { queuePull } = useRepo();
  const { showError } = useToast();
  const { prefs } = usePreferences();
  const { openRepoMove } = useUI();
  const openWorkspaceFolder = useOpenWorkspaceFolder();
  const [reposBaseDir, setReposBaseDir] = useState<string | null>(null);
  // Bumped on "Not now" so the render re-reads the dismissal from storage.
  const [, setDismissedTick] = useState(0);
  const [identities, setIdentities] = useState<Identity[]>([]);
  const [bulk, setBulk] = useState<null | "fetch" | "push" | "pull">(null);
  // Shared with the sidebar rather than fetched again here. The two views show
  // the same repositories and used to disagree, because each kept its own
  // copy on its own refresh schedule; the shared cache also means a bulk
  // operation on this screen leaves the sidebar correct without being told.
  const { statuses, loading, refresh: refreshStatuses } = useRepoStatuses();

  const repos = useMemo(
    () => activeWorkspace?.repositories ?? [],
    [activeWorkspace]
  );

  useEffect(() => {
    api.listIdentities().then(setIdentities).catch(() => setIdentities([]));
  }, []);

  useEffect(() => {
    void api.resolveReposBaseDir(prefs.repos_base_dir).then(setReposBaseDir);
  }, [prefs.repos_base_dir]);

  const loose = useMemo(() => {
    if (!activeWorkspace) return [];
    return findLooseRepos(workspaces, reposBaseDir).get(activeWorkspace.id) ?? [];
  }, [workspaces, activeWorkspace, reposBaseDir]);
  const looseSignature = [...loose].sort().join("\u0000");
  const looseDismissed =
    !!activeWorkspace && readDismissed(activeWorkspace.id) === looseSignature;

  // Refresh on arrival. This view only mounts when no repository is selected,
  // so mounting *is* the moment someone came to look — and the most common
  // way to get here is right after doing something in one of these repos.
  // Without it the cards showed whatever the last workspace-change or focus
  // sweep found, which could be minutes old and was the state the user had
  // just changed.
  useEffect(() => {
    void refreshStatuses();
  }, [refreshStatuses]);

  // Resolve the identity a repo commits/pushes as: repo override → workspace
  // default. Returns the identity + whether it differs from the workspace's.
  const identityFor = (r: WorkspaceRepo): { id: Identity | null; override: boolean } => {
    const overrideId = r.identity_override_id;
    const defaultId = activeWorkspace?.default_identity_id ?? null;
    const id = overrideId ?? defaultId;
    return {
      id: id ? identities.find((i) => i.id === id) ?? null : null,
      // An override pointing at the identity the workspace would have chosen
      // anyway is not worth a badge. Badging on the *existence* of an
      // override rather than on a difference put a warning tag on rows that
      // commit exactly as the workspace says they do.
      override: !!overrideId && overrideId !== defaultId,
    };
  };

  const reportFailures = (
    results: PromiseSettledResult<unknown>[],
    verb: string
  ) => {
    const failures = results
      .map((r, i) => ({ r, repo: repos[i]! }))
      .filter((x) => x.r.status === "rejected");
    if (failures.length > 0) {
      const lines = failures.map(
        (f) => `${basename(f.repo.path)}: ${appErrorMessage((f.r as PromiseRejectedResult).reason)}`
      );
      showError(
        `${verb} ${results.length - failures.length} of ${results.length} repos. ` +
          `${failures.length} failed:\n\n${lines.join("\n")}`
      );
    }
  };

  const handleFetchAll = async () => {
    if (!repos.length || bulk) return;
    setBulk("fetch");
    try {
      const results = await Promise.allSettled(
        repos.map((r) => api.fetch(r.path, null))
      );
      reportFailures(results, "Fetched");
    } finally {
      setBulk(null);
      await refreshStatuses();
    }
  };

  const [divergedRepos, setDivergedRepos] = useState<string[]>([]);

  const handlePullAll = async () => {
    if (!repos.length || bulk) return;
    setBulk("pull");
    const diverged: string[] = [];
    try {
      const results = await Promise.allSettled(
        repos.map(async (r) => {
          // Per-repo preconditions, all cheap and all local. These are the
          // valuable part of the fork's version: a bulk pull that stops at
          // the first surprise is worse than no bulk pull, and one that
          // plows through them is worse still.
          const s = await api.getRepoStatus(r.path);
          if (!s.current_branch) {
            throw new Error("detached HEAD — nothing to pull onto");
          }
          if (!s.upstream) {
            throw new Error(
              `${s.current_branch} has no upstream — publish it first`
            );
          }
          if (!s.working_tree_clean) {
            throw new Error(
              "uncommitted changes — pull skipped so nothing gets overwritten"
            );
          }
          // No `behind` shortcut. Those counts are local, so fetch first: on a
          // fresh launch every repo would look up to date. A diverged branch needs
          // a decision, and an unattended sweep is the wrong place to make it.
          await api.fetch(r.path, null);
          const fresh = await api.getRepoStatus(r.path);
          if (fresh.ahead > 0 && fresh.behind > 0) {
            diverged.push(r.path);
            return;
          }
          await api.pull(r.path, null);
        })
      );
      setDivergedRepos(diverged);
      reportFailures(results, "Pulled");
    } finally {
      setBulk(null);
      await refreshStatuses();
    }
  };

  const handlePushAll = async () => {
    if (!repos.length || bulk) return;
    setBulk("push");
    try {
      const results = await Promise.allSettled(
        repos.map(async (r) => {
          const s = await api.getRepoStatus(r.path);
          const branch = s.current_branch;
          if (!branch) throw new Error("detached HEAD — nothing to push");
          // Publish (-u) when there's no upstream yet; else a plain push.
          // --follow-tags like the single-repo Push, so new annotated tags go
          // up too. A tag moved locally still needs its own "Push tag".
          await api.push(r.path, "origin", branch, false, !s.upstream, true);
        })
      );
      reportFailures(results, "Pushed");
    } finally {
      setBulk(null);
      await refreshStatuses();
    }
  };

  if (!activeWorkspace) return null;

  return (
    <div className={styles.wrap}>
      {divergedRepos.length > 0 && (
        <div className={styles.divergedList} role="status">
          <span>Diverged, not pulled. Choose one to pick how to reconcile it:</span>
          {divergedRepos.map((path) => (
            <button
              key={path}
              type="button"
              className={styles.btn}
              onClick={() => {
                setDivergedRepos((list) => list.filter((p) => p !== path));
                setActiveRepoPath(path);
                queuePull(path);
              }}
            >
              {basename(path)}
            </button>
          ))}
        </div>
      )}
      <div className={styles.topbar}>
        <div className={styles.title}>
          {activeWorkspace.name} — overview
        </div>
        <button
          type="button"
          className={styles.btn}
          onClick={() => void openWorkspaceFolder(activeWorkspace)}
          disabled={repos.length === 0}
          title={
            workspaceDirOnDisk(activeWorkspace, reposBaseDir) ??
            "No repositories in this workspace yet"
          }
        >
          Open folder
        </button>
        <button
          type="button"
          className={styles.btn}
          onClick={handleFetchAll}
          disabled={bulk !== null}
        >
          {bulk === "fetch" ? "Fetching…" : "Fetch all"}
        </button>
        <button
          type="button"
          className={styles.btn}
          onClick={handlePullAll}
          disabled={bulk !== null}
          title="Bring every repo whose branch is behind up to date. Repos with uncommitted changes, no upstream, or a detached HEAD are reported and left alone."
        >
          {bulk === "pull" ? "Pulling…" : "Pull all"}
        </button>
        <button
          type="button"
          className={`${styles.btn} ${styles.btnPrimary}`}
          onClick={handlePushAll}
          disabled={bulk !== null}
        >
          {bulk === "push" ? "Pushing…" : "Push all"}
        </button>
      </div>

      {loose.length > 0 && !looseDismissed && (
        <div className={styles.looseBanner} role="status">
          <span className={styles.looseText}>
            {activeWorkspace.folder ? (
              <>
                {loose.length === 1 ? "1 repository" : `${loose.length} repositories`}{" "}
                of this workspace sit loose in <code>{reposBaseDir}</code> rather
                than in its folder, <code>{activeWorkspace.folder}</code>.
              </>
            ) : (
              <>
                {loose.length === 1 ? "1 repository" : `${loose.length} repositories`}{" "}
                of this workspace sit loose in <code>{reposBaseDir}</code>, mixed
                in with other workspaces' repositories. Giving the workspace a
                folder keeps each project's checkouts together.
              </>
            )}
          </span>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={() =>
              openRepoMove({ workspaceId: activeWorkspace.id, paths: loose })
            }
          >
            Move into folder…
          </button>
          <button
            type="button"
            className={styles.btn}
            onClick={() => {
              try {
                localStorage.setItem(dismissKey(activeWorkspace.id), looseSignature);
              } catch {
                // Storage refused: the nudge simply comes back next time.
              }
              setDismissedTick((n) => n + 1);
            }}
          >
            Not now
          </button>
        </div>
      )}

      <div className={styles.sectionRow}>Repositories ({repos.length})</div>

      <div className={styles.grid}>
        {repos.map((r) => {
          const s = statuses[r.path];
          const { id, override } = identityFor(r);
          return (
            <button
              key={r.path}
              type="button"
              className={styles.card}
              onClick={() => setActiveRepoPath(r.path)}
              title={r.path}
            >
              <div className={styles.cardHeader}>
                <span className={styles.cardName}>
                  {r.display_alias ?? basename(r.path)}
                </span>
                <span className={styles.cardHeaderMeta}>
                  <RepoVisibilityBadges path={r.path} />
                  {s?.current_branch && (
                    <span className={styles.branchPill}>
                      {s.current_branch}
                    </span>
                  )}
                </span>
              </div>
              <div className={styles.cardTags}>
                {s ? (
                  <StatusTags st={s} />
                ) : s === null ? (
                  // `null` is a path that could not be read — deleted, moved,
                  // an unplugged drive. Distinct from "not fetched yet", which
                  // must not claim the repository is unavailable.
                  <span className={`${styles.tag} ${styles.tagUnavailable}`}>
                    unavailable
                  </span>
                ) : (
                  <span className={`${styles.tag} ${styles.tagClean}`}>
                    {loading ? "checking…" : "—"}
                  </span>
                )}
              </div>
              {id && (
                <div className={styles.cardIdentity}>
                  <Avatar
                    name={id.display_name}
                    email={id.email}
                    size={18}
                    url={id.display_avatar_url}
                  />
                  <span className={styles.identityName}>{id.display_name}</span>
                  {override && <span className={styles.overrideTag}>override</span>}
                  {/* The class goes on PrivateEmail itself, not on a span
                      inside it. PrivateEmail renders the element that is
                      actually the flex item, so truncation applied to a child
                      never gets the chance to run: the wrapper sizes itself to
                      the full address and overflows the card. */}
                  <PrivateEmail className={styles.identityEmail}>
                    {id.email}
                  </PrivateEmail>
                </div>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
