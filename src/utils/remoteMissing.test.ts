import { describe, expect, it } from "vitest";
import { isRemoteRepoMissing } from "./remoteMissing";

describe("isRemoteRepoMissing", () => {
  it.each([
    [
      "GitHub over https",
      "git push -u --follow-tags origin main failed: remote: Repository not found.\nfatal: repository 'https://github.com/Euroton/openapi-spec.git/' not found",
    ],
    [
      "GitHub over ssh",
      "ERROR: Repository not found.\nfatal: Could not read from remote repository.",
    ],
    [
      "GitLab over ssh",
      "remote: The project you were looking for could not be found or you don't have permission to view it.\nfatal: Could not read from remote repository.",
    ],
    [
      "Forgejo",
      "remote: Repository does not exist or you do not have access\nfatal: Could not read from remote repository.",
    ],
    ["plain git over https", "fatal: repository 'https://example.org/a/b.git/' not found"],
  ])("matches %s", (_name, raw) => {
    expect(isRemoteRepoMissing(raw)).toBe(true);
  });

  it.each([
    ["missing refspec", "error: src refspec main does not match any"],
    ["missing branch", "fatal: remote branch feature not found in upstream origin"],
    ["no such remote", "fatal: 'origin' does not appear to be a git repository"],
    ["403", "fatal: unable to access 'https://x/a/b.git/': The requested URL returned error: 403 HTTP 403"],
    ["bad credentials", "remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/a/b.git/'"],
    ["ssh key", "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository."],
    ["rejected", "! [rejected] main -> main (fetch first)"],
    ["transport", "error: RPC failed; HTTP 504\nfatal: the remote end hung up unexpectedly"],
  ])("ignores %s", (_name, raw) => {
    expect(isRemoteRepoMissing(raw)).toBe(false);
  });
});
