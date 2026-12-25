import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, appErrorMessage } from "../../api";
import { useToast } from "../../contexts/ToastContext";
import { useUI } from "../../contexts/UIContext";
import { useWorkspaces } from "../../contexts/WorkspaceContext";
import { routeOpenIntent } from "../../utils/cliIntent";
import type { CliIntent } from "../../types";

/** Carries out `gitsktop open` / `gitsktop clone`. Renders nothing, and is
 *  mounted only past onboarding, so intents wait in the backend until then.
 *  The listener attaches before the first drain and the event only means "look
 *  at the queue", so one arriving in between is neither lost nor run twice. */
export function CliIntentHandler() {
  const { workspaces, activeWorkspaceId, openRepo } = useWorkspaces();
  const { openCloneWithUrl, openAddLocalWithPath } = useUI();
  const { showError } = useToast();

  const latest = useRef({
    workspaces,
    activeWorkspaceId,
    openRepo,
    openCloneWithUrl,
    openAddLocalWithPath,
    showError,
  });
  latest.current = {
    workspaces,
    activeWorkspaceId,
    openRepo,
    openCloneWithUrl,
    openAddLocalWithPath,
    showError,
  };

  useEffect(() => {
    const handle = async (intent: CliIntent) => {
      const now = latest.current;
      if (intent.kind === "clone") {
        now.openCloneWithUrl(intent.url);
        return;
      }
      // Not a repository, or one git refuses: Add Local says why, and offers
      // the recovery, better than a toast here could.
      const root = await api.resolveRepoToplevel(intent.path).catch(() => intent.path);
      const route = routeOpenIntent(now.workspaces, now.activeWorkspaceId, root);
      if (route.kind === "select") await now.openRepo(route.workspaceId, root);
      else now.openAddLocalWithPath(root);
    };

    const drain = async () => {
      try {
        for (const intent of await api.takePendingCliIntents()) await handle(intent);
      } catch (e) {
        latest.current.showError(appErrorMessage(e));
      }
    };

    let disposed = false;
    let unlisten: (() => void) | null = null;
    listen("cli-intent", () => void drain())
      .then((u) => {
        if (disposed) {
          u();
          return;
        }
        unlisten = u;
        void drain();
      })
      .catch((e) => latest.current.showError(appErrorMessage(e)));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  return null;
}
