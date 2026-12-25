import type { BranchAccess } from "../types";

/** The notice beside the commit button, or null when there's nothing to say.
 *  Soft on purpose: `protected` doesn't mean this account can't push, since admins
 *  and exempt accounts can, so only an explicit no is stated as one. Unknown says
 *  nothing, because a wrong warning costs more than a missing one. */
export function branchAccessNotice(
  access: BranchAccess | null,
  branch: string
): string | null {
  if (!access) return null;
  if (access.can_push === false) {
    return access.protected
      ? `${branch} is protected and this account can't push to it.`
      : `This account can't write to this repository.`;
  }
  if (access.protected) return `${branch} is protected, so a direct push may be refused.`;
  return null;
}
