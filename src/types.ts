export type Uuid = string;

export interface Workspace {
  id: Uuid;
  name: string;
  color: string;
  logo: string | null;
  default_identity_id: Uuid | null;
  repositories: WorkspaceRepo[];
  settings: WorkspaceSettings;
  created_at: string;
  /** Folder for this workspace's checkouts, relative to the repos base
   *  directory, `/`-separated. Null = the flat layout. A home, not a mirror:
   *  a repo in several workspaces still lives in exactly one place. */
  folder: string | null;
}

export interface WorkspaceRepo {
  path: string;
  identity_override_id: Uuid | null;
  remote_identity_overrides: Record<string, Uuid>;
  settings: RepoSettings;
  excluded_paths: string[];
  /** Display-only alias for list rows and filtering; per workspace-entry
   *  so the same path can carry different names in different workspaces. */
  display_alias: string | null;
  /** Pinned repos sort to the top of the workspace's list. */
  pinned: boolean;
  /** Editor for this checkout, over the preference. Null inherits. Never
   *  travels in a layout file: it is a command line we would run. */
  external_editor?: string | null;
}

export interface WorkspaceSettings {
  confirm_force_push: boolean;
  confirm_history_rewrite: boolean;
  default_commit_template: string | null;
  /** Shape for new branch names, e.g. `feature/{user}/{name}`. Null or empty
   *  means names are used exactly as typed. See utils/branchTemplate.ts. */
  branch_name_template: string | null;
  /** Add a Signed-off-by trailer for the committing identity. */
  sign_off: boolean;
}

/** Mirrors commit_flow::HookFailure. */
export interface HookFailure {
  hook: string;
  output: string;
  /** `--no-verify` skips only pre-commit and commit-msg. */
  bypassable: boolean;
  head: string | null;
}

/** Mirrors commit_flow::CommitOutcome. A set `hook_failure` means no commit. */
export interface CommitOutcome {
  hook_failure: HookFailure | null;
}

/** Mirrors commit_flow::HookBypass: the click on "Ignore and continue". */
export interface HookBypass {
  hook: string;
  expected_head: string | null;
}

export interface RepoSettings {
  autostash_on_pull: boolean;
  prune_on_fetch: boolean;
  fetch_tags: boolean;
  default_upstream_branch: string | null;
  /** Overrides what the remote advertises. Inert until set. */
  default_branch: string | null;
}

export interface DefaultBranch {
  branch: string | null;
  source: "setting" | "remote" | "local" | null;
  reason: string | null;
}

export interface BranchAccess {
  can_push: boolean | null;
  protected: boolean | null;
}

export interface ForkPreview {
  host: string;
  owner: string;
  name: string;
  account: string;
  origin_url: string;
  remote_name: string;
  branch: string;
}

export interface ForkResult {
  remote_name: string;
  remote_url: string;
  branch: string;
}

export interface SshPromptEvent {
  id: string;
  kind: "passphrase" | "unknown_host";
  key_path: string | null;
  retry: boolean;
  host: string | null;
  key_type: string | null;
  fingerprint: string | null;
}

export type TokenIssuer = "pat" | "oauth_pkce";

export type AuthMethod =
  | {
      kind: "token";
      keychain_key: string;
      username_hint: string | null;
      // The next chunk extended the Token shape — every new field is optional
      // (Rust uses `#[serde(default)]`) so identities created before the chunk
      // still deserialize. `host` is empty for legacy tokens.
      host?: string;
      provider_kind?: ProviderKind | null;
      refresh_keychain_key?: string | null;
      expires_at?: string | null;
      scopes?: string[];
      issuer?: TokenIssuer;
      /** The OAuth app that minted this token. Absent for PATs and older tokens. */
      oauth_client_id?: string | null;
      /** Not this build's own GitHub app's token, app unknown. Older tokens only. */
      oauth_app_foreign?: boolean;
    }
  | {
      kind: "ssh_key";
      public_key_path: string;
      private_key_path: string;
      passphrase_keychain_key: string | null;
    }
  | {
      kind: "user_pass";
      username: string;
      password_keychain_key: string;
      host?: string;
      provider_kind?: ProviderKind | null;
    }
  | { kind: "none" };

export type SigningFormat = "openpgp" | "ssh" | "x509";

export interface Identity {
  id: Uuid;
  display_name: string;
  email: string;
  auth: AuthMethod;
  signing_key: string | null;
  sign_commits: boolean;
  /** Mirrors git's `gpg.format` config knob. Defaults to "openpgp". */
  signing_format: SigningFormat;
  display_avatar_url: string | null;
  /**
   * Set when this OAuth identity's refresh grant was rejected server-side
   * (`invalid_grant`): the refresh token is dead and only re-sign-in recovers
   * it. The UI surfaces a one-click re-sign-in while this is true; a successful
   * sign-in/refresh clears it.
   */
  needs_reauth: boolean;
}

