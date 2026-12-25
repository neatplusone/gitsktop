import { describe, expect, it } from "vitest";
import { matchesFileFilter } from "./fileFilter";

describe("matchesFileFilter", () => {
  it("matches everything on an empty query", () => {
    expect(matchesFileFilter("src/a.ts", null, "")).toBe(true);
  });

  it("is a case-insensitive substring match", () => {
    expect(matchesFileFilter("src/Toolbar.tsx", null, "toolb")).toBe(true);
    expect(matchesFileFilter("src/Toolbar.tsx", null, "TSX")).toBe(true);
    expect(matchesFileFilter("src/Toolbar.tsx", null, "css")).toBe(false);
  });

  it("finds a rename by its old path", () => {
    expect(matchesFileFilter("src/new.ts", "src/old.ts", "old")).toBe(true);
    expect(matchesFileFilter("src/new.ts", undefined, "old")).toBe(false);
  });
});
