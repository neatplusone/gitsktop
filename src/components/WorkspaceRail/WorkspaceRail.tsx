import { useState } from "react";
import type { DragEvent } from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import { api, appErrorMessage } from "../../api";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { useUI } from "../../contexts/UIContext";
import { useToast } from "../../contexts/ToastContext";
import { useMoveReposToWorkspace } from "../../hooks/useMoveReposToWorkspace";
import { useOpenWorkspaceFolder } from "../../hooks/useOpenWorkspaceFolder";
import { PromptModal } from "../PromptModal/PromptModal";
import { ContextMenu } from "../ContextMenu/ContextMenu";
import { REPO_DRAG_MIME } from "../Sidebar/Sidebar";
import { WorkspaceManagePopover } from "../Sidebar/WorkspaceManagePopover";
import type { Workspace } from "../../types";
import { setDragGhost } from "../../utils/dragGhost";
import { moveBefore } from "../../utils/repoReorder";
import styles from "./WorkspaceRail.module.css";

const NEW_WORKSPACE_COLORS = [
  "#1d9e75",
  "#2c7dc7",
  "#7e57c2",
  "#ba7517",
  "#a32d2d",
  "#5e6b73",
];

// MIME for drag-reorder of workspaces. Distinct from REPO_DRAG_MIME so the
// same icon can be both a repo drop target and a workspace drag source.
const WORKSPACE_DRAG_MIME = "application/x-gitsktop-workspace-id";

function pickColor(index: number) {
  return NEW_WORKSPACE_COLORS[index % NEW_WORKSPACE_COLORS.length];
}

function initial(name: string) {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  return trimmed[0]!.toUpperCase();
}

