/**
 * Plain sentences for the git failures people actually hit.
 *
 * Matches on git's English stderr. `git_command` sets no locale and this file
 * must not force one, since other output is parsed, so a localized message
 * simply falls through to the raw text. Returning null is always safe.
 *
 * Failures that already have their own surface stay out of here:
 * `pushRejection.ts`, `remoteMissing.ts`, `isConfigLockError` and
 * `friendlyStashError`.
 */
export interface GitErrorDescription {
  kind: string;
  title: string;
  hint: string;
}

export interface GitErrorContext {
  op?: string;
}

/**
 * Matching runs on what git said, never on the command line we quote in front
 * of it: `git commit -m "fix index.lock: File exists" failed: …` must not read
 * as a lock failure because of its commit message.
 */
const COMMAND_PREFIX = /^git\b[\s\S]*? failed:\s*/;

const RULES: {
  test: (body: string) => boolean;
  describe: GitErrorDescription;
}[] = [
  {
    test: (b) => b.includes("index.lock") && /File exists/i.test(b),
    describe: {
      kind: "index_lock",
      title: "Another git process is using this repository.",
      hint: "Wait for it to finish and try again. If nothing is running, a crashed git left .git/index.lock behind and you can delete that file. Gitsktop won't, because a stale lock and a live one look the same from here.",
    },
  },
  {
    test: (b) =>
      b.includes("Please tell me who you are") ||
      b.includes("unable to auto-detect email"),
    describe: {
      kind: "no_identity",
      title: "Git doesn't know who you are.",
      hint: "Pick an identity for this repository under Identities, then try again.",
    },
  },
  {
    test: (b) => b.includes("hook declined"),
    describe: {
      kind: "hook_declined",
      title: "A server hook refused this.",
      hint: "The reason, if the hook gave one, is under Details.",
    },
  },
  {
    test: (b) => b.includes("unmerged files"),
    describe: {
      kind: "unmerged",
      title: "This repository has unresolved conflicts.",
      hint: "Resolve them in the Changes list, then try again.",
    },
  },
  {
    test: (b) => b.includes("would be overwritten by"),
    describe: {
      kind: "local_overwrite",
      title: "Your uncommitted changes are in the way.",
      hint: "Git stopped rather than overwrite them. Commit or stash them, then try again.",
    },
  },
  {
    test: (b) => b.includes("nothing to commit"),
    describe: {
      kind: "nothing_to_commit",
      title: "There's nothing to commit.",
      hint: "Stage a change first, or refresh if the list looks out of date.",
    },
  },
  {
    test: (b) => /gpg failed to sign|signing failed/i.test(b),
    describe: {
      kind: "signing",
      title: "The commit couldn't be signed.",
      hint: "Check that this identity's signing key is available and unlocked.",
    },
  },
  {
    test: (b) => b.includes("dubious ownership"),
    describe: {
      kind: "dubious_ownership",
      title: "Git doesn't trust this repository's folder.",
      hint: "Another user owns it. Reopen the repository to get the Trust button.",
    },
  },
  {
    test: (b) => /pathspec [\s\S]*did not match/.test(b),
    describe: {
      kind: "pathspec",
      title: "Git couldn't find that file or branch.",
      hint: "It may have been renamed or removed. Refresh and try again.",
    },
  },
  {
    test: (b) => b.includes("No space left"),
    describe: {
      kind: "no_space",
      title: "The disk is full.",
      hint: "Free some space and try again.",
    },
  },
  {
    // An SSH refusal reads the same but is an authentication problem, and this
    // hint would send someone off to check file ownership.
    test: (b) =>
      b.includes("Permission denied") && !b.includes("Permission denied (publickey"),
    describe: {
      kind: "permission",
      title: "The system refused access to a file.",
      hint: "Check who owns the repository's files, and that nothing has them locked.",
    },
  },
];

export function describeGitError(
  raw: string,
  ctx?: GitErrorContext
): GitErrorDescription | null {
  const prefixed = COMMAND_PREFIX.test(raw);
  const body = raw.replace(COMMAND_PREFIX, "");
  for (const rule of RULES) {
    if (rule.test(body)) return rule.describe;
  }
  // A failing local hook prints only its own output, so a `git commit` failure
  // with no error of git's own is probably one. Needs the prefix: without it
  // the message came from Gitsktop, not git.
  if (ctx?.op === "commit" && prefixed && !/^\s*(error|fatal):/m.test(body)) {
    return {
      kind: "probable_hook",
      title: "A hook probably stopped this commit.",
      hint: "Git reported no error of its own. Anything the hook printed is under Details.",
    };
  }
  return null;
}
