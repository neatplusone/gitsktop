import { describe, expect, it } from "vitest";
import type { Workspace } from "../types";
import { routeOpenIntent } from "./cliIntent";

function ws(id: string, ...paths: string[]): Workspace {
  return { id, repositories: paths.map((path) => ({ path })) } as unknown as Workspace;
}

describe("routeOpenIntent", () => {
  const all = [ws("one", "/a", "/shared"), ws("two", "/shared", "/b")];

  it("prefers the active workspace's membership", () => {
    expect(routeOpenIntent(all, "two", "/shared")).toEqual({ kind: "select", workspaceId: "two" });
    expect(routeOpenIntent(all, "one", "/shared")).toEqual({ kind: "select", workspaceId: "one" });
  });

  it("switches workspace when only another one has it", () => {
    expect(routeOpenIntent(all, "one", "/b")).toEqual({ kind: "select", workspaceId: "two" });
    expect(routeOpenIntent(all, null, "/a")).toEqual({ kind: "select", workspaceId: "one" });
  });

  it("offers to add a repository no workspace has", () => {
    expect(routeOpenIntent(all, "one", "/new")).toEqual({ kind: "add" });
    expect(routeOpenIntent([], null, "/new")).toEqual({ kind: "add" });
  });
});
