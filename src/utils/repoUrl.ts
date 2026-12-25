/// Shared parsing helpers for repository URLs. Used by CloneDialog (single
/// clone) and BulkAddDialog (URLs tab) so both stay in lockstep on what
/// counts as a valid URL and how the folder name is derived.

/// Derive the repository folder name from a URL. Handles HTTPS, SSH
/// (`git@host:owner/repo.git`), and bare basenames. Strips trailing `.git`.
/// Returns the empty string for blank input.
export function deriveRepoName(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  let s = trimmed.replace(/\/+$/, "");
  const idx = Math.max(s.lastIndexOf("/"), s.lastIndexOf(":"));
  if (idx >= 0) s = s.slice(idx + 1);
  s = s.replace(/\.git$/i, "");
  s = s.replace(/[^A-Za-z0-9._-]/g, "");
  return s;
}

/// Best-effort host extraction for display ("Connecting to <host>…"). Falls
/// back to `"remote"` if the URL can't be parsed.
export function deriveRepoHost(url: string): string {
  try {
    const h = new URL(url).host;
    if (h) return h;
  } catch {
    // SSH URLs don't parse via the URL constructor.
  }
  const m = url.match(/^[^@]+@([^:]+)[:/]/);
  return m ? m[1] : "remote";
}

/// Lightweight validation: an input string looks like a git URL if it's an
/// http(s)://, git://, ssh:// or SCP-style ssh URL with at least one path
/// segment after the host. Bare repo names ("repo") and "owner/repo"
/// shorthands are intentionally REJECTED — we can't clone those without
/// guessing a host, and silently picking github.com would surprise users.
export function looksLikeRepoUrl(input: string): boolean {
  const s = input.trim();
  if (!s) return false;
  if (/^https?:\/\/[^\s/]+\/.+/i.test(s)) return true;
  if (/^git:\/\/[^\s/]+\/.+/i.test(s)) return true;
  if (/^ssh:\/\/[^\s/]+\/.+/i.test(s)) return true;
  // SCP-style: user@host:path
  if (/^[A-Za-z0-9_.-]+@[^\s:]+:.+/i.test(s)) return true;
  return false;
}

export interface ParsedUrlLine {
  raw: string;
  /// Line number in the original textarea, 1-based.
  lineNo: number;
  url: string;
  name: string;
  valid: boolean;
}

/// Parse a textarea of one-URL-per-line into structured entries. Blank lines
/// and lines starting with `#` are skipped silently. Duplicates within the
/// same paste keep only the first occurrence so a slip-paste doesn't enqueue
/// the same clone twice.
export function parseUrlList(text: string): ParsedUrlLine[] {
  const seen = new Set<string>();
  const out: ParsedUrlLine[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    const valid = looksLikeRepoUrl(trimmed);
    out.push({
      raw,
      lineNo: i + 1,
      url: trimmed,
      name: valid ? deriveRepoName(trimmed) : "",
      valid,
    });
  }
  return out;
}