/** Which tier of the identity-resolution chain produced the effective identity.
 *  Mirrors Rust `IdentitySource`. */
export type IdentitySource =
  | "remote_override"
  | "repo_override"
  | "workspace_default"
  /** No explicit override and the workspace default couldn't authenticate to
   *  the remote's host — a signed-in identity matching the host was picked. */
  | "host_match"
  | "none";

/** The identity that will actually be used for an op on a repo, resolved
 *  through the per-remote → repo override → workspace default chain. Mirrors
 *  Rust `EffectiveIdentity` (`resolve_effective_identity`). */
export interface EffectiveIdentity {
  identity: Identity | null;
  source: IdentitySource;
  /** Auth host (Token/UserPass only), lowercased; null for SSH/none auth. */
  identity_host: string | null;
  /** Short account label (username/login) for the identity, when known. */
  identity_account: string | null;
  /** Host parsed from the remote URL, when a remote was given and resolvable. */
  remote_host: string | null;
  /** True only when both hosts are known and differ — a push would auth to the
   *  wrong host. Never true for SSH/none identities. */
  host_mismatch: boolean;
}

/// Mirrors `commands::credential_store::DistroFamily`. The credential-store
/// banner uses `unknown` to hide the one-click install button.
export type DistroFamily =
  | "debian"
  | "fedora"
  | "arch"
  | "suse"
  | "unknown";

export interface LinuxDistroInfo {
  family: DistroFamily;
  id: string;
  pretty_name: string;
}

/// Result of a `pkexec <pkgmgr> install …` invocation. Reused for both
/// `install_keyring_packages` and `install_git_packages` — same shape.
export interface PkexecInstallResult {
  command: string;
  exit_code: number | null;
  stdout: string;
  stderr: string;
}

/// Outcome of the startup `git --version` probe. `ok: false` means
/// clone / fetch / push will all silently fail until the user installs
/// `git`; the GitMissingBanner surfaces this with a one-click install.
export interface GitProbeStatus {
  /** git runs at all. A git that runs but is too old still has `ok: true` —
   *  the install banner's wording and its install button are wrong for that
   *  case, so `too_old` is separate. */
  ok: boolean;
  /** The raw `git --version` line, for display. */
  version: string | null;
  reason: string | null;
  /** `[major, minor, patch]`, or null when the line did not parse. An
   *  unreadable version gets the benefit of the doubt everywhere: guessing
   *  wrong would disable a feature that works. */
  version_parts: [number, number, number] | null;
  /** Older than anything the app can drive. */
  too_old: boolean;
  /** The minimum, so the UI names it without hardcoding a number that then
   *  drifts from the one the backend enforces. */
  min_version: string;
  /** Features switched off because this git predates them. */
  unsupported: UnsupportedFeature[];
  /** `git lfs version`'s line, or null when git-lfs isn't there. */
  git_lfs_version: string | null;
}

/** A feature the installed git is too old for. Data rather than a prose
 *  string, so a control can be disabled and explained in one breath. */
export interface UnsupportedFeature {
  /** Stable key to match on — `"worktrees"`. */
  key: string;
  label: string;
  /** The version that would enable it, e.g. `"2.36"`. */
  needs: string;
}

/** Per-slot outcome from `migrate_credential_backend`. Slot names are
 *  account-name strings like `token:<uuid>` or `password:<uuid>`. */
export interface SlotMigration {
  slot: string;
  outcome: "migrated" | "already_set" | "missing" | "failed";
  detail: string | null;
}

export interface MigrationReport {
  from: CredentialBackend;
  to: CredentialBackend;
  slots: SlotMigration[];
  /** True only when every slot either migrated cleanly or was a no-op
   *  (already_set / missing). On false the preference stays at `from`. */
  success: boolean;
}

export interface GpgSecretKey {
  key_id: string;
  uid: string;
  short: string;
}

export interface SshSigningKey {
  public_key_path: string;
  key_type: string;
  comment: string;
}

export type ProviderKind =
  | "github"
  | "gitlab"
  | "gitea"
  | "forgejo"
  | "bitbucket"
  | "generic";

export interface ProviderEmail {
  email: string;
  primary: boolean;
  verified: boolean;
  /** GitHub exposes "public"/"private"; null elsewhere. */
  visibility: string | null;
  /** True for no-reply addresses Gitsktop synthesized from the user's
   *  id/login (not returned by the provider's emails API). */
  synthesized: boolean;
}

