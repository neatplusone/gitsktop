import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { NetworkProgressEvent } from "../utils/networkProgress";

/** The latest progress for `path` while `active`. Clears when the operation ends
 *  so the next one doesn't open on the last one's percent. */
export function useNetworkProgress(
  path: string | null,
  active: boolean
): NetworkProgressEvent | null {
  const [event, setEvent] = useState<NetworkProgressEvent | null>(null);
  useEffect(() => {
    setEvent(null);
    if (!active || !path) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listen<NetworkProgressEvent>("git:network-progress", (e) => {
      if (e.payload.path === path) setEvent(e.payload);
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [path, active]);
  return event;
}
