import type { RepoHooksStatus } from "../types";

/** Hooks that would run if allowed. Stock Git LFS hooks aren't among them:
 *  Gitsktop runs its own copy of those either way. */
export function foreignHooks(s: RepoHooksStatus): string[] {
  if (s.users_own_hooks) return [];
  return s.active.filter((h) => !h.lfs_stock).map((h) => h.name);
}

/** Where the hooks come from, in a phrase: "from .beads/hooks via core.hooksPath (repository config)". */
export function hooksSource(s: RepoHooksStatus): string {
  if (!s.hooks_path) return "in .git/hooks";
  const where =
    s.hooks_path.scope === "global" || s.hooks_path.scope === "system"
      ? `your ${s.hooks_path.scope} config`
      : "the repository's config";
  return `from ${s.hooks_path.value} via core.hooksPath (${where})`;
}

/** The banner's headline, or null when there's nothing to say. */
export function hooksHeadline(s: RepoHooksStatus): string | null {
  if (!s.blocked) return null;
  const hooks = foreignHooks(s);
  if (s.lapsed) return "This repository's hooks changed since you allowed them";
  if (hooks.length > 0) {
    const n = hooks.length;
    const verb = s.mode === "off" ? "not running" : "blocked";
    return `${n} hook${n === 1 ? "" : "s"} ${verb}: ${hooks.join(", ")}`;
  }
  if (s.fsmonitor) return "This repository sets core.fsmonitor, which is blocked";
  return null;
}