export interface ValidatedAccount {
  login: string;
  name: string | null;
  email: string | null;
  avatar_url: string | null;
  scopes: string[];
  available_emails: ProviderEmail[];
}

export type Theme = "system" | "light" | "dark";

/** Phase 3 of the credential-store UX: where Gitsktop writes secrets.
 *  `system_keyring` is the default (Secret Service / macOS Keychain /
 *  Windows Credential Manager). `encrypted_file` writes
 *  `~/.config/gitsktop/credentials.enc` (AES-256-GCM, machine-bound key).
 *  `in_memory` loses every secret on app restart. */
export type CredentialBackend =
  | "system_keyring"
  | "encrypted_file"
  | "in_memory";

export interface Preferences {
  theme: Theme;
  external_editor: string | null;
  shell: string | null;
  /** Set once the first-launch auto-pick for editor+shell has run. Round-trip
   * it faithfully: posting a Preferences object without it lets the backend
   * default it to false and re-seed over a deliberate "None". */
  tools_seeded: boolean;
  diff_tool: string | null;
  hint_mode: boolean;
  /** Give commit hooks the login shell's environment. */
  hooks_use_login_shell_env: boolean;
  /** Whether repositories' git hooks run. See exec_policy.rs. */
  run_git_hooks: HookMode;
  confirm_undo_commit: boolean;
  /** Show the discard-changes confirmation dialog before discarding a file.
   *  Discarded files move to the OS Trash (recoverable); the prompt still
   *  fires by default until the user opts out. */
  confirm_discard_changes: boolean;
  /** Confirm before force-pushing (rewrites the remote branch). */
  confirm_force_push: boolean;
  /** Confirm before checking out a commit into a detached HEAD. */
  confirm_checkout_commit: boolean;
  /** Confirm before dropping a stash entry (irreversible). */
  confirm_discard_stash: boolean;
  /** Parent directory pre-filled in Clone / New-repository dialogs. When
   *  null, the OS-derived suggestion from `defaultReposDir()` is used,
   *  falling back to the user's home directory. Existing repos are never
   *  moved or re-rooted. */
  repos_base_dir: string | null;
  /** When true, every rendered email is wrapped in <PrivateEmail> which
   *  applies a CSS blur and unblurs on hover. Useful for screenshots
   *  and pair-programming sessions. */
  blur_emails: boolean;
  credential_backend: CredentialBackend;
  onboarded: boolean;
  /** Account PublishDialog pre-selects. Null keeps the default tab order
   *  (GitHub first); a stale UUID silently falls through to that order. */
  default_publish_identity_id: Uuid | null;
  /** What happens to uncommitted changes when switching branches:
   *  ask each time (default), always bring them to the target branch,
   *  or always leave them stashed on the source branch. */
  branch_switch_dirty_strategy: BranchSwitchDirtyStrategy;
  /** Render diffs with -w (whitespace-only changes hidden). Hunk-level
   *  staging hides while on — indices wouldn't match the plain diff the
   *  staging commands re-fetch. */
  hide_whitespace_in_diffs: boolean;
  /** Show diffs side by side rather than unified. */
  diff_split_view: boolean;
  /** CSS tab-size for diff text (default 4). */
  diff_tab_size: number;
  /** Wrap long diff lines. On by default — the viewer has always wrapped;
   *  off gives conventional horizontal scrolling with aligned columns. */
  diff_wrap_lines: boolean;
  /** Order of the branch picker when no filter is typed. */
  branch_sort: BranchSort;
  /** Draw the commit-graph gutter in the history list. */
  commit_graph: boolean;
  /** Show branch, divergence and dirty state on each sidebar repo row. */
  sidebar_repo_status: boolean;
  /** Render `feat(scope):` prefixes in the history as coloured badges. */
  conventional_commit_badges: boolean;
  /** Colour diff text by language. */
  diff_syntax_highlighting: boolean;
  /** Diff font family; null follows the app's own monospace stack. */
  diff_font_family: string | null;
  /** Diff font size in px. */
  diff_font_size: number;
  /** Initial branch pre-filled in NewRepositoryDialog; null means "main".
   *  Gitsktop-only — never writes git's global init.defaultBranch. */
  default_branch_name: string | null;
  zoom_level: number;
  notifications_enabled: boolean;
  update_check_automatically: boolean;
  underline_links: boolean;
  reduce_motion: boolean;
  hide_on_close: boolean;
  prefer_absolute_dates: boolean;
}

export type BranchSwitchDirtyStrategy = "ask" | "always_bring" | "always_leave";

/** Mirrors git_cli::DirtySwitchAction. */
export type DirtySwitchAction = "bring" | "leave";

