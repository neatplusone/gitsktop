import { SshPromptModal } from "./components/SshPromptModal/SshPromptModal";
import { UpstreamGoneDialog } from "./components/NetworkDialogs/UpstreamGoneDialog";
import { ForkDialog } from "./components/NetworkDialogs/ForkDialog";
import { useEffect, useRef, useState } from "react";
import { WorkspaceProvider, useWorkspaces } from "./contexts/WorkspaceContext";
import { RepoProvider, useRepo } from "./contexts/RepoContext";
import { PullStrategyDialog } from "./components/PullStrategyDialog/PullStrategyDialog";
import { PreferencesProvider, usePreferences } from "./contexts/PreferencesContext";
import { CredentialStoreProvider } from "./contexts/CredentialStoreContext";
import { GitHealthProvider } from "./contexts/GitHealthContext";
import { LfsBanner } from "./components/LfsBanner/LfsBanner";
import { HooksBanner } from "./components/HooksBanner/HooksBanner";
import { HooksDialog } from "./components/HooksDialog/HooksDialog";
import { RepoHooksProvider } from "./contexts/RepoHooksContext";
import { UpdateProvider } from "./contexts/UpdateContext";
import { UpdateBanner } from "./components/AppShell/UpdateBanner";
import { TutorialPanel } from "./components/AppShell/TutorialPanel";
import { OpenWithDialog } from "./components/AppShell/OpenWithDialog";
import { ReleaseNotesDialog } from "./components/AppShell/ReleaseNotesDialog";
import { ShellEffects } from "./components/AppShell/ShellEffects";
import { UIProvider, useUI } from "./contexts/UIContext";
import { ToastProvider, useToast } from "./contexts/ToastContext";
import { ErrorToastHost } from "./components/ErrorToast/ErrorToast";
import { IdentityAvatarsProvider } from "./contexts/IdentityAvatarsContext";
import { RepoVisibilityProvider } from "./contexts/RepoVisibilityContext";
import { RepoStatusesProvider } from "./contexts/RepoStatusesContext";
import { PullRequestProvider } from "./contexts/PullRequestContext";
import { CreatePrDialog } from "./components/PullRequests/CreatePrDialog";
import { PrListDialog } from "./components/PullRequests/PrListDialog";
import { TokenRefreshOnFocus } from "./contexts/TokenRefreshOnFocus";
import type { ReactNode } from "react";
import type { Uuid } from "./types";
import { Titlebar } from "./components/Titlebar/Titlebar";
import { Toolbar } from "./components/Toolbar/Toolbar";
import { WorkspaceRail } from "./components/WorkspaceRail/WorkspaceRail";
import { Sidebar } from "./components/Sidebar/Sidebar";
import { MainPane } from "./components/MainPane/MainPane";
import { PreferencesModal } from "./components/PreferencesModal/PreferencesModal";
import { RepositorySettings } from "./components/RepositorySettings/RepositorySettings";
import { IdentitiesModal } from "./components/IdentitiesModal/IdentitiesModal";
import { AboutModal } from "./components/AboutModal/AboutModal";
import { WorktreesDialog } from "./components/WorktreesDialog/WorktreesDialog";
import { ShortcutsModal } from "./components/ShortcutsModal/ShortcutsModal";
import { CloneDialog } from "./components/CloneDialog/CloneDialog";
import { NewRepositoryDialog } from "./components/NewRepositoryDialog/NewRepositoryDialog";
import { PublishDialog } from "./components/PublishDialog/PublishDialog";
import { AddLocalRepositoryDialog } from "./components/AddLocalRepositoryDialog/AddLocalRepositoryDialog";
import { BulkAddDialog } from "./components/BulkAddDialog/BulkAddDialog";
import { RemoveRepositoryDialog } from "./components/RemoveRepositoryDialog/RemoveRepositoryDialog";
import { WorkspaceDeleteDialog } from "./components/WorkspaceDeleteDialog/WorkspaceDeleteDialog";
import { ConfirmPushIdentityDialog } from "./components/ConfirmPushIdentityDialog/ConfirmPushIdentityDialog";
import { AccountSignInModal } from "./components/AccountSignInModal/AccountSignInModal";
import { NetworkErrorBanner } from "./components/NetworkErrorBanner/NetworkErrorBanner";
import { ConflictOperationBanner } from "./components/ConflictOperationBanner/ConflictOperationBanner";
import { HistoryRewrittenBanner } from "./components/HistoryRewrittenBanner/HistoryRewrittenBanner";
import { CredentialStoreBanner } from "./components/CredentialStoreBanner/CredentialStoreBanner";
import { GitMissingBanner } from "./components/GitMissingBanner/GitMissingBanner";
import { ResizeHotzones } from "./components/ResizeHotzones/ResizeHotzones";
import { OnboardingWizard } from "./components/OnboardingWizard/OnboardingWizard";
import { RepoMoveDialog } from "./components/WorkspaceLayoutDialogs/RepoMoveDialog";
import { LayoutExportDialog } from "./components/WorkspaceLayoutDialogs/LayoutExportDialog";
import { LayoutImportDialog } from "./components/WorkspaceLayoutDialogs/LayoutImportDialog";
import { GlobalSearch } from "./components/GlobalSearch/GlobalSearch";
import { CliIntentHandler } from "./components/CliIntentHandler/CliIntentHandler";
import { HSplit } from "./components/Splitter/Splitter";
import { api, appErrorMessage } from "./api";
import { useWorkspaces as useWorkspacesForModals } from "./contexts/WorkspaceContext";
import "./App.css";

