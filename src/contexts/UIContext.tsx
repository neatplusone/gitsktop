import { createContext, useCallback, useContext, useState } from "react";
import type { ReactNode } from "react";
import type { MissingRemote, ProviderKind, Uuid } from "../types";

interface UIContextValue {
  repoSettingsPath: string | null;
  openRepositorySettings: (path: string) => void;
  closeRepositorySettings: () => void;

  releaseNotesOpen: boolean;
  openReleaseNotes: () => void;
  closeReleaseNotes: () => void;
  /** One-off "Open with…" for this repository. Doesn't change any preference. */
  openWithPath: string | null;
  openOpenWith: (path: string) => void;
  closeOpenWith: () => void;
  /** Repository → Discard all. One-shot rather than a counter: ChangesList mounts
   *  with the tab, and a stale counter would re-offer a discard on every mount. */
  discardAllRequest: boolean;
  requestDiscardAll: () => void;
  clearDiscardAllRequest: () => void;

  aboutOpen: boolean;
  openAbout: () => void;
  closeAbout: () => void;
  /** Git hooks review dialog, for the active repository. */
  hooksOpen: boolean;
  openHooks: () => void;
  closeHooks: () => void;
  /** Worktrees dialog. Opened from the Repository menu; the path is the
   *  repo whose worktrees are being managed. */
  worktreesPath: string | null;
  openWorktrees: (path: string) => void;
  closeWorktrees: () => void;

  shortcutsOpen: boolean;
  openShortcuts: () => void;
  closeShortcuts: () => void;

  /** Ctrl+K search across every workspace. `toggle` is what the shortcut
   *  calls, so pressing it again closes the popup. */
  globalSearchOpen: boolean;
  openGlobalSearch: () => void;
  closeGlobalSearch: () => void;
  toggleGlobalSearch: () => void;

  identitiesOpen: boolean;
  /** Which tab to land on. Defaults to "accounts"; the workspace identity row
   *  passes "identities" so "No identity set" opens where the default is set. */
  identitiesTab: IdentitiesTab;
  openIdentities: (tab?: IdentitiesTab) => void;
  closeIdentities: () => void;

  cloneOpen: boolean;
  openClone: () => void;
  /** Separate from `openClone` because that one is passed straight to
   *  `onClick`, so a parameter on it would receive the click event. Prefills
   *  only: the clone still takes a click. */
  openCloneWithUrl: (url: string) => void;
  cloneSeedUrl: string | null;
  clearCloneSeed: () => void;
  closeClone: () => void;

  newRepoOpen: boolean;
  openNewRepo: () => void;
  closeNewRepo: () => void;

  /** Path of the repo being published to a remote host, or null when the
   *  Publish dialog is closed. Opened from the Toolbar "Publish repository"
   *  button (shown when the repo has no remote) and the Repository menu. */
  publishPath: string | null;
  openPublish: (path: string) => void;
  closePublish: () => void;
  /** Create-PR dialog and PR list, for this repo path. */
  createPrPath: string | null;
  openCreatePr: (path: string) => void;
  closeCreatePr: () => void;
  prListPath: string | null;
  openPrList: (path: string) => void;
  closePrList: () => void;
  /** Open the create-branch dialog, optionally starting at a commit or branch. */
  createBranchRequest: { base: string | null; label: string | null } | null;
  requestCreateBranch: (base: string | null, label: string | null) => void;
  clearCreateBranchRequest: () => void;
  /** Bumped by the menu; the Toolbar owns the merge dialog this leads to. */
  updateFromDefaultTick: number;
  requestUpdateFromDefault: () => void;
  /** Repository the "Fork and push" dialog is open for. */
  forkPath: string | null;
  openFork: (path: string) => void;
  closeFork: () => void;
  /** Set alongside `publishPath` when the dialog is creating the repository an
   *  existing `origin` already points at, rather than publishing a new one. */
  publishMissingRemote: MissingRemote | null;
  openCreateMissingRemote: (path: string, target: MissingRemote) => void;

  addLocalOpen: boolean;
  openAddLocal: () => void;
  /** Prefills only, for the same reason as `openCloneWithUrl`. */
  openAddLocalWithPath: (path: string) => void;
  addLocalSeedPath: string | null;
  clearAddLocalSeed: () => void;
  closeAddLocal: () => void;

