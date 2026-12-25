import { usePreferences } from "../contexts/PreferencesContext";
import { useWorkspaces } from "../contexts/WorkspaceContext";
import { findRepoEntry, resolveEditor } from "../utils/effectiveEditor";

/** The editor command "Open in editor" should use for this repository. */
export function useEffectiveEditor(repoPath: string | null): string | null {
  const { prefs } = usePreferences();
  const { workspaces, activeWorkspaceId } = useWorkspaces();
  return resolveEditor(prefs, findRepoEntry(workspaces, activeWorkspaceId, repoPath));
}
