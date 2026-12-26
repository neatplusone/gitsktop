import { useCallback, useEffect, useRef, useState } from "react";
import { Copy, Minus, Search, Square, X } from "lucide-react";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { openUrl, openPath } from "@tauri-apps/plugin-opener";
import { useOpenWorkspaceFolder } from "../../hooks/useOpenWorkspaceFolder";
import { api, appErrorMessage } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useEffectiveEditor } from "../../hooks/useEffectiveEditor";
import { useRepo } from "../../contexts/RepoContext";
import { usePreferences } from "../../contexts/PreferencesContext";
import { useUI } from "../../contexts/UIContext";
import { useToast } from "../../contexts/ToastContext";
import { editorDisplayName } from "../../utils/editorLabels";
import { shellDisplayName } from "../../utils/shellLabels";
import { isComposingEvent } from "../../utils/ime";
import { shellShortcut } from "../../utils/appShortcuts";
import { adjacentMenu, nextMenuIndex } from "../../utils/menuNav";
import { sanitizeZoom, zoomIn, zoomLabel, zoomOut } from "../../utils/zoom";
import { PANE_STEP } from "../../utils/paneSize";
import { PANE_NUDGE_EVENT } from "../Splitter/Splitter";
import { useUpdates } from "../../contexts/UpdateContext";
import styles from "./Titlebar.module.css";
import { useGitHealth } from "../../contexts/GitHealthContext";

const win = getCurrentWebviewWindow();

interface MenuItem {
  label: string;
  shortcut?: string;
  onClick?: () => void;
  disabled?: boolean;
  /** Hover text. Set it whenever `disabled` is true for a reason the label
   *  does not carry — a greyed-out item with no explanation is a dead end. */
  title?: string;
  separator?: boolean;
}

interface MenuDef {
  label: string;
  items: MenuItem[];
}

const WIN_ICON_SIZE = 12;
const WIN_ICON_STROKE = 1.5;

function MinimizeIcon() {
  return (
    <Minus
      size={WIN_ICON_SIZE}
      strokeWidth={WIN_ICON_STROKE}
      aria-hidden="true"
    />
  );
}

function MaximizeIcon() {
  return (
    <Square
      size={WIN_ICON_SIZE}
      strokeWidth={WIN_ICON_STROKE}
      aria-hidden="true"
    />
  );
}

function RestoreIcon() {
  return (
    <Copy
      size={WIN_ICON_SIZE}
      strokeWidth={WIN_ICON_STROKE}
      aria-hidden="true"
    />
  );
}

function CloseIcon() {
  return (
    <X size={WIN_ICON_SIZE} strokeWidth={WIN_ICON_STROKE} aria-hidden="true" />
  );
}

function MenuPopover({
  items,
  anchor,
  onClose,
  focusFirst,
  onSwitchMenu,
}: {
  items: MenuItem[];
  anchor: DOMRect;
  onClose: () => void;
  /** Opened from the keyboard. A mouse open leaves focus alone. */
  focusFirst: boolean;
  onSwitchMenu: (dir: 1 | -1) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  useEffect(() => {
    if (focusFirst) buttons.current[nextMenuIndex(items, -1, 1)]?.focus();
    // Once per opening, and a switch to another menu is another opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusFirst, anchor]);
  const onMenuKey = (e: React.KeyboardEvent) => {
    const current = buttons.current.findIndex(
      (b) => b !== null && b === document.activeElement
    );
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const dir = e.key === "ArrowDown" ? 1 : -1;
      buttons.current[nextMenuIndex(items, current, dir)]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const dir = e.key === "Home" ? 1 : -1;
      buttons.current[nextMenuIndex(items, -1, dir)]?.focus();
    } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      onSwitchMenu(e.key === "ArrowRight" ? 1 : -1);
    }
  };
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      if (ref.current && ref.current.contains(t)) return;
      if (t.closest("[data-menu-button]")) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);
  return (
    <div
      ref={ref}
      className={styles.menuPopover}
      style={{ top: anchor.bottom, left: anchor.left }}
      role="menu"
      onKeyDown={onMenuKey}
    >
      {items.map((it, i) => {
        if (it.separator) {
          return <div key={i} className={styles.menuSeparator} />;
        }
        return (
          <button
            key={i}
            ref={(el) => {
              buttons.current[i] = el;
            }}
            role="menuitem"
            type="button"
            className={styles.menuItem}
            disabled={it.disabled}
            title={it.title}
            onClick={() => {
              it.onClick?.();
              onClose();
            }}
          >
            <span>{it.label}</span>
            {it.shortcut && <span className={styles.menuShortcut}>{it.shortcut}</span>}
          </button>
        );
      })}
    </div>
  );
}