  bulkAddOpen: boolean;
  openBulkAdd: () => void;
  closeBulkAdd: () => void;

  /** Path of the repo being targeted by the Remove Repository dialog,
   *  or null when the dialog is closed. The dialog is opened from the
   *  Sidebar right-click menu, the Repository titlebar menu, and the
   *  Ctrl+Backspace global shortcut — all three set this slot. */
  removeRepoPath: string | null;
  openRemoveRepo: (path: string) => void;
  closeRemoveRepo: () => void;

  /** ID of the workspace targeted by the Workspace Delete dialog, or
   *  null when closed. The dialog looks up the full workspace + its
   *  repos through useWorkspaces so it sees the current state instead
   *  of a frozen snapshot. */
  workspaceDeleteId: Uuid | null;
  openWorkspaceDelete: (id: Uuid) => void;
  closeWorkspaceDelete: () => void;

  accountSignIn: AccountSignInTarget | null;
  openAccountSignIn: (target: AccountSignInTarget) => void;
  closeAccountSignIn: () => void;

  /** One-shot request emitted by the titlebar Branch menu. Toolbar
   *  observes this and opens the matching modal/popover, then clears it.
   *  "list" opens the BranchPopover anchored to the toolbar branch pill
   *  (used for delete + merge, which both pick from the list). */
  branchActionRequest: ToolbarAction | null;
  requestBranchAction: (action: ToolbarAction) => void;
  clearBranchActionRequest: () => void;

  /** Monotonic counter bumped by Edit → Find… / Ctrl+F. The active tab's
   *  filter input observes it and focuses itself. A counter (not a boolean)
   *  so two requests in a row both fire; 0 = never requested. */
  findRequest: number;
  requestFind: () => void;

  /** "Move into workspace folder" — one checkout from the repo menu, or
   *  every loose one from the overview's nudge. Null when closed. */
  repoMove: RepoMoveRequest | null;
  openRepoMove: (req: RepoMoveRequest) => void;
  closeRepoMove: () => void;

  layoutExportOpen: boolean;
  openLayoutExport: () => void;
  closeLayoutExport: () => void;

  layoutImportOpen: boolean;
  openLayoutImport: () => void;
  closeLayoutImport: () => void;
}

/** One-shot requests to things the Toolbar owns. */
export type ToolbarAction = "create" | "rename" | "list" | "orphan" | "stash" | "repos";

export interface RepoMoveRequest {
  workspaceId: Uuid;
  paths: string[];
}

export type IdentitiesTab = "accounts" | "identities";

export type AccountSignInMethod = "pat" | "oauth" | "userpass" | "choose";

export interface AccountSignInTarget {
  providerHost: string;
  providerKind: ProviderKind;
  /** Which sign-in phase to land on. `choose` shows the picker (default when
   *  the provider supports more than one method); explicit values jump
   *  straight to the matching phase. */
  method?: AccountSignInMethod;
  /** Re-authenticating an existing identity (its OAuth grant went dead). When
   *  set, a successful OAuth flow skips the name/email preview and finalizes
   *  straight away with the known values — re-auth shouldn't re-ask what the
   *  user already chose. */
  reauth?: { displayName: string; email: string };
}

const Ctx = createContext<UIContextValue | null>(null);

/** App-wide UI state for modals that get opened from multiple places
 * (menu bar, sidebar context menus, toolbar buttons, etc.). The modals
 * themselves render once at the App root and observe this state. */
