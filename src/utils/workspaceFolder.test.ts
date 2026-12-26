import { describe, expect, it } from "vitest";
import type { Workspace } from "../types";
import {
  findLooseRepos,
  folderFromWorkspaceName,
  isInWorkspaceFolder,
  validateWorkspaceFolder,
  workspaceDirOnDisk,
} from "./workspaceFolder";

function ws(id: string, paths: string[], folder: string | null = null): Workspace {
  return {
    id,
    name: id,
    color: "#000",
    logo: null,
    default_identity_id: null,
    settings: {
      confirm_force_push: true,
      confirm_history_rewrite: true,
      default_commit_template: null,
      branch_name_template: null,
      sign_off: false,
    },
    created_at: "2026-01-01T00:00:00Z",
    folder,
    repositories: paths.map((path) => ({
      path,
      identity_override_id: null,
      remote_identity_overrides: {},
      settings: {
        autostash_on_pull: false,
        prune_on_fetch: false,
        fetch_tags: true,
        default_upstream_branch: null,
        default_branch: null,
      },
      excluded_paths: [],
      display_alias: null,
      pinned: false,
    })),
  };
}

const BASE = "/home/u/Documents/Gitsktop";

describe("validateWorkspaceFolder", () => {
  it("accepts names people actually use, nested or not", () => {
    for (const ok of ["Day job", "Clients/Acme", "neat+one", "", "  "]) {
      expect(validateWorkspaceFolder(ok)).toBeNull();
    }
  });

  it("refuses anything that escapes the base or will not exist on Windows", () => {
    for (const bad of ["../x", "/abs", "a/../b", "C:/x", "what?", "con", "trailing.", "a\\b"]) {
      expect(validateWorkspaceFolder(bad)).not.toBeNull();
    }
  });
});

describe("folderFromWorkspaceName", () => {
  it("keeps spaces and drops what a folder cannot hold", () => {
    expect(folderFromWorkspaceName("Day job")).toBe("Day job");
    expect(folderFromWorkspaceName("Q3: launch?")).toBe("Q3 launch");
    expect(folderFromWorkspaceName("a/b")).toBe("a b");
    expect(folderFromWorkspaceName("???")).toBe("");
  });
});

describe("findLooseRepos", () => {
  it("flags the mixed flat folder — two workspaces' repos side by side", () => {
    const loose = findLooseRepos(
      [ws("work", [`${BASE}/api`, `${BASE}/web`]), ws("hobby", [`${BASE}/game`])],
      BASE
    );
    expect(loose.get("work")).toEqual([`${BASE}/api`, `${BASE}/web`]);
    expect(loose.get("hobby")).toEqual([`${BASE}/game`]);
  });

  it("leaves a flat folder alone when it belongs to one workspace", () => {
    expect(findLooseRepos([ws("only", [`${BASE}/a`, `${BASE}/b`])], BASE).size).toBe(0);
  });

  it("does not call one shared checkout a mix", () => {
    const shared = `${BASE}/lib`;
    expect(findLooseRepos([ws("a", [shared]), ws("b", [shared])], BASE).size).toBe(0);
  });

  it("flags a workspace's loose repos once it has a folder, mix or not", () => {
    const loose = findLooseRepos(
      [ws("work", [`${BASE}/api`, `${BASE}/Work/web`], "Work")],
      BASE
    );
    expect(loose.get("work")).toEqual([`${BASE}/api`]);
  });

  it("never flags checkouts kept elsewhere, or anything without a base", () => {
    const w = [ws("a", ["/srv/x"]), ws("b", ["/opt/y"])];
    expect(findLooseRepos(w, BASE).size).toBe(0);
    expect(findLooseRepos([ws("a", [`${BASE}/x`], "A")], null).size).toBe(0);
  });

  it("compares Windows paths by separator and case", () => {
    const loose = findLooseRepos(
      [ws("a", ["C:\\Users\\u\\Gitsktop\\api"]), ws("b", ["c:/users/u/gitsktop/web"])],
      "C:\\Users\\u\\Gitsktop\\"
    );
    expect(loose.size).toBe(2);
  });
});

describe("isInWorkspaceFolder", () => {
  it("is true only directly inside the workspace folder", () => {
    expect(isInWorkspaceFolder(`${BASE}/Work/api`, BASE, "Work")).toBe(true);
    expect(isInWorkspaceFolder(`${BASE}/api`, BASE, "Work")).toBe(false);
    expect(isInWorkspaceFolder(`${BASE}/Work/api`, BASE, null)).toBe(false);
  });
});

describe("workspaceDirOnDisk", () => {
  it("is the workspace's own folder once a checkout is in it, nested or not", () => {
    expect(workspaceDirOnDisk(ws("w", [`${BASE}/Work/app/api`, "/srv/x"], "Work"), BASE)).toBe(
      `${BASE}/Work`
    );
  });

  it("is where the checkouts are when the folder is only a setting so far", () => {
    expect(workspaceDirOnDisk(ws("w", ["/srv/a", "/srv/b"], "Work"), BASE)).toBe("/srv");
  });

  it("is the folder holding most checkouts, the first on a tie", () => {
    expect(workspaceDirOnDisk(ws("w", ["/x/a", "/srv/a", "/srv/b"]), null)).toBe("/srv");
    expect(workspaceDirOnDisk(ws("w", ["/x/a", "/srv/a"]), null)).toBe("/x");
  });

  it("is nothing for an empty workspace", () => {
    expect(workspaceDirOnDisk(ws("w", [], "Work"), BASE)).toBeNull();
  });
});
