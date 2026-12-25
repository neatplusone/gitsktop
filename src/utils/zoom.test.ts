import { describe, expect, it } from "vitest";
import { sanitizeZoom, zoomIn, zoomLabel, zoomOut } from "./zoom";

describe("zoom", () => {
  it("steps and returns to where it started", () => {
    expect(zoomIn(1)).toBe(1.1);
    expect(zoomOut(zoomIn(1))).toBe(1);
  });
  it("stops at the ends", () => {
    expect(zoomIn(2)).toBe(2);
    expect(zoomOut(0.67)).toBe(0.67);
  });
  it("lands on a step from a value between steps", () => {
    expect(zoomIn(1.05)).toBe(1.1);
    expect(zoomOut(1.05)).toBe(1);
  });
  it("won't apply a corrupt stored value", () => {
    expect(sanitizeZoom(NaN)).toBe(1);
    expect(sanitizeZoom(0)).toBe(0.67);
    expect(sanitizeZoom(50)).toBe(2);
  });
  it("labels", () => expect(zoomLabel(1.25)).toBe("125%"));
});
