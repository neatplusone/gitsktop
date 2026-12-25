import type {
  DistroFamily,
  GitProbeStatus,
  LfsStatus,
  LfsTrackPreview,
} from "../types";

/** A sentence for a control that needs git-lfs, or null when nothing's known to
 *  be wrong. While the probe runs, and when git itself is missing, that's null:
 *  the git banner already covers the second, and a guess shouldn't disable things. */
export function lfsBlockedReason(status: GitProbeStatus | null): string | null {
  if (!status?.ok || status.git_lfs_version !== null) return null;
  return "Git LFS isn't installed.";
}

const INSTALL_COMMAND: Record<DistroFamily, string | null> = {
  debian: "sudo apt install git-lfs",
  fedora: "sudo dnf install git-lfs",
  arch: "sudo pacman -S git-lfs",
  suse: "sudo zypper install git-lfs",
  unknown: null,
};

/** Install guidance as words to read. Nothing here runs it. */
export function lfsInstallHint(family: DistroFamily): string {
  const command = INSTALL_COMMAND[family];
  return command
    ? `Install it from a terminal with ${command}, then come back to this window.`
    : "Install it from your package manager or git-lfs.com, then come back to this window.";
}

export type LfsBannerMode = "missing" | "setup";

export function lfsBannerMode(
  lfs: LfsStatus | null,
  blockedReason: string | null
): LfsBannerMode | null {
  if (!lfs?.uses_lfs) return null;
  if (blockedReason) return "missing";
  return lfs.mismatch === "attributes_without_setup" ? "setup" : null;
}

export function needsUnstagedConsent(preview: LfsTrackPreview): boolean {
  return preview.attributes_unstaged || preview.files.some((f) => f.unstaged);
}

function shellQuote(s: string): string {
  return /^[\w./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** What Track with LFS runs, for the confirmation. Mirrors `lfs::track_files`. */
export function lfsTrackCommands(files: string[]): string[] {
  const quoted = files.map(shellQuote).join(" ");
  return [
    "git lfs install --local",
    `git lfs track --filename -- ${quoted}`,
    "git add -- .gitattributes",
    `git add --renormalize -- ${quoted}`,
  ];
}