/** Mirrors git_cli::PrecommitWarnings. */
export interface PrecommitWarnings {
  conflict_marker_files: string[];
  oversized_files: { path: string; bytes: number }[];
}

/** Mirrors git_cli::MergePreflight. */
export interface MergePreflight {
  /** False when the prediction couldn't run (old git, unrelated
   *  histories) — show the plain confirm text instead. */
  known: boolean;
  clean: boolean;
  conflicted_files: string[];
}

/** Mirrors git_cli::RebaseResult. */
export interface RebaseResult {
  /** The rebase paused on a conflict (continue/abort surface takes over). */
  conflicted: boolean;
  /** HEAD was already based on the target — nothing replayed. */
  already_up_to_date: boolean;
  /** New HEAD after a clean rebase (null when conflicted). */
  new_head: string | null;
}

/** Mirrors git_cli::BranchDivergence. */
export interface BranchDivergence {
  name: string;
  /** Commits on this branch not on base (ahead). */
  ahead: number;
  /** Commits on base not on this branch (behind). */
  behind: number;
}

/** Mirrors git_cli::SquashMergeResult. */
export interface SquashMergeResult {
  /** The squash staged changes but left conflict markers to resolve. */
  conflicted: boolean;
  /** The branch had nothing ahead of HEAD — nothing was staged. */
  already_up_to_date: boolean;
  /** Suggested commit summary (single subject, or a count). */
  summary: string;
  /** Suggested commit description (bullet list when squashing >1 commit). */
  description: string;
}

/** Mirrors git_cli::DirtySwitchOutcome. */
export interface DirtySwitchOutcome {
  /** "switched" (clean tree, or git carried the changes natively) ·
   *  "stashed_on_source" (leave) · "carried_via_stash" (bring, clean pop) ·
   *  "carried_with_conflicts" (bring; pop conflicted, stash kept, conflict
   *  markers in the tree). */
  outcome: string;
  /** Message of a stash the operation left behind, when it did. */
  kept_stash: string | null;
}

export interface TagInfo {
  name: string;
  /** The commit the tag points at (annotated tags dereferenced). */
  target_sha: string;
  annotated: boolean;
}

export interface CommitSummary {
  sha: string;
  short_sha: string;
  /** Parent shas, oldest-first: empty for a root commit, one for an
   *  ordinary commit, two or more for a merge. `parents.length > 1` is the
   *  cheap merge test; a graph renderer walks these edges for its lanes. */
  parents: string[];
  author_name: string;
  author_email: string;
  committer_name: string;
  committer_email: string;
  timestamp: string;
  message: string;
  /** Full body (everything after the subject line), incl. Co-authored-by
   * trailers. Use {@link splitCommitBody} to separate description from
   * collaborators. */
  body: string;
  refs: string[];
  /** Tag names decorating this commit (also present in `refs`, stripped). */
  tags: string[];
}

export interface UndoneCommit {
  sha: string;
  summary: string;
  body: string;
}

export type OperationKind = "merge" | "cherry_pick" | "revert" | "rebase";

export interface OperationStep {
  current: number;
  total: number;
}

/** An in-progress git operation that left the tree paused (usually on a
 *  conflict). `ours_label`/`theirs_label` are concrete branch/commit names
 *  computed by the backend — render verbatim, never reason about ours/theirs. */
export interface OperationState {
  kind: OperationKind;
  ours_label: string;
  theirs_label: string;
  step?: OperationStep;
}

export interface RepoStatus {
  current_branch: string | null;
  detached_head: boolean;
  ahead: number;
  behind: number;
  has_conflicts: boolean;
  working_tree_clean: boolean;
  upstream: string | null;
  operation?: OperationState;
}

/** Which repository a checkout belongs to. Mirrors Rust
 *  `git_cli::CheckoutInfo`. Two sidebar rows are checkouts of the same
 *  repository when their `common_dir` matches. */
export interface CheckoutInfo {
  /** Canonicalized `--git-common-dir`: the shared `.git`. */
  common_dir: string;
  /** A linked worktree rather than the main checkout. */
  linked: boolean;
}

/** What to do with one commit in an interactive rebase. Mirrors Rust
 *  `git_cli::TodoAction`.
 *
 *  Deliberately smaller than git's own todo vocabulary: `exec` as a
 *  user-supplied action runs arbitrary shell in the repository and turns a
 *  failed command into a paused rebase, so it is a rider rather than
 *  half-built. */
export type TodoAction =
  | "pick"
  | "reword"
  | "edit"
  | "squash"
  | "fixup"
  | "drop";

export interface TodoEntry {
  sha: string;
  action: TodoAction;
  /** Required for `reword` (the new message) and `squash` (the resulting
   *  commit's message). Ignored otherwise. */
  message: string | null;
}

