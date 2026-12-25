/// Shared time-formatting helpers. Kept in one place so the commit history,
/// sidebar, commit detail, and branch picker all render timestamps the same way.

/// Compact relative time, e.g. `2s ago`, `5mo ago`, `3y ago`. Returns `""` for
/// unparseable input so callers can drop it into JSX without a guard.
export function relativeTime(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const diff = (Date.now() - t) / 1000;
  // A timestamp in the future is ordinary, not corrupt: a commit made on a
  // machine whose clock runs ahead, or fetched from a CI box with a bad NTP
  // setup. Without this the history renders "-42s ago", which reads like the
  // repository is broken rather than like two clocks disagreeing.
  if (diff < 0) return "just now";
  if (diff < 60) return `${Math.floor(diff)}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)}d ago`;
  if (diff < 86400 * 365) return `${Math.floor(diff / 86400 / 30)}mo ago`;
  return `${Math.floor(diff / 86400 / 365)}y ago`;
}

/// Absolute timestamp as `YYYY-MM-DD HH:MM:SS` in the user's local time zone.
/// 24-hour clock, locale-independent ordering (manual pad, not toLocaleString).
/// Returns `null` for unparseable input.
export function formatAbsolute(iso: string): string | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    ` ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

// Set by PreferencesContext during render, before any consumer renders, so call
// sites don't each need the preference passed down.
let preferAbsolute = false;
export function setPreferAbsoluteDates(on: boolean): void {
  preferAbsolute = on;
}

/// A timestamp the way the user asked to see them: relative, or absolute with the
/// "prefer absolute dates" preference. `relativeTime` itself stays pure.
export function displayTime(iso: string): string {
  return preferAbsolute ? (formatAbsolute(iso) ?? "") : relativeTime(iso);
}

/// "Last fetched 5m ago", or `""` when there is nothing to report: a checkout
/// that has never fetched has no time to show, and that isn't an error.
export function lastFetchedLine(iso: string | null | undefined): string {
  if (!iso) return "";
  const rel = displayTime(iso);
  return rel ? `Last fetched ${rel}` : "";
}