async function safeCall(name: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    console.error(`[titlebar] ${name} failed:`, e);
  }
}

export function Titlebar() {
  const { openPreferences, prefs, updatePrefs, loading: prefsLoading } = usePreferences();
  const { activeWorkspace, activeRepoPath, ensureWorkspace, addRepoToWorkspaceById, openRepo } =
    useWorkspaces();
  const updates = useUpdates();
  const editor = useEffectiveEditor(activeRepoPath);
  const {
    status,
    doFetch,
    requestPull,
    doPush,
    doForcePush,
    networkOp,
    setTab,
  } = useRepo();
  const {
    openRepositorySettings,
    openHooks,
    requestUpdateFromDefault,
    openWorktrees,
    openAbout,
    openShortcuts,
    openIdentities,
    openClone,
    openNewRepo,
    openAddLocal,
    openBulkAdd,
    openLayoutExport,
    openLayoutImport,
    openRemoveRepo,
    openPublish,
    requestBranchAction,
    requestFind,
    openGlobalSearch,
    toggleGlobalSearch,
    openCreatePr,
    openPrList,
    openReleaseNotes,
    openOpenWith,
    requestDiscardAll,
  } = useUI();
  const { featureBlockedReason } = useGitHealth();
  const worktreesBlocked = featureBlockedReason("worktrees");
  const { showError } = useToast();
  const openWorkspaceFolder = useOpenWorkspaceFolder();
  const [isMaximized, setIsMaximized] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [openMenu, setOpenMenu] = useState<{
    label: string;
    anchor: DOMRect;
    viaKeyboard?: boolean;
  } | null>(null);
  const menuButtons = useRef<Array<HTMLButtonElement | null>>([]);
  const [devtoolsOpen, setDevtoolsOpen] = useState(false);
  // True when the active repo has at least one remote with a browsable web
  // URL. Mirrors `OpenInBrowser`'s `browsable.length > 0` check so the
  // Repository menu item is consistent with the toolbar button.
  const [hasBrowsableRemote, setHasBrowsableRemote] = useState(false);
  // Whether the repo has any remote at all — gates the "Publish repository…"
  // menu item (publishing creates the first remote).
  const [hasAnyRemote, setHasAnyRemote] = useState(false);
  const [hasOrigin, setHasOrigin] = useState(false);

  const toggleDevtools = useCallback(async () => {
    // Tauri 2's JS API doesn't expose openDevtools/closeDevtools on the
    // WebviewWindow object; the methods live only on the Rust side. We
    // route through a custom Tauri command that flips state on the
    // backend and returns the new "is open" bool.
    try {
      const nowOpen = await api.toggleDevtools();
      setDevtoolsOpen(nowOpen);
    } catch (e) {
      console.warn("[titlebar] devtools toggle failed:", e);
    }
  }, []);

  // Sync initial state from the backend in case devtools was opened via
  // webkit's native Ctrl+Shift+I before the menu was used.
  useEffect(() => {
    let cancelled = false;
    api
      .isDevtoolsOpen()
      .then((v) => !cancelled && setDevtoolsOpen(v))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Full-screen toggle — needs the core:window:allow-set-fullscreen +
  // allow-is-fullscreen capability grants (core:default doesn't cover
  // window ops; a silent no-op here means a missing grant).
  const toggleFullscreen = useCallback(async () => {
    try {
      const now = await win.isFullscreen();
      await win.setFullscreen(!now);
      setIsFullscreen(!now);
    } catch (e) {
      console.error("[titlebar] fullscreen toggle failed:", e);
    }
  }, []);

  // F12 / Ctrl+Shift+I + F11 — function keys live here, not in the
  // Ctrl-accelerator listener below (that one requires e.ctrlKey).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F12" || (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "i")) {
        e.preventDefault();
        void toggleDevtools();
      }
      if (e.key === "F11") {
        e.preventDefault();
        void toggleFullscreen();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [toggleDevtools, toggleFullscreen]);

  // Track whether the active repo has any remote with a browsable web URL —
  // drives whether Repository → Open in browser is enabled. Mirrors the
  // toolbar OpenInBrowser button's `browsable.length > 0` gate.
  useEffect(() => {
    let cancelled = false;
    if (!activeRepoPath) {
      setHasBrowsableRemote(false);
      setHasAnyRemote(false);
      setHasOrigin(false);
      return;
    }
    api
      .listRemotes(activeRepoPath)
      .then((remotes) => {
        if (cancelled) return;
        setHasBrowsableRemote(remotes.some((r) => r.web_url));
        setHasAnyRemote(remotes.length > 0);
        setHasOrigin(remotes.some((r) => r.name === "origin"));
      })
      .catch(() => {
        if (!cancelled) {
          setHasBrowsableRemote(false);
          setHasAnyRemote(false);
          setHasOrigin(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeRepoPath, status?.upstream]);

  useEffect(() => {
    let cancelled = false;
    win.isMaximized()
      .then((m) => !cancelled && setIsMaximized(m))
      .catch((e) => console.error("[titlebar] isMaximized failed:", e));
    win.isFullscreen()
      .then((f) => !cancelled && setIsFullscreen(f))
      .catch(() => {});
    const unlistenPromise = win.onResized(async () => {
      try {
        const m = await win.isMaximized();
        if (!cancelled) setIsMaximized(m);
        // The WM can flip fullscreen without us (e.g. a WM keybinding) —
        // re-read so the menu label stays truthful.
        const f = await win.isFullscreen();
        if (!cancelled) setIsFullscreen(f);
      } catch (e) {
        console.error("[titlebar] onResized handler failed:", e);
      }
    });
    return () => {
      cancelled = true;
      unlistenPromise.then((u) => u()).catch(() => {});
    };
  }, []);

  // Build menus. Most items light up only when a repo is active.
  const repoActive = !!activeRepoPath;
  const busy = networkOp !== null;

  const handleOpenInBrowser = async () => {
    if (!activeRepoPath) return;
    try {
      const remotes = await api.listRemotes(activeRepoPath);
      const target = remotes.find((r) => r.web_url);
      if (target && target.web_url) {
        await openUrl(target.web_url);
      } else {
        showError("No remote with a browsable URL. Add one in Repository settings.");
      }
    } catch (e) {
      showError(appErrorMessage(e));
    }
  };

  const handleShowInFileManager = async () => {
    if (!activeRepoPath) {
      if (activeWorkspace) await openWorkspaceFolder(activeWorkspace);
      return;
    }
    try {
      await openPath(activeRepoPath);
    } catch (e) {
      showError(appErrorMessage(e));
    }
  };

  const handleOpenInEditor = async () => {
    if (!activeRepoPath) return;
    // Unconfigured is a dead end otherwise: the menu item was disabled with no
    // explanation and the accelerator silently did nothing. Send them to the
    // picker instead, matching the Sidebar repo menu.
    if (!editor) {
      openPreferences();
      return;
    }
    try {
      await api.openInEditor(editor, activeRepoPath);
    } catch (e) {
      showError(appErrorMessage(e));
    }
  };

  const handleOpenInShell = async () => {
    if (!activeRepoPath) return;
    if (!prefs.shell) {
      openPreferences();
      return;
    }
    try {
      await api.openInShell(prefs.shell, activeRepoPath);
    } catch (e) {
      showError(appErrorMessage(e));
    }
  };

  // Force-push is offered when the branch has diverged from its upstream
  // (both ahead AND behind). Mirrors GitHub Desktop's pushLabel toggle
  // (its app/src/lib/rebase.ts).
  const upstream = status?.upstream ?? null;
  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  const isForcePushable =
    !!activeRepoPath && upstream !== null && ahead > 0 && behind > 0;

  const handleForcePush = async () => {
    if (!activeRepoPath || !isForcePushable) return;
    const branch = status?.current_branch ?? "<branch>";
    if (
      prefs.confirm_force_push &&
      !window.confirm(
        `Force push "${branch}" to its upstream?\n\nThis rewrites the remote branch with your local history. Anyone else who has pulled the remote branch will need to reset their copy.\n\nUses --force-with-lease for safety: the push aborts if the remote moved.`
      )
    ) {
      return;
    }
    // Routes through RepoContext: a transport failure (e.g. the 504 on a big
    // rewrite) lands in the recovery banner marked `force`, where the
    // chunked-push action can force-chunk it — instead of a dead-end alert.
    await doForcePush();
  };

  const editorLabel = editorDisplayName(editor);
  const openInEditorLabel = editorLabel
    ? `Open in ${editorLabel}`
    : "Open in external editor (set one in Preferences)";

  const shellLabel = shellDisplayName(prefs.shell);
  const openInShellLabel = shellLabel
    ? `Open in ${shellLabel}`
    : "Open in shell (set one in Preferences)";

  // The stored zoom is applied here rather than in PreferencesContext because this
  // is the first place with a toast, and a refused call has to say so.
  const zoomLevel = sanitizeZoom(prefs.zoom_level);
  useEffect(() => {
    if (prefsLoading) return;
    getCurrentWebview()
      .setZoom(zoomLevel)
      .catch((e) => showError(`Couldn't change the zoom: ${appErrorMessage(e)}`));
  }, [zoomLevel, prefsLoading, showError]);

  const setZoom = useCallback(
    (level: number) => {
      updatePrefs({ zoom_level: level }).catch((e) =>
        showError(`Couldn't save the zoom: ${appErrorMessage(e)}`)
      );
    },
    [updatePrefs, showError]
  );

  const goToSummary = useCallback(() => {
    setTab("changes");
    // The Changes tab may be mounting in this same update.
    window.setTimeout(() => {
      document.querySelector<HTMLElement>("[data-commit-summary]")?.focus();
    }, 50);
  }, [setTab]);

  // Global menu accelerators. Single document-level listener that maps
  // key combos to the same handlers the titlebar menu items use. Skips
  // when focus is inside an editable surface so users can still type
  // `n`, `o`, `1`, etc. without triggering menu actions. Only fires
  // when the matching menu item would itself be enabled — mirrors the
  // `disabled` guards used in the menu definitions below.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Ctrl+K works from inside a text field too — that is where you are
      // when you decide to go somewhere else — so it is checked before the
      // editable-surface bail-out below. Never mid-composition.
      if (
        e.ctrlKey &&
        !e.altKey &&
        !e.metaKey &&
        !e.shiftKey &&
        !isComposingEvent(e) &&
        e.key.toLowerCase() === "k"
      ) {
        e.preventDefault();
        toggleGlobalSearch();
        return;
      }
      const shellKey = isComposingEvent(e) ? null : shellShortcut(e);
      if (shellKey) {
        e.preventDefault();
        // Zoom is fine over a dialog. Moving focus or opening a popover behind one
        // isn't, and an open dialog is the common reason to be in a text field.
        const modalOpen = !!document.querySelector('[aria-modal="true"]');
        switch (shellKey) {
          case "zoom-in":
            setZoom(zoomIn(zoomLevel));
            break;
          case "zoom-out":
            setZoom(zoomOut(zoomLevel));
            break;
          case "zoom-reset":
            setZoom(1);
            break;
          case "repo-list":
            if (!modalOpen) requestBranchAction("repos");
            break;
          case "branches":
            if (!modalOpen && repoActive) requestBranchAction("list");
            break;
          case "summary":
            if (!modalOpen && repoActive) goToSummary();
            break;
          case "pane-grow":
          case "pane-shrink":
            if (!modalOpen) {
              const detail = shellKey === "pane-grow" ? PANE_STEP : -PANE_STEP;
              window.dispatchEvent(new CustomEvent(PANE_NUDGE_EVENT, { detail }));
            }
            break;
        }
        return;
      }
      const t = e.target as HTMLElement | null;
      if (t) {
        if (t.matches("input, textarea, select")) return;
        if (t.closest("[contenteditable], [contenteditable='true']")) return;
      }
      if (!e.ctrlKey || e.altKey || e.metaKey) return;
      const key = e.key.toLowerCase();
      const shift = e.shiftKey;

      // File menu
      if (!shift && key === "n") {
        e.preventDefault();
        openNewRepo();
        return;
      }
      if (!shift && key === "o") {
        e.preventDefault();
        openAddLocal();
        return;
      }
      if (shift && key === "o") {
        e.preventDefault();
        openClone();
        return;
      }

      // View menu (sidebar tabs)
      if (!shift && key === "1") {
        e.preventDefault();
        setTab("changes");
        return;
      }
      if (!shift && key === "2") {
        e.preventDefault();
        setTab("history");
        return;
      }

      // Edit menu. Note: the editable-surface early-return above means
      // Ctrl+F won't re-fire from inside a text field — acceptable, the
      // filter is already focused in that case.
      if (!shift && key === "f") {
        if (!repoActive) return;
        e.preventDefault();
        requestFind();
        return;
      }

      // Repository menu
      if (!shift && key === "p") {
        if (!repoActive || !status?.current_branch || busy) return;
        e.preventDefault();
        if (isForcePushable) {
          handleForcePush();
        } else {
          doPush();
        }
        return;
      }
      if (shift && key === "p") {
        if (!repoActive || !status?.upstream || busy) return;
        e.preventDefault();
        requestPull();
        return;
      }
      if (shift && key === "t") {
        if (!repoActive || busy) return;
        e.preventDefault();
        doFetch();
        return;
      }
      if (shift && key === "a") {
        if (!repoActive) return;
        e.preventDefault();
        handleOpenInEditor();
        return;
      }
      if (!shift && key === "`") {
        if (!repoActive) return;
        e.preventDefault();
        handleOpenInShell();
        return;
      }

      // Help menu — works with or without a repo open.
      if (key === "/") {
        e.preventDefault();
        openShortcuts();
        return;
      }

      // Branch menu
      if (shift && key === "n") {
        if (!repoActive) return;
        e.preventDefault();
        requestBranchAction("create");
        return;
      }
      if (shift && key === "m") {
        if (!repoActive || status?.detached_head) return;
        e.preventDefault();
        requestBranchAction("list");
        return;
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [
    openNewRepo,
    openAddLocal,
    openClone,
    setTab,
    repoActive,
    status?.current_branch,
    status?.upstream,
    status?.detached_head,
    busy,
    isForcePushable,
    handleForcePush,
    doPush,
    requestPull,
    doFetch,
    editor,
    handleOpenInEditor,
    prefs.shell,
    handleOpenInShell,
    requestBranchAction,
    requestFind,
    openShortcuts,
    toggleGlobalSearch,
    setZoom,
    zoomLevel,
    goToSummary,
  ]);

  // The modals themselves live in App.tsx's GlobalModals and are opened
  // via UIContext — keeps every entry point (menu, welcome, AddRepoMenu,
  // RepoPopover) using the same dialog instances.

  const handleRemoveRepository = () => {
    if (!activeRepoPath) return;
    openRemoveRepo(activeRepoPath);
  };

  const handleStartTutorial = async () => {
    try {
      const parent = await openDialog({
        directory: true,
        title: "Choose where to create the practice repository",
      });
      if (typeof parent !== "string") return;
      const path = await api.createTutorialRepo(parent);
      const ws = await ensureWorkspace();
      await addRepoToWorkspaceById(ws.id, path);
      await openRepo(ws.id, path);
      setTab("changes");
    } catch (e) {
      showError(`Couldn't create the practice repository: ${appErrorMessage(e)}`);
    }
  };

  const dirty = repoActive && status?.working_tree_clean === false;

  const menus: MenuDef[] = [
    {
      label: "File",
      items: [
        { label: "New repository…", shortcut: "Ctrl+N", onClick: openNewRepo },
        { label: "Add local repository…", shortcut: "Ctrl+O", onClick: openAddLocal },
        { label: "Clone repository…", shortcut: "Ctrl+Shift+O", onClick: openClone },
        { label: "Bulk add repositories…", onClick: openBulkAdd },
        { label: "—", separator: true },
        { label: "Export workspace layout…", onClick: openLayoutExport },
        { label: "Import workspace layout…", onClick: openLayoutImport },
        { label: "—", separator: true },
        { label: "Options…", shortcut: "Ctrl+,", onClick: openPreferences },
        { label: "—", separator: true },
        { label: "Exit", shortcut: "Alt+F4", onClick: () => void api.quitApp() },
      ],
    },
    {
      label: "Edit",
      items: [
        // Undo/Redo/Cut/Copy/Paste stay disabled by design: the webview
        // provides native clipboard + undo inside inputs/textareas, and a
        // titlebar menu item can't reliably act on the previously-focused
        // field (clicking the menu blurs it; execCommand is unreliable on
        // WebKitGTK). Find… is the one Edit action with an app-level target.
        { label: "Undo", shortcut: "Ctrl+Z", disabled: true },
        { label: "Redo", shortcut: "Ctrl+Y", disabled: true },
        { label: "—", separator: true },
        { label: "Cut", shortcut: "Ctrl+X", disabled: true },
        { label: "Copy", shortcut: "Ctrl+C", disabled: true },
        { label: "Paste", shortcut: "Ctrl+V", disabled: true },
        { label: "—", separator: true },
        {
          label: "Find…",
          shortcut: "Ctrl+F",
          disabled: !repoActive,
          onClick: requestFind,
        },
      ],
    },
    {
      label: "View",
      items: [
        // setTab without a repo is harmless, but the items gate on
        // repoActive to match the Ctrl+1/2 accelerators' visible effect.
        {
          label: "Search repositories…",
          shortcut: "Ctrl+K",
          onClick: openGlobalSearch,
        },
        { label: "—", separator: true },
        {
          label: "Changes",
          shortcut: "Ctrl+1",
          disabled: !repoActive,
          onClick: () => setTab("changes"),
        },
        {
          label: "History",
          shortcut: "Ctrl+2",
          disabled: !repoActive,
          onClick: () => setTab("history"),
        },
        {
          label: "Repository list",
          shortcut: "Ctrl+T",
          onClick: () => requestBranchAction("repos"),
        },
        {
          label: "Branches",
          shortcut: "Ctrl+B",
          disabled: !repoActive,
          onClick: () => requestBranchAction("list"),
        },
        {
          label: "Go to commit summary",
          shortcut: "Ctrl+G",
          disabled: !repoActive,
          onClick: goToSummary,
        },
        { label: "—", separator: true },
        {
          label: isFullscreen ? "Exit full screen" : "Toggle full screen",
          shortcut: "F11",
          onClick: () => void toggleFullscreen(),
        },
        { label: "Zoom in", shortcut: "Ctrl+=", onClick: () => setZoom(zoomIn(zoomLevel)) },
        { label: "Zoom out", shortcut: "Ctrl+-", onClick: () => setZoom(zoomOut(zoomLevel)) },
        {
          label: `Reset zoom (${zoomLabel(zoomLevel)})`,
          shortcut: "Ctrl+0",
          onClick: () => setZoom(1),
        },
        { label: "—", separator: true },
        {
          label: devtoolsOpen ? "Close developer tools" : "Open developer tools",
          shortcut: "F12",
          onClick: () => void toggleDevtools(),
        },
      ],
    },
    {
      label: "Repository",
      items: [
        isForcePushable
          ? {
              label: networkOp === "push" ? "Pushing…" : "Force push…",
              shortcut: "Ctrl+P",
              disabled: !repoActive || !status?.current_branch || busy,
              onClick: () => handleForcePush(),
            }
          : {
              label: networkOp === "push" ? "Pushing…" : "Push",
              shortcut: "Ctrl+P",
              disabled: !repoActive || !status?.current_branch || busy,
              onClick: () => doPush(),
            },
        {
          label: "Publish repository…",
          disabled: !repoActive || hasAnyRemote || busy,
          onClick: () => activeRepoPath && openPublish(activeRepoPath),
        },
        {
          label: networkOp === "pull" ? "Pulling…" : "Pull",
          shortcut: "Ctrl+Shift+P",
          disabled: !repoActive || !status?.upstream || busy,
          onClick: () => requestPull(),
        },
        {
          label: networkOp === "fetch" ? "Fetching…" : "Fetch",
          shortcut: "Ctrl+Shift+T",
          disabled: !repoActive || busy,
          onClick: () => doFetch(),
        },
        { label: "—", separator: true },
        {
          label: "Stash all changes…",
          disabled: !dirty,
          title: dirty ? undefined : "There are no changes to stash.",
          onClick: () => requestBranchAction("stash"),
        },
        {
          label: "Discard all changes…",
          disabled: !dirty,
          title: dirty ? undefined : "There are no changes to discard.",
          onClick: () => {
            setTab("changes");
            requestDiscardAll();
          },
        },
        { label: "—", separator: true },
        {
          // Mirrors GitHub Desktop's Repository menu layout: Remove sits
          // directly under Fetch with the Ctrl+Backspace shortcut.
          label: "Remove…",
          shortcut: "Ctrl+Backspace",
          disabled: !repoActive,
          onClick: handleRemoveRepository,
        },
        { label: "—", separator: true },
        {
          label: "Open in browser",
          disabled: !repoActive || !hasBrowsableRemote,
          onClick: handleOpenInBrowser,
        },
        {
          label: repoActive
            ? "Show in file manager"
            : "Open workspace folder",
          disabled: !repoActive && !activeWorkspace?.repositories.length,
          onClick: handleShowInFileManager,
        },
        {
          label: openInShellLabel,
          shortcut: "Ctrl+`",
          disabled: !repoActive,
          onClick: handleOpenInShell,
        },
        {
          label: openInEditorLabel,
          shortcut: "Ctrl+Shift+A",
          disabled: !repoActive,
          onClick: handleOpenInEditor,
        },
        {
          label: "Open with…",
          disabled: !repoActive,
          onClick: () => activeRepoPath && openOpenWith(activeRepoPath),
        },
        { label: "—", separator: true },
        {
          label: "Worktrees…",
          // Listing worktrees needs `worktree list --porcelain -z`, which is
          // git 2.36+. The `-z` is not optional (a path may contain a
          // newline), so rather than keep a second parser for old git the
          // feature switches off and says why.
          disabled: !repoActive || worktreesBlocked !== null,
          title: worktreesBlocked ?? undefined,
          onClick: () => activeRepoPath && openWorktrees(activeRepoPath),
        },
        {
          label: "Repository settings…",
          disabled: !repoActive,
          onClick: () => activeRepoPath && openRepositorySettings(activeRepoPath),
        },
        {
          label: "Git hooks…",
          disabled: !repoActive,
          onClick: openHooks,
        },
        {
          label: "Manage identities…",
          onClick: openIdentities,
        },
      ],
    },
    {
      label: "Branch",
      items: [
        {
          label: "New branch…",
          shortcut: "Ctrl+Shift+N",
          disabled: !repoActive,
          onClick: () => requestBranchAction("create"),
        },
        {
          label: "New orphan branch…",
          disabled: !repoActive,
          onClick: () => requestBranchAction("orphan"),
        },
        {
          label: "Rename current branch…",
          disabled:
            !repoActive ||
            !status?.current_branch ||
            !!status?.detached_head,
          onClick: () => requestBranchAction("rename"),
        },
        {
          label: "Delete branch…",
          disabled: !repoActive,
          onClick: () => requestBranchAction("list"),
        },
        { label: "—", separator: true },
        {
          label: "Merge into current branch…",
          shortcut: "Ctrl+Shift+M",
          disabled: !repoActive || !!status?.detached_head,
          onClick: () => requestBranchAction("list"),
        },
        {
          label: "Update from default branch…",
          disabled: !repoActive || !!status?.detached_head || busy || !hasOrigin,
          title: hasOrigin ? undefined : "This repository has no origin remote.",
          onClick: () => requestUpdateFromDefault(),
        },
        { label: "—", separator: true },
        {
          label: "Pull / merge requests…",
          disabled: !activeRepoPath,
          onClick: () => activeRepoPath && openPrList(activeRepoPath),
        },
        {
          label: "Create pull / merge request…",
          disabled: !activeRepoPath || !!status?.detached_head,
          onClick: () => activeRepoPath && openCreatePr(activeRepoPath),
        },
      ],
    },
    {
      label: "Help",
      items: [
        {
          label: "Report an issue…",
          onClick: () => {
            void openUrl("https://github.com/neatplusone/gitsktop/issues").catch(
              (e) => showError(`Couldn't open browser: ${appErrorMessage(e)}`)
            );
          },
        },
        {
          // Opens the folder with audit.log + config.json — the two files
          // every troubleshooting session starts from.
          label: "Show logs & config",
          onClick: () => {
            void api
              .configDirPath()
              .then((dir) => openPath(dir))
              .catch((e) => showError(`Couldn't open config folder: ${appErrorMessage(e)}`));
          },
        },
        {
          label: "Keyboard shortcuts",
          shortcut: "Ctrl+/",
          onClick: openShortcuts,
        },
        { label: "Release notes", onClick: openReleaseNotes },
        {
          label: updates.checking ? "Checking for updates…" : "Check for updates…",
          disabled: updates.status?.state !== "ready" || updates.checking,
          // A greyed item has to say why, which is the point of the updater's
          // status: an unconfigured build must not look like a broken one.
          title: updates.status?.state === "ready" ? undefined : updates.status?.reason,
          onClick: () => void updates.check(true),
        },
        { label: "Start tutorial…", onClick: () => void handleStartTutorial() },
        { label: "—", separator: true },
        { label: "About Gitsktop", onClick: openAbout },
      ],
    },
  ];

  return (
    <header className={styles.titlebar}>
      <div className={styles.brand} data-tauri-drag-region>
        Gitsktop
      </div>
      <div className={styles.menus}>
        {menus.map((m, menuIndex) => (
          <button
            key={m.label}
            ref={(el) => {
              menuButtons.current[menuIndex] = el;
            }}
            type="button"
            aria-haspopup="menu"
            aria-expanded={openMenu?.label === m.label}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setOpenMenu({
                  label: m.label,
                  anchor: e.currentTarget.getBoundingClientRect(),
                  viaKeyboard: true,
                });
              } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                e.preventDefault();
                const dir = e.key === "ArrowRight" ? 1 : -1;
                menuButtons.current[adjacentMenu(menus.length, menuIndex, dir)]?.focus();
              }
            }}
            data-menu-button
            className={`${styles.menuBtn} ${
              openMenu?.label === m.label ? styles.menuOpen : ""
            }`}
            onClick={(e) => {
              if (openMenu?.label === m.label) {
                setOpenMenu(null);
              } else {
                setOpenMenu({
                  label: m.label,
                  anchor: (e.currentTarget as HTMLButtonElement).getBoundingClientRect(),
                  // detail is 0 for a click the keyboard produced.
                  viaKeyboard: e.detail === 0,
                });
              }
            }}
            onMouseEnter={(e) => {
              if (openMenu) {
                setOpenMenu({
                  label: m.label,
                  anchor: (e.currentTarget as HTMLButtonElement).getBoundingClientRect(),
                });
              }
            }}
          >
            {m.label}
          </button>
        ))}
      </div>
      {/* The button carries no drag attribute: Tauri only starts a drag when
          the element under the pointer has one, so the empty strip either
          side still moves the window and the button still clicks. */}
      <div className={styles.dragRegion} data-tauri-drag-region>
        <button
          type="button"
          className={styles.searchBtn}
          onClick={openGlobalSearch}
          title="Search repositories in every workspace (Ctrl+K)"
          aria-label="Search repositories"
        >
          <Search size={12} strokeWidth={1.8} aria-hidden="true" />
          <span className={styles.searchLabel}>Search repositories</span>
          <kbd className={styles.searchKbd}>Ctrl+K</kbd>
        </button>
      </div>
      <div className={styles.windowButtons}>
        <button
          type="button"
          className={styles.windowBtn}
          aria-label="Minimize"
          title="Minimize"
          onClick={() => safeCall("minimize", () => win.minimize())}
        >
          <MinimizeIcon />
        </button>
        <button
          type="button"
          className={styles.windowBtn}
          aria-label={isMaximized ? "Restore" : "Maximize"}
          title={isMaximized ? "Restore" : "Maximize"}
          onClick={() => safeCall("toggleMaximize", () => win.toggleMaximize())}
        >
          {isMaximized ? <RestoreIcon /> : <MaximizeIcon />}
        </button>
        <button
          type="button"
          className={`${styles.windowBtn} ${styles.windowBtnClose}`}
          aria-label="Close"
          title="Close"
          onClick={() => safeCall("close", () => win.close())}
        >
          <CloseIcon />
        </button>
      </div>
      {openMenu && (
        <MenuPopover
          items={menus.find((m) => m.label === openMenu.label)?.items ?? []}
          anchor={openMenu.anchor}
          onClose={() => setOpenMenu(null)}
          focusFirst={!!openMenu.viaKeyboard}
          onSwitchMenu={(dir) => {
            const i = menus.findIndex((m) => m.label === openMenu.label);
            const next = adjacentMenu(menus.length, i, dir);
            const button = menuButtons.current[next];
            if (button) {
              setOpenMenu({
                label: menus[next].label,
                anchor: button.getBoundingClientRect(),
                viaKeyboard: true,
              });
            }
          }}
        />
      )}
    </header>
  );
}
