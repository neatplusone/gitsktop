import { invoke } from "@tauri-apps/api/core";
import { homeDir } from "@tauri-apps/api/path";
import { joinRepoPath } from "./utils/path";
import type {
  RecentRepo,
  TutorialState,
  UpdateInfo,
  UpdaterStatus,
  BranchCompare,
  CommitOutcome,
  HookBypass,
  CurrentPr,
  PrCheckout,
  PrChecks,
  PrCreateContext,
  PrEnvelope,
  PrList,
  PullRequest,
  CliIntent,
  ApiAuthFailure,
  AuthMethod,
  BranchInfo,
  CommitDiff,
  CommitSummary,
  CommitSearchPage,
  WorktreeEntry,
  CreateRepoOptions,
  CredentialBackend,
  CredentialStoreStatus,
  DirtySwitchAction,
  DirtySwitchOutcome,
  MergePreflight,
  BranchDivergence,
  SquashMergeResult,
  RebaseResult,
  PrecommitWarnings,
  DetectedDiffTool,
  DetectedEditor,
  DetectedShell,
  DiscoveredRepo,
  DistroFamily,
  EffectiveIdentity,
  ExportReport,
  FileDiff,
  DiscardBackup,
  LfsStatus,
  RepoHooksStatus,
  LfsTrackPreview,
  HunkLineSelection,
  GitAuthFailure,
  GitMissingFailure,
  TagExistsOnRemoteFailure,
  GitProbeStatus,
  GpgSecretKey,
  Identity,
  KeyringRepairResult,
  LinuxDistroInfo,
  PkexecInstallResult,
  MigrationReport,
  NotAGitRepositoryFailure,
  OAuthAppOverrideInput,
  OAuthAppOverrideView,
  OAuthStart,
  OAuthStatus,
  OAuthInvalidGrantFailure,
  OperationKind,
  OwnerOption,
  Preferences,
  ProviderEmail,
  ProviderKind,
  ProviderProfile,
  RemoteInfo,
  MissingRemote,
  RemoteRepoSummary,
  RepoGitUser,
  RepoPathMissingFailure,
  RepoStatus,
  CheckoutInfo,
  ResolvedProvider,
  SequencerOutcome,
  TodoEntry,
  SigningFormat,
  SshSigningKey,
  StashEntry,
  TagInfo,
  UndoneCommit,
  Uuid,
  ValidatedAccount,
  WorkingChange,
  Workspace,
  MovePlan,
  LayoutExportSummary,
  LayoutImportPlan,
  LayoutImportReport,
  TextBlob,
  BranchAccess,
  DefaultBranch,
  ForkPreview,
  ForkResult,
} from "./types";

/// Decode a Tauri-error payload. Most variants serialize as a flat string;
/// `AppError::GitAuth`, `AppError::ApiAuth`, `AppError::OAuthInvalidGrant`,
/// `AppError::RepoPathMissing`, and `AppError::NotAGitRepository` emit
/// structured `{ kind, ... }` objects so the UI can route on them.
export type ParsedAppError =
  | GitAuthFailure
  | ApiAuthFailure
  | OAuthInvalidGrantFailure
  | RepoPathMissingFailure
  | NotAGitRepositoryFailure
  | GitMissingFailure
  | TagExistsOnRemoteFailure
  | { kind: "generic"; message: string };

const TAGGED_KINDS = new Set([
  "git_auth",
  "api_auth",
  "oauth_invalid_grant",
  "repo_path_missing",
  "not_a_git_repository",
  "git_missing",
  "tag_exists_on_remote",
]);

export function parseAppError(e: unknown): ParsedAppError {
  if (
    typeof e === "object" &&
    e !== null &&
    typeof (e as { kind?: unknown }).kind === "string" &&
    TAGGED_KINDS.has((e as { kind: string }).kind)
  ) {
    return e as ParsedAppError;
  }
  if (typeof e === "string") {
    try {
      const parsed = JSON.parse(e);
      if (parsed && typeof parsed.kind === "string" && TAGGED_KINDS.has(parsed.kind)) {
        return parsed as ParsedAppError;
      }
    } catch {
      // not JSON — fall through
    }
    return { kind: "generic", message: e };
  }
  return { kind: "generic", message: String(e) };
}

/// True when a git stderr looks like a transport-disconnect failure (proxy
/// timeout, RPC failure, severed sideband) rather than a real rejection. Used
/// to decide whether to show the "server timed out receiving your push" hint
/// after push reconciliation. Mirrors the conservative ordering of the backend
/// auth classifier — we only match the transport family, and the broad
/// "remote end hung up" / "curl 22" phrases are gated on a co-occurring
/// transport signal so a hard rejection or a 403 can't masquerade as transient.
export function isTransportFailure(raw: string): boolean {
  const s = raw.toLowerCase();
  // 5xx over HTTP/1.1 or HTTP/2, e.g. "HTTP 504" / "HTTP/2 502".
  const http5xx = /http\/?2? ?5\d\d/.test(s);
  const transportSignal =
    http5xx ||
    s.includes("unexpected disconnect") || // severed sideband mid-pack
    s.includes("rpc failed") ||
    s.includes("curl 56") || // recv failure
    s.includes("curl 18") || // partial transfer
    s.includes("operation timed out");
  if (transportSignal) return true;
  // "the remote end hung up" alone is too broad (it shows up in hard
  // rejections too); only treat it as transient with another transport tell.
  if (s.includes("the remote end hung up")) {
    return (
      http5xx ||
      s.includes("unexpected disconnect") ||
      s.includes("rpc failed")
    );
  }
  return false;
}

