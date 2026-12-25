import { describe, expect, it } from "vitest";
import type { TutorialState } from "../types";
import { currentStep, tutorialSteps } from "./tutorialSteps";

const base: TutorialState = {
  is_tutorial: true,
  branch: "main",
  dirty: false,
  commits_on_main: 1,
  has_other_branch: false,
  branch_has_practice_file: false,
  main_has_practice_file: false,
};
const at = (patch: Partial<TutorialState>) => currentStep(tutorialSteps({ ...base, ...patch }));

describe("tutorial steps", () => {
  it("walks through in order", () => {
    expect(at({})).toBe(0);
    expect(at({ dirty: true })).toBe(1);
    expect(at({ commits_on_main: 2 })).toBe(2);
    expect(at({ commits_on_main: 2, has_other_branch: true })).toBe(3);
    expect(at({ commits_on_main: 2, has_other_branch: true, branch_has_practice_file: true })).toBe(4);
    expect(at({ commits_on_main: 3, has_other_branch: true, branch_has_practice_file: true, main_has_practice_file: true })).toBeNull();
  });

  it("two commits on main before branching is not a merge", () => {
    expect(at({ commits_on_main: 3, has_other_branch: true })).toBe(3);
  });

  it("counts a shortcut the user took", () => {
    // Branched before committing anything.
    expect(at({ has_other_branch: true, branch_has_practice_file: true })).toBe(4);
  });
});
