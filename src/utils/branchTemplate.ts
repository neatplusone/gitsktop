/**
 * Per-workspace branch-name templates.
 *
 * The point is that a workspace already knows which part of your life it
 * belongs to. The day-job workspace can put every new branch under
 * `feature/alice/`, the open-source one can leave names alone, and nobody has
 * to remember which convention this repository follows.
 *
 * **A template, deliberately not a script.** Running user-supplied code to
 * produce a branch name would be a genuine execution surface, and it would
 * need a sandbox, an error UI and a support story — for a feature whose real
 * use is "prefix everything with `feature/alice/`". Three placeholders cover
 * that, and anything they cannot express can still be typed in full, since a
 * template only shapes what the user typed rather than replacing it.
 */

/** What a template can interpolate. Small on purpose — see the note above. */
export interface BranchTemplateVars {
  /** What the user typed into the create-branch dialog. */
  name: string;
  /** A handle for whoever the workspace commits as. Empty when the workspace
   *  has no default identity, which is why `{user}` collapses rather than
   *  leaving a hole — see `expandBranchTemplate`. */
  user: string;
  /** ISO date, `YYYY-MM-DD`. Passed in rather than read here so the function
   *  stays pure and testable. */
  date: string;
}

/** The placeholders a template may contain. */
export const BRANCH_TEMPLATE_TOKENS = ["name", "user", "date"] as const;

/**
 * Reduce a free-typed fragment to something legal in a ref name.
 *
 * Runs on each interpolated value rather than on the finished string, so the
 * template's own slashes survive — `feature/{name}` has to keep its
 * separator while a slash *typed by the user* is collapsed, or "fix/the
 * thing" silently creates a differently-shaped branch than the template
 * promised.
 */
export function slugifyBranchPart(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s~^:?*[\]\\/]+/g, "-")
    .replace(/\.\.+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+/, "")
    .replace(/[-.]+$/, "");
}

/**
 * Expand a template. Unknown placeholders are left alone rather than dropped,
 * so a typo shows up in the preview as `{tickt}` instead of vanishing and
 * quietly producing a name the user did not ask for.
 *
 * An empty value collapses the separator next to it: with `feature/{user}/{name}`
 * and no workspace identity, the result is `feature/my-thing`, not
 * `feature//my-thing` — which git rejects outright, and which would make the
 * feature look broken to anyone who had not set a default identity.
 */
export function expandBranchTemplate(
  template: string,
  vars: BranchTemplateVars
): string {
  const slug: Record<string, string> = {
    name: slugifyBranchPart(vars.name),
    user: slugifyBranchPart(vars.user),
    date: vars.date,
  };
  const out = template.replace(
    /\{([a-z_]+)\}/gi,
    (whole, key: string) => {
      const k = key.toLowerCase();
      return k in slug ? slug[k] : whole;
    }
  );
  return out
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

/**
 * Why a template cannot be saved, or `null` if it is fine.
 *
 * Only two rules, both about the template being *useful* rather than about
 * the names it produces — those are checked at creation time by
 * `validateRefName`, against the expansion, which is the string git actually
 * sees.
 */
export function validateBranchTemplate(template: string): string | null {
  const t = template.trim();
  if (!t) return null; // Empty means "no template", which is always valid.
  if (!t.includes("{name}")) {
    return "Include {name} somewhere — that's where what you type goes.";
  }
  const unknown = [...t.matchAll(/\{([a-z_]+)\}/gi)]
    .map((m) => m[1].toLowerCase())
    .filter((k) => !(BRANCH_TEMPLATE_TOKENS as readonly string[]).includes(k));
  if (unknown.length) {
    return `Unknown placeholder {${unknown[0]}}. Available: ${BRANCH_TEMPLATE_TOKENS.map(
      (t) => `{${t}}`
    ).join(", ")}`;
  }
  return null;
}

/** Today as `YYYY-MM-DD` in local time, for `{date}`. Local rather than UTC
 *  because a branch dated tomorrow evening reads as a mistake. */
export function todayStamp(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** A handle for an identity, for `{user}`: the email's local part, falling
 *  back to the display name. An email is the more stable of the two, and the
 *  part before the @ is what people recognise as their own handle. */
export function userHandle(
  identity: { name?: string | null; email?: string | null } | null | undefined
): string {
  if (!identity) return "";
  const email = identity.email ?? "";
  const local = email.includes("@") ? email.slice(0, email.indexOf("@")) : "";
  return local || identity.name || "";
}
