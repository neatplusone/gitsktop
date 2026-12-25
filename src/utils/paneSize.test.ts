import { describe, expect, it } from "vitest";
import { nudgePane, paneKeyDelta } from "./paneSize";

describe("pane keyboard resize", () => {
  it("moves and clamps", () => {
    expect(nudgePane(240, 16, 200, 560)).toBe(256);
    expect(nudgePane(205, -16, 200, 560)).toBe(200);
    expect(nudgePane(555, 16, 200, 560)).toBe(560);
  });
  it("maps arrows, with Shift as the large step", () => {
    expect(paneKeyDelta("ArrowLeft", false)).toBe(-16);
    expect(paneKeyDelta("ArrowRight", true)).toBe(64);
    expect(paneKeyDelta("ArrowUp", false)).toBeNull();
    expect(paneKeyDelta("a", false)).toBeNull();
  });
});
