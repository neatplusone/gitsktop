import { useCallback } from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import { api, appErrorMessage } from "../api";
import { usePreferences } from "../contexts/PreferencesContext";
import { useToast } from "../contexts/ToastContext";
import type { Workspace } from "../types";
import { workspaceDirOnDisk } from "../utils/workspaceFolder";

/** Show the folder a workspace's checkouts live in, in the file manager. */
export function useOpenWorkspaceFolder() {
  const { prefs } = usePreferences();
  const { showError } = useToast();
  return useCallback(
    async (workspace: Workspace) => {
      try {
        const base = await api.resolveReposBaseDir(prefs.repos_base_dir);
        const dir = workspaceDirOnDisk(workspace, base);
        if (dir) await openPath(dir);
      } catch (e) {
        showError(`Couldn't open the workspace folder: ${appErrorMessage(e)}`);
      }
    },
    [prefs.repos_base_dir, showError]
  );
}
