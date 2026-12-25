import { describe, expect, it } from "vitest";
import { beforeSpecFor, imageEndpoints, stackGeometry } from "./imagePreview";

const file = (status: string, old_path: string | null = null) => ({
  path: "i.png",
  old_path,
  status,
});

describe("imageEndpoints", () => {
  it("compares what each diff compares, not always HEAD", () => {
    expect(beforeSpecFor({ spec: "WORK" })).toBe("INDEX");
    expect(beforeSpecFor({ spec: "INDEX" })).toBe("HEAD");
    expect(beforeSpecFor({ spec: "abc" })).toBe("abc^");
    expect(beforeSpecFor({ spec: "b", beforeSpec: "a" })).toBe("a");
  });

  it("has one side for an add or a delete", () => {
    expect(imageEndpoints({ spec: "WORK" }, file("added"))).toEqual({
      before: null,
      after: { spec: "WORK", path: "i.png" },
    });
    expect(imageEndpoints({ spec: "abc" }, file("deleted"))).toEqual({
      before: { spec: "abc^", path: "i.png" },
      after: null,
    });
  });

  it("reads the old side of a rename at the old path", () => {
    expect(imageEndpoints({ spec: "INDEX" }, file("renamed", "o.png")).before).toEqual({
      spec: "HEAD",
      path: "o.png",
    });
  });
});

describe("stackGeometry", () => {
  it("waits for both sizes, and for real ones", () => {
    expect(stackGeometry(null, { width: 1, height: 1 }, 480)).toBeNull();
    expect(stackGeometry({ width: 0, height: 0 }, { width: 0, height: 0 }, 480)).toBeNull();
  });

  it("scales both images by one factor", () => {
    expect(stackGeometry({ width: 100, height: 50 }, { width: 200, height: 100 }, 480)).toEqual({
      width: 200,
      aspectRatio: "200 / 100",
      beforePct: 50,
      afterPct: 100,
    });
    expect(stackGeometry({ width: 960, height: 960 }, { width: 960, height: 960 }, 480)?.width).toBe(480);
  });
});
