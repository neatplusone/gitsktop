// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BulkAddRowInput } from "../../hooks/useBulkAddOrchestrator";
import { BulkAddDialog } from "./BulkAddDialog";

const LIMIT = 30;
const seenRows: BulkAddRowInput[][] = [];
let finished = false;

vi.mock("@tauri-apps/api/event", () => ({ listen: () => Promise.resolve(() => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../../api", () => ({
  api: {
    listIdentities: () => Promise.resolve([]),
    resolveReposBaseDir: () => Promise.resolve("/base"),
  },
  parseAppError: (e: unknown) => ({ kind: "generic", message: String(e) }),
}));
const prefs = { repos_base_dir: null };
vi.mock("../../contexts/PreferencesContext", () => ({ usePreferences: () => ({ prefs }) }));
const workspaces: never[] = [];
vi.mock("../../contexts/WorkspaceContext", () => ({
  useWorkspaces: () => ({ workspaces, activeWorkspaceId: null }),
}));
// The real hook, except that a test can say the batch is over.
vi.mock("../../hooks/useBulkAddOrchestrator", async (original) => {
  const real = await original<typeof import("../../hooks/useBulkAddOrchestrator")>();
  return {
    ...real,
    useBulkAddOrchestrator: (args: Parameters<typeof real.useBulkAddOrchestrator>[0]) => {
      // Thrown in render, so a regression fails instead of hanging the run.
      if (seenRows.push(args.rows) > LIMIT) throw new Error("render loop");
      const state = real.useBulkAddOrchestrator(args);
      return finished ? { ...state, batchStatus: "done", doneCount: 1 } : state;
    },
  };
});

const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 100)));

describe("BulkAddDialog", () => {
  beforeEach(() => {
    seenRows.length = 0;
    finished = false;
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  // It is mounted for the life of the app. A new empty `rows` per render made the
  // hook's reset effect re-render it forever, which held a CPU core from launch.
  it("goes quiet while closed", async () => {
    render(<BulkAddDialog open={false} onClose={() => {}} onCompleted={() => {}} />);
    await settle();
    expect(seenRows.length).toBeLessThan(10);
    expect(new Set(seenRows).size).toBe(1);
  });

  // App passes an inline callback that refreshes the workspaces, which re-renders App.
  it("reports a finished batch once, whatever the callback's identity does", async () => {
    finished = true;
    let calls = 0;
    function Host() {
      const [, refresh] = useState(0);
      return (
        <BulkAddDialog
          open={false}
          onClose={() => {}}
          onCompleted={() => {
            refresh(++calls);
          }}
        />
      );
    }
    render(<Host />);
    await settle();
    expect(calls).toBe(1);
  });
});
