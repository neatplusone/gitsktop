/**
 * Joining a repository path to a git-relative path.
 *
 * Git's porcelain always reports paths with forward slashes, while the repo
 * path comes from Rust as a native string — so on Windows the naive join
 * produced `C:\Users\me\repo/src/main.rs`. Win32 file APIs tolerate that, so
 * opening the file still worked, but the string is also what "Copy file
 * path" puts on the clipboard, and pasting it into PowerShell or a Makefile
 * does not work.
 *
 * There were two independent copies of this function, one of which carried a
 * comment admitting the limitation. This is the single copy.
 */

/** True when the path looks like a Windows path (drive letter or UNC). */
function isWindowsPath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

/**
 * Absolute path to a file inside a repo. `rel` is a git-relative path and so
 * always uses forward slashes; the result uses the repo path's own separator.
 */
export function joinRepoPath(repo: string, rel: string): string {
  if (!repo) return rel;
  const sep = isWindowsPath(repo) ? "\\" : "/";
  const base = repo.replace(/[\\/]+$/, "");
  const tail = sep === "\\" ? rel.replace(/\//g, "\\") : rel;
  return `${base}${sep}${tail}`;
}

/** Render a path with forward slashes, whatever platform produced it. */
export function toForwardSlashes(p: string): string {
  return p.replace(/\\/g, "/");
}

/** The folder containing `p`, in the path's own spelling so it can be opened. */
export function dirname(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, "");
  const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (i < 0) return trimmed;
  // A root keeps its separator: "C:" alone means the drive's current folder.
  const root = i === 0 || /^[a-zA-Z]:$/.test(trimmed.slice(0, i));
  return trimmed.slice(0, root ? i + 1 : i);
}

/**
 * Last segment of a path, handling both separators so it is correct on a
 * Windows path read on Linux and vice versa. Trailing separators are
 * ignored, so `/a/b/` and `/a/b` both give `b`.
 *
 * This existed independently in three components before it lived here.
 */
export function basename(p: string): string {
  const norm = p.replace(/[\\/]+$/, "");
  const i = Math.max(norm.lastIndexOf("/"), norm.lastIndexOf("\\"));
  return i >= 0 ? norm.slice(i + 1) : norm;
}
