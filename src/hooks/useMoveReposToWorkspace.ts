import { useCallback } from "react";
import { api } from "../api";
import { usePreferences } from "../contexts/PreferencesContext";
import { useToast } from "../contexts/ToastContext";
import { useUI } from "../contexts/UIContext";
import { useWorkspaces } from "../contexts/WorkspaceContext";
import type { Uuid } from "../types";
import { basename } from "../utils/path";
import { isInWorkspaceFolder } from "../utils/workspaceFolder";

/**
 * Reassign repositories to another workspace, then offer to move the files of
 * those that are not in that workspace's folder.
 *
 * Offer, never do: a checkout can belong to several workspaces but sits in one
 * folder, so a reassign must not move anything on disk. The offer exists because
 * the loose-repos nudge only sees the base directory, so a checkout left behind
 * in the old workspace's folder would otherwise go unmentioned.
 */
export function useMoveReposToWorkspace() {
  const { workspaces, moveReposBetweenWorkspaces } = useWorkspaces();
  const { prefs } = usePreferences();
  const { showInfo } = useToast();
  const { openRepoMove } = useUI();

  return useCallback(
    async (fromWorkspaceId: Uuid, toWorkspaceId: Uuid, paths: string[]) => {
      await moveReposBetweenWorkspaces(fromWorkspaceId, toWorkspaceId, paths);
      const target = workspaces.find((w) => w.id === toWorkspaceId);
      if (!target?.folder) return;
      const baseDir = await api
        .resolveReposBaseDir(prefs.repos_base_dir)
        .catch(() => null);
      const outside = paths.filter(
        (p) => !isInWorkspaceFolder(p, baseDir, target.folder)
      );
      if (outside.length === 0) return;
      showInfo(
        paths.length === 1
          ? `${basename(paths[0]!)} is now in ${target.name}, but its files stayed where they were.`
          : `${paths.length} repositories are now in ${target.name}, but the files of ${
              outside.length === paths.length ? "all of them" : outside.length
            } stayed where they were.`,
        {
          label: "Move into folder…",
          onClick: () =>
            openRepoMove({ workspaceId: toWorkspaceId, paths: outside }),
        }
      );
    },
    [
      workspaces,
      moveReposBetweenWorkspaces,
      prefs.repos_base_dir,
      showInfo,
      openRepoMove,
    ]
  );
}