/** The result of a multi-commit sequencer operation — cherry-pick, squash,
 *  reorder. Mirrors Rust `git_cli::SequencerOutcome`.
 *
 *  A conflict is a pause, not a failure: git keeps its sequencer state, the
 *  commits that already applied stay applied, and `ConflictOperationBanner`
 *  takes over with continue / skip / abort. Callers must branch on
 *  `conflicted` — treating the result as a sha would silently pass
 *  `undefined` to whatever expects one. */
export interface SequencerOutcome {
  conflicted: boolean;
  /** The resulting commit after a clean run; null when conflicted. */
  head: string | null;
}

export type FileStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "type_changed"
  | "unknown";

export type DiffLineKind = "context" | "add" | "del";

export interface DiffLine {
  kind: DiffLineKind;
  content: string;
  /** git printed `\\ No newline at end of file` right after this line. Always
   * sent by the backend; optional so test fixtures can leave it out. */
  no_newline?: boolean;
}

/** Lines picked from one hunk of the displayed diff. `expected_lines` holds what
 * was shown at `line_indices`, prefix included, so a file that moved underneath
 * the selection is refused rather than patched. */
export interface HunkLineSelection {
  hunk_index: number;
  line_indices: number[];
  expected_lines: string[];
}

/** A working-tree path's state. Absent is a real state: a deleted file has no
 * pre-image, and a fully discarded addition has no post-image. */
export type FileSnapshot =
  | { state: "absent" }
  | { state: "present"; oid: string; mode: string; perms: number | null }
  | { state: "unknown" };

export interface DiscardBackup {
  pre: FileSnapshot;
  post: FileSnapshot;
  /** The discard happened, this went wrong after it, and the backup still works. */
  warning?: string | null;
}

/** Mirrors exec_policy::HookMode. */
export type HookMode = "off" | "ask" | "on";

/** Mirrors exec_policy::ConfigSource. */
export interface HookConfigSource {
  value: string;
  /** local / worktree / global / system; empty when git is too old to say. */
  scope: string;
  origin: string;
}

/** Mirrors exec_policy::RepoHooksStatus. */
export interface RepoHooksStatus {
  mode: HookMode;
  hooks_dir: string;
  hooks_path: HookConfigSource | null;
  fsmonitor: HookConfigSource | null;
  active: { name: string; size: number; lfs_stock: boolean }[];
  users_own_hooks: boolean;
  uses_lfs: boolean;
  oversize: boolean;
  fingerprint: string;
  allowed: boolean;
  lapsed: boolean;
  blocked: boolean;
}

/** Mirrors lfs::LfsStatus. */
export interface LfsStatus {
  installed: boolean;
  version: string | null;
  uses_lfs: boolean;
  hooks_installed: boolean;
  filter_configured: boolean;
  mismatch: "none" | "attributes_without_setup" | "setup_without_attributes";
  patterns: { pattern: string; source: string }[];
}

/** Mirrors lfs::LfsTrackPreview. */
export interface LfsTrackPreview {
  files: { path: string; unstaged: boolean }[];
  attributes_unstaged: boolean;
}

export interface DiffHunk {
  header: string;
  old_start: number;
  old_lines: number;
  new_start: number;
  new_lines: number;
  lines: DiffLine[];
}

/** Mirrors commands::window::TextBlob. `text` is null when `too_big`, and `oid`
 * is null for the working tree, which is what keeps it out of the token cache. */
export interface TextBlob {
  oid: string | null;
  text: string | null;
  too_big: boolean;
}

export interface FileDiff {
  path: string;
  old_path: string | null;
  status: FileStatus;
  hunks: DiffHunk[];
  is_binary: boolean;
}

export interface CommitDiff {
  sha: string;
  files: FileDiff[];
}

/** Two refs compared the way a pull request would. `merge_base` is null for
 *  unrelated histories, where `diff` is empty. `ahead` and `behind` are oldest
 *  first and may be cut short; the totals are not. */
export interface BranchCompare {
  base_sha: string;
  head_sha: string;
  merge_base: string | null;
  ahead: CommitSummary[];
  behind: CommitSummary[];
  ahead_total: number;
  behind_total: number;
  diff: CommitDiff;
}

/** What `gitsktop open` / `gitsktop clone` asked for. Prefills or selects only. */
export type CliIntent =
  | { kind: "open"; path: string }
  | { kind: "clone"; url: string };

export interface ExportReport {
  copied: number;
  skipped: number;
  deletes: number;
  renames: number;
  dest: string;
  notesPath: string | null;
  errors: [string, string][];
}

export type ChangeKind =
  | "conflicted"
  | "staged_and_unstaged"
  | "staged"
  | "unstaged"
  | "untracked"
  | "ignored";