export function WorkspaceRail() {
  const {
    workspaces,
    activeWorkspaceId,
    setActiveWorkspaceId,
    createWorkspace,
    reorderWorkspaces,
    refresh,
  } = useWorkspaces();
  const moveReposToWorkspace = useMoveReposToWorkspace();
  const openWorkspaceFolder = useOpenWorkspaceFolder();
  const { openWorkspaceDelete } = useUI();
  const { showError } = useToast();
  const [createPromptOpen, setCreatePromptOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<Workspace | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [reorderTarget, setReorderTarget] = useState<{
    id: string;
    pos: "before" | "after";
  } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    workspace: Workspace;
    anchor: DOMRect;
  } | null>(null);
  const [settingsTarget, setSettingsTarget] = useState<{
    workspace: Workspace;
    anchor: DOMRect;
  } | null>(null);
  // Workspace id whose batch op (fetch-all) is currently in flight. Used to
  // dim the rail icon and to disable the menu re-entry while busy.
  const [bulkBusyId, setBulkBusyId] = useState<string | null>(null);

  const handleCreate = async (name: string) => {
    setCreatePromptOpen(false);
    if (!name) return;
    const color = pickColor(workspaces.length);
    try {
      await createWorkspace(name, color);
    } catch (e) {
      showError(appErrorMessage(e));
    }
  };

  const handleRename = async (name: string) => {
    const target = renameTarget;
    setRenameTarget(null);
    if (!target || !name || name === target.name) return;
    try {
      await api.renameWorkspace(target.id, name);
      await refresh();
    } catch (e) {
      showError(appErrorMessage(e));
    }
  };

  const handleFetchAll = async (workspace: Workspace) => {
    if (workspace.repositories.length === 0 || bulkBusyId) return;
    setBulkBusyId(workspace.id);
    try {
      const results = await Promise.allSettled(
        workspace.repositories.map((r) => api.fetch(r.path, null))
      );
      const failures = results
        .map((r, i) => ({ r, repo: workspace.repositories[i]! }))
        .filter((x) => x.r.status === "rejected");
      if (failures.length > 0) {
        const lines = failures.map(
          (f) => `${f.repo.path}: ${appErrorMessage((f.r as PromiseRejectedResult).reason)}`
        );
        showError(
          `Fetched ${results.length - failures.length} of ${results.length} repos. ` +
            `${failures.length} failed:\n\n${lines.join("\n")}`
        );
      }
    } finally {
      setBulkBusyId(null);
    }
  };

  const handleRevealAll = async (workspace: Workspace) => {
    if (workspace.repositories.length === 0) return;
    const failures: string[] = [];
    for (const r of workspace.repositories) {
      try {
        await openPath(r.path);
      } catch (e) {
        failures.push(`${r.path}: ${String(e)}`);
      }
    }
    if (failures.length > 0) {
      showError(`${failures.length} repos couldn't be opened:\n\n${failures.join("\n")}`);
    }
  };

  const handleDelete = (workspace: Workspace) => {
    openWorkspaceDelete(workspace.id);
  };

  const isRepoDrag = (types: readonly string[]) =>
    types.includes(REPO_DRAG_MIME);
  const isWorkspaceDrag = (types: readonly string[]) =>
    types.includes(WORKSPACE_DRAG_MIME);

  const computeReorderPos = (
    e: DragEvent<HTMLButtonElement>
  ): "before" | "after" => {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientY < rect.top + rect.height / 2 ? "before" : "after";
  };

  return (
    <>
      <nav className={styles.rail} aria-label="Workspaces">
        {workspaces.map((w) => {
          const isActive = w.id === activeWorkspaceId;
          const isDropTarget = dragOverId === w.id;
          const isBusy = bulkBusyId === w.id;
          const reorderBefore =
            reorderTarget?.id === w.id && reorderTarget.pos === "before";
          const reorderAfter =
            reorderTarget?.id === w.id && reorderTarget.pos === "after";
          return (
            <button
              key={w.id}
              type="button"
              className={`${styles.icon} ${isActive ? styles.iconActive : ""} ${isDropTarget ? styles.iconDropTarget : ""} ${isBusy ? styles.iconBusy : ""}`}
              style={{ background: w.color }}
              title={isBusy ? `${w.name} — fetching…` : w.name}
              draggable
              data-reorder-before={reorderBefore ? "true" : undefined}
              data-reorder-after={reorderAfter ? "true" : undefined}
              onClick={() => setActiveWorkspaceId(w.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                setCtxMenu({
                  x: e.clientX,
                  y: e.clientY,
                  workspace: w,
                  anchor: e.currentTarget.getBoundingClientRect(),
                });
              }}
              onDragStart={(e) => {
                e.dataTransfer.setData(WORKSPACE_DRAG_MIME, w.id);
                e.dataTransfer.effectAllowed = "move";
                setDragGhost(
                  e.dataTransfer,
                  e.currentTarget.cloneNode(true) as HTMLElement,
                  16,
                  16
                );
              }}
              onDragEnd={() => {
                setReorderTarget(null);
                setDragOverId(null);
              }}
              onDragOver={(e) => {
                if (isWorkspaceDrag(e.dataTransfer.types)) {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  const pos = computeReorderPos(e);
                  if (
                    !reorderTarget ||
                    reorderTarget.id !== w.id ||
                    reorderTarget.pos !== pos
                  ) {
                    setReorderTarget({ id: w.id, pos });
                  }
                  return;
                }
                if (!isRepoDrag(e.dataTransfer.types)) return;
                e.preventDefault();
                // Ctrl held from picking rows: only "copy" is accepted then.
                e.dataTransfer.dropEffect = e.ctrlKey ? "copy" : "move";
                setDragOverId(w.id);
              }}
              onDragEnter={(e) => {
                if (isWorkspaceDrag(e.dataTransfer.types)) {
                  e.preventDefault();
                  setReorderTarget({ id: w.id, pos: computeReorderPos(e) });
                  return;
                }
                if (!isRepoDrag(e.dataTransfer.types)) return;
                e.preventDefault();
                setDragOverId(w.id);
              }}
              onDragLeave={() => {
                // Scope to the icon that fired: leaving one icon must not
                // clear the highlight another has already claimed.
                setDragOverId((cur) => (cur === w.id ? null : cur));
                setReorderTarget((cur) => (cur?.id === w.id ? null : cur));
              }}
              onDrop={async (e) => {
                if (isWorkspaceDrag(e.dataTransfer.types)) {
                  e.preventDefault();
                  const dragId = e.dataTransfer.getData(WORKSPACE_DRAG_MIME);
                  const pos = computeReorderPos(e);
                  setReorderTarget(null);
                  if (!dragId || dragId === w.id) return;
                  const currentIds = workspaces.map((ws) => ws.id);
                  const next = moveBefore(currentIds, dragId, w.id, pos);
                  // No-op if the order didn't actually change (e.g. drop
                  // right next to where the item already lived).
                  const changed = next.some((id, i) => id !== currentIds[i]);
                  if (!changed) return;
                  try {
                    await reorderWorkspaces(next);
                  } catch (err) {
                    showError(appErrorMessage(err));
                  }
                  return;
                }
                if (!isRepoDrag(e.dataTransfer.types)) return;
                e.preventDefault();
                setDragOverId(null);
                const raw = e.dataTransfer.getData(REPO_DRAG_MIME);
                if (!raw) return;
                try {
                  const { fromWorkspaceId, paths } = JSON.parse(raw) as {
                    fromWorkspaceId: string;
                    paths: string[];
                  };
                  if (fromWorkspaceId === w.id) return;
                  await moveReposToWorkspace(fromWorkspaceId, w.id, paths);
                } catch (err) {
                  showError(appErrorMessage(err));
                }
              }}
            >
              {w.logo ? (
                <img
                  className={styles.iconImg}
                  src={w.logo}
                  alt=""
                  draggable={false}
                />
              ) : (
                initial(w.name)
              )}
            </button>
          );
        })}
        {workspaces.length > 0 && <div className={styles.divider} />}
        <button
          type="button"
          className={styles.addBtn}
          title="New workspace"
          onClick={() => setCreatePromptOpen(true)}
        >
          +
        </button>
      </nav>

      <PromptModal
        open={createPromptOpen}
        title="New workspace"
        message="Workspaces group repositories under a shared git identity."
        placeholder="e.g. Personal, Day job, Open source"
        submitLabel="Create"
        validate={(v) => (!v ? "Name is required" : null)}
        onSubmit={handleCreate}
        onCancel={() => setCreatePromptOpen(false)}
      />
      <PromptModal
        open={!!renameTarget}
        title="Rename workspace"
        initialValue={renameTarget?.name ?? ""}
        placeholder="Workspace name"
        submitLabel="Rename"
        validate={(v) => (!v ? "Name is required" : null)}
        onSubmit={handleRename}
        onCancel={() => setRenameTarget(null)}
      />
      {ctxMenu && (() => {
        const w = ctxMenu.workspace;
        const repoCount = w.repositories.length;
        const noRepos = repoCount === 0;
        const fetching = bulkBusyId === w.id;
        return (
          <ContextMenu
            x={ctxMenu.x}
            y={ctxMenu.y}
            onClose={() => setCtxMenu(null)}
            items={[
              {
                label: `Switch to "${w.name}"`,
                disabled: w.id === activeWorkspaceId,
                onClick: () => setActiveWorkspaceId(w.id),
              },
              { separator: true },
              {
                label: fetching
                  ? "Fetching all repos…"
                  : noRepos
                    ? "Fetch all repos (none)"
                    : `Fetch all repos (${repoCount})`,
                disabled: noRepos || fetching,
                onClick: () => void handleFetchAll(w),
              },
              {
                label: "Open workspace folder",
                disabled: noRepos,
                title: noRepos ? "No repositories in this workspace yet" : undefined,
                onClick: () => void openWorkspaceFolder(w),
              },
              {
                label: noRepos
                  ? "Reveal all repos in file manager (none)"
                  : `Reveal all repos in file manager (${repoCount})`,
                disabled: noRepos,
                onClick: () => void handleRevealAll(w),
              },
              { separator: true },
              {
                label: "Rename…",
                onClick: () => setRenameTarget(w),
              },
              {
                label: "Workspace settings…",
                onClick: () =>
                  setSettingsTarget({ workspace: w, anchor: ctxMenu.anchor }),
              },
              { separator: true },
              {
                label: "Delete workspace…",
                danger: true,
                onClick: () => handleDelete(w),
              },
            ]}
          />
        );
      })()}
      {settingsTarget && (
        <WorkspaceManagePopover
          workspace={settingsTarget.workspace}
          anchor={settingsTarget.anchor}
          onClose={() => setSettingsTarget(null)}
          onChanged={refresh}
        />
      )}
    </>
  );
}
