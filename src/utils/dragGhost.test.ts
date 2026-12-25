import { describe, expect, it } from "vitest";
import { dragGhostZoom } from "./dragGhost";

describe("dragGhostZoom", () => {
  it("undoes the device pixel ratio on Linux", () => {
    expect(dragGhostZoom("Linux x86_64", 2)).toBe(0.5);
    expect(dragGhostZoom("Linux x86_64", 1)).toBe(1);
  });

  it("leaves engines that honour the ratio alone", () => {
    expect(dragGhostZoom("Win32", 2)).toBe(1);
    expect(dragGhostZoom("MacIntel", 2)).toBe(1);
  });

  it("ignores a ratio it could not divide by", () => {
    expect(dragGhostZoom("Linux x86_64", 0)).toBe(1);
  });
});
