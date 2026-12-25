// What a refused push or pull means, read from git's stderr. A rejection means the
// server answered and the pack didn't land, so there is nothing to reconcile, and
// retrying or chunking can't change the answer.

export type PushRejection =
  | { kind: "non_fast_forward" }
  /** A lease refused because origin isn't where the remote-tracking ref says. */
  | { kind: "stale_lease" }
  | { kind: "protected_branch" }
  | { kind: "large_file" }
  | { kind: "secret_scanning"; url: string | null }
  | { kind: "remote_rejected"; reason: string };

const GITHUB_URL = /https:\/\/github\.com\/[^\s'"`<>)]+/;

export function classifyPushRejection(raw: string): PushRejection | null {
  const s = raw.toLowerCase();
  // Never a rejection: the workflow-scope refusal has its own sign-in recovery.
  if (s.includes("without `workflow` scope")) return null;

  if (
    /\[rejected\]/.test(s) &&
    (s.includes("non-fast-forward") ||
      s.includes("fetch first") ||
      s.includes("tip of your current branch is behind"))
  ) {
    return { kind: "non_fast_forward" };
  }
  if (/\[rejected\].*\(stale info\)/.test(s)) {
    return { kind: "stale_lease" };
  }
  if (s.includes("gh006") || s.includes("protected branch")) {
    return { kind: "protected_branch" };
  }
  if (s.includes("gh001") || s.includes("exceeds github's file size limit")) {
    return { kind: "large_file" };
  }
  // GH013 alone isn't enough: it covers every repository rule, such as required
  // signatures and branch names.
  if (s.includes("push protection") || s.includes("secret scanning")) {
    const url = GITHUB_URL.exec(raw)?.[0] ?? null;
    return { kind: "secret_scanning", url };
  }
  if (s.includes("gh013")) {
    return { kind: "remote_rejected", reason: ruleReason(raw) };
  }
  const remote = /!\s*\[remote rejected\]\s+\S+\s*->\s*\S+\s*\(([^)]*)\)/i.exec(raw);
  if (remote) return { kind: "remote_rejected", reason: remote[1]!.trim() };
  return null;
}

/** The first `remote:` line after GH013 that says something, else a fixed fallback. */
function ruleReason(raw: string): string {
  const lines = raw.split("\n").map((l) => l.replace(/^remote:\s*/i, "").trim());
  const at = lines.findIndex((l) => /gh013/i.test(l));
  const next = lines.slice(at + 1).find((l) => l && !/^[-=]+$/.test(l));
  const own = lines[at]?.replace(/^error:\s*/i, "").replace(/^gh013:\s*/i, "");
  return next ?? own ?? "A repository rule refused this push.";
}

/** `git pull` with no strategy, on a branch that turns out to have diverged. */
export function isDivergedPullError(raw: string): boolean {
  const s = raw.toLowerCase();
  return (
    s.includes("divergent branches") ||
    s.includes("need to specify how to reconcile") ||
    s.includes("not possible to fast-forward")
  );
}

/** `Permission to owner/repo.git denied to login.` */
export function parseDeniedAccount(
  raw: string
): { repo: string; account: string } | null {
  const m = /permission to (\S+?)(?:\.git)? denied to ([^\s.]+(?:\.[^\s.]+)*)\.?/i.exec(raw);
  return m ? { repo: m[1]!, account: m[2]! } : null;
}

export function parseSamlInfo(raw: string): {
  org: string | null;
  authorizeUrl: string | null;
} {
  const org = /the\s+[`'"]?([\w.-]+?)['"`]?\s+organization/i.exec(raw)?.[1] ?? null;
  return { org, authorizeUrl: GITHUB_URL.exec(raw.replace(/fatal:.*$/gim, ""))?.[0] ?? null };
}

/** The file named by GitHub's workflow-scope refusal. */
export function parseWorkflowPath(raw: string): string | null {
  return /workflow\s+`([^`]+)`/i.exec(raw)?.[1] ?? null;
}
