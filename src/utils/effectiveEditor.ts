import type { Workspace, WorkspaceRepo } from "../types";

/** The repository's own editor if it has one, else the preference. Blank counts
 *  as unset, so nothing tries to launch an empty command. */
export function resolveEditor(
  prefs: { external_editor: string | null },
  repo: Pick<WorkspaceRepo, "external_editor"> | null | undefined
): string | null {
  return repo?.external_editor?.trim() || prefs.external_editor || null;
}

/** The membership that speaks for a path. The same path can sit in several
 *  workspaces with different overrides, so the active one wins; otherwise the
 *  first listing it. Repository settings picks the same one, so what it edits
 *  is what the Open in editor actions use. */
export function findRepoEntry(
  workspaces: Workspace[],
  activeWorkspaceId: string | null,
  path: string | null
): WorkspaceRepo | null {
  if (!path) return null;
  const inWorkspace = (w: Workspace) =>
    w.repositories.find((r) => r.path === path) ?? null;
  const active = workspaces.find((w) => w.id === activeWorkspaceId);
  const own = active ? inWorkspace(active) : null;
  if (own) return own;
  for (const w of workspaces) {
    const entry = inWorkspace(w);
    if (entry) return entry;
  }
  return null;
}