export interface WorkingChange {
  path: string;
  old_path: string | null;
  index_status: string;
  worktree_status: string;
  kind: ChangeKind;
}

export interface BranchInfo {
  name: string;
  is_current: boolean;
  is_remote: boolean;
  /** Stays populated after the remote ref is deleted — pair it with
   * `upstream_gone` before treating a branch as published. */
  upstream: string | null;
  /** git's `[gone]`: the configured upstream no longer exists on the remote. */
  upstream_gone: boolean;
  ahead: number | null;
  behind: number | null;
  last_commit_sha: string | null;
  last_commit_subject: string | null;
  last_commit_timestamp: string | null;
}

/** A checkout of a repository: the main one, or a linked worktree. */
export interface WorktreeEntry {
  path: string;
  head: string;
  /** Short branch name; null on a detached HEAD. */
  branch: string | null;
  /** The repository's own checkout. Always first in the list. */
  is_main: boolean;
  is_bare: boolean;
  is_detached: boolean;
  is_locked: boolean;
  lock_reason: string | null;
  /** git considers the directory gone and the admin entry stale. */
  is_prunable: boolean;
}

/** One page of whole-history search results. */
export interface CommitSearchPage {
  commits: CommitSummary[];
  /** Matches across every predicate, before paging. */
  total: number;
  /** The scan hit its cap; there may be older matches not reachable here. */
  truncated: boolean;
}

export interface RemoteInfo {
  name: string;
  fetch_url: string | null;
  push_urls: string[];
  web_url: string | null;
}

/** Branch-picker ordering. Mirrors `config::BranchSort`. */
export type BranchSort = "last_modified" | "name";

export interface RepoGitUser {
  name: string | null;
  email: string | null;
  /** This checkout is a linked worktree, so `--local` git config actually
   * lives in the main checkout and is shared by every worktree. */
  shared_across_worktrees: boolean;
  /** The other worktrees sharing that config, for the warning copy. */
  sibling_worktrees: string[];
}

export interface StashEntry {
  /** Display only — the list renumbers. Address stashes by `sha`. */
  idx: number;
  /** The stash commit's object id; stable for the entry's life. */
  sha: string;
  label: string;
  message: string;
  branch: string | null;
  /** ISO-8601 creation time of the stash commit. */
  created_at: string | null;
}

export type EditorSource =
  | "path"
  | "snap"
  | "flatpak"
  | "toolbox"
  | "registry"
  | "bundle";

export interface DetectedEditor {
  kind: string;
  display_name: string;
  command: string;
  installed: boolean;
  version: string | null;
  source: EditorSource;
  uses_shell: boolean;
}

export interface DetectedShell {
  kind: string;
  display_name: string;
  command: string;
  installed: boolean;
  source: EditorSource;
}

export interface DetectedDiffTool {
  /** git `mergetool --tool=<name>` value; also the picker's stored command. */
  kind: string;
  display_name: string;
  command: string;
  installed: boolean;
}

/** A host → provider-kind registration (built-ins seeded; custom ones added
 *  via the Custom hosts pane). */
export interface ProviderProfile {
  name: string;
  hosts: string[];
  kind: ProviderKind;
}

export interface CreateRepoOptions {
  default_branch: string;
  description: string | null;
  init_readme: boolean;
  gitignore_template: string | null;
  license_template: string | null;
  license_holder: string | null;
}

// ─── OAuth + auth-recovery additions ──────────────────────────────────────

export interface OAuthAppOverrideView {
  host: string;
  client_id: string;
  has_secret: boolean;
  scopes: string[] | null;
  auth_url: string | null;
  token_url: string | null;
  provider_kind: ProviderKind;
  created_at: string;
}

export interface OAuthAppOverrideInput {
  host: string;
  client_id: string;
  client_secret: string | null;
  scopes: string[] | null;
  auth_url: string | null;
  token_url: string | null;
  provider_kind: ProviderKind;
}

export interface OAuthStart {
  flow_id: Uuid;
  auth_url: string;
  redirect_uri: string;
}

export type OAuthStatus =
  | { status: "pending" }
  | { status: "exchanging" }
  | {
      status: "succeeded";
      login: string;
      name: string | null;
      email: string | null;
      avatar_url: string | null;
      scopes: string[];
      has_refresh: boolean;
      available_emails: ProviderEmail[];
    }
  | { status: "failed"; reason: string };

export interface CredentialStoreStatus {
  ok: boolean;
  reason: string | null;
}

export interface KeyringRepairResult {
  /// What the repair did: "created" | "unlocked" | "already_ok".
  action: string;
  /// Post-repair round-trip probe of the system-keyring backend.
  ok: boolean;
  reason: string | null;
}

