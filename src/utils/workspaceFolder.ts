/**
 * Workspace folders: the name check, and spotting the layout they exist to fix.
 *
 * A workspace may have a folder under the repos base directory, where its
 * clones go by default and where "Move into workspace folder" puts existing
 * ones. `validateWorkspaceFolder` mirrors `config::normalize_workspace_folder`
 * in Rust, so the settings field can say what is wrong while the user types
 * rather than after the backend refuses it.
 *
 * `findLooseRepos` is the nudge. The situation it looks for is one big flat
 * folder of checkouts that belong to *different* workspaces — twenty repos
 * side by side and no way to tell on disk which project each is part of. A
 * flat folder that holds one workspace's repos is a choice, not a problem, so
 * it is left alone unless that workspace has asked for a folder of its own.
 */

import type { Uuid, Workspace } from "../types";
import { dirname, joinRepoPath } from "./path";

const FORBIDDEN = /[<>:"|?*\\\u0000-\u001f]/;
const RESERVED = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

/** Null when `raw` is an acceptable folder (or blank, which clears it). */
export function validateWorkspaceFolder(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  if (t.startsWith("/") || t.startsWith("\\") || t.includes(":")) {
    return "Must be relative to the repositories folder.";
  }
  for (const seg of t.split("/").map((s) => s.trim()).filter(Boolean)) {
    if (seg === "." || seg === "..") return "May not contain . or .. segments.";
    const bad = seg.match(FORBIDDEN);
    if (bad) return `May not contain ${JSON.stringify(bad[0])}.`;
    if (/[. ]$/.test(seg)) return "A folder name may not end in a dot or a space.";
    if (RESERVED.has(seg.split(".")[0]!.toLowerCase())) {
      return `${seg} is a reserved name on Windows.`;
    }
  }
  return null;
}

/** Trimmed segments joined by `/`, matching what the backend stores. */
export function normalizeWorkspaceFolder(raw: string): string {
  return raw
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean)
    .join("/");
}

/** The folder a workspace name suggests. Mirrors
 *  `config::folder_from_workspace_name`: forbidden characters dropped,
 *  spaces kept, because people name folders "Day job", not "day-job". */
export function folderFromWorkspaceName(name: string): string {
  const cleaned = name
    .replace(/\//g, " ")
    .replace(new RegExp(FORBIDDEN.source, "g"), "")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .replace(/[. ]+$/, "");
  return validateWorkspaceFolder(cleaned) === null ? cleaned : "";
}

function isWindowsPath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

/** Comparable form: forward slashes, no trailing slash, case-folded on Windows. */
function norm(p: string): string {
  const s = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return isWindowsPath(p) ? s.toLowerCase() : s;
}

function parentOf(p: string): string {
  const n = norm(p);
  const i = n.lastIndexOf("/");
  return i > 0 ? n.slice(0, i) : n;
}

/** Absolute folder for a workspace, or null without a folder or base. */
export function workspaceFolderPath(
  baseDir: string | null,
  folder: string | null
): string | null {
  if (!baseDir || !folder || !folder.trim()) return null;
  return joinRepoPath(baseDir, normalizeWorkspaceFolder(folder));
}

/** True when the checkout already sits directly in the workspace's folder. */
export function isInWorkspaceFolder(
  repoPath: string,
  baseDir: string | null,
  folder: string | null
): boolean {
  const dir = workspaceFolderPath(baseDir, folder);
  return dir !== null && parentOf(repoPath) === norm(dir);
}

/**
 * The folder to show for a workspace: its own when a checkout is in there, else
 * the one holding most of its checkouts, the first on a tie. Null for an empty
 * workspace. Going by the checkouts matters because a workspace folder is only
 * a setting: nothing creates it until something is cloned or moved there.
 */
export function workspaceDirOnDisk(
  workspace: Pick<Workspace, "folder" | "repositories">,
  baseDir: string | null
): string | null {
  const paths = workspace.repositories.map((r) => r.path);
  const own = workspaceFolderPath(baseDir, workspace.folder);
  if (own && paths.some((p) => norm(p).startsWith(`${norm(own)}/`))) return own;
  const counts = new Map<string, { dir: string; n: number }>();
  for (const p of paths) {
    const key = parentOf(p);
    const seen = counts.get(key);
    if (seen) seen.n++;
    else counts.set(key, { dir: dirname(p), n: 1 });
  }
  let best: { dir: string; n: number } | null = null;
  for (const c of counts.values()) if (!best || c.n > best.n) best = c;
  return best?.dir ?? null;
}

/**
 * Per workspace, the checkouts sitting loose in the base directory that it
 * would make sense to move into the workspace's folder. A workspace appears
 * only when:
 *
 *  - it has a folder and some of its checkouts are loose in the base
 *    directory instead (it asked for a folder; these are not in it), or
 *  - the base directory holds loose checkouts of at least two workspaces —
 *    the bloated mixed folder this whole feature exists for.
 *
 * Repos elsewhere on disk are never flagged: someone who keeps a checkout in
 * `/srv/work` put it there on purpose.
 */
export function findLooseRepos(
  workspaces: Workspace[],
  baseDir: string | null
): Map<Uuid, string[]> {
  const out = new Map<Uuid, string[]>();
  if (!baseDir) return out;
  const base = norm(baseDir);

  const looseByWs = new Map<Uuid, string[]>();
  const owners = new Set<Uuid>();
  for (const w of workspaces) {
    const loose = w.repositories
      .map((r) => r.path)
      .filter((p) => parentOf(p) === base);
    if (loose.length) {
      looseByWs.set(w.id, loose);
      owners.add(w.id);
    }
  }
  // A checkout listed in two workspaces is one folder on disk, not a mix.
  const distinctLoose = new Set(
    [...looseByWs.values()].flat().map(norm)
  );
  const mixed = owners.size >= 2 && distinctLoose.size >= 2;

  for (const w of workspaces) {
    const loose = looseByWs.get(w.id);
    if (!loose) continue;
    if (w.folder || mixed) out.set(w.id, loose);
  }
  return out;
}
