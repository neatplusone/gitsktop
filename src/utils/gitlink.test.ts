import { describe, expect, it } from "vitest";
import { lineStagingBlocked } from "./lineSelection";
import { parseGitlinkDiff } from "./gitlink";
import type { DiffLine, FileDiff } from "../types";

const A = "a".repeat(40);
const B = "b".repeat(40);

function file(lines: DiffLine[]): FileDiff {
  return {
    path: "vendor/lib",
    old_path: null,
    status: "modified",
    is_binary: false,
    hunks: [{ header: "", old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, lines }],
  };
}
const del = (content: string): DiffLine => ({ kind: "del", content, no_newline: false });
const add = (content: string): DiffLine => ({ kind: "add", content, no_newline: false });

describe("parseGitlinkDiff", () => {
  it("reads both ends of a moved submodule", () => {
    expect(
      parseGitlinkDiff(file([del(`Subproject commit ${A}`), add(`Subproject commit ${B}`)]))
    ).toEqual({ oldSha: A, newSha: B, dirty: false });
  });

  it("reads an added, a removed and a dirty one", () => {
    expect(parseGitlinkDiff(file([add(`Subproject commit ${B}`)]))).toEqual({
      oldSha: null,
      newSha: B,
      dirty: false,
    });
    expect(parseGitlinkDiff(file([del(`Subproject commit ${A}`)]))?.newSha).toBeNull();
    expect(parseGitlinkDiff(file([add(`Subproject commit ${B}-dirty`)]))?.dirty).toBe(true);
  });

  it("leaves a real file that mentions the phrase alone", () => {
    expect(parseGitlinkDiff(file([add(`Subproject commit ${B}`), add("more text")]))).toBeNull();
    expect(parseGitlinkDiff(file([add("Subproject commit is a phrase")]))).toBeNull();
  });

  it("stays gated off from line staging", () => {
    expect(lineStagingBlocked(file([add(`Subproject commit ${B}`)]))).toBe(true);
  });
});
