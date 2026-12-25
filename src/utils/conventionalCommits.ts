/**
 * Conventional Commits parsing for the history list.
 *
 * Recognises `type(scope)!: subject`, with any number of git autosquash
 * prefixes in front (`fixup! `, `squash! `, `amend! `) — those are what
 * `git commit --fixup` writes, and a fixup of a conventional commit is
 * still a conventional commit.
 *
 * Deliberately a plain `RegExp` rather than a linear-time engine: the
 * pattern below has no nested quantifier over an unbounded group, because
 * the autosquash repetition is bounded and the scope is a negated character
 * class rather than a lazy `.+?`. That is what makes it safe on a
 * pathological subject line without pulling in a regex dependency.
 */

export interface ConventionalCommit {
  /** Autosquash markers, in the order they appeared (`fixup!`, …). */
  prefixes: string[];
  /** Lowercased type — `feat`, `fix`, … */
  type: string;
  /** Original-case type, so an unrecognised one renders as written. */
  rawType: string;
  scope: string | null;
  /** The `!` marker, or a `BREAKING CHANGE:` trailer in the body. */
  breaking: boolean;
  /** The message with the conventional prefix stripped. */
  subject: string;
}

const PATTERN =
  /^((?:(?:fixup|squash|amend)!\s+){0,4})([A-Za-z][A-Za-z0-9]{0,15})(?:\(([^)]{1,64})\))?(!)?:\s+(.*)$/;

/** Types we colour. Anything else still gets a badge, in the neutral tone. */
export const KNOWN_TYPES = [
  "feat",
  "fix",
  "docs",
  "style",
  "refactor",
  "perf",
  "test",
  "build",
  "ci",
  "chore",
  "revert",
] as const;

const KNOWN = new Set<string>(KNOWN_TYPES);

export function parseConventionalCommit(
  summary: string,
  body?: string
): ConventionalCommit | null {
  const m = PATTERN.exec(summary.trim());
  if (!m) return null;
  const [, rawPrefixes, rawType, scope, bang, subject] = m;
  // A blank subject means this was something else that happened to contain
  // a colon.
  if (!subject.trim()) return null;
  // The type must be one the convention actually defines. Without this,
  // ordinary English subjects — "Note: see #12", "WIP: rework the parser",
  // "TODO: later" — get their first word lifted out of the message into a
  // badge. The setting is on by default, so a repo that has never heard of
  // the convention must see no change at all.
  //
  // The check is case-insensitive on purpose, which does mean a prose
  // "Fix: the login page" or "Revert: something" gets badged. That is the
  // right trade: plenty of people write `Feat:` and `Fix:` capitalised while
  // genuinely following the convention, and refusing those is a worse and
  // more common failure than badging a sentence whose first word happens to
  // describe what the commit did anyway.
  if (!KNOWN.has(rawType.toLowerCase())) return null;
  const prefixes = rawPrefixes
    .split(/\s+/)
    .map((p) => p.trim())
    .filter(Boolean);
  return {
    prefixes,
    type: rawType.toLowerCase(),
    rawType,
    scope: scope ?? null,
    breaking: !!bang || /^BREAKING[ -]CHANGE:/m.test(body ?? ""),
    subject: subject.trim(),
  };
}
