/**
 * Release notes from `src/changelog.json`, the machine-readable changelog. The
 * same file feeds `latest.json` in CI (`scripts/updater-manifest.mjs`). An entry
 * with version "unreleased" is hidden in the app and gets renamed by the version
 * bump.
 */
export interface ChangelogEntry {
  version: string;
  date: string;
  notes: string[];
}

export const UNRELEASED = "unreleased";

function parts(v: string): number[] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Negative when a < b. Null when either isn't a version. */
export function compareVersions(a: string, b: string): number | null {
  const pa = parts(a);
  const pb = parts(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export function releasedEntries(log: ChangelogEntry[]): ChangelogEntry[] {
  return log.filter((e) => e.version !== UNRELEASED);
}

/**
 * What to show after an upgrade: entries newer than `lastSeen`, up to `current`.
 * Nothing on a first run or a downgrade, and nothing for a version it can't read,
 * since an unwanted dialog at launch is worse than a missed one.
 */
export function entriesSince(
  log: ChangelogEntry[],
  lastSeen: string | null,
  current: string
): ChangelogEntry[] {
  if (!lastSeen) return [];
  const moved = compareVersions(current, lastSeen);
  if (moved === null || moved <= 0) return [];
  return releasedEntries(log).filter((e) => {
    const afterSeen = compareVersions(e.version, lastSeen);
    const upToNow = compareVersions(e.version, current);
    return afterSeen !== null && upToNow !== null && afterSeen > 0 && upToNow <= 0;
  });
}
