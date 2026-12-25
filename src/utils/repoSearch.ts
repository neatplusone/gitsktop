/**
 * Finding a repository across every workspace.
 *
 * Shared by the Ctrl+K search and the toolbar repo chip's popover, so the two
 * cannot disagree about what a query matches. One entry per workspace
 * membership, not per path: the same checkout listed in two workspaces is two
 * results, because choosing one also chooses the workspace — and with it the
 * identity the repository will be used under.
 *
 * Ranking, best first, decided per query word:
 *   1. the display name, as a fuzzy subsequence (`utils/fuzzy.ts`, the same
 *      matcher the branch popover uses — "gskt" finds `gitsktop`);
 *   2. the path, as a plain substring — a parent folder is a real way to
 *      find a checkout, but fuzzy over a whole path matches nearly anything;
 *   3. the workspace name, as a plain substring.
 * Every word must match somewhere. Ties fall back to the order the user
 * already sees: active workspace first, then pinned, then workspace order.
 */
import type { Uuid, Workspace, WorkspaceRepo } from "../types";
import { fuzzyMatch } from "./fuzzy";
import { basename } from "./path";

export interface RepoEntry {
  ws: Workspace;
  repo: WorkspaceRepo;
  /** What the sidebar row shows: the alias when set, else the folder name. */
  name: string;
}

export interface RepoHit extends RepoEntry {
  /** Indices into `name` to highlight. Empty when only the path or workspace
   *  matched. */
  positions: number[];
}

/** Scores sit far apart so a weak name match still beats any path match. */
const NAME_TIER = 1000;
const PATH_TIER = 100;
const WORKSPACE_TIER = 10;

export function buildRepoEntries(workspaces: Workspace[]): RepoEntry[] {
  const out: RepoEntry[] = [];
  for (const ws of workspaces) {
    for (const repo of ws.repositories) {
      const alias = repo.display_alias?.trim();
      out.push({ ws, repo, name: alias ? alias : basename(repo.path) });
    }
  }
  return out;
}

export function searchRepos(
  entries: RepoEntry[],
  query: string,
  activeWorkspaceId: Uuid | null
): RepoHit[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);

  const scored: { hit: RepoHit; score: number; order: number }[] = [];
  entries.forEach((entry, order) => {
    let score = 0;
    const positions = new Set<number>();
    for (const word of words) {
      const s = scoreWord(entry, word, positions);
      if (s === null) return;
      score += s;
    }
    scored.push({
      hit: { ...entry, positions: [...positions].sort((a, b) => a - b) },
      score,
      order,
    });
  });

  const rank = (e: RepoEntry) =>
    (e.ws.id === activeWorkspaceId ? 2 : 0) + (e.repo.pinned ? 1 : 0);
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      rank(b.hit) - rank(a.hit) ||
      a.order - b.order
  );
  return scored.map((s) => s.hit);
}

function scoreWord(
  entry: RepoEntry,
  word: string,
  positions: Set<number>
): number | null {
  const m = fuzzyMatch(entry.name, word);
  if (m) {
    for (const p of m.positions) positions.add(p);
    return NAME_TIER + m.score;
  }
  if (entry.repo.path.toLowerCase().includes(word)) return PATH_TIER;
  if (entry.ws.name.toLowerCase().includes(word)) return WORKSPACE_TIER;
  return null;
}
