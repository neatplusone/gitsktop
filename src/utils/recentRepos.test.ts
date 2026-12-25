import { describe, expect, it } from "vitest";
import type { Workspace } from "../types";
import { recentHits } from "./recentRepos";
import { buildRepoEntries } from "./repoSearch";

const ws = (id: string, paths: string[]) =>
  ({ id, name: id, color: "#000", repositories: paths.map((path) => ({ path })) }) as unknown as Workspace;

const workspaces = [ws("a", ["/1", "/2", "/3"]), ws("b", ["/1"])];
const entries = buildRepoEntries(workspaces);
const r = (workspace_id: string, path: string, t: number) => ({
  workspace_id,
  path,
  opened_at: new Date(t).toISOString(),
});
const none = { workspaceId: null, path: null };

describe("recentHits", () => {
  it("orders by time, newest first", () => {
    const hits = recentHits(entries, [r("a", "/1", 1), r("a", "/2", 3), r("a", "/3", 2)], none);
    expect(hits.map((h) => h.repo.path)).toEqual(["/2", "/3", "/1"]);
  });

  it("drops a membership that no longer exists", () => {
    expect(recentHits(entries, [r("a", "/gone", 1), r("zz", "/1", 2)], none)).toEqual([]);
  });

  it("keeps the same path under each workspace separately", () => {
    const hits = recentHits(entries, [r("a", "/1", 1), r("b", "/1", 2)], none);
    expect(hits.map((h) => h.ws.id)).toEqual(["b", "a"]);
  });

  it("leaves out the current repository only under its own workspace", () => {
    const hits = recentHits(entries, [r("a", "/1", 1), r("b", "/1", 2)], {
      workspaceId: "a",
      path: "/1",
    });
    expect(hits.map((h) => h.ws.id)).toEqual(["b"]);
  });

  it("caps, and never reorders the workspace's own list", () => {
    const before = workspaces[0].repositories.map((x) => x.path);
    const hits = recentHits(entries, [r("a", "/3", 3), r("a", "/2", 2), r("a", "/1", 1)], none, 2);
    expect(hits).toHaveLength(2);
    expect(workspaces[0].repositories.map((x) => x.path)).toEqual(before);
  });
});
