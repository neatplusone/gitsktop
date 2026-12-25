// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrCreateContext, PrEnvelope, PrList } from "../../types";
import { CreatePrDialog } from "./CreatePrDialog";
import { PrListDialog } from "./PrListDialog";

const { apiMock, ui, workspace, toast, openUrlMock } = vi.hoisted(() => ({
  apiMock: {
    listPrs: vi.fn(),
    checkoutPr: vi.fn(),
    prepareCreatePr: vi.fn(),
    createPr: vi.fn(),
    prCompareUrl: vi.fn(),
  },
  ui: {
    prListPath: null as string | null,
    createPrPath: null as string | null,
    closePrList: vi.fn(),
    closeCreatePr: vi.fn(),
  },
  workspace: { activeRepoPath: "/a" as string | null },
  toast: { showInfo: vi.fn(), showError: vi.fn(), showGitError: vi.fn() },
  openUrlMock: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: openUrlMock }));
vi.mock("../../api", () => ({
  api: apiMock,
  appErrorMessage: (e: unknown) => String(e),
  parseAppError: () => ({ kind: "other" }),
}));
vi.mock("../../contexts/UIContext", () => ({ useUI: () => ui }));
vi.mock("../../contexts/WorkspaceContext", () => ({
  useWorkspaces: () => workspace,
}));
vi.mock("../../contexts/ToastContext", () => ({ useToast: () => toast }));
vi.mock("../../contexts/PullRequestContext", () => ({
  usePullRequests: () => ({ refresh: vi.fn(async () => {}) }),
}));
vi.mock("../../contexts/RepoContext", () => ({
  useRepo: () => ({
    status: { working_tree_clean: true, current_branch: "main", ahead: 0 },
    refreshAll: vi.fn(async () => {}),
    doPush: vi.fn(),
    networkOp: null,
    commits: [{ message: "headline" }],
  }),
}));
vi.mock("../AuthRecoveryActions/AuthRecoveryActions", () => ({
  AuthRecoveryActions: () => null,
}));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const prList = (number: number, title: string): PrEnvelope<PrList> => ({
  status: "ok",
  retry_after_secs: null,
  message: null,
  data: {
    prs: [
      {
        number,
        title,
        head_ref: "h",
        base_ref: "b",
        is_fork: false,
        draft: false,
        url: null,
        author: null,
      },
    ] as unknown as PrList["prs"],
    maybe_more: false,
    host: "forge.example",
    repo_path: "o/r",
    provider_kind: "gitea",
  },
});

const createCtx = (host: string, repo: string): PrCreateContext => ({
  api: "ok",
  retry_after_secs: null,
  provider_kind: "gitea",
  host,
  repo_path: repo,
  local_branch: "feature",
  head: "feature",
  ahead: 0,
  behind: 0,
  default_base: `base-of-${repo}`,
  account_name: null,
  account_email: null,
  browser_available: true,
});

const button = (c: HTMLElement, label: string) => {
  const found = [...c.querySelectorAll("button")].filter(
    (b) => b.textContent === label
  );
  const last = found[found.length - 1];
  if (!last) throw new Error(`no button "${label}" in ${c.innerHTML}`);
  return last;
};

const flush = () => act(async () => {});

beforeEach(() => {
  vi.clearAllMocks();
  // clearAllMocks keeps implementations, and a test's must not reach the next.
  Object.values(apiMock).forEach((m) => m.mockReset());
  ui.prListPath = null;
  ui.createPrPath = null;
  workspace.activeRepoPath = "/a";
});
afterEach(cleanup);