function isInTauriRuntime(): boolean {
  return (
    typeof (window as unknown as { __TAURI_INTERNALS__?: unknown })
      .__TAURI_INTERNALS__ !== "undefined"
  );
}

function NoTauriRuntime() {
  return (
    <div
      style={{
        padding: 32,
        maxWidth: 560,
        margin: "10vh auto",
        fontFamily: "var(--font-ui)",
        color: "var(--text)",
        background: "var(--bg-elev)",
        borderRadius: 8,
        border: "1px solid var(--border)",
      }}
    >
      <h1 style={{ marginTop: 0, fontSize: 18 }}>Gitsktop runs as a desktop app.</h1>
      <p style={{ fontSize: 13 }}>
        This page is the React UI served by Vite during development. It only
        works inside the Gitsktop desktop window because every git operation
        needs the Tauri Rust runtime — none of those calls work in a regular
        browser.
      </p>
      <p style={{ fontSize: 13 }}>
        To run the app, use <code>pnpm tauri dev</code> in the project
        directory, or install a release build.
      </p>
    </div>
  );
}

function Shell() {
  const { loading, error } = useWorkspaces();
  if (loading) {
    return <div style={{ padding: 24, color: "var(--text)" }}>Loading…</div>;
  }
  if (error) {
    return (
      <div style={{ padding: 24, color: "var(--danger)" }}>
        Config error: {error}
      </div>
    );
  }
  // Rail is hoisted to be a sibling of the Toolbar column (not below it), so
  // toolbar visibility — which collapses when no repo is selected — no longer
  // bumps the rail's vertical position.
  return (
    <div
      style={{
        display: "flex",
        flex: 1,
        minHeight: 0,
        overflow: "hidden",
        background: "var(--bg)",
      }}
    >
      <WorkspaceRail />
      <div
        style={{
          flex: 1,
          minWidth: 0,
          display: "flex",
          flexDirection: "column",
        }}
      >
        <Toolbar />
        <UpdateBanner />
        <GitMissingBanner />
        <LfsBanner />
        <HooksBanner />
        <CredentialStoreBanner />
        <ConflictOperationBanner />
        <HistoryRewrittenBanner />
        <NetworkErrorBanner />
        <TutorialPanel />
        <div style={{ flex: 1, minHeight: 0, display: "flex" }}>
          <HSplit
            first={<Sidebar />}
            second={<MainPane />}
            initialFirstSize={240}
            minFirst={200}
            maxFirst={560}
            storageKey="gitsktop.sidebarWidth"
            respondsToPaneShortcut
          />
        </div>
      </div>
    </div>
  );
}

/// Decides between the first-run wizard and the normal app shell. The wizard
/// shows only on a genuinely fresh install (no workspaces, no identities, not
/// yet onboarded); an existing user who predates the onboarding flag is marked
/// onboarded silently so it never appears for them.
function MainContent() {
  // prefsLoading is critical: without it, this gate can read stale DEFAULT_PREFS
  // when workspaces+identities finish loading before preferences do, then write
  // those defaults back via updatePrefs's shallow merge — wiping theme/blur_emails.
  const { prefs, updatePrefs, loading: prefsLoading } = usePreferences();
  const { workspaces, loading } = useWorkspaces();
  const [identityCount, setIdentityCount] = useState<number | null>(null);
  // Latched once at first load — so data the wizard itself creates (a workspace
  // in step 2) doesn't retroactively flip the decision and eject the user.
  const [mode, setMode] = useState<"pending" | "wizard" | "app">("pending");

  useEffect(() => {
    api
      .listIdentities()
      .then((l) => setIdentityCount(l.length))
      .catch(() => setIdentityCount(0));
  }, []);

  useEffect(() => {
    if (mode !== "pending" || loading || prefsLoading || identityCount === null) return;
    if (prefs.onboarded) {
      setMode("app");
    } else if (workspaces.length === 0 && identityCount === 0) {
      setMode("wizard"); // fresh install
    } else {
      // Existing user predating the onboarding flag — mark done, skip the wizard.
      updatePrefs({ onboarded: true }).catch(() => {});
      setMode("app");
    }
  }, [mode, loading, prefsLoading, identityCount, prefs.onboarded, workspaces.length, updatePrefs]);

  // Wizard finished/skipped (onboarded flipped) → switch to the normal shell.
  useEffect(() => {
    if (mode === "wizard" && prefs.onboarded) setMode("app");
  }, [mode, prefs.onboarded]);

  if (mode === "pending") return null;
  if (mode === "wizard") return <OnboardingWizard />;
  // Only mounted past onboarding, which is what holds CLI intents until then.
  return (
    <>
      <Shell />
      <CliIntentHandler />
    </>
  );
}

