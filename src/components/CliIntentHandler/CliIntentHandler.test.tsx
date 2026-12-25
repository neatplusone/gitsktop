// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { CliIntentHandler } from "./CliIntentHandler";

const calls: string[] = [];
const take = vi.fn();
const toplevel = vi.fn();
const addRepo = vi.fn();
const clone = vi.fn();
const openRepo = vi.fn();
const openCloneWithUrl = vi.fn();
const openAddLocalWithPath = vi.fn();
let fire: (() => void) | null = null;

vi.mock("@tauri-apps/api/event", () => ({
  listen: (_name: string, cb: () => void) => {
    calls.push("listen");
    fire = cb;
    return Promise.resolve(() => {});
  },
}));
vi.mock("../../api", () => ({
  api: {
    takePendingCliIntents: () => {
      calls.push("take");
      return take();
    },
    resolveRepoToplevel: (p: string) => toplevel(p),
    addRepoToWorkspace: (...a: unknown[]) => addRepo(...a),
    cloneRepo: (...a: unknown[]) => clone(...a),
  },
  appErrorMessage: String,
}));
vi.mock("../../contexts/WorkspaceContext", () => ({
  useWorkspaces: () => ({
    workspaces: [{ id: "w1", repositories: [{ path: "/known" }] }],
    activeWorkspaceId: "w1",
    openRepo,
  }),
}));
vi.mock("../../contexts/UIContext", () => ({
  useUI: () => ({ openCloneWithUrl, openAddLocalWithPath }),
}));
vi.mock("../../contexts/ToastContext", () => ({
  useToast: () => ({ showError: vi.fn() }),
}));

describe("CliIntentHandler", () => {
  beforeEach(() => {
    calls.length = 0;
    fire = null;
    vi.clearAllMocks();
    take.mockResolvedValue([]);
  });
  afterEach(cleanup);

  it("attaches the listener before the first drain", async () => {
    render(<CliIntentHandler />);
    await waitFor(() => expect(calls).toEqual(["listen", "take"]));
  });

  it("prefills Clone and never clones", async () => {
    take.mockResolvedValue([{ kind: "clone", url: "https://h/o/r" }]);
    render(<CliIntentHandler />);
    await waitFor(() => expect(openCloneWithUrl).toHaveBeenCalledWith("https://h/o/r"));
    expect(clone).not.toHaveBeenCalled();
  });

  it("selects a known repository from a subdirectory", async () => {
    toplevel.mockResolvedValue("/known");
    take.mockResolvedValue([{ kind: "open", path: "/known/src" }]);
    render(<CliIntentHandler />);
    await waitFor(() => expect(openRepo).toHaveBeenCalledWith("w1", "/known"));
    expect(openAddLocalWithPath).not.toHaveBeenCalled();
  });

  it("prefills Add Local for an unknown repository without adding it", async () => {
    toplevel.mockResolvedValue("/new");
    take.mockResolvedValue([{ kind: "open", path: "/new" }]);
    render(<CliIntentHandler />);
    await waitFor(() => expect(openAddLocalWithPath).toHaveBeenCalledWith("/new"));
    expect(addRepo).not.toHaveBeenCalled();
    expect(openRepo).not.toHaveBeenCalled();
  });

  it("falls back to the given path when git can't resolve it", async () => {
    toplevel.mockRejectedValue(new Error("not a git repository"));
    take.mockResolvedValue([{ kind: "open", path: "/plain" }]);
    render(<CliIntentHandler />);
    await waitFor(() => expect(openAddLocalWithPath).toHaveBeenCalledWith("/plain"));
  });

  it("drains again when a running instance gets an intent", async () => {
    render(<CliIntentHandler />);
    await waitFor(() => expect(take).toHaveBeenCalledTimes(1));
    take.mockResolvedValue([{ kind: "clone", url: "git@h:o/r" }]);
    fire?.();
    await waitFor(() => expect(openCloneWithUrl).toHaveBeenCalledWith("git@h:o/r"));
  });
});