/// Mirrors `commands::account::MissingRemote`.
export interface MissingRemote {
  remote_url: string;
  host: string;
  provider_kind: ProviderKind;
  owner: string;
  name: string;
  can_create: boolean;
  is_ssh: boolean;
  branch: string;
  explicit_origin: boolean;
}

export interface ResolvedProvider {
  host: string;
  kind: ProviderKind;
}

export interface RemoteRepoSummary {
  name: string;
  full_name: string;
  clone_url: string;
  ssh_url: string | null;
  description: string | null;
  private: boolean;
  fork: boolean;
  archived: boolean;
  default_branch: string | null;
  updated_at: string | null;
}

/// One git repository found on disk by `discover_git_repos`. `origin_url`
/// and `head_ref` are best-effort and may be null (no remote / no commits).
export interface DiscoveredRepo {
  path: string;
  origin_url: string | null;
  head_ref: string | null;
  is_bare: boolean;
  /** A linked worktree of another checkout, not a standalone clone. */
  is_worktree: boolean;
}

// A namespace a new repo can be created under in the publish dialog: the
// signed-in user, or an org/group they can create in. For GitLab `login` is
// the group's full path; the backend resolves it to a namespace_id.
export type OwnerKind = "user" | "org";

export interface OwnerOption {
  login: string;
  kind: OwnerKind;
  avatar_url: string | null;
}

// AppError::GitAuth shape (the only variant the backend tags structurally).
export type AuthScheme = "https" | "ssh" | "unknown";
export type AuthHint =
  | "bad_credentials"
  | "no_credentials"
  | "insufficient_scope"
  | "ssh_pubkey"
  | "terminal_prompts_disabled"
  | "tls_cert_invalid"
  | "permission_denied"
  | "saml_required"
  | "ssh_host_key_changed"
  | "generic";

export interface GitAuthFailure {
  kind: "git_auth";
  raw: string;
  scheme: AuthScheme;
  hint: AuthHint;
  operation: "clone" | "fetch" | "pull" | "push" | string;
  remote_url: string | null;
}

/** Tagged shape for `AppError::ApiAuth` — emitted when a provider REST/API
 *  call rejects our credentials (401) or the token lacks a scope (403). Routed
 *  to the same host sign-in recovery surface as `git_auth`. `host` is parsed
 *  from the request URL so the banner can resolve the provider without a
 *  remote URL. */
export interface ApiAuthFailure {
  kind: "api_auth";
  raw: string;
  host: string | null;
  hint: AuthHint;
}

/** Tagged shape for `AppError::OAuthInvalidGrant` — emitted when an OAuth
 *  refresh-token grant is rejected server-side (`invalid_grant`). The refresh
 *  token is dead and only re-sign-in recovers it, so the frontend routes on
 *  `kind === "oauth_invalid_grant"` to a one-click re-authenticate surface.
 *  `host` may be null (some providers don't echo it); callers fall back to the
 *  active identity's host. */
export interface OAuthInvalidGrantFailure {
  kind: "oauth_invalid_grant";
  raw: string;
  host: string | null;
}

/** Tagged shape for `AppError::RepoPathMissing` — emitted when the stored
 *  workspace-repo path is gone or no longer a git checkout. The frontend
 *  routes on `kind === "repo_path_missing"` to render `MissingRepoBanner`
 *  (Locate… / Remove from workspace) instead of a generic error. */
export interface RepoPathMissingFailure {
  kind: "repo_path_missing";
  path: string;
}

/** Tagged shape for `AppError::NotAGitRepository` — emitted when the chosen
 *  add-local path is a real directory but has no `.git`. The frontend routes
 *  on `kind === "not_a_git_repository"` to offer a one-click `git init` +
 *  re-attempt instead of a dead-end error. */
export interface NotAGitRepositoryFailure {
  kind: "not_a_git_repository";
  path: string;
}

/** Tagged shape for `AppError::GitMissing` — emitted when spawning `git`
 *  returns `io::ErrorKind::NotFound` (no `git` binary on PATH). The frontend
 *  routes on `kind === "git_missing"` to show a clear "see the banner above"
 *  message instead of the cryptic raw `io error: No such file or directory`. */
export interface GitMissingFailure {
  kind: "git_missing";
  message: string;
}

/** `push_tag` refused: the remote has this tag on another object. Remote
 *  fields are null when the follow-up ls-remote failed. `remote_sha` is the
 *  tag ref's own object (the force push's lease); the `*_commit` fields are
 *  what each side peels to. */