/** One chooser for every Pull entry point. */
function GlobalPullChooser() {
  const { pullChooser, closePullChooser, doPull } = useRepo();
  const { activeRepoPath } = useWorkspacesForModals();
  // doPull acts on the active repository, so a chooser for any other can't run.
  const chooser = pullChooser?.path === activeRepoPath ? pullChooser : null;
  return (
    <PullStrategyDialog
      open={chooser !== null}
      ahead={chooser?.ahead ?? 0}
      behind={chooser?.behind ?? 0}
      onCancel={closePullChooser}
      onChoose={(strategy) => {
        closePullChooser();
        void doPull(strategy);
      }}
    />
  );
}

/** Same scoping as the chooser: the dialog acts on the active repository only. */
function GlobalUpstreamGone() {
  const { upstreamGone, closeUpstreamGone, requestPull, refreshAll } = useRepo();
  const { activeRepoPath } = useWorkspacesForModals();
  return (
    <UpstreamGoneDialog
      target={upstreamGone?.path === activeRepoPath ? upstreamGone : null}
      onClose={closeUpstreamGone}
      onSwitched={() => {
        void refreshAll().then(() => requestPull());
      }}
    />
  );
}

function GlobalFork() {
  const { forkPath, closeFork } = useUI();
  const { refreshAll, dismissNetworkError } = useRepo();
  return (
    <ForkDialog
      path={forkPath}
      onClose={closeFork}
      onDone={() => {
        dismissNetworkError();
        void refreshAll();
      }}
    />
  );
}

