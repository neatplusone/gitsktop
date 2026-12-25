export interface CoAuthorRef {
  name: string;
  email: string;
}

// A `Co-authored-by:` trailer line, capturing the display name and the email.
const CO_AUTHOR_RE = /^Co-authored-by:\s*([^<]+)<([^>]+)>\s*$/i;
const SIGN_OFF_RE = /^Signed-off-by:\s*[^<]+<[^>]+>\s*$/i;

/**
 * Split a raw commit body into its human-readable description and the
 * structured `Co-authored-by` collaborators.
 *
 * Trailers are only recognised as a contiguous block at the very end of the
 * body (after any trailing blank lines), matching git's trailer convention and
 * the way commits are composed in CommitArea — so existing history parses back
 * the same way it was written.
 */
export function splitCommitBody(body: string): {
  description: string;
  coAuthors: CoAuthorRef[];
} {
  const lines = (body ?? "").split(/\r?\n/);
  let i = lines.length - 1;
  while (i >= 0 && lines[i].trim() === "") i--;

  // A sign-off sits in the same block, and has no field of its own: it stays
  // visible at the end of the description, so an amend or undo keeps someone's
  // sign-off rather than dropping it because this workspace has the toggle off.
  const coAuthors: CoAuthorRef[] = [];
  const signOffs: string[] = [];
  while (i >= 0) {
    const m = lines[i].match(CO_AUTHOR_RE);
    if (m) coAuthors.unshift({ name: m[1].trim(), email: m[2].trim() });
    else if (SIGN_OFF_RE.test(lines[i])) signOffs.unshift(lines[i].trim());
    else break;
    i--;
  }

  const descLines = lines.slice(0, i + 1);
  while (descLines.length && descLines[descLines.length - 1].trim() === "") {
    descLines.pop();
  }
  const description = descLines.join("\n");
  const signed = signOffs.join("\n");
  return {
    description: description && signed ? `${description}\n\n${signed}` : description || signed,
    coAuthors,
  };
}

/** The full message: summary, description, then one trailer block, because git
 * only reads the last paragraph as trailers. Sign-offs already at the end of the
 * description move into that block, and `signOff` is added unless already there. */
export function composeCommitMessage(parts: {
  summary: string;
  description: string;
  /** Each `Name <email>`. */
  coAuthors: readonly string[];
  signOff?: CoAuthorRef | null;
}): string {
  const desc = parts.description.trim().split(/\r?\n/);
  const signOffs: string[] = [];
  while (desc.length > 0) {
    const last = desc[desc.length - 1];
    if (SIGN_OFF_RE.test(last)) signOffs.unshift(last.trim());
    else if (last.trim() !== "") break;
    desc.pop();
  }
  if (parts.signOff) {
    const clean = (s: string) => s.replace(/[\r\n<>]/g, " ").trim();
    const line = `Signed-off-by: ${clean(parts.signOff.name)} <${clean(parts.signOff.email)}>`;
    if (!signOffs.some((s) => s.toLowerCase() === line.toLowerCase())) signOffs.push(line);
  }
  const trailers = [...parts.coAuthors.map((c) => `Co-authored-by: ${c}`), ...signOffs];
  return [parts.summary, desc.join("\n"), trailers.join("\n")].filter(Boolean).join("\n\n");
}

/** A template as draft fields: its first line is the summary unless blank.
 * `git commit` removes comment lines from an editor buffer, and `git commit -m`
 * doesn't, so a git template's comments have to go here or they'd be committed. A
 * workspace's template is ours rather than an editor's, and `#` there may well be
 * a heading. Null when nothing is left. */
export function parseCommitTemplate(
  text: string,
  stripComments: boolean
): { summary: string; description: string; coAuthors: string } | null {
  const lines = text
    .split(/\r?\n/)
    .filter((l) => !(stripComments && l.startsWith("#")));
  if (lines.every((l) => l.trim() === "")) return null;
  const summary = lines[0].trim();
  const split = splitCommitBody(lines.slice(1).join("\n").replace(/^\s*\n/, ""));
  return {
    summary,
    description: split.description,
    coAuthors: split.coAuthors.map(formatCoAuthor).join("\n"),
  };
}

/** Serialize a {@link CoAuthorRef} back to the `Name <email>` form. */
export function formatCoAuthor(c: CoAuthorRef): string {
  return `${c.name} <${c.email}>`;
}
