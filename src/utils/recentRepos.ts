/**
 * The Recent group in the repo popover and Ctrl+K. Joined against the current
 * workspaces every time, so a repository removed from a workspace just drops out.
 * Produces a new list and never touches the workspaces' own order.
 */
import type { RecentRepo, Uuid } from "../types";
import type { RepoEntry, RepoHit } from "./repoSearch";

export const RECENT_ROWS = 5;

export function recentHits(
  entries: RepoEntry[],
  recents: RecentRepo[],
  active: { workspaceId: Uuid | null; path: string | null },
  limit = RECENT_ROWS
): RepoHit[] {
  const out: RepoHit[] = [];
  const sorted = [...recents].sort((a, b) =>
    Date.parse(b.opened_at) - Date.parse(a.opened_at)
  );
  for (const r of sorted) {
    if (out.length >= limit) break;
    // The one you're in isn't somewhere to go back to.
    if (r.workspace_id === active.workspaceId && r.path === active.path) continue;
    const entry = entries.find(
      (e) => e.ws.id === r.workspace_id && e.repo.path === r.path
    );
    if (entry) out.push({ ...entry, positions: [] });
  }
  return out;
}
