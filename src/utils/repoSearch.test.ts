import { describe, expect, it } from "vitest";
import type { Workspace, WorkspaceRepo } from "../types";
import { buildRepoEntries, searchRepos } from "./repoSearch";

function repo(path: string, extra: Partial<WorkspaceRepo> = {}): WorkspaceRepo {
  return {
    path,
    identity_override_id: null,
    remote_identity_overrides: {},
    settings: {} as WorkspaceRepo["settings"],
    excluded_paths: [],
    display_alias: null,
    pinned: false,
    ...extra,
  };
}

function ws(id: string, name: string, repositories: WorkspaceRepo[]): Workspace {
  return { id, name, repositories } as Workspace;
}

const names = (hits: { ws: Workspace; name: string }[]) =>
  hits.map((h) => `${h.ws.name}:${h.name}`);

describe("buildRepoEntries", () => {
  it("gives one entry per workspace membership, not per path", () => {
    const shared = "/home/me/Git/gitsktop";
    const entries = buildRepoEntries([
      ws("a", "Day job", [repo(shared)]),
      ws("b", "Open source", [repo(shared)]),
    ]);
    expect(names(entries)).toEqual(["Day job:gitsktop", "Open source:gitsktop"]);
  });

  it("names a row by its alias when one is set, ignoring a blank one", () => {
    const entries = buildRepoEntries([
      ws("a", "W", [
        repo("/x/backend-api", { display_alias: "API" }),
        repo("/x/web", { display_alias: "  " }),
      ]),
    ]);
    expect(entries.map((e) => e.name)).toEqual(["API", "web"]);
  });
});

describe("searchRepos", () => {
  const workspaces = [
    ws("a", "Day job", [
      repo("/home/me/work/billing"),
      repo("/home/me/work/gitsktop-docs"),
    ]),
    ws("b", "Open source", [
      repo("/home/me/oss/gitsktop", { pinned: true }),
      repo("/home/me/oss/tools/scripts"),
    ]),
  ];
  const entries = buildRepoEntries(workspaces);

  it("keeps the familiar order for an empty query, active workspace first", () => {
    expect(names(searchRepos(entries, "  ", "b"))).toEqual([
      "Open source:gitsktop",
      "Open source:scripts",
      "Day job:billing",
      "Day job:gitsktop-docs",
    ]);
  });

  it("matches names fuzzily and highlights what matched", () => {
    const hits = searchRepos(entries, "gskt", null);
    expect(names(hits)).toEqual(["Open source:gitsktop", "Day job:gitsktop-docs"]);
    expect(hits[0].positions).toEqual([0, 3, 4, 5]);
  });

  it("finds a checkout by a parent folder, without highlighting the name", () => {
    const hits = searchRepos(entries, "tools", null);
    expect(names(hits)).toEqual(["Open source:scripts"]);
    expect(hits[0].positions).toEqual([]);
  });

  it("ranks any name match above a path-only match", () => {
    // The first repo only has "alpha" in its parent folder; the second is
    // named for it. Workspace order alone would put the first one on top.
    const local = buildRepoEntries([
      ws("a", "W", [repo("/src/alpha/beta"), repo("/src/other/alpha2")]),
    ]);
    expect(names(searchRepos(local, "alpha", null))).toEqual([
      "W:alpha2",
      "W:beta",
    ]);
  });

  it("falls back to the workspace name", () => {
    expect(names(searchRepos(entries, "day job", null))).toEqual([
      "Day job:billing",
      "Day job:gitsktop-docs",
    ]);
  });

  it("requires every word to match somewhere", () => {
    expect(names(searchRepos(entries, "gitsktop day", null))).toEqual([
      "Day job:gitsktop-docs",
    ]);
    expect(searchRepos(entries, "gitsktop nothing", null)).toEqual([]);
  });

  it("is case-insensitive", () => {
    expect(names(searchRepos(entries, "BILLING", null))).toEqual(["Day job:billing"]);
  });
});
