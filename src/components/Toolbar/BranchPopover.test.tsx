// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BranchPopover } from "./BranchPopover";

const branch = (name: string, is_remote = false, is_current = false) => ({
  name,
  is_remote,
  is_current,
  upstream: null,
  sha: "0".repeat(40),
  subject: "",
  committed_at: "2026-01-01T00:00:00Z",
});
const h = vi.hoisted(() => ({ branches: [] as unknown[] }));

vi.mock("../../api", () => ({
  api: new Proxy({}, { get: () => async () => [] }),
}));
vi.mock("../../contexts/WorkspaceContext", () => ({
  useWorkspaces: () => ({ activeRepoPath: "/r" }),
}));
vi.mock("../../contexts/RepoContext", () => {
  const repo = {
    status: { current_branch: "main" },
    loadingBranches: false,
    refreshAll: async () => {},
    refreshBranches: async () => {},
    changes: [],
    openCompare: () => {},
  };
  return { useRepo: () => ({ ...repo, branches: h.branches }) };
});
vi.mock("../../contexts/PreferencesContext", () => ({
  usePreferences: () => ({ prefs: {} }),
}));

/** What a mouse does: the popover's outside-click listener sees the mousedown
 *  first, and a target it unmounts never gets the click. */
function mouseClick(el: Element) {
  fireEvent.mouseDown(el);
  if (el.isConnected) fireEvent.click(el);
}

async function openMenuOn(name: string) {
  const onRequestMerge = vi.fn();
  const closed = vi.fn();
  const noop = () => {};
  const props = {
    anchor: new DOMRect(),
    onCreateNew: noop,
    onRequestRename: noop,
    onRequestDelete: noop,
    onRequestDirtySwitch: noop,
    onRequestMerge,
    onRequestRebase: noop,
  };
  const view = render(
    <BranchPopover
      {...props}
      onClose={() => {
        closed();
        view.unmount();
      }}
    />
  );
  await act(async () => {});
  const row = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(name)
  )!;
  fireEvent.contextMenu(row);
  // ContextMenu attaches its own outside-click listener a tick later.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return { onRequestMerge, closed };
}

describe("BranchPopover right-click menu", () => {
  beforeEach(() => {
    h.branches = [
      branch("main", false, true),
      branch("topic"),
      branch("origin/server-only", true),
    ];
  });
  afterEach(cleanup);

  it.each([
    ["topic", "topic"],
    ["server-only", "origin/server-only"],
  ])("runs the item clicked with the mouse on %s", async (row, merged) => {
    const { onRequestMerge } = await openMenuOn(row);
    mouseClick(document.querySelector('[role="menu"] button')!);
    expect(onRequestMerge).toHaveBeenCalledWith(merged);
  });

  it("still closes on a click outside both", async () => {
    const { closed } = await openMenuOn("topic");
    fireEvent.mouseDown(document.body);
    expect(closed).toHaveBeenCalled();
  });
});
