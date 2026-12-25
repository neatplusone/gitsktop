import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { usePreferences } from "../contexts/PreferencesContext";
import { useWorkspaces } from "../contexts/WorkspaceContext";
import type { Uuid } from "../types";

/**
 * The parent folder a clone / new-repository dialog pre-fills: the target
 * workspace's folder when it has one, else the repos base directory.
 *
 * It follows the dialog's workspace picker — choosing "Hobby" in the picker
 * moves the suggestion to `…/Hobby` — until the user edits the field or
 * browses, after which their choice is left alone for the rest of that
 * opening. `"auto"` means whatever the dialog would add to, which is the
 * active workspace.
 *
 * Three dialogs each had their own copy of the effect this replaces.
 */
export function useDefaultParent(
  open: boolean,
  workspaceId: Uuid | "auto" | null
): [string, (p: string) => void] {
  const { prefs } = usePreferences();
  const { workspaces, activeWorkspaceId } = useWorkspaces();
  const [parent, setParentState] = useState("");
  const touched = useRef(false);

  const wsId = workspaceId === "auto" || workspaceId === null ? activeWorkspaceId : workspaceId;
  const folder = workspaces.find((w) => w.id === wsId)?.folder ?? null;

  useEffect(() => {
    if (open) touched.current = false;
  }, [open]);

  useEffect(() => {
    if (!open || touched.current) return;
    let live = true;
    api
      .resolveDefaultParent(prefs.repos_base_dir, folder)
      .then((p) => {
        if (live && !touched.current) setParentState(p);
      })
      .catch(() => {
        if (live && !touched.current) setParentState("");
      });
    return () => {
      live = false;
    };
  }, [open, prefs.repos_base_dir, folder]);

  const setParent = useCallback((p: string) => {
    touched.current = true;
    setParentState(p);
  }, []);

  return [parent, setParent];
}
