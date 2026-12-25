import type { Workspace } from "../types";

export type OpenRoute =
  | { kind: "select"; workspaceId: string }
  | { kind: "add" };

/** Where `gitsktop open` lands: a repository already in a workspace is selected
 *  there, the active workspace first since the identity comes with the choice.
 *  Anything else goes to Add Local, because adding changes config and takes a
 *  click. */
export function routeOpenIntent(
  workspaces: Workspace[],
  activeWorkspaceId: string | null,
  path: string
): OpenRoute {
  const has = (w: Workspace) => w.repositories.some((r) => r.path === path);
  const active = workspaces.find((w) => w.id === activeWorkspaceId);
  const owner = active && has(active) ? active : workspaces.find(has);
  return owner ? { kind: "select", workspaceId: owner.id } : { kind: "add" };
}
