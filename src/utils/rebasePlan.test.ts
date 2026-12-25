import { describe, expect, it } from "vitest";
import type { TodoAction } from "../types";
import {
  planProblem,
  planSummary,
  todoPreview,
  type PlanRow,
} from "./rebasePlan";

const row = (action: TodoAction, message = "", shortSha = "abc1234"): PlanRow => ({
  action,
  message,
  shortSha,
});

describe("planSummary", () => {
  it("counts an all-pick plan as unchanged", () => {
    const s = planSummary([row("pick"), row("pick"), row("pick")]);
    expect(s).toEqual({
      kept: 3,
      melded: 0,
      dropped: 0,
      resulting: 3,
      stops: false,
    });
  });

  it("counts a melded commit as kept but not as a result", () => {
    // Its changes survive; it stops being a commit of its own. Counting it
    // either way alone would misreport the plan.
    const s = planSummary([row("pick"), row("fixup"), row("squash", "m")]);
    expect(s.kept).toBe(3);
    expect(s.melded).toBe(2);
    expect(s.resulting).toBe(1);
  });

  it("counts drops out of both", () => {
    const s = planSummary([row("pick"), row("drop"), row("drop")]);
    expect(s.dropped).toBe(2);
    expect(s.kept).toBe(1);
    expect(s.resulting).toBe(1);
  });

  it("reports that the rebase will stop when anything is being edited", () => {
    expect(planSummary([row("pick"), row("edit")]).stops).toBe(true);
    expect(planSummary([row("pick"), row("drop")]).stops).toBe(false);
  });

  it("handles an empty plan", () => {
    expect(planSummary([])).toEqual({
      kept: 0,
      melded: 0,
      dropped: 0,
      resulting: 0,
      stops: false,
    });
  });
});

describe("planProblem", () => {
  it("passes an ordinary plan", () => {
    expect(planProblem([row("pick"), row("reword", "new")], false)).toBeNull();
  });

  it("refuses an empty selection", () => {
    expect(planProblem([], false)).toContain("Nothing selected");
  });

  it("refuses dropping everything", () => {
    // That is `reset --hard`, and saying so is more useful than running a
    // rebase that produces nothing.
    const err = planProblem([row("drop"), row("drop")], false);
    expect(err).toContain("drops every commit");
  });

  it("refuses a reword or squash with no message, and names the commit", () => {
    const r = planProblem([row("reword", "  ", "deadbee")], false);
    expect(r).toContain("Reword needs a message");
    expect(r).toContain("deadbee");
    const s = planProblem([row("pick"), row("squash", "", "cafe123")], false);
    expect(s).toContain("Squash needs a message");
    expect(s).toContain("cafe123");
  });

  it("does not ask for a message on actions that have none", () => {
    for (const a of ["pick", "edit", "fixup", "drop"] as TodoAction[]) {
      expect(planProblem([row("pick"), row(a, "")], false)).toBeNull();
    }
  });

  it("refuses melding the first commit of history into nothing", () => {
    // A fixup on the very first commit has nowhere to go. Everywhere else it
    // reaches the commit before the selection, which is legal.
    expect(planProblem([row("fixup")], true)).toContain("start of history");
    expect(planProblem([row("squash", "m")], true)).toContain(
      "start of history"
    );
    expect(planProblem([row("fixup")], false)).toBeNull();
  });

  it("allows melding a later row even at the start of history", () => {
    // Only the *first* row is the problem — a fixup below a pick melds into
    // that pick.
    expect(planProblem([row("pick"), row("fixup")], true)).toBeNull();
  });

  it("reports the emptiest plan first", () => {
    // Dropping everything AND missing a message: the drop is the one that
    // makes the rest moot.
    const err = planProblem([row("drop"), row("drop")], false);
    expect(err).toContain("drops every commit");
  });
});

describe("todoPreview", () => {
  it("writes git's own vocabulary, one commit per line", () => {
    expect(
      todoPreview([
        { ...row("pick", "", "aaa1111"), subject: "first" },
        { ...row("fixup", "", "bbb2222"), subject: "second" },
      ])
    ).toBe("pick aaa1111 first\nfixup bbb2222 second");
  });

  it("is empty for an empty plan", () => {
    expect(todoPreview([])).toBe("");
  });
});
