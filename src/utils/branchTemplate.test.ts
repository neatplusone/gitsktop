import { describe, expect, it } from "vitest";
import {
  expandBranchTemplate,
  slugifyBranchPart,
  todayStamp,
  userHandle,
  validateBranchTemplate,
} from "./branchTemplate";

const vars = (name: string, user = "alice", date = "2026-09-10") => ({
  name,
  user,
  date,
});

describe("slugifyBranchPart", () => {
  it("turns typed prose into something git will accept", () => {
    expect(slugifyBranchPart("Fix the thing")).toBe("fix-the-thing");
    expect(slugifyBranchPart("  padded  ")).toBe("padded");
  });

  it("removes every character check-ref-format rejects", () => {
    expect(slugifyBranchPart("a~b^c:d?e*f[g]h\\i")).toBe("a-b-c-d-e-f-g-h-i");
    expect(slugifyBranchPart("a..b")).toBe("a-b");
  });

  it("collapses runs and trims the edges git will not accept", () => {
    expect(slugifyBranchPart("a   b")).toBe("a-b");
    expect(slugifyBranchPart("--lead and trail--")).toBe("lead-and-trail");
    expect(slugifyBranchPart(".dotted.")).toBe("dotted");
  });

  it("collapses a slash the user typed", () => {
    // The template's own slashes are structure; one typed into the name field
    // is not, and letting it through makes the branch a different shape than
    // the template promised.
    expect(slugifyBranchPart("fix/the thing")).toBe("fix-the-thing");
  });
});

describe("expandBranchTemplate", () => {
  it("interpolates the three placeholders", () => {
    expect(
      expandBranchTemplate("feature/{user}/{name}", vars("My Thing"))
    ).toBe("feature/alice/my-thing");
    expect(expandBranchTemplate("{date}-{name}", vars("hotfix"))).toBe(
      "2026-09-10-hotfix"
    );
  });

  it("keeps the template's own slashes while slugifying the values", () => {
    expect(
      expandBranchTemplate("release/{name}", vars("v2 candidate"))
    ).toBe("release/v2-candidate");
  });

  it("collapses the separator around a value that is empty", () => {
    // No workspace identity means no {user}. "feature//my-thing" is a name
    // git rejects, which would make the whole feature look broken to anyone
    // who had not set a default identity.
    expect(
      expandBranchTemplate("feature/{user}/{name}", vars("my thing", ""))
    ).toBe("feature/my-thing");
  });

  it("never leaves a leading or trailing slash", () => {
    expect(expandBranchTemplate("{user}/{name}", vars("x", ""))).toBe("x");
    expect(expandBranchTemplate("{name}/{user}", vars("x", ""))).toBe("x");
  });

  it("leaves an unknown placeholder visible rather than dropping it", () => {
    // A typo has to be findable. Dropping it would quietly produce a name the
    // user did not ask for and give them nothing to look at.
    expect(expandBranchTemplate("{tickt}/{name}", vars("x"))).toBe(
      "{tickt}/x"
    );
  });

  it("is case-insensitive about placeholder names", () => {
    expect(expandBranchTemplate("{USER}/{Name}", vars("x"))).toBe("alice/x");
  });

  it("passes a template with no placeholders through unchanged", () => {
    expect(expandBranchTemplate("main", vars("ignored"))).toBe("main");
  });
});

describe("the empty-name hazard", () => {
  it("expands to a valid-looking name even when nothing typed survives", () => {
    // This is why the create-branch dialog checks the *slug*, not the
    // expansion: `feature/alice` passes check-ref-format and would silently
    // create a branch nobody asked for.
    expect(slugifyBranchPart("---")).toBe("");
    expect(
      expandBranchTemplate("feature/{user}/{name}", vars("---"))
    ).toBe("feature/alice");
  });
});

describe("validateBranchTemplate", () => {
  it("accepts an empty template, which means no template", () => {
    expect(validateBranchTemplate("")).toBeNull();
    expect(validateBranchTemplate("   ")).toBeNull();
  });

  it("requires {name}, or what you type has nowhere to go", () => {
    expect(validateBranchTemplate("feature/{user}")).toMatch(/\{name\}/);
    expect(validateBranchTemplate("feature/{user}/{name}")).toBeNull();
  });

  it("names the unknown placeholder it found", () => {
    const err = validateBranchTemplate("{ticket}/{name}");
    expect(err).toContain("{ticket}");
    expect(err).toContain("{user}");
  });
});

describe("userHandle", () => {
  it("prefers the email's local part", () => {
    expect(userHandle({ name: "Alice W", email: "alice@example.com" })).toBe("alice");
  });

  it("falls back to the display name when there is no email", () => {
    expect(userHandle({ name: "Alice W", email: null })).toBe("Alice W");
    expect(userHandle({ name: "Alice W", email: "not-an-email" })).toBe("Alice W");
  });

  it("is empty for no identity at all", () => {
    expect(userHandle(null)).toBe("");
    expect(userHandle({ name: null, email: null })).toBe("");
  });
});

describe("todayStamp", () => {
  it("is local-time YYYY-MM-DD, zero-padded", () => {
    // Local rather than UTC: a branch dated tomorrow evening reads as a bug.
    expect(todayStamp(new Date(2026, 0, 5, 23, 30))).toBe("2026-01-05");
    expect(todayStamp(new Date(2026, 11, 31, 0, 1))).toBe("2026-12-31");
  });
});
