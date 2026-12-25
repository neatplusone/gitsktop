import { useEffect, useState } from "react";
import { api } from "../api";
import { lastFetchedLine } from "../utils/time";

// Also picks up a fetch run from a terminal, and keeps the relative time from
// going stale while the toolbar sits there re-rendering nothing.
const REFRESH_MS = 60_000;

/**
 * A second tooltip line saying when this checkout last fetched, or `""` when it
 * never has. A failed read is also `""`: the tooltip is not worth an error.
 * `networkOp` is a dependency so the time moves when a fetch finishes.
 */
export function useLastFetchedSuffix(
  repoPath: string | null,
  networkOp: unknown
): string {
  const [suffix, setSuffix] = useState("");

  useEffect(() => {
    setSuffix("");
    if (!repoPath) return;
    let cancelled = false;
    const read = () => {
      api
        .getLastFetchedAt(repoPath)
        .then((iso) => {
          if (cancelled) return;
          const line = lastFetchedLine(iso);
          setSuffix(line ? `\n${line}` : "");
        })
        .catch(() => {
          if (!cancelled) setSuffix("");
        });
    };
    read();
    const timer = setInterval(read, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [repoPath, networkOp]);

  return suffix;
}