describe("PrListDialog", () => {
  const show = (path: string | null) => {
    ui.prListPath = path;
    if (path) workspace.activeRepoPath = path;
  };

  it("drops a list that lands after another repository's dialog opened", async () => {
    const a = deferred<PrEnvelope<PrList>>();
    const b = deferred<PrEnvelope<PrList>>();
    apiMock.listPrs.mockImplementation((p: string) =>
      p === "/a" ? a.promise : b.promise
    );
    apiMock.checkoutPr.mockResolvedValue({
      branch: "pr/2",
      outcome: "switched",
      kept_stash: null,
      diverged: false,
      behind_pr: false,
    });
    show("/a");
    const { container, rerender } = render(<PrListDialog />);
    show(null);
    rerender(<PrListDialog />);
    show("/b");
    rerender(<PrListDialog />);

    await act(async () => b.resolve(prList(2, "from B")));
    await act(async () => a.resolve(prList(1, "from A")));
    expect(container.innerHTML).toContain("from B");
    expect(container.innerHTML).not.toContain("from A");

    // What gets confirmed and what gets fetched are the same repository's PR.
    fireEvent.click(button(container, "Check out"));
    fireEvent.click(button(container, "Check out"));
    await flush();
    expect(apiMock.checkoutPr).toHaveBeenCalledWith(
      "/b",
      { host: "forge.example", kind: "gitea", repo: "o/r" },
      2,
      "bring"
    );
  });

  // The backend compares this to a fresh read of origin, so it has to be the
  // origin the confirmed PR was listed from, not whichever list arrived last.
  it("checks out against the list the PR was confirmed from", async () => {
    const older = deferred<PrEnvelope<PrList>>();
    const newer = deferred<PrEnvelope<PrList>>();
    apiMock.listPrs
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    apiMock.checkoutPr.mockReturnValue(new Promise(() => {}));
    show("/a");
    const { container } = render(<PrListDialog />);
    await act(async () => older.resolve(prList(1, "first")));
    fireEvent.click(button(container, "Check out"));
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(button(container, "Refresh"));
    fireEvent.click(button(container, "Check out"));
    const moved = prList(1, "first");
    moved.data!.host = "other.example";
    moved.data!.repo_path = "x/y";
    await act(async () => newer.resolve(moved));
    fireEvent.click(button(container, "Check out"));
    await flush();
    expect(apiMock.checkoutPr).toHaveBeenCalledWith(
      "/a",
      { host: "forge.example", kind: "gitea", repo: "o/r" },
      1,
      "bring"
    );
  });

  // StrictMode runs the load effect twice, which is two requests from one opening
  // without needing Refresh, whose button is disabled during a load.
  it("drops the slower of two loads from one opening", async () => {
    const older = deferred<PrEnvelope<PrList>>();
    const newer = deferred<PrEnvelope<PrList>>();
    apiMock.listPrs
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    show("/a");
    const { container } = render(
      <StrictMode>
        <PrListDialog />
      </StrictMode>
    );
    await act(async () => newer.resolve(prList(2, "newer")));
    await act(async () => older.resolve(prList(1, "older")));
    expect(apiMock.listPrs).toHaveBeenCalledTimes(2);
    expect(container.innerHTML).toContain("newer");
    expect(container.innerHTML).not.toContain("older");
  });

  it("drops a late error too", async () => {
    const a = deferred<PrEnvelope<PrList>>();
    apiMock.listPrs.mockImplementation((p: string) =>
      p === "/a" ? a.promise : Promise.resolve(prList(2, "from B"))
    );
    show("/a");
    const { container, rerender } = render(<PrListDialog />);
    show("/b");
    rerender(<PrListDialog />);
    await flush();
    await act(async () => a.reject("A failed"));
    expect(container.innerHTML).toContain("from B");
    expect(container.innerHTML).not.toContain("A failed");
  });

  it("a finished checkout doesn't close a later opening, but still reports", async () => {
    const done = deferred<unknown>();
    apiMock.listPrs.mockImplementation(async (p: string) =>
      prList(p === "/a" ? 1 : 2, `list of ${p}`)
    );
    apiMock.checkoutPr.mockReturnValue(done.promise);
    show("/a");
    const { container, rerender } = render(<PrListDialog />);
    await flush();
    fireEvent.click(button(container, "Check out"));
    fireEvent.click(button(container, "Check out"));
    show("/b");
    rerender(<PrListDialog />);
    await flush();
    expect(container.innerHTML).toContain("list of /b");

    await act(async () =>
      done.resolve({
        branch: "pr/1",
        outcome: "switched",
        kept_stash: null,
        diverged: false,
        behind_pr: false,
      })
    );
    expect(ui.closePrList).not.toHaveBeenCalled();
    expect(toast.showInfo).toHaveBeenCalledWith("Switched to pr/1.");
    // The later opening isn't left disabled or showing the other repository.
    expect(button(container, "Close").disabled).toBe(false);
  });

  it("closes rather than describe a repository that's no longer active", async () => {
    apiMock.listPrs.mockResolvedValue(prList(1, "from A"));
    show("/a");
    const { container, rerender } = render(<PrListDialog />);
    await flush();
    workspace.activeRepoPath = "/other";
    rerender(<PrListDialog />);
    expect(container.innerHTML).toBe("");
    expect(ui.closePrList).toHaveBeenCalled();
  });
});

