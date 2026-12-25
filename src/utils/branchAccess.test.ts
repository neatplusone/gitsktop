import { describe, expect, it } from "vitest";
import { branchAccessNotice } from "./branchAccess";

describe("branchAccessNotice", () => {
  it("says nothing when it doesn't know or there's nothing wrong", () => {
    expect(branchAccessNotice(null, "main")).toBeNull();
    expect(branchAccessNotice({ can_push: null, protected: null }, "main")).toBeNull();
    expect(branchAccessNotice({ can_push: true, protected: false }, "main")).toBeNull();
  });
  it("only states a refusal the forge actually gave", () => {
    expect(branchAccessNotice({ can_push: false, protected: false }, "main")).toMatch(/can't write/);
    expect(branchAccessNotice({ can_push: false, protected: true }, "main")).toMatch(/can't push/);
    expect(branchAccessNotice({ can_push: true, protected: true }, "main")).toMatch(/may be refused/);
    expect(branchAccessNotice({ can_push: null, protected: true }, "main")).toMatch(/may be refused/);
  });
});
