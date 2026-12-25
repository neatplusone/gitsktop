// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { RepoStatus } from "../../types";
import { RepoStatusBadges } from "./RepoStatusBadges";

afterEach(cleanup);

const clean: RepoStatus = {
  current_branch: "main",
  detached_head: false,
  ahead: 0,
  behind: 0,
  has_conflicts: false,
  working_tree_clean: true,
  upstream: "origin/main",
};

function show(over: Partial<RepoStatus> = {}) {
  return render(<RepoStatusBadges status={{ ...clean, ...over }} />).container;
}

describe("RepoStatusBadges", () => {
  it("renders nothing at all for no status", () => {
    // Distinct from clean: a repository not read yet must not claim to be
    // fine. The sidebar shows an empty row while the sweep is in flight.
    // Plain innerHTML rather than a jest-dom matcher: the suite deliberately
    // stops at @testing-library/react, so no extra matcher package.
    const { container } = render(<RepoStatusBadges status={undefined} />);
    expect(container.innerHTML).toBe("");
    cleanup();
    const nul = render(<RepoStatusBadges status={null} />).container;
    expect(nul.innerHTML).toBe("");
  });

  it("is quiet when there is nothing to say", () => {
    // A sidebar where every row carries "0 ahead, 0 behind, clean" is one
    // where the row that needs attention stops standing out.
    const c = show();
    expect(c.textContent).toBe("main");
    expect(c.querySelector("[aria-label]")).toBeNull();
  });

  it("shows a dot for uncommitted changes", () => {
    const c = show({ working_tree_clean: false });
    expect(
      c.querySelector('[aria-label="Uncommitted changes"]')
    ).not.toBeNull();
  });

  it("replaces the dot with a conflict marker rather than showing both", () => {
    const c = show({ working_tree_clean: false, has_conflicts: true });
    expect(c.querySelector('[aria-label="Has conflicts"]')).not.toBeNull();
    expect(c.querySelector('[aria-label="Uncommitted changes"]')).toBeNull();
  });

  it("lets a paused operation outrank even a conflict", () => {
    const c = show({
      working_tree_clean: false,
      has_conflicts: true,
      operation: {
        kind: "rebase",
        ours_label: "main",
        theirs_label: "feature",
      },
    });
    const marker = c.querySelector('[aria-label="Paused mid-rebasing"]');
    expect(marker).not.toBeNull();
    expect(c.querySelector('[aria-label="Has conflicts"]')).toBeNull();
    expect(c.querySelector('[aria-label="Uncommitted changes"]')).toBeNull();
  });

  it("shows only the non-zero half of the divergence", () => {
    expect(show({ ahead: 3 }).textContent).toContain("3");
    cleanup();
    const behindOnly = show({ behind: 2 });
    expect(behindOnly.textContent).toContain("2");
    cleanup();
    const both = show({ ahead: 3, behind: 2 });
    expect(both.textContent).toContain("3");
    expect(both.textContent).toContain("2");
  });

  it("calls a detached HEAD detached, not a branch of that name", () => {
    // Reading a detached HEAD as a branch is how people lose commits.
    const c = show({ detached_head: true, current_branch: null });
    expect(c.textContent).toContain("detached");
  });

  it("honours showBranch", () => {
    const { container } = render(
      <RepoStatusBadges status={clean} showBranch={false} />
    );
    expect(container.textContent).toBe("");
  });

  it("puts the whole state in a tooltip", () => {
    const c = show({ working_tree_clean: false, ahead: 3, behind: 1 });
    const titles = [...c.querySelectorAll("[title]")].map((e) =>
      e.getAttribute("title")
    );
    const full = titles.find((t) => t?.includes("to push"));
    expect(full).toContain("uncommitted changes");
    expect(full).toContain("3 to push");
    expect(full).toContain("1 to pull");
    expect(full).toContain("on main");
  });
});