/// Derive the SSH clone URL from an HTTPS remote URL, for the one-click
/// "switch to SSH" recovery. `https://host/owner/repo[.git]` →
/// `git@host:owner/repo.git`. Returns null (→ caller falls back to manual
/// remote settings) for anything we can't convert confidently:
///  - already SSH (scp-short or ssh://),
///  - a custom HTTP port (the SSH port can't be inferred — Forgejo behind a
///    proxy often runs SSH on a non-22 port, which only `ssh://host:PORT/…`
///    can express),
///  - extra path segments beyond owner/repo (reverse-proxy mount prefixes),
///  - anything unparseable.
export function deriveSshUrl(httpsUrl: string | null | undefined): string | null {
  if (!httpsUrl) return null;
  const url = httpsUrl.trim();
  if (!/^https?:\/\//i.test(url)) return null; // not HTTPS (already SSH, etc.)
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  // Custom port → SSH port is unknowable from the HTTPS URL. Punt to settings.
  if (parsed.port && parsed.port !== "443" && parsed.port !== "80") return null;
  const host = parsed.hostname;
  const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
  if (segments.length !== 2) return null; // only plain owner/repo
  const owner = segments[0];
  let repo = segments[1];
  repo = repo.replace(/\.git$/i, "");
  if (!host || !owner || !repo) return null;
  return `git@${host}:${owner}/${repo}.git`;
}

/// Human-readable message for any AppError payload. Pulls `.raw` / `.message`
/// out of the tagged shapes (`git_auth`, `api_auth`, `repo_path_missing`) so
/// callers that just want a string never render "[object Object]".
export function appErrorMessage(e: unknown): string {
  const parsed = parseAppError(e);
  switch (parsed.kind) {
    case "generic":
      return parsed.message;
    case "git_auth":
    case "api_auth":
    case "tag_exists_on_remote":
      return parsed.raw;
    case "repo_path_missing":
      return `repo path missing: ${parsed.path}`;
    case "not_a_git_repository":
      return `not a git repository: ${parsed.path}`;
    case "git_missing":
      return parsed.message;
    default:
      return String(e);
  }
}

/// True when a git operation refused because uncommitted changes stand in the
/// way ("Your local changes to the following files would be overwritten by
/// …"). Mirrors `git_cli::is_local_overwrite_error` so the UI can offer a
/// stash-and-retry recovery instead of a dead-end error. Matches the message
/// text git prints for checkout / merge / pull refusals.
export function isLocalOverwriteError(e: unknown): boolean {
  const msg = appErrorMessage(e);
  return (
    msg.includes("would be overwritten by") ||
    msg.includes("Please commit your changes or stash them")
  );
}

/// True when a git config write refused because the lock file already exists
/// — a previous git process crashed while holding `.git/config.lock` (or one
/// is still running). The UI offers to clear the stale lock and retry via
/// `clearConfigLock`.
export function isConfigLockError(e: unknown): boolean {
  return appErrorMessage(e).includes("could not lock config file");
}

export const api = {
  // workspaces
  listWorkspaces: (): Promise<Workspace[]> => invoke("list_workspaces"),
  getActiveWorkspaceId: (): Promise<Uuid | null> => invoke("get_active_workspace_id"),
  setActiveWorkspace: (workspaceId: Uuid): Promise<void> =>
    invoke("set_active_workspace", { workspaceId }),
  createWorkspace: (name: string, color: string): Promise<Workspace> =>
    invoke("create_workspace", { name, color }),
  deleteWorkspace: (id: Uuid): Promise<void> => invoke("delete_workspace", { id }),
  /** Pass null or "" to clear it. */
  setWorkspaceBranchTemplate: (
    id: Uuid,
    template: string | null
  ): Promise<void> =>
    invoke("set_workspace_branch_template", { id, template }),
  setWorkspaceCommitSettings: (
    id: Uuid,
    template: string | null,
    signOff: boolean
  ): Promise<void> =>
    invoke("set_workspace_commit_settings", { id, template, signOff }),
  renameWorkspace: (id: Uuid, name: string): Promise<void> =>
    invoke("rename_workspace", { id, name }),
  setWorkspaceLogo: (id: Uuid, logo: string | null): Promise<void> =>
    invoke("set_workspace_logo", { id, logo }),
  recolorWorkspace: (id: Uuid, color: string): Promise<void> =>
    invoke("recolor_workspace", { id, color }),
  reorderWorkspaces: (orderedIds: Uuid[]): Promise<Workspace[]> =>
    invoke("reorder_workspaces", { orderedIds }),
  reorderWorkspaceRepos: (
    workspaceId: Uuid,
    orderedPaths: string[]
  ): Promise<Workspace[]> =>
    invoke("reorder_workspace_repos", { workspaceId, orderedPaths }),
  addRepoToWorkspace: (
    workspaceId: Uuid,
    path: string,
    identityOverrideId: Uuid | null = null
  ): Promise<Workspace> =>
    invoke("add_repo_to_workspace", { workspaceId, path, identityOverrideId }),
  removeRepoFromWorkspace: (workspaceId: Uuid, path: string): Promise<void> =>
    invoke("remove_repo_from_workspace", { workspaceId, path }),
  /// Move a path to the OS trash (Recycle Bin on Windows, Trash on macOS,
  /// XDG Trash on Linux). Used by the Remove Repository dialog when the
  /// user opts in to "Also move folder to Trash". A missing path is
  /// treated as a no-op on the Rust side.
  deletePathToTrash: (path: string): Promise<void> =>
    invoke("delete_path_to_trash", { path }),
  /** All of them or none. Changes membership only, nothing on disk. */
  moveReposBetweenWorkspaces: (
    fromWorkspaceId: Uuid,
    toWorkspaceId: Uuid,
    paths: string[]
  ): Promise<void> =>
    invoke("move_repos_between_workspaces", {
      fromWorkspaceId,
      toWorkspaceId,
      paths,
    }),
  /// Repoint stored workspace entries from `oldPath` to `newPath`. Returns
  /// the canonicalized new path (with symlinks resolved) so callers can
  /// update their own `activeRepoPath` to match what the workspace list
  /// now stores.
  relocateRepo: (oldPath: string, newPath: string): Promise<string> =>
    invoke("relocate_repo", { oldPath, newPath }),
  /** Pass null or "" to clear it. Changes the setting only — nothing on disk. */
  setWorkspaceFolder: (id: Uuid, folder: string | null): Promise<void> =>
    invoke("set_workspace_folder", { id, folder }),
  preflightRepoMove: (path: string, workspaceId: Uuid): Promise<MovePlan> =>
    invoke("preflight_repo_move", { path, workspaceId }),
  /** Resolves to the new canonical path. Every workspace entry is repointed. */
  moveRepoToWorkspaceFolder: (path: string, workspaceId: Uuid): Promise<string> =>
    invoke("move_repo_to_workspace_folder", { path, workspaceId }),
  /** Empty `workspaceIds` exports every workspace. */
  exportLayout: (
    workspaceIds: Uuid[],
    includeRemotes: boolean,
    dest: string
  ): Promise<LayoutExportSummary> =>
    invoke("export_layout", { workspaceIds, includeRemotes, dest }),
  planLayoutImport: (file: string, root: string): Promise<LayoutImportPlan> =>
    invoke("plan_layout_import", { file, root }),
  applyLayoutImport: (
    file: string,
    root: string,
    clonedKeys: string[]
  ): Promise<LayoutImportReport> =>
    invoke("apply_layout_import", { file, root, clonedKeys }),
  setWorkspaceDefaultIdentity: (
    workspaceId: Uuid,
    identityId: Uuid | null
  ): Promise<void> =>
    invoke("set_workspace_default_identity", { workspaceId, identityId }),
  /// Display-only alias for a workspace's repo entry. Blank/null clears it.
  /** Null or blank goes back to the Preferences editor. */
  setRepoExternalEditor: (
    workspaceId: Uuid,
    path: string,
    command: string | null
  ): Promise<void> =>
    invoke("set_repo_external_editor", { workspaceId, path, command }),
  setRepoAlias: (
    workspaceId: Uuid,
    path: string,
    alias: string | null
  ): Promise<void> =>
    invoke("set_repo_alias", { workspaceId, path, alias }),
  /** Float a repo to the top of its workspace's list. Presentation only. */
  setRepoPinned: (
    workspaceId: string,
    path: string,
    pinned: boolean
  ): Promise<void> =>
    invoke("set_repo_pinned", { workspaceId, path, pinned }),
  setRepoExcludedPaths: (
    workspaceId: Uuid,
    path: string,
    excludedPaths: string[]
  ): Promise<void> =>
    invoke("set_repo_excluded_paths", { workspaceId, path, excludedPaths }),
  setGlobalGitConfig: (name: string, email: string): Promise<void> =>
    invoke("set_global_git_config", { name, email }),
  getGlobalGitUser: (): Promise<{ name: string | null; email: string | null }> =>
    invoke("get_global_git_user"),
  setRepoIdentityOverride: (
    workspaceId: Uuid,
    path: string,
    identityId: Uuid | null
  ): Promise<void> =>
    invoke("set_repo_identity_override", { workspaceId, path, identityId }),
  /// Assign (or clear, when identityId is null) the identity used for ops to a
  /// specific remote of a repo.
  setRemoteIdentityOverride: (
    workspaceId: Uuid,
    path: string,
    remoteName: string,
    identityId: Uuid | null
  ): Promise<void> =>
    invoke("set_remote_identity_override", {
      workspaceId,
      path,
      remoteName,
      identityId,
    }),

  // repo (M0: read-only via git CLI)
  /** Which repository each path is a checkout of. Positional, `null` for a
   *  path that could not be read. Fetched once per repo list rather than on
   *  focus — the answer basically never changes for a given path. */
  getCheckoutInfos: (paths: string[]): Promise<(CheckoutInfo | null)[]> =>
    invoke("get_checkout_infos", { paths }),
  /** Status for many repositories in one call — one IPC round trip, the git
   *  work spread over a thread pool in Rust. Results are positional: index i
   *  answers paths[i], and `null` means that path could not be read (gone,
   *  not a repository, permissions) rather than that it is clean. */
  getRepoStatuses: (paths: string[]): Promise<(RepoStatus | null)[]> =>
    invoke("get_repo_statuses", { paths }),
  getRepoStatus: (path: string): Promise<RepoStatus> =>
    invoke("get_repo_status", { path }),
  /** When this checkout last fetched (RFC 3339); null if it never has. */
  getLastFetchedAt: (path: string): Promise<string | null> =>
    invoke("get_last_fetched_at", { path }),
  /** Each path's file in the working tree, positionally; null if it can't be
   *  opened (gone, a directory, or leading outside the repository). */
  resolveWorktreeFiles: (
    repoPath: string,
    paths: string[]
  ): Promise<(string | null)[]> =>
    invoke("resolve_worktree_files", { repoPath, paths }),
  listCommits: (
    path: string,
    refspec: string | null = "HEAD",
    limit: number = 50
  ): Promise<CommitSummary[]> =>
    invoke("list_commits", { path, refspec, limit }),
  /** Whole-history commit search, asked of git rather than filtered over
   * the loaded page. `searchContents` adds the pickaxe (`git log -S`),
   * which diffs every commit it walks — opt-in for that reason. */
  searchCommits: (
    path: string,
    refspec: string | null,
    query: string,
    searchContents: boolean = false,
    limit: number = 100,
    skip: number = 0
  ): Promise<CommitSearchPage> =>
    invoke("search_commits", {
      path,
      refspec,
      query,
      searchContents,
      limit,
      skip,
    }),
  // Total commits reachable from refspec — the true count for the History tab,
  // independent of how many are currently loaded into the list.
  countCommits: (
    path: string,
    refspec: string | null = "HEAD"
  ): Promise<number> =>
    invoke("count_commits", { path, refspec }),
  listWorkingChanges: (path: string): Promise<WorkingChange[]> =>
    invoke("list_working_changes", { path }),
  stageFile: (path: string, file: string): Promise<void> =>
    invoke("stage_file", { path, file }),
  unstageFile: (path: string, file: string): Promise<void> =>
    invoke("unstage_file", { path, file }),
  stageHunks: (
    path: string,
    file: string,
    hunkIndices: number[]
  ): Promise<void> =>
    invoke("stage_hunks", { path, file, hunkIndices }),
  unstageHunks: (
    path: string,
    file: string,
    hunkIndices: number[]
  ): Promise<void> =>
    invoke("unstage_hunks", { path, file, hunkIndices }),
  stageLines: (
    path: string,
    file: string,
    selection: HunkLineSelection[]
  ): Promise<void> => invoke("stage_lines", { path, file, selection }),
  unstageLines: (
    path: string,
    file: string,
    selection: HunkLineSelection[]
  ): Promise<void> => invoke("unstage_lines", { path, file, selection }),
  discardLines: (
    path: string,
    file: string,
    selection: HunkLineSelection[]
  ): Promise<DiscardBackup> => invoke("discard_lines", { path, file, selection }),
  restoreDiscard: (
    path: string,
    file: string,
    backup: DiscardBackup
  ): Promise<void> => invoke("restore_discard", { path, file, backup }),
  discardFileChanges: (
    path: string,
    file: string,
    isUntracked: boolean
  ): Promise<void> =>
    invoke("discard_file_changes", { path, file, isUntracked }),
  /// Bulk discard: `git restore` for tracked paths, Trash move for untracked.
  /// Rejects with an aggregated message when some paths fail; the rest are
  /// still processed.
  discardChangesBulk: (
    path: string,
    tracked: string[],
    untracked: string[]
  ): Promise<void> =>
    invoke("discard_changes_bulk", { path, tracked, untracked }),
  commit: (
    path: string,
    message: string,
    amend: boolean = false,
    identityId: Uuid | null = null,
    hookBypass: HookBypass | null = null,
    /** Fingerprint from `repoHooksStatus`: run the hooks for this commit only. */
    runHooksOnce: string | null = null
  ): Promise<CommitOutcome> =>
    invoke("commit", { path, message, amend, identityId, hookBypass, runHooksOnce }),
  repoHooksStatus: (path: string): Promise<RepoHooksStatus> =>
    invoke("repo_hooks_status", { path }),
  /** Refused if the hooks no longer match `fingerprint`. */
  allowRepoHooks: (path: string, fingerprint: string): Promise<RepoHooksStatus> =>
    invoke("allow_repo_hooks", { path, fingerprint }),
  revokeRepoHooks: (path: string): Promise<RepoHooksStatus> =>
    invoke("revoke_repo_hooks", { path }),
  /** A hook's text, or `"core.fsmonitor"` for that program. */
  readRepoHook: (path: string, name: string): Promise<string> =>
    invoke("read_repo_hook", { path, name }),
  gitCommitTemplate: (path: string): Promise<string | null> =>
    invoke("git_commit_template", { path }),
  listBranches: (path: string): Promise<BranchInfo[]> =>
    invoke("list_branches", { path }),
  /// Branch names in most-recently-checked-out order (reflog-derived), for the
  /// "Recent" section of the branch picker. May include since-deleted branches
  /// — intersect with listBranches before rendering.
  recentBranches: (path: string, limit = 5): Promise<string[]> =>
    invoke("recent_branches", { path, limit }),
  /// Ahead/behind of every local branch vs `base` (the current branch), for
  /// the branch-picker badges.
  branchDivergence: (
    path: string,
    base: string
  ): Promise<BranchDivergence[]> =>
    invoke("branch_divergence", { path, base }),
  /// Local branches fully merged into HEAD (safe to delete), excluding the
  /// current branch and protected names — for the "prune merged" action.
  mergedBranches: (path: string): Promise<string[]> =>
    invoke("merged_branches", { path }),
  listRemotes: (path: string): Promise<RemoteInfo[]> =>
    invoke("list_remotes", { path }),
  addRemote: (path: string, name: string, url: string): Promise<void> =>
    invoke("add_remote", { path, name, url }),
  removeRemote: (path: string, name: string): Promise<void> =>
    invoke("remove_remote", { path, name }),
  renameRemote: (
    path: string,
    oldName: string,
    newName: string
  ): Promise<void> =>
    invoke("rename_remote", { path, oldName, newName }),
  setRemoteFetchUrl: (path: string, name: string, url: string): Promise<void> =>
    invoke("set_remote_fetch_url", { path, name, url }),
  addRemotePushUrl: (path: string, name: string, url: string): Promise<void> =>
    invoke("add_remote_push_url", { path, name, url }),
  removeRemotePushUrl: (
    path: string,
    name: string,
    url: string
  ): Promise<void> =>
    invoke("remove_remote_push_url", { path, name, url }),

  // Network ops
  /** `background`: nobody asked for this one (the timer), so ssh must not prompt. */
  fetch: (
    path: string,
    remote: string | null = null,
    background: boolean = false
  ): Promise<string> => invoke("fetch", { path, remote, background }),
  resolveDefaultBranch: (path: string): Promise<DefaultBranch> =>
    invoke("resolve_default_branch", { path }),
  /** Fetches the default branch and returns the ref for the merge dialog. */
  updateFromDefaultBranch: (path: string): Promise<string> =>
    invoke("update_from_default_branch", { path }),
  setRepoDefaultBranch: (path: string, branch: string | null): Promise<void> =>
    invoke("set_repo_default_branch", { path, branch }),
  getBranchAccess: (path: string, branch: string): Promise<BranchAccess | null> =>
    invoke("get_branch_access", { path, branch }),
  pushRemoteName: (path: string): Promise<string> => invoke("push_remote_name", { path }),
  forkPreview: (path: string): Promise<ForkPreview> => invoke("fork_preview", { path }),
  forkAndRetarget: (
    path: string,
    expectedOwner: string,
    expectedName: string,
    expectedBranch: string,
    expectedHost: string,
    expectedOriginUrl: string,
    expectedAccount: string
  ): Promise<ForkResult> =>
    invoke("fork_and_retarget", {
      path,
      expectedOwner,
      expectedName,
      expectedBranch,
      expectedHost,
      expectedOriginUrl,
      expectedAccount,
    }),
  answerSshPrompt: (
    id: string,
    answer: { accepted: boolean; secret: string | null; remember: boolean }
  ): Promise<void> => invoke("answer_ssh_prompt", { id, answer }),
  pull: (
    path: string,
    /** Diverged reconcile: "merge" | "rebase" | "ff-only". Omit to use git's
     *  configured default (errors on divergence when unset). */
    strategy?: "merge" | "rebase" | "ff-only" | null
  ): Promise<string> => invoke("pull", { path, strategy: strategy ?? null }),
  push: (
    path: string,
    remote: string | null = null,
    branch: string | null = null,
    forceWithLease: boolean = false,
    setUpstream: boolean = false,
    // Ship annotated tags reachable from the pushed commits (--follow-tags).
    // Normal pushes pass true; force/lease and recovery paths leave it off —
    // tags never ride a rewrite.
    followTags: boolean = false,
    /** Fingerprint from `repoHooksStatus`: run the hooks for this push only. */
    runHooksOnce: string | null = null
  ): Promise<string> =>
    invoke("push", {
      path,
      remote,
      branch,
      forceWithLease,
      setUpstream,
      followTags,
      runHooksOnce,
    }),
  listTags: (path: string): Promise<TagInfo[]> =>
    invoke("list_tags", { path }),
  /// Creates an ANNOTATED tag (empty message unless given) so the next
  /// normal push carries it via --follow-tags. GH Desktop behaviour.
  createTag: (
    path: string,
    name: string,
    sha: string,
    message: string | null = null
  ): Promise<void> =>
    invoke("create_tag", { path, name, sha, message }),
  deleteTag: (path: string, name: string): Promise<void> =>
    invoke("delete_tag", { path, name }),
  /// Delete the tag on the remote too — without this, the next fetch
  /// (--tags) resurrects a locally-deleted tag that still exists remotely.
  deleteRemoteTag: (
    path: string,
    remote: string,
    name: string
  ): Promise<string> =>
    invoke("delete_remote_tag", { path, remote, name }),
  /// Push one tag. Refused with a `tag_exists_on_remote` error (see
  /// parseAppError) when the remote has it on another object; retry with
  /// `force` and that error's `remote_sha` as the lease.
  pushTag: (
    path: string,
    remote: string,
    name: string,
    force: boolean = false,
    expectedRemoteSha: string | null = null
  ): Promise<string> =>
    invoke("push_tag", { path, remote, name, force, expectedRemoteSha }),
  currentHeadSha: (path: string): Promise<string> =>
    invoke("current_head_sha", { path }),
  /** The identity that will actually be used for an op on this repo, resolved
   *  through the per-remote → repo override → workspace default chain. Pass a
   *  remote (e.g. "origin") to also get the push identity's host vs the remote
   *  host (`host_mismatch`); omit it for the repo-level authorship identity. */
  resolveEffectiveIdentity: (
    path: string,
    remote?: string | null
  ): Promise<EffectiveIdentity> =>
    invoke("resolve_effective_identity", { path, remote: remote ?? null }),
  lsRemoteSha: (
    path: string,
    remote: string,
    refName: string
  ): Promise<string | null> => invoke("ls_remote_sha", { path, remote, refName }),
  /// ls-remote against a raw URL (SSH preflight before switching origin).
  lsRemoteUrl: (
    path: string,
    url: string,
    refName: string
  ): Promise<string | null> => invoke("ls_remote_url", { path, url, refName }),
  /// Push a raw refspec, e.g. "<sha>:refs/heads/master" (chunked push).
  pushRefspec: (
    path: string,
    remote: string,
    refspec: string,
    /** "refs/heads/<branch>:<expected-old-sha>" to force the first chunk of a
     *  chunked force-push; omit for a plain (fast-forward) refspec push. */
    forceWithLease?: string | null
  ): Promise<string> =>
    invoke("push_refspec", {
      path,
      remote,
      refspec,
      forceWithLease: forceWithLease ?? null,
    }),
  /// Commits in `range` (`<sha>..HEAD` or `HEAD`) in reverse-topological,
  /// push-safe order (oldest first).
  revListPending: (path: string, range: string): Promise<string[]> =>
    invoke("rev_list_pending", { path, range }),
  /// True when `maybeAncestor` is an ancestor of `descendant` (fast-forward gate).
  isAncestor: (
    path: string,
    maybeAncestor: string,
    descendant: string
  ): Promise<boolean> =>
    invoke("is_ancestor", { path, maybeAncestor, descendant }),
  /// Continue a conflict-paused operation (creates a commit with the resolved
  /// identity + signing). `kind` from RepoStatus.operation.kind.
  continueOperation: (path: string, kind: OperationKind): Promise<string> =>
    invoke("continue_operation", { path, kind }),
  /// Abort a conflict-paused operation. Returns a note if a leftover autostash
  /// was found, else null.
  abortOperation: (path: string, kind: OperationKind): Promise<string | null> =>
    invoke("abort_operation", { path, kind }),
  /// Drop the commit a paused operation is stuck on and carry on with the
  /// rest. For the commit that turns out to be already applied, where
  /// continue is wrong (nothing to resolve) and abort throws away the picks
  /// that succeeded. Rejects for `merge`, which is a single commit.
  skipOperation: (path: string, kind: OperationKind): Promise<void> =>
    invoke("skip_operation", { path, kind }),
  /// Resolve a conflicted file by taking one side wholesale (stages the result).
  resolveConflictSide: (
    path: string,
    file: string,
    side: "ours" | "theirs"
  ): Promise<void> =>
    invoke("resolve_conflict_side", { path, file, side }),
  /// True if a file still contains conflict markers (Mark-resolved guard).
  hasConflictMarkers: (path: string, file: string): Promise<boolean> =>
    invoke("has_conflict_markers", { path, file }),

  // Revert family
  revertCreateCommit: (
    path: string,
    sha: string,
    identityId: Uuid | null = null
  ): Promise<void> =>
    invoke("revert_create_commit", { path, sha, identityId }),
  revertRewriteHistory: (
    path: string,
    targetSha: string,
    remote: string,
    branch: string,
    expectedRemoteSha: string
  ): Promise<string> =>
    invoke("revert_rewrite_history", {
      path,
      targetSha,
      remote,
      branch,
      expectedRemoteSha,
    }),
  /// Hard-reset the current branch to an exact previously-captured sha.
  /// The undo primitive for squash/reorder/revert toasts — reflog HEAD@{1}
  /// is wrong after a rebase (it lands mid-rebase, not at the pre-op tip).
  resetToSha: (path: string, sha: string): Promise<string> =>
    invoke("reset_to_sha", { path, sha }),
  undoLastOp: (path: string): Promise<string> =>
    invoke("undo_last_op", { path }),
  undoTipCommit: (path: string): Promise<UndoneCommit> =>
    invoke("undo_tip_commit", { path }),
  /// `git config --global --add safe.directory <path>` — the dubious-
  /// ownership fix. Explicit user action only; audit-logged.
  trustRepoDirectory: (path: string): Promise<void> =>
    invoke("trust_repo_directory", { path }),
  /// Remove a stale `.git/config.lock` wedging config writes. Returns whether
  /// a lock was actually removed. User-initiated recovery only.
  clearConfigLock: (path: string): Promise<boolean> =>
    invoke("clear_config_lock", { path }),
  /// Permanent-delete fallback for a failed Trash move. Refuses tracked
  /// files and anything resolving outside the repo.
  discardUntrackedPermanently: (path: string, file: string): Promise<void> =>
    invoke("discard_untracked_permanently", { path, file }),
  /// Pre-commit sanity probe: staged conflict markers + >100MB files.
  precommitWarnings: (path: string): Promise<PrecommitWarnings> =>
    invoke("precommit_warnings", { path }),
  lfsStatus: (path: string): Promise<LfsStatus> => invoke("lfs_status", { path }),
  lfsInstallLocal: (path: string): Promise<void> => invoke("lfs_install_local", { path }),
  lfsTrackPreview: (path: string, files: string[]): Promise<LfsTrackPreview> =>
    invoke("lfs_track_preview", { path, files }),
  lfsTrackFiles: (
    path: string,
    files: string[],
    confirmedUnstaged: boolean
  ): Promise<void> => invoke("lfs_track_files", { path, files, confirmedUnstaged }),
  /// `git reset --mixed <sha>` — the undone commits' changes come back
  /// as unstaged edits; nothing is lost.
  resetToCommit: (path: string, sha: string): Promise<void> =>
    invoke("reset_to_commit", { path, sha }),
  /// Read-only merge preview via `git merge-tree` — predicts conflicted
  /// files without touching the working tree. `known: false` on old git.
  mergePreflight: (path: string, branch: string): Promise<MergePreflight> =>
    invoke("merge_preflight", { path, branch }),
  /// Dirty-tree-aware branch switch: "bring" carries the working changes
  /// to the target (stash → switch → pop when a plain switch would
  /// overwrite them); "leave" stashes them on the source branch. Clean
  /// trees fall through to a plain switch, so callers don't need a fresh
  /// status first.
  switchBranchDirty: (
    path: string,
    name: string,
    action: DirtySwitchAction
  ): Promise<DirtySwitchOutcome> =>
    invoke("switch_branch_dirty", { path, name, action }),
  switchBranch: (path: string, name: string): Promise<void> =>
    invoke("switch_branch", { path, name }),
  createBranch: (
    path: string,
    name: string,
    base: string | null = null,
    switchToNew: boolean = true
  ): Promise<void> =>
    invoke("create_branch", { path, name, base, switchToNew }),
  /// Start a new orphan branch (fresh, history-less root). Refuses on a dirty
  /// tree since `git switch --orphan` clears tracked files.
  createOrphanBranch: (path: string, name: string): Promise<void> =>
    invoke("create_orphan_branch", { path, name }),
  deleteBranch: (
    path: string,
    name: string,
    force: boolean = false
  ): Promise<void> => invoke("delete_branch", { path, name, force }),
  /// Delete a branch on the remote (`git push <remote> --delete <branch>`).
  /// `branch` is the short server-side ref (no `<remote>/` prefix). Network
  /// op — surfaces GitAuth failures the same way push does.
  deleteRemoteBranch: (
    path: string,
    remote: string,
    branch: string
  ): Promise<string> =>
    invoke("delete_remote_branch", { path, remote, branch }),
  renameBranch: (
    path: string,
    oldName: string,
    newName: string
  ): Promise<void> => invoke("rename_branch", { path, oldName, newName }),
  mergeBranch: (
    path: string,
    name: string,
    noFf: boolean = false,
    /** Retry-with-stash flag: when a plain merge refuses because local changes
     *  would be overwritten, re-invoke with true to `git merge --autostash`. */
    autostash: boolean = false
  ): Promise<string> =>
    invoke("merge_branch", { path, name, noFf, autostash }),
  /// Squash-merge `name` into HEAD: stages the combined changes (no commit)
  /// and returns a suggested commit message to seed the commit area with.
  mergeSquash: (path: string, name: string): Promise<SquashMergeResult> =>
    invoke("merge_squash", { path, name }),
  /// Rebase the current branch onto `onto`. A conflict pauses the rebase for
  /// the continue/abort surface rather than aborting.
  rebaseOnto: (path: string, onto: string): Promise<RebaseResult> =>
    invoke("rebase_onto", { path, onto }),
  checkoutSha: (path: string, sha: string): Promise<void> =>
    invoke("checkout_sha", { path, sha }),
  /// Checkout a commit (detached HEAD) carrying a dirty tree through a stash —
  /// the recovery path after `checkoutSha` refused with the overwrite error.
  checkoutShaStashed: (
    path: string,
    sha: string
  ): Promise<DirtySwitchOutcome> =>
    invoke("checkout_sha_stashed", { path, sha }),
  cherryPickCommit: (
    path: string,
    sha: string,
    identityId: Uuid | null = null
  ): Promise<void> =>
    invoke("cherry_pick_commit", { path, sha, identityId }),
  /// Cherry-pick several commits at once onto the current branch. `shas`
  /// must be in apply order (oldest first); the UI sorts via log
  /// position before calling. The Rust side aborts on conflict so a
  /// A hard failure leaves the working tree restored; a **conflict pauses**,
  /// keeping the commits that already applied. Branch on `conflicted`.
  cherryPickCommits: (
    path: string,
    shas: string[],
    identityId: Uuid | null = null
  ): Promise<SequencerOutcome> =>
    invoke("cherry_pick_commits", { path, shas, identityId }),
  /// Cherry-pick a set of commits onto a different branch. Pre-checks the
  /// working tree is clean and switches branches. A hard failure restores the
  /// original branch; a **conflict** leaves you on the target branch, which is
  /// where the resolution has to happen.
  cherryPickCommitsToBranch: (
    path: string,
    targetBranch: string,
    shas: string[],
    identityId: Uuid | null = null
  ): Promise<SequencerOutcome> =>
    invoke("cherry_pick_commits_to_branch", {
      path,
      targetBranch,
      shas,
      identityId,
    }),
  /// Squash the selected commits into one with `message` as the combined
  /// commit message. The oldest selected becomes the squash target;
  /// later selections are pulled adjacent to it (mirrors GitHub
  /// Desktop). A **conflict pauses**; branch on `conflicted`.
  squashCommits: (
    path: string,
    shas: string[],
    message: string,
    identityId: Uuid | null = null
  ): Promise<SequencerOutcome> =>
    invoke("squash_commits_cmd", { path, shas, message, identityId }),
  /// Reorder the selected commits among their original log positions.
  /// `sortedOriginalShas` is the selection in log order (oldest first);
  /// `newOrderShas` is the same set in the user's desired order.
  /// A **conflict pauses**; branch on `conflicted`.
  reorderCommits: (
    path: string,
    sortedOriginalShas: string[],
    newOrderShas: string[],
    identityId: Uuid | null = null
  ): Promise<SequencerOutcome> =>
    invoke("reorder_commits_cmd", {
      path,
      sortedOriginalShas,
      newOrderShas,
      identityId,
    }),
  /// Run an interactive rebase with a per-commit action for each entry.
  /// `entries` are in apply order (oldest first); anything between the oldest
  /// entry's parent and HEAD that is not listed is picked unchanged.
  ///
  /// An `edit` entry resolves with `conflicted: true` — a deliberate stop and
  /// a conflict are the same state to the UI, and the conflict banner drives
  /// both.
  rebaseTodo: (
    path: string,
    entries: TodoEntry[],
    identityId: Uuid | null = null
  ): Promise<SequencerOutcome> =>
    invoke("rebase_todo", { path, entries, identityId }),
  readGitignore: (path: string): Promise<string> =>
    invoke("read_gitignore", { path }),
  writeGitignore: (path: string, content: string): Promise<void> =>
    invoke("write_gitignore", { path, content }),
  appendGitignorePatterns: (path: string, patterns: string[]): Promise<number> =>
    invoke("append_gitignore_patterns", { path, patterns }),
  getRepoGitUser: (path: string): Promise<RepoGitUser> =>
    invoke("get_repo_git_user", { path }),
  setRepoGitUser: (
    path: string,
    name: string | null,
    email: string | null
  ): Promise<void> => invoke("set_repo_git_user", { path, name, email }),
  getCommitDiff: (
    path: string,
    sha: string,
    ignoreWhitespace: boolean = false
  ): Promise<CommitDiff> =>
    invoke("get_commit_diff", { path, sha, ignoreWhitespace }),
  /// Combined diff across a multi-commit selection: `from^..to`.
  getBranchCompare: (
    path: string,
    base: string,
    head: string,
    ignoreWhitespace: boolean = false
  ): Promise<BranchCompare> =>
    invoke("get_branch_compare", { path, base, head, ignoreWhitespace }),
  takePendingCliIntents: (): Promise<CliIntent[]> =>
    invoke("take_pending_cli_intents"),
  resolveRepoToplevel: (path: string): Promise<string> =>
    invoke("resolve_repo_toplevel", { path }),
  getRangeDiff: (
    path: string,
    from: string,
    to: string,
    ignoreWhitespace: boolean = false
  ): Promise<CommitDiff> =>
    invoke("get_range_diff", { path, from, to, ignoreWhitespace }),
  /// Copy working-tree state of every file touched by `shas` (log order,
  /// oldest first) into `dest`. Overwrites on conflict; skips deletes
  /// (count returned). Optionally writes PATCH-NOTES.md alongside.
  exportChangedFiles: (
    path: string,
    shas: string[],
    dest: string,
    writeNotes: boolean
  ): Promise<ExportReport> =>
    invoke("export_changed_files", { path, shas, dest, writeNotes }),
  getLastExportTargetDir: (): Promise<string | null> =>
    invoke("get_last_export_target_dir"),
  getWorkingDiff: (
    path: string,
    file: string,
    staged: boolean,
    isUntracked: boolean,
    ignoreWhitespace: boolean = false
  ): Promise<FileDiff> =>
    invoke("get_working_diff", {
      path,
      file,
      staged,
      isUntracked,
      ignoreWhitespace,
    }),
  checkGitAvailable: (): Promise<string> => invoke("check_git_available"),
  initRepo: (path: string): Promise<string> => invoke("init_repo", { path }),
  createRepository: (
    parentPath: string,
    name: string,
    options: CreateRepoOptions
  ): Promise<string> =>
    invoke("create_repository", { parentPath, name, options }),
  cloneRepo: (
    flowId: string,
    url: string,
    targetDir: string,
    identityId: Uuid | null = null
  ): Promise<string> =>
    invoke("clone_repo", { flowId, url, targetDir, identityId }),
  cancelClone: (flowId: string): Promise<boolean> =>
    invoke("cancel_clone", { flowId }),
  /// The identity a URL-tab clone would infer for this URL (host-matched
  /// against signed-in identities). Null for ssh/scp URLs or unknown hosts.
  /// Every signed-in identity that could authenticate this URL, best first.
  /// The head is what `resolveIdentityForUrl` returns and what the backend
  /// uses when the caller says nothing; the rest is what makes two accounts
  /// on one forge reachable. Empty for ssh/scp URLs and unknown hosts.
  listIdentitiesForUrl: (url: string): Promise<Identity[]> =>
    invoke("list_identities_for_url", { url }),
  resolveIdentityForUrl: (url: string): Promise<Identity | null> =>
    invoke("resolve_identity_for_url", { url }),

  /// Recursively scan a parent directory for git repositories. Used by the
  /// Bulk add dialog's Local folders tab. Depth is clamped to 1–6 by the
  /// backend. Skips `node_modules`/`target`/`.venv`/etc to keep the walk
  /// cheap. Read-only — no audit log.
  discoverGitRepos: (
    parent: string,
    maxDepth: number = 4
  ): Promise<DiscoveredRepo[]> =>
    invoke("discover_git_repos", { parent, maxDepth }),

  /// Append a batch-level audit event from the frontend (orchestrators only).
  /// Backend rejects any message that doesn't start with `bulk_add.` — this
  /// is not a generic logging escape hatch.
  appendAuditEvent: (message: string): Promise<void> =>
    invoke("append_audit_event", { message }),

  // worktrees
  listWorktrees: (path: string): Promise<WorktreeEntry[]> =>
    invoke("list_worktrees", { path }),
  /** `newBranch` creates a branch in the new worktree; without it the
   * worktree checks out `commitish`. */
  addWorktree: (
    path: string,
    worktreePath: string,
    newBranch: string | null = null,
    commitish: string | null = null
  ): Promise<void> =>
    invoke("add_worktree", { path, worktreePath, newBranch, commitish }),
  /** Without `force`, git refuses when the worktree has uncommitted
   * changes — that refusal is the guard rail, so it is surfaced. */
  removeWorktree: (
    path: string,
    worktreePath: string,
    force: boolean = false
  ): Promise<void> =>
    invoke("remove_worktree", { path, worktreePath, force }),
  pruneWorktrees: (path: string): Promise<void> =>
    invoke("prune_worktrees", { path }),
  /** Where a branch is already checked out, if anywhere other than here.
   * git refuses to check one out twice; this explains where it went. */
  branchCheckedOutElsewhere: (
    path: string,
    branch: string
  ): Promise<string | null> =>
    invoke("branch_checked_out_elsewhere", { path, branch }),

  // stash
  listStashes: (path: string): Promise<StashEntry[]> =>
    invoke("list_stashes", { path }),
  /** `excludePaths` is the repo's private exclude-from-commit list; those
   * files stay in the working tree instead of being swept into the stash.
   * Resolves `false` when git recorded no stash — which is reachable
   * precisely because of those exclusions, so callers must surface it. */
  stashPush: (
    path: string,
    message: string | null = null,
    includeUntracked: boolean = false,
    excludePaths: string[] = [],
    /** Non-empty means "stash only these files". */
    includePaths: string[] = []
  ): Promise<boolean> =>
    invoke("stash_push", {
      path,
      message,
      includeUntracked,
      excludePaths,
      includePaths,
    }),
  /** Rename a stash. It moves to the top of the list — git implements this
   * as store-then-drop, and store always pushes onto the front. */
  stashRename: (path: string, sha: string, message: string): Promise<void> =>
    invoke("stash_rename", { path, sha, message }),
  /// Read-only stash inspection: the stash's diff vs its parent commit
  /// (untracked entries included on git >= 2.32).
  /// Addressed by the stash commit's sha, never by its `stash@{n}` index:
  /// the list renumbers under us whenever anything pushes or drops a stash.
  stashShow: (path: string, sha: string): Promise<FileDiff[]> =>
    invoke("stash_show", { path, sha }),
  stashPop: (path: string, sha: string): Promise<void> =>
    invoke("stash_pop", { path, sha }),
  /** Pop a "Leave on branch" stash. Refuses a dirty tree or another branch, which
   *  the general `stashPop` deliberately doesn't. */
  restoreLeftStash: (path: string, sha: string, branch: string): Promise<void> =>
    invoke("restore_left_stash", { path, sha, branch }),
  stashApply: (path: string, sha: string): Promise<void> =>
    invoke("stash_apply", { path, sha }),
  stashDrop: (path: string, sha: string): Promise<void> =>
    invoke("stash_drop", { path, sha }),

  // identities
  listIdentities: (): Promise<Identity[]> => invoke("list_identities"),
  createIdentity: (
    displayName: string,
    email: string,
    auth: AuthMethod | null = null
  ): Promise<Identity> =>
    invoke("create_identity", { displayName, email, auth }),
  /// Rename an identity / correct its commit email. Auth + signing are left
  /// untouched (those have their own commands). Assignments key on the UUID so
  /// they survive the edit.
  updateIdentity: (
    id: Uuid,
    displayName: string,
    email: string
  ): Promise<Identity> =>
    invoke("update_identity", { id, displayName, email }),
  deleteIdentity: (id: Uuid): Promise<void> => invoke("delete_identity", { id }),
  /// Re-fetch the linked commit emails (real + synthesized no-reply) for an
  /// account identity, so the editor can offer them in a picker. Hits the
  /// provider via the stored token; throws if the identity has no usable
  /// account credentials or the request fails (offline) — callers fall back to
  /// free-text entry.
  listIdentityEmails: (identityId: Uuid): Promise<ProviderEmail[]> =>
    invoke("list_identity_emails", { identityId }),
  /// Replace the identity's auth method. Used by IdentitiesModal for the
  /// SSH-key picker and "clear SSH" flow. PAT/OAuth/UserPass sign-ins go
  /// through the dedicated commands in this file (signInWithPat etc.).
  setIdentityAuth: (id: Uuid, auth: AuthMethod): Promise<void> =>
    invoke("set_identity_auth", { id, auth }),
  /// Set the commit-signing settings on an identity. `signingKey` is the
  /// GPG long-key-id or path to an SSH .pub file — `git commit -S` will
  /// fail loudly if it isn't usable.
  setIdentitySigning: (
    id: Uuid,
    signingKey: string | null,
    signCommits: boolean,
    signingFormat: SigningFormat
  ): Promise<void> =>
    invoke("set_identity_signing", {
      id,
      signingKey,
      signCommits,
      signingFormat,
    }),
  listGpgSecretKeys: (): Promise<GpgSecretKey[]> =>
    invoke("list_gpg_secret_keys"),
  listSshSigningKeys: (): Promise<SshSigningKey[]> =>
    invoke("list_ssh_signing_keys"),

  // accounts (PAT sign-in flow)
  validatePat: (
    provider: ProviderKind,
    host: string,
    token: string
  ): Promise<ValidatedAccount> =>
    invoke("validate_pat", { provider, host, token }),
  signInWithPat: (
    provider: ProviderKind,
    host: string,
    token: string,
    displayName: string,
    email: string
  ): Promise<Identity> =>
    invoke("sign_in_with_pat", { provider, host, token, displayName, email }),
  signOut: (identityId: Uuid): Promise<Identity> =>
    invoke("sign_out", { identityId }),
  refreshAllOauthIdentities: (): Promise<void> =>
    invoke("refresh_all_oauth_identities"),

  // accounts (email + password — Forgejo/Gitea)
  validateUserPass: (
    provider: ProviderKind,
    host: string,
    username: string,
    password: string
  ): Promise<ValidatedAccount> =>
    invoke("validate_user_pass", { provider, host, username, password }),
  signInWithUserPass: (
    provider: ProviderKind,
    host: string,
    username: string,
    password: string,
    displayName: string,
    email: string
  ): Promise<Identity> =>
    invoke("sign_in_with_user_pass", {
      provider,
      host,
      username,
      password,
      displayName,
      email,
    }),

  // accounts (OAuth Auth-Code + PKCE)
  oauthClientInfo: (
    provider: ProviderKind,
    host: string
  ): Promise<{ client_id: string; is_override: boolean }> =>
    invoke("oauth_client_info", { provider, host }),
  startOauthFlow: (provider: ProviderKind, host: string): Promise<OAuthStart> =>
    invoke("start_oauth_flow", { provider, host }),
  pollOauthFlow: (flowId: Uuid): Promise<OAuthStatus> =>
    invoke("poll_oauth_flow", { flowId }),
  finalizeOauthSignin: (
    flowId: Uuid,
    displayName: string,
    email: string
  ): Promise<Identity> =>
    invoke("finalize_oauth_signin", { flowId, displayName, email }),
  cancelOauthFlow: (flowId: Uuid, reason: string | null = null): Promise<void> =>
    invoke("cancel_oauth_flow", { flowId, reason }),

  // credential store (Linux secret-service probes + recovery helpers)
  precheckCredentialStore: (): Promise<CredentialStoreStatus> =>
    invoke("precheck_credential_store"),
  launchSeahorse: (): Promise<boolean> => invoke("launch_seahorse"),
  /// Phase 2: detect the running Linux distro so the credential-store
  /// banner can offer a distro-tailored one-click install. macOS / Windows
  /// return `family: "unknown"`.
  detectLinuxDistro: (): Promise<LinuxDistroInfo> =>
    invoke("detect_linux_distro"),
  /// Phase 2: spawn `pkexec <pkgmgr> install seahorse + libsecret + keyring`
  /// for the chosen distro family. Opens a polkit GUI prompt for elevation.
  installKeyringPackages: (
    family: DistroFamily
  ): Promise<PkexecInstallResult> =>
    invoke("install_keyring_packages", { family }),
  /// Phase 4: create the default keyring collection (fresh installs) or
  /// unlock a locked one over the Secret Service D-Bus API. The daemon
  /// shows its own password dialog; rejects with a clear message when the
  /// prompt is dismissed or D-Bus is unreachable. Linux-only.
  repairDefaultKeyring: (): Promise<KeyringRepairResult> =>
    invoke("repair_default_keyring"),
  /// Startup probe — `git --version` round-trip. `ok: false` triggers the
  /// GitMissingBanner; clone/fetch/push will fail without `git` on PATH.
  precheckGit: (): Promise<GitProbeStatus> => invoke("precheck_git"),
  /// `pkexec <pkgmgr> install git` for the chosen distro family. Same
  /// machinery as `installKeyringPackages`.
  installGitPackages: (
    family: DistroFamily
  ): Promise<PkexecInstallResult> =>
    invoke("install_git_packages", { family }),
  /// Phase 3: copy every secret slot referenced by the current config
  /// (identity tokens / refresh tokens / UserPass passwords / BYO OAuth
  /// client_secrets) from the active backend to `target`, verify each
  /// read-back, then flip the preference. On any failure the report
  /// is returned with `success: false` and the preference stays put.
  migrateCredentialBackend: (
    target: CredentialBackend
  ): Promise<MigrationReport> =>
    invoke("migrate_credential_backend", { target }),
  /// Phase 3 companion: delete every secret slot referenced by config
  /// from `backend`. Returns the number actually removed. Used by the
  /// "Purge old backend" action after a confirmed migration.
  purgeCredentialBackend: (backend: CredentialBackend): Promise<number> =>
    invoke("purge_credential_backend", { backend }),

  // BYO OAuth app overrides
  upsertOauthOverride: (input: OAuthAppOverrideInput): Promise<void> =>
    invoke("upsert_oauth_override", { input }),
  deleteOauthOverride: (host: string): Promise<void> =>
    invoke("delete_oauth_override", { host }),
  listOauthOverrides: (): Promise<OAuthAppOverrideView[]> =>
    invoke("list_oauth_overrides"),

  // host → provider routing for the recovery UX
  resolveProviderForUrl: (url: string): Promise<ResolvedProvider | null> =>
    invoke("resolve_provider_for_url", { url }),

  // List the authenticated user's repositories for a given identity. Drives
  // the per-account tabs in CloneDialog. Pagination is hidden — backend caps
  // at 500 results (5 × 100) for GitHub/GitLab, 250 for Gitea/Forgejo.
  listUserRepos: (identityId: Uuid): Promise<RemoteRepoSummary[]> =>
    invoke("list_user_repos", { identityId }),
  /// Visibility metadata (private/fork/archived) for a repo from its origin
  /// provider. null when undeterminable (no linked account, unsupported, error).
  getRepoVisibility: (path: string): Promise<RemoteRepoSummary | null> =>
    invoke("get_repo_visibility", { path }),

  // Pull / merge requests, origin only. The reads answer with a status and never
  // reject for a forge failure; create and checkout are clicks and do.
  getCurrentPr: (path: string): Promise<PrEnvelope<CurrentPr>> =>
    invoke("get_current_pr", { path }),
  getPrChecks: (
    path: string,
    number: number,
    sha: string
  ): Promise<PrEnvelope<PrChecks>> =>
    invoke("get_pr_checks", { path, number, sha }),
  listPrs: (path: string): Promise<PrEnvelope<PrList>> =>
    invoke("list_prs", { path }),
  prepareCreatePr: (path: string): Promise<PrCreateContext> =>
    invoke("prepare_create_pr", { path }),
  prCompareUrl: (
    path: string,
    base: string,
    head: string
  ): Promise<string | null> =>
    invoke("pr_compare_url", { path, base, head }),
  createPr: (
    path: string,
    expected: { host: string; kind: ProviderKind; repo: string },
    head: string,
    base: string,
    title: string,
    body: string
  ): Promise<PullRequest> =>
    invoke("create_pr", {
      path,
      expectedHost: expected.host,
      expectedKind: expected.kind,
      expectedRepo: expected.repo,
      head,
      base,
      title,
      body,
    }),
  checkoutPr: (
    path: string,
    expected: { host: string; kind: ProviderKind; repo: string },
    number: number,
    action: "bring" | "leave"
  ): Promise<PrCheckout> =>
    invoke("checkout_pr", {
      path,
      expectedHost: expected.host,
      expectedKind: expected.kind,
      expectedRepo: expected.repo,
      number,
      action,
    }),

  // Namespaces the identity can create a new repo under (user + orgs/groups).
  // Drives the owner dropdown in PublishDialog.
  listOwnerOptions: (identityId: Uuid): Promise<OwnerOption[]> =>
    invoke("list_owner_options", { identityId }),

  // Create a new remote repo via the host API and wire it up as `origin` on the
  // local repo. `owner` is null for the user's own namespace, else the org/group
  // login. Returns the created repo's summary; the caller pushes afterwards.
  resolveMissingRemote: (
    path: string,
    branch: string,
    explicitOrigin: boolean,
  ): Promise<MissingRemote | null> =>
    invoke("resolve_missing_remote", { path, branch, explicitOrigin }),

  createMissingRemote: (
    repoPath: string,
    identityId: Uuid,
    target: MissingRemote,
    description: string | null,
    isPrivate: boolean,
  ): Promise<RemoteRepoSummary> =>
    invoke("create_missing_remote", {
      repoPath,
      identityId,
      branch: target.branch,
      explicitOrigin: target.explicit_origin,
      expectedOwner: target.owner,
      expectedName: target.name,
      description,
      private: isPrivate,
    }),

  publishRepository: (
    repoPath: string,
    identityId: Uuid,
    name: string,
    description: string | null,
    isPrivate: boolean,
    owner: string | null,
    preferSsh: boolean,
  ): Promise<RemoteRepoSummary> =>
    invoke("publish_repository", {
      repoPath,
      identityId,
      name,
      description,
      private: isPrivate,
      owner,
      preferSsh,
    }),

  // TLS bypass — per-host trust list. Used by self-hosted Forgejo/GitLab with
  // self-signed or expired certs. Opt-in only; both `ureq` (for OAuth/PAT
  // validation) and git CLI (`-c http.sslVerify=false`) honour it.
  listTlsInsecureHosts: (): Promise<string[]> =>
    invoke("list_tls_insecure_hosts"),
  addTlsInsecureHost: (host: string): Promise<void> =>
    invoke("add_tls_insecure_host", { host }),
  removeTlsInsecureHost: (host: string): Promise<void> =>
    invoke("remove_tls_insecure_host", { host }),

  // preferences
  getPreferences: (): Promise<Preferences> => invoke("get_preferences"),
  /** Monospace families installed on this machine, for the diff-font
   * suggestion list. Empty is normal — it means we couldn't enumerate, not
   * that there are none. */
  listMonospaceFonts: (): Promise<string[]> => invoke("list_monospace_fonts"),
  setPreferences: (preferences: Preferences): Promise<Preferences> =>
    invoke("set_preferences", { preferences }),
  defaultReposDir: (): Promise<string | null> => invoke("default_repos_dir"),
  /// Directory holding config.json + audit.log — Help → Show logs opens
  /// it in the OS file manager.
  configDirPath: (): Promise<string> => invoke("config_dir_path"),
  /// Resolve the parent directory to pre-fill in Clone/New-repository
  /// dialogs: the user's `repos_base_dir` preference if set, else the
  /// OS-derived `~/Documents/Gitsktop/`, else `homeDir()`. Returns an
  /// empty string only when every fallback fails.
  ///
  /// With a workspace `folder`, that folder under the base — but only under
  /// a real base directory: a workspace folder hung off `homeDir()` would
  /// scatter checkouts across the home folder.
  resolveDefaultParent: async (
    prefBase: string | null,
    folder: string | null = null
  ): Promise<string> => {
    const withFolder = (base: string) =>
      folder && folder.trim() ? joinRepoPath(base, folder.trim()) : base;
    if (prefBase && prefBase.trim()) return withFolder(prefBase);
    try {
      const fromOs = await invoke<string | null>("default_repos_dir");
      if (fromOs) return withFolder(fromOs);
    } catch {
      // fall through to homeDir
    }
    try {
      return await homeDir();
    } catch {
      return "";
    }
  },
  /// The base directory alone (preference, else OS default), or null —
  /// never the home-folder fallback. What workspace folders hang off.
  resolveReposBaseDir: async (prefBase: string | null): Promise<string | null> => {
    if (prefBase && prefBase.trim()) return prefBase;
    try {
      return (await invoke<string | null>("default_repos_dir")) ?? null;
    } catch {
      return null;
    }
  },

  // editors
  detectEditors: (): Promise<DetectedEditor[]> => invoke("detect_editors"),
  openInEditor: (command: string, targetPath: string): Promise<void> =>
    invoke("open_in_editor", { command, targetPath }),

  // diff/merge tools
  detectDiffTools: (): Promise<DetectedDiffTool[]> =>
    invoke("detect_diff_tools"),
  /// Launch the merge tool on a conflicted file (git mergetool). Fire-and-
  /// forget; the focus-return refresh picks up the resolution.
  mergeWithTool: (path: string, file: string, tool: string): Promise<void> =>
    invoke("merge_with_tool", { repo: path, file, tool }),

  // custom provider hosts
  listProviderProfiles: (): Promise<ProviderProfile[]> =>
    invoke("list_provider_profiles"),
  registerProviderHost: (
    name: string,
    host: string,
    kind: ProviderKind
  ): Promise<void> => invoke("register_provider_host", { name, host, kind }),
  removeProviderHost: (host: string): Promise<void> =>
    invoke("remove_provider_host", { host }),

  // shells
  detectShells: (): Promise<DetectedShell[]> => invoke("detect_shells"),
  openInShell: (command: string, workingDir: string): Promise<void> =>
    invoke("open_in_shell", { command, workingDir }),

  // window
  toggleDevtools: (): Promise<boolean> => invoke("toggle_devtools"),
  isDevtoolsOpen: (): Promise<boolean> => invoke("is_devtools_open"),
  /// Fetch an image blob at a specific revision and return it as a data URL,
  /// or `null` if it doesn't exist at that revision. `spec` is one of:
  ///   - `"WORK"` for the working-tree file (read from disk)
  ///   - `"INDEX"` for the staged blob (`git show :<file>`)
  ///   - a commit sha / revspec (`git show <spec>:<file>`)
  /// Drives image previews in DiffView so binary image files render inline
  /// instead of the generic "Binary file" placeholder.
  readImageBlobAt: (
    repoPath: string,
    spec: string,
    file: string
  ): Promise<string | null> =>
    invoke("read_image_blob_at", { repoPath, spec, file }),
  resolveBlobOid: (
    repoPath: string,
    spec: string,
    file: string
  ): Promise<string | null> =>
    invoke("resolve_blob_oid", { repoPath, spec, file }),
  readTextBlobAt: (
    repoPath: string,
    spec: string,
    file: string,
    maxBytes: number
  ): Promise<TextBlob | null> =>
    invoke("read_text_blob_at", { repoPath, spec, file, maxBytes }),
  readImageAsDataUrl: (path: string): Promise<string> =>
    invoke("read_image_as_data_url", { path }),
  quitApp: (): Promise<void> => invoke("quit_app"),
  showNotification: (title: string, body: string): Promise<void> =>
    invoke("show_notification", { title, body }),
  noteRepoOpened: (workspaceId: Uuid, path: string): Promise<RecentRepo[]> =>
    invoke("note_repo_opened", { workspaceId, path }),
  listRecentRepos: (): Promise<RecentRepo[]> => invoke("list_recent_repos"),
  updaterStatus: (): Promise<UpdaterStatus> => invoke("updater_status"),
  updaterCheck: (): Promise<UpdateInfo | null> => invoke("updater_check"),
  updaterInstall: (): Promise<void> => invoke("updater_install"),
  createTutorialRepo: (parent: string): Promise<string> =>
    invoke("create_tutorial_repo", { parent }),
  tutorialState: (path: string): Promise<TutorialState> =>
    invoke("tutorial_state", { path }),
  endTutorial: (path: string): Promise<void> => invoke("end_tutorial", { path }),
  webviewHeartbeat: (): Promise<void> => invoke("webview_heartbeat"),
};
