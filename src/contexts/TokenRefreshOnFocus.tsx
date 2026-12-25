import { useEffect } from "react";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { api } from "../api";

// On window focus (debounced 500ms, last-wins), proactively refresh any OAuth
// access token within the 60s expiry buffer. Without this, a Forgejo/Codeberg
// user who returns to the app after a long idle hits "Session expired" before
// any git op has a chance to drive the existing on-demand refresh — and worse,
// the refresh token itself can outlive its server-side TTL while the chain sits
// idle. Sister of RepoContext's onFocusChanged refresh; separate scope so token
// refresh fires even when no repo is selected. Silent: success is invisible;
// failures surface via the existing `needs_reauth` sidebar banner.
export function TokenRefreshOnFocus(): null {
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    let timer: number | null = null;
    const win = getCurrentWebviewWindow();
    win
      .onFocusChanged(({ payload: focused }) => {
        if (!focused) {
          if (timer !== null) {
            window.clearTimeout(timer);
            timer = null;
          }
          return;
        }
        if (timer !== null) window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          timer = null;
          api.refreshAllOauthIdentities().catch(() => {});
        }, 500);
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      unlisten?.();
    };
  }, []);
  return null;
}