export interface TagExistsOnRemoteFailure {
  kind: "tag_exists_on_remote";
  raw: string;
  name: string;
  remote: string;
  local_commit: string | null;
  remote_sha: string | null;
  remote_commit: string | null;
}

/** `preflight_repo_move`: what moving a checkout into a workspace folder
 *  would do. Non-empty `blockers` means the move will be refused. */
export interface MovePlan {
  source: string;
  destination: string | null;
  blockers: string[];
  warnings: string[];
  /** Every workspace that lists the checkout, by name. All follow the move. */
  workspaces: string[];
}

export interface LayoutExportSummary {
  workspaces: number;
  checkouts: number;
  identities: number;
}

export type LayoutCheckoutAction = "present" | "clone" | "occupied" | "unavailable";

export interface LayoutPlannedCheckout {
  key: string;
  target: string;
  action: LayoutCheckoutAction;
  clone_url: string | null;
  outside_root: boolean;
  workspaces: string[];
}

export interface LayoutPlannedIdentity {
  key: string;
  display_name: string;
  email: string;
  host: string | null;
  login: string | null;
  kind: string;
  /** The identity on this machine it maps to; null = sign-in needed. */
  matched: Uuid | null;
}

export interface LayoutPlannedWorkspace {
  name: string;
  merge_into: Uuid | null;
  repo_count: number;
}

export interface LayoutImportPlan {
  root: string;
  exported_at: string;
  checkouts: LayoutPlannedCheckout[];
  identities: LayoutPlannedIdentity[];
  workspaces: LayoutPlannedWorkspace[];
}

export interface LayoutImportReport {
  workspaces_created: number;
  workspaces_merged: number;
  repos_linked: number;
  skipped: string[];
}

// ---- Pull / merge requests (commands/pull_request.rs, provider_pr.rs) ----

/** Mirrors provider_pr::PullRequest. `number` is GitLab's iid there. Every
 *  string here came from whoever opened the PR: render as text, and treat
 *  `head_ref` as a label only. */
export interface PullRequest {
  number: number;
  title: string;
  /** Already checked: http(s) on this repository's host. Null means no open
   *  action, not a URL to go and find elsewhere. */
  url: string | null;
  state: string;
  draft: boolean;
  head_ref: string;
  base_ref: string;
  head_sha: string;
  author: string | null;
  is_fork: boolean;
}

export type ChecksState = "none" | "pending" | "success" | "failure" | "unknown";

/** Mirrors provider_pr::PrChecks. */
export interface PrChecks {
  state: ChecksState;
  total: number;
  failed: number;
  sha: string;
}

export type PrStatus =
  | "ok"
  | "unsupported"
  | "no-account"
  | "rate-limited"
  | "error";

/** Mirrors commands::pull_request::PrEnvelope. */
export interface PrEnvelope<T> {
  status: PrStatus;
  data: T | null;
  retry_after_secs: number | null;
  message: string | null;
}

export interface CurrentPr {
  provider_kind: ProviderKind;
  pr: PullRequest | null;
  checks: PrChecks | null;
}

export interface PrList {
  prs: PullRequest[];
  maybe_more: boolean;
  host: string;
  /** With host and provider_kind, what checkoutPr has origin checked against. */
  repo_path: string;
  provider_kind: ProviderKind;
}

/** Mirrors commands::pull_request::PrCreateContext. */
export interface PrCreateContext {
  api: PrStatus;
  retry_after_secs: number | null;
  provider_kind: ProviderKind | null;
  host: string | null;
  repo_path: string | null;
  local_branch: string | null;
  /** The branch's name on origin; null when it isn't pushed there. */
  head: string | null;
  ahead: number;
  behind: number;
  default_base: string | null;
  account_name: string | null;
  account_email: string | null;
  browser_available: boolean;
}

/** Mirrors commands::pull_request::PrCheckout. */
export interface PrCheckout {
  branch: string;
  outcome: string;
  kept_stash: string | null;
  diverged: boolean;
  behind_pr: boolean;
}

/** Mirrors config::RecentRepo. */
export interface RecentRepo {
  workspace_id: Uuid;
  path: string;
  opened_at: string;
}

/** Mirrors commands::updater::UpdaterStatus. */
export interface UpdaterStatus {
  state: "off" | "unsupported" | "ready";
  reason: string;
}

/** Mirrors commands::updater::UpdateInfo. */
export interface UpdateInfo {
  version: string;
  current_version: string;
  notes: string | null;
  date: string | null;
}

/** Mirrors commands::tutorial::TutorialState. */
export interface TutorialState {
  is_tutorial: boolean;
  branch: string | null;
  dirty: boolean;
  commits_on_main: number;
  has_other_branch: boolean;
  branch_has_practice_file: boolean;
  main_has_practice_file: boolean;
}
