import type { FileDiff } from "../types";

export interface GitlinkChange {
  /** Null when the submodule is being added. */
  oldSha: string | null;
  /** Null when it's being removed. */
  newSha: string | null;
  /** The working tree's submodule has changes of its own beyond the commit. */
  dirty: boolean;
}

const LINE = /^Subproject commit ([0-9a-f]{7,64})(-dirty)?\s*$/;

/** Read a submodule's diff. Git prints a gitlink change as a two-line hunk of
 *  "Subproject commit <sha>", which means nothing shown as text. `null` for any
 *  file with a line that isn't exactly that, so a real file that merely mentions
 *  the phrase keeps its normal diff. */
export function parseGitlinkDiff(file: FileDiff): GitlinkChange | null {
  if (file.is_binary || file.hunks.length !== 1) return null;
  let oldSha: string | null = null;
  let newSha: string | null = null;
  let dirty = false;
  for (const line of file.hunks[0].lines) {
    const match = LINE.exec(line.content);
    if (!match || line.kind === "context") return null;
    if (line.kind === "del") {
      oldSha = match[1];
    } else {
      newSha = match[1];
      dirty = match[2] !== undefined;
    }
  }
  return oldSha || newSha ? { oldSha, newSha, dirty } : null;
}