export function UIProvider({ children }: { children: ReactNode }) {
  const [repoSettingsPath, setRepoSettingsPath] = useState<string | null>(null);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [hooksOpen, setHooksOpen] = useState(false);
  const [worktreesPath, setWorktreesPath] = useState<string | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [identitiesOpen, setIdentitiesOpen] = useState(false);
  const [identitiesTab, setIdentitiesTab] = useState<IdentitiesTab>("accounts");
  const [cloneOpen, setCloneOpen] = useState(false);
  const [cloneSeedUrl, setCloneSeedUrl] = useState<string | null>(null);
  const [addLocalSeedPath, setAddLocalSeedPath] = useState<string | null>(null);
  const [newRepoOpen, setNewRepoOpen] = useState(false);
  const [publishPath, setPublishPath] = useState<string | null>(null);
  const [createPrPath, setCreatePrPath] = useState<string | null>(null);
  const [prListPath, setPrListPath] = useState<string | null>(null);
  const [publishMissingRemote, setPublishMissingRemote] =
    useState<MissingRemote | null>(null);
  const [addLocalOpen, setAddLocalOpen] = useState(false);
  const [bulkAddOpen, setBulkAddOpen] = useState(false);
  const [removeRepoPath, setRemoveRepoPath] = useState<string | null>(null);
  const [workspaceDeleteId, setWorkspaceDeleteId] = useState<Uuid | null>(null);
  const [accountSignIn, setAccountSignIn] = useState<
    AccountSignInTarget | null
  >(null);
  const [createBranchRequest, setCreateBranchRequest] = useState<{
    base: string | null;
    label: string | null;
  } | null>(null);
  const [updateFromDefaultTick, setUpdateFromDefaultTick] = useState(0);
  const [forkPath, setForkPath] = useState<string | null>(null);
  const [branchActionRequest, setBranchActionRequest] = useState<ToolbarAction | null>(
    null
  );
  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);
  const [openWithPath, setOpenWithPath] = useState<string | null>(null);
  const [discardAllRequest, setDiscardAllRequest] = useState(false);
  const [findRequest, setFindRequest] = useState(0);
  const [repoMove, setRepoMove] = useState<RepoMoveRequest | null>(null);
  const [layoutExportOpen, setLayoutExportOpen] = useState(false);
  const [layoutImportOpen, setLayoutImportOpen] = useState(false);

  const value: UIContextValue = {
    repoSettingsPath,
    openRepositorySettings: useCallback(
      (path: string) => setRepoSettingsPath(path),
      []
    ),
    closeRepositorySettings: useCallback(() => setRepoSettingsPath(null), []),
    releaseNotesOpen,
    openReleaseNotes: useCallback(() => setReleaseNotesOpen(true), []),
    closeReleaseNotes: useCallback(() => setReleaseNotesOpen(false), []),
    openWithPath,
    openOpenWith: useCallback((path: string) => setOpenWithPath(path), []),
    closeOpenWith: useCallback(() => setOpenWithPath(null), []),
    discardAllRequest,
    requestDiscardAll: useCallback(() => setDiscardAllRequest(true), []),
    clearDiscardAllRequest: useCallback(() => setDiscardAllRequest(false), []),
    aboutOpen,
    openAbout: useCallback(() => setAboutOpen(true), []),
    closeAbout: useCallback(() => setAboutOpen(false), []),
    hooksOpen,
    openHooks: useCallback(() => setHooksOpen(true), []),
    closeHooks: useCallback(() => setHooksOpen(false), []),
    worktreesPath,
    openWorktrees: useCallback((p: string) => setWorktreesPath(p), []),
    closeWorktrees: useCallback(() => setWorktreesPath(null), []),
    shortcutsOpen,
    openShortcuts: useCallback(() => setShortcutsOpen(true), []),
    closeShortcuts: useCallback(() => setShortcutsOpen(false), []),
    globalSearchOpen,
    openGlobalSearch: useCallback(() => setGlobalSearchOpen(true), []),
    closeGlobalSearch: useCallback(() => setGlobalSearchOpen(false), []),
    toggleGlobalSearch: useCallback(() => setGlobalSearchOpen((o) => !o), []),
    identitiesOpen,
    identitiesTab,
    openIdentities: useCallback((tab: IdentitiesTab = "accounts") => {
      setIdentitiesTab(tab);
      setIdentitiesOpen(true);
    }, []),
    closeIdentities: useCallback(() => setIdentitiesOpen(false), []),
    cloneOpen,
    openClone: useCallback(() => {
      setCloneSeedUrl(null);
      setCloneOpen(true);
    }, []),
    openCloneWithUrl: useCallback((url: string) => {
      setCloneSeedUrl(url);
      setCloneOpen(true);
    }, []),
    cloneSeedUrl,
    clearCloneSeed: useCallback(() => setCloneSeedUrl(null), []),
    closeClone: useCallback(() => {
      setCloneSeedUrl(null);
      setCloneOpen(false);
    }, []),
    newRepoOpen,
    openNewRepo: useCallback(() => setNewRepoOpen(true), []),
    closeNewRepo: useCallback(() => setNewRepoOpen(false), []),
    createPrPath,
    openCreatePr: useCallback((p: string) => setCreatePrPath(p), []),
    closeCreatePr: useCallback(() => setCreatePrPath(null), []),
    prListPath,
    openPrList: useCallback((p: string) => setPrListPath(p), []),
    closePrList: useCallback(() => setPrListPath(null), []),
    publishPath,
    openPublish: useCallback((path: string) => {
      setPublishMissingRemote(null);
      setPublishPath(path);
    }, []),
    closePublish: useCallback(() => {
      setPublishPath(null);
      setPublishMissingRemote(null);
    }, []),
    createBranchRequest,
    requestCreateBranch: useCallback(
      (base: string | null, label: string | null) =>
        setCreateBranchRequest({ base, label }),
      []
    ),
    clearCreateBranchRequest: useCallback(() => setCreateBranchRequest(null), []),
    updateFromDefaultTick,
    requestUpdateFromDefault: useCallback(
      () => setUpdateFromDefaultTick((t) => t + 1),
      []
    ),
    forkPath,
    openFork: useCallback((path: string) => setForkPath(path), []),
    closeFork: useCallback(() => setForkPath(null), []),
    publishMissingRemote,
    openCreateMissingRemote: useCallback(
      (path: string, target: MissingRemote) => {
        setPublishMissingRemote(target);
        setPublishPath(path);
      },
      []
    ),
    addLocalOpen,
    openAddLocal: useCallback(() => {
      setAddLocalSeedPath(null);
      setAddLocalOpen(true);
    }, []),
    openAddLocalWithPath: useCallback((path: string) => {
      setAddLocalSeedPath(path);
      setAddLocalOpen(true);
    }, []),
    addLocalSeedPath,
    clearAddLocalSeed: useCallback(() => setAddLocalSeedPath(null), []),
    closeAddLocal: useCallback(() => {
      setAddLocalSeedPath(null);
      setAddLocalOpen(false);
    }, []),
    bulkAddOpen,
    openBulkAdd: useCallback(() => setBulkAddOpen(true), []),
    closeBulkAdd: useCallback(() => setBulkAddOpen(false), []),
    removeRepoPath,
    openRemoveRepo: useCallback(
      (path: string) => setRemoveRepoPath(path),
      []
    ),
    closeRemoveRepo: useCallback(() => setRemoveRepoPath(null), []),
    workspaceDeleteId,
    openWorkspaceDelete: useCallback(
      (id: Uuid) => setWorkspaceDeleteId(id),
      []
    ),
    closeWorkspaceDelete: useCallback(() => setWorkspaceDeleteId(null), []),
    accountSignIn,
    openAccountSignIn: useCallback(
      (target: AccountSignInTarget) => setAccountSignIn(target),
      []
    ),
    closeAccountSignIn: useCallback(() => setAccountSignIn(null), []),
    branchActionRequest,
    requestBranchAction: useCallback(
      (action: ToolbarAction) => setBranchActionRequest(action),
      []
    ),
    clearBranchActionRequest: useCallback(
      () => setBranchActionRequest(null),
      []
    ),
    findRequest,
    requestFind: useCallback(() => setFindRequest((n) => n + 1), []),
    repoMove,
    openRepoMove: useCallback((req: RepoMoveRequest) => setRepoMove(req), []),
    closeRepoMove: useCallback(() => setRepoMove(null), []),
    layoutExportOpen,
    openLayoutExport: useCallback(() => setLayoutExportOpen(true), []),
    closeLayoutExport: useCallback(() => setLayoutExportOpen(false), []),
    layoutImportOpen,
    openLayoutImport: useCallback(() => setLayoutImportOpen(true), []),
    closeLayoutImport: useCallback(() => setLayoutImportOpen(false), []),
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useUI() {
  const v = useContext(Ctx);
  if (!v) throw new Error("useUI must be used inside UIProvider");
  return v;
}
