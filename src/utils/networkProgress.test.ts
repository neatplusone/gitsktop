import { describe, expect, it } from "vitest";
import { networkProgressLabel, networkProgressTitle } from "./networkProgress";

const event = (title: string, percent: number | null) => ({
  path: "/r",
  operation: "push" as const,
  title,
  percent,
});

describe("network progress labels", () => {
  it("adds the percent only when git gave one", () => {
    expect(networkProgressLabel("Pushing…", event("Writing objects", 42))).toBe("Pushing… 42%");
    expect(networkProgressLabel("Pushing…", event("remote: Counting objects", null))).toBe("Pushing…");
    expect(networkProgressLabel("Pushing…", null)).toBe("Pushing…");
  });

  it("names the phase in the tooltip", () => {
    expect(networkProgressTitle("Pushing…", event("remote: Compressing objects", 7))).toBe(
      "Compressing objects: 7%"
    );
    expect(networkProgressTitle("Pushing…", null)).toBe("Pushing…");
  });
});
