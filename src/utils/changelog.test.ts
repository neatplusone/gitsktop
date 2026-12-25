import { describe, expect, it } from "vitest";
import log from "../changelog.json";
import { compareVersions, entriesSince, releasedEntries, type ChangelogEntry } from "./changelog";

const e = (version: string): ChangelogEntry => ({ version, date: "", notes: ["n"] });
const sample = [e("unreleased"), e("1.3.0"), e("1.2.0"), e("1.1.0")];

describe("changelog", () => {
  it("compares numerically", () => {
    expect(compareVersions("0.1.10", "0.1.9")!).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("x", "1.0.0")).toBeNull();
  });

  it("shows only what's new since the version last seen", () => {
    expect(entriesSince(sample, "1.1.0", "1.3.0").map((x) => x.version)).toEqual(["1.3.0", "1.2.0"]);
  });

  it("stays quiet on first run, same version, downgrade and nonsense", () => {
    expect(entriesSince(sample, null, "1.3.0")).toEqual([]);
    expect(entriesSince(sample, "1.3.0", "1.3.0")).toEqual([]);
    expect(entriesSince(sample, "1.3.0", "1.2.0")).toEqual([]);
    expect(entriesSince(sample, "garbage", "1.3.0")).toEqual([]);
  });

  it("hides the unreleased entry", () => {
    expect(releasedEntries(sample).map((x) => x.version)).not.toContain("unreleased");
  });

  it("the shipped file is well formed", () => {
    const entries = log as ChangelogEntry[];
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.version === "unreleased" || compareVersions(entry.version, "0.0.0") !== null).toBe(true);
      expect(entry.notes.length).toBeGreaterThan(0);
    }
  });
});