describe("CreatePrDialog", () => {
  const show = (path: string | null) => {
    ui.createPrPath = path;
    if (path) workspace.activeRepoPath = path;
  };

  it("drops a late context and sends the target the dialog shows", async () => {
    const a = deferred<PrCreateContext>();
    apiMock.prepareCreatePr.mockImplementation((p: string) =>
      p === "/a" ? a.promise : Promise.resolve(createCtx("forge-b.example", "b/r"))
    );
    apiMock.createPr.mockResolvedValue({ number: 9, url: null });
    show("/a");
    const { container, rerender } = render(<CreatePrDialog />);
    show(null);
    rerender(<CreatePrDialog />);
    show("/b");
    rerender(<CreatePrDialog />);
    await flush();
    await act(async () => a.resolve(createCtx("forge-a.example", "a/r")));

    expect(container.innerHTML).toContain("forge-b.example");
    expect(container.innerHTML).not.toContain("forge-a.example");
    const into = container.querySelector<HTMLInputElement>("#create-pr-base");
    expect(into?.value).toBe("base-of-b/r");

    fireEvent.click(button(container, "Create"));
    await flush();
    expect(apiMock.createPr).toHaveBeenCalledWith(
      "/b",
      { host: "forge-b.example", kind: "gitea", repo: "b/r" },
      "feature",
      "base-of-b/r",
      "headline",
      ""
    );
  });

  it("a failed create from an earlier opening is a toast, not this form's error", async () => {
    const done = deferred<unknown>();
    apiMock.prepareCreatePr.mockImplementation(async (p: string) =>
      createCtx("forge.example", p === "/a" ? "a/r" : "b/r")
    );
    apiMock.createPr.mockReturnValue(done.promise);
    show("/a");
    const { container, rerender } = render(<CreatePrDialog />);
    await flush();
    fireEvent.click(button(container, "Create"));
    show("/b");
    rerender(<CreatePrDialog />);
    await flush();

    await act(async () => done.reject("forge said no"));
    expect(container.innerHTML).not.toContain("forge said no");
    expect(toast.showError).toHaveBeenCalledWith(
      expect.stringContaining("forge said no")
    );
    expect(ui.closeCreatePr).not.toHaveBeenCalled();
    expect(button(container, "Create").disabled).toBe(false);
  });

  it("doesn't open a browser for a dialog that has gone", async () => {
    const url = deferred<string | null>();
    apiMock.prepareCreatePr.mockResolvedValue(createCtx("forge.example", "a/r"));
    apiMock.prCompareUrl.mockReturnValue(url.promise);
    show("/a");
    const { container, rerender } = render(<CreatePrDialog />);
    await flush();
    fireEvent.click(button(container, "Open in browser"));
    show(null);
    rerender(<CreatePrDialog />);
    await act(async () => url.resolve("https://forge.example/compare"));
    expect(openUrlMock).not.toHaveBeenCalled();
  });

  it("closes rather than offer another repository's push", async () => {
    apiMock.prepareCreatePr.mockResolvedValue(createCtx("forge.example", "a/r"));
    show("/a");
    const { container, rerender } = render(<CreatePrDialog />);
    await flush();
    workspace.activeRepoPath = "/other";
    rerender(<CreatePrDialog />);
    expect(container.innerHTML).toBe("");
    expect(ui.closeCreatePr).toHaveBeenCalled();
  });
});
