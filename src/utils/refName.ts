/**
 * Client-side git ref-name validation, shared by the branch and tag flows.
 *
 * This is a deliberately small subset of `git check-ref-format` — enough to
 * catch the mistakes people actually make while typing, so the dialog can
 * say what is wrong instead of closing and surfacing a raw git failure a
 * moment later. Git remains the final arbiter; anything that slips through
 * here still fails safely at the command.
 *
 * The rules were already written once for tags (in CommitList) and simply
 * never reused for branches, which validated emptiness only.
 */

/** Characters git rejects outright in a ref name, plus whitespace. */
const INVALID_CHARS = /[\s~^:?*[\\]/;

/**
 * Validate a ref name. `kind` only shapes the wording. `existing` lets a
 * caller add the duplicate check when it already has the list loaded.
 */
export function validateRefName(
  raw: string,
  kind: "branch" | "tag",
  existing: string[] = []
): string | null {
  const label = kind === "branch" ? "Branch" : "Tag";
  const v = raw.trim();
  if (!v) return `${label} name is required.`;
  if (INVALID_CHARS.test(v)) {
    return `${label} names can't contain spaces or ~ ^ : ? * [ \\`;
  }
  if (v.startsWith("-") || v.startsWith(".")) {
    return `${label} names can't start with '-' or '.'`;
  }
  if (v.includes("..") || v.endsWith("/") || v.endsWith(".lock")) {
    return `Invalid ${kind} name.`;
  }
  if (v.startsWith("/") || v.includes("//")) {
    return `${label} names can't contain an empty path segment.`;
  }
  if (v.endsWith(".")) {
    return `${label} names can't end with '.'`;
  }
  if (existing.some((e) => e === v)) {
    return `A ${kind} named "${v}" already exists.`;
  }
  return null;
}

/**
 * Best-effort repair of a name the user pasted in — a Jira summary, a PR
 * title. Replaces every rejected run with a single '-' and trims the
 * separators git will not accept at the edges. Used for suggestions, never
 * to silently rewrite what someone is typing.
 */
export function sanitizeRefName(raw: string): string {
  return raw
    .trim()
    .replace(/[\s~^:?*[\\]+/g, "-")
    .replace(/\.\.+/g, ".")
    .replace(/\/{2,}/g, "/")
    .replace(/^[-.\/]+/, "")
    .replace(/[-.\/]+$/, "")
    .replace(/\.lock$/, "");
}
