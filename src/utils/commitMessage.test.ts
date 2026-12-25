import { describe, expect, it } from "vitest";
import {
  composeCommitMessage,
  formatCoAuthor,
  parseCommitTemplate,
  splitCommitBody,
} from "./commitMessage";

describe("splitCommitBody", () => {
  it("splits a description from a trailing co-author block", () => {
    const { description, coAuthors } = splitCommitBody(
      "Why this change.\n\nCo-authored-by: A B <a@b.io>\nCo-authored-by: C D <c@d.io>"
    );
    expect(description).toBe("Why this change.");
    expect(coAuthors).toEqual([
      { name: "A B", email: "a@b.io" },
      { name: "C D", email: "c@d.io" },
    ]);
  });

  it("keeps the trailers in the order they were written", () => {
    const { coAuthors } = splitCommitBody(
      "x\n\nCo-authored-by: First <1@x.io>\nCo-authored-by: Second <2@x.io>"
    );
    expect(coAuthors.map((c) => c.name)).toEqual(["First", "Second"]);
  });

  it("matches the trailer key case-insensitively", () => {
    const { coAuthors } = splitCommitBody("x\n\nCo-Authored-By: A <a@b.io>");
    expect(coAuthors).toHaveLength(1);
  });

  it("only reads a contiguous block at the very end", () => {
    // Git's own trailer convention, and the way CommitArea composes them —
    // so existing history parses back the way it was written.
    const { description, coAuthors } = splitCommitBody(
      "Co-authored-by: Mid <m@x.io>\n\nBut prose follows."
    );
    expect(coAuthors).toEqual([]);
    expect(description).toBe(
      "Co-authored-by: Mid <m@x.io>\n\nBut prose follows."
    );
  });

  it("stops at the first line that is not a trailer", () => {
    const { coAuthors } = splitCommitBody(
      "x\n\nCo-authored-by: A <a@x.io>\nReviewed-by: B <b@x.io>"
    );
    expect(coAuthors).toEqual([]);
  });

  it("ignores blank lines after the block", () => {
    const { description, coAuthors } = splitCommitBody(
      "Why.\n\nCo-authored-by: A <a@x.io>\n\n\n"
    );
    expect(coAuthors).toHaveLength(1);
    expect(description).toBe("Why.");
  });

  it("trims the name and email but not the description's own shape", () => {
    const { description, coAuthors } = splitCommitBody(
      "One.\n\nTwo.\n\nCo-authored-by:   A B   <  a@b.io  >"
    );
    expect(coAuthors[0]).toEqual({ name: "A B", email: "a@b.io" });
    expect(description).toBe("One.\n\nTwo.");
  });

  it("handles a body that is only trailers", () => {
    const { description, coAuthors } = splitCommitBody(
      "Co-authored-by: A <a@x.io>"
    );
    expect(description).toBe("");
    expect(coAuthors).toHaveLength(1);
  });

  it("handles an empty body and CRLF", () => {
    expect(splitCommitBody("")).toEqual({ description: "", coAuthors: [] });
    const crlf = splitCommitBody("Why.\r\n\r\nCo-authored-by: A <a@x.io>");
    expect(crlf.coAuthors).toHaveLength(1);
    expect(crlf.description).toBe("Why.");
  });

  it("round-trips through formatCoAuthor", () => {
    const c = { name: "A B", email: "a@b.io" };
    const body = `Why.\n\nCo-authored-by: ${formatCoAuthor(c)}`;
    expect(splitCommitBody(body).coAuthors).toEqual([c]);
  });
});

describe("sign-off", () => {
  const me = { name: "Dee", email: "dee@x.org" };
  const line = "Signed-off-by: Dee <dee@x.org>";

  it("goes after co-authors in one trailer block", () => {
    expect(
      composeCommitMessage({ summary: "s", description: "d", coAuthors: ["A <a@x>"], signOff: me })
    ).toBe(`s\n\nd\n\nCo-authored-by: A <a@x>\n${line}`);
  });

  it("isn't added twice, and an unsigned message is untouched", () => {
    const once = composeCommitMessage({ summary: "s", description: line, coAuthors: [], signOff: me });
    expect(once).toBe(`s\n\n${line}`);
    expect(composeCommitMessage({ summary: "s", description: "", coAuthors: [] })).toBe("s");
  });

  it("survives an amend's round trip, co-authors and all, toggle on or off", () => {
    const full = composeCommitMessage({ summary: "s", description: "d", coAuthors: ["A <a@x>"], signOff: me });
    const body = full.slice(full.indexOf("\n\n") + 2);
    const split = splitCommitBody(body);
    expect(split.coAuthors).toEqual([{ name: "A", email: "a@x" }]);
    expect(split.description).toBe(`d\n\n${line}`);
    for (const signOff of [me, null]) {
      expect(
        composeCommitMessage({ summary: "s", description: split.description, coAuthors: ["A <a@x>"], signOff })
      ).toBe(full);
    }
  });

  it("keeps another person's sign-off alongside this one", () => {
    expect(
      composeCommitMessage({ summary: "s", description: "Signed-off-by: B <b@x>", coAuthors: [], signOff: me })
    ).toBe(`s\n\nSigned-off-by: B <b@x>\n${line}`);
  });

  it("leaves a sign-off in the middle of the prose alone", () => {
    const description = "Signed-off-by: B <b@x>\nwas wrong";
    expect(composeCommitMessage({ summary: "s", description, coAuthors: [] })).toBe(`s\n\n${description}`);
  });

  it("can't be broken across lines by an identity's name", () => {
    expect(
      composeCommitMessage({ summary: "s", description: "", coAuthors: [], signOff: { name: "A\nB", email: "e" } })
    ).toBe("s\n\nSigned-off-by: A B <e>");
  });
});

describe("parseCommitTemplate", () => {
  it("splits the summary from the rest", () => {
    expect(parseCommitTemplate("feat: \n\nWhy:\n", false)).toEqual({
      summary: "feat:",
      description: "Why:",
      coAuthors: "",
    });
  });

  it("drops a git template's comments but keeps a workspace's", () => {
    const t = "# heading\nBody\n# note\nmore";
    expect(parseCommitTemplate(t, true)).toEqual({ summary: "Body", description: "more", coAuthors: "" });
    expect(parseCommitTemplate(t, false)?.summary).toBe("# heading");
  });

  it("leaves the summary empty for a template with a blank first line", () => {
    expect(parseCommitTemplate("\nWhy:\n", false)).toEqual({ summary: "", description: "Why:", coAuthors: "" });
  });

  it("has nothing to offer when only comments are left", () => {
    expect(parseCommitTemplate("# a\n\n# b\n", true)).toBeNull();
    expect(parseCommitTemplate("   \n", false)).toBeNull();
  });
});