function GlobalModals(): ReactNode {
  // The two handlers below were the last native alerts in the app — missed
  // by the 2026-07-14 toast sweep because they live here rather than in a
  // component directory.
  const { showError } = useToast();
  const {
    repoSettingsPath,
    closeRepositorySettings,
    aboutOpen: _aboutOpen,
    identitiesOpen,
    identitiesTab,
    closeIdentities,
    cloneOpen,
    closeClone,
    cloneSeedUrl,
    clearCloneSeed,
    newRepoOpen,
    closeNewRepo,
    publishPath,
    publishMissingRemote,
    closePublish,
    worktreesPath,
    closeWorktrees,
    addLocalOpen,
    closeAddLocal,
    addLocalSeedPath,
    clearAddLocalSeed,
    bulkAddOpen,
    closeBulkAdd,
    removeRepoPath,
    openRemoveRepo,
    closeRemoveRepo,
    workspaceDeleteId,
    closeWorkspaceDelete,
    openRepositorySettings,
  } = useUI();
  void _aboutOpen;
  const {
    activeRepoPath,
    ensureWorkspace,
    addRepoToWorkspaceById,
    refresh,
  } = useWorkspacesForModals();
  const {
    doPush,
    refreshAll,
    pushIdentityWarning,
    dismissPushIdentityWarning,
    proceedPendingPush,
  } = useRepo();

  // Global Ctrl+Backspace → open the Remove Repository dialog for the
  // active repo. Skip when focus is in an input/textarea/contenteditable
  // (those treat Ctrl+Backspace as "delete previous word"). Skip when
  // the dialog itself is already open so users can use Ctrl+Backspace
  // inside its inputs. Use a ref to read the latest active repo so the
  // listener doesn't need to re-bind on every refresh.
  const activeRepoRef = useRef<string | null>(activeRepoPath);
  activeRepoRef.current = activeRepoPath;
  const removeOpenRef = useRef(removeRepoPath !== null);
  removeOpenRef.current = removeRepoPath !== null;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      if (e.key !== "Backspace") return;
      if (removeOpenRef.current) return;
      const t = e.target as HTMLElement | null;
      if (
        t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          t.isContentEditable)
      ) {
        return;
      }
      const path = activeRepoRef.current;
      if (!path) return;
      e.preventDefault();
      openRemoveRepo(path);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [openRemoveRepo]);

  // After the remote repo is created + `origin` wired up, refresh status so we
  // pick up the new remote, then push the current branch (sets upstream).
  const handlePublished = async () => {
    closePublish();
    try {
      await refreshAll();
      await doPush();
    } catch (e) {
      showError(`Couldn't publish: ${appErrorMessage(e)}`);
    }
  };

  const handleCloned = async (path: string, workspaceId: Uuid | "auto") => {
    closeClone();
    try {
      const targetWs =
        workspaceId === "auto"
          ? await ensureWorkspace()
          : { id: workspaceId };
      await addRepoToWorkspaceById(targetWs.id, path);
      await refresh();
    } catch (e) {
      showError(`Couldn't add the cloned repository: ${appErrorMessage(e)}`);
    }
  };

  return (
    <>
      <PreferencesModal />
      <AboutModal />
      <HooksDialog />
      <ReleaseNotesDialog />
      <OpenWithDialog />
      <RepoMoveDialog />
      <LayoutExportDialog />
      <LayoutImportDialog />
      <WorktreesDialog
        open={worktreesPath !== null}
        repoPath={worktreesPath}
        onClose={closeWorktrees}
        onChanged={() => void refreshAll()}
      />
      <ShortcutsModal />
      <GlobalSearch />
      <IdentitiesModal
        open={identitiesOpen}
        onClose={closeIdentities}
        initialTab={identitiesTab}
      />
      <RepositorySettings
        open={repoSettingsPath !== null}
        repoPath={repoSettingsPath}
        onClose={closeRepositorySettings}
      />
      <ConfirmPushIdentityDialog
        warning={pushIdentityWarning}
        onCancel={dismissPushIdentityWarning}
        onPushAnyway={() => {
          void proceedPendingPush();
        }}
        onOpenSettings={() => {
          dismissPushIdentityWarning();
          if (activeRepoPath) openRepositorySettings(activeRepoPath);
        }}
      />
      <CloneDialog
        open={cloneOpen}
        onClose={closeClone}
        onCloned={handleCloned}
        seedUrl={cloneSeedUrl}
        onSeedConsumed={clearCloneSeed}
      />
      <NewRepositoryDialog
        open={newRepoOpen}
        onClose={closeNewRepo}
        onCreated={closeNewRepo}
      />
      <GlobalPullChooser />
      <GlobalUpstreamGone />
      <GlobalFork />
      <SshPromptModal />
      <PublishDialog
        open={publishPath !== null}
        repoPath={publishPath}
        missingRemote={publishMissingRemote}
        onClose={closePublish}
        onPublished={handlePublished}
      />
      <AddLocalRepositoryDialog
        open={addLocalOpen}
        onClose={closeAddLocal}
        onAdded={closeAddLocal}
        seedPath={addLocalSeedPath}
        onSeedConsumed={clearAddLocalSeed}
      />
      <BulkAddDialog
        open={bulkAddOpen}
        onClose={closeBulkAdd}
        onCompleted={() => {
          void refresh();
        }}
      />
      <RemoveRepositoryDialog
        open={removeRepoPath !== null}
        repoPath={removeRepoPath}
        onClose={closeRemoveRepo}
      />
      <WorkspaceDeleteDialog
        open={workspaceDeleteId !== null}
        workspaceId={workspaceDeleteId}
        onClose={closeWorkspaceDelete}
      />
      <CreatePrDialog />
      <PrListDialog />
      <AccountSignInModal />
    </>
  );
}

function App() {
  const [hasTauri, setHasTauri] = useState<boolean | null>(null);
  useEffect(() => {
    setHasTauri(isInTauriRuntime());
  }, []);
  if (hasTauri === null) return null;
  if (!hasTauri) return <NoTauriRuntime />;
  return (
    <PreferencesProvider>
      <CredentialStoreProvider>
        <GitHealthProvider>
        <UpdateProvider>
        <UIProvider>
          <ToastProvider>
          <IdentityAvatarsProvider>
          <WorkspaceProvider>
            <RepoProvider>
            <RepoHooksProvider>
            <PullRequestProvider>
            <RepoVisibilityProvider>
            <RepoStatusesProvider>
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  height: "100vh",
                  width: "100vw",
                  overflow: "hidden",
                  background: "var(--bg)",
                }}
              >
                <Titlebar />
                <MainContent />
                <GlobalModals />
                <ErrorToastHost />
                <ResizeHotzones />
                <TokenRefreshOnFocus />
                <ShellEffects />
              </div>
            </RepoStatusesProvider>
            </RepoVisibilityProvider>
            </PullRequestProvider>
            </RepoHooksProvider>
            </RepoProvider>
          </WorkspaceProvider>
          </IdentityAvatarsProvider>
          </ToastProvider>
        </UIProvider>
        </UpdateProvider>
        </GitHealthProvider>
      </CredentialStoreProvider>
    </PreferencesProvider>
  );
}

export default App;
