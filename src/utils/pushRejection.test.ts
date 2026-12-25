import { describe, expect, it } from "vitest";
import {
  classifyPushRejection,
  isDivergedPullError,
  parseDeniedAccount,
  parseSamlInfo,
  parseWorkflowPath,
} from "./pushRejection";

describe("classifyPushRejection", () => {
  it("recognises a non-fast-forward", () => {
    for (const reason of ["fetch first", "non-fast-forward"]) {
      expect(
        classifyPushRejection(
          ` ! [rejected]        main -> main (${reason})\nerror: failed to push some refs to 'https://x/a/b.git'`
        )?.kind
      ).toBe("non_fast_forward");
    }
  });

  it("recognises GitHub's protected branch refusal", () => {
    expect(
      classifyPushRejection(
        "remote: error: GH006: Protected branch update failed for refs/heads/main.\n ! [remote rejected] main -> main (protected branch hook declined)"
      )?.kind
    ).toBe("protected_branch");
  });

  it("recognises a large file", () => {
    expect(
      classifyPushRejection(
        "remote: error: GH001: Large files detected.\nremote: error: File a.bin is 120 MB; this exceeds GitHub's file size limit of 100.00 MB"
      )?.kind
    ).toBe("large_file");
  });

  it("recognises secret scanning and keeps its link", () => {
    expect(
      classifyPushRejection(
        "remote: error: GH013: Repository rule violations found for refs/heads/main.\nremote: - GITHUB PUSH PROTECTION\nremote:   https://github.com/o/r/security/secret-scanning/unblock-secret/abc\n ! [remote rejected] main -> main (push declined due to repository rule violations)"
      )
    ).toEqual({
      kind: "secret_scanning",
      url: "https://github.com/o/r/security/secret-scanning/unblock-secret/abc",
    });
  });

  it("doesn't call every GH013 a secret", () => {
    const r = classifyPushRejection(
      "remote: error: GH013: Repository rule violations found for refs/heads/main.\nremote: - Commits must have verified signatures.\n ! [remote rejected] main -> main (push declined due to repository rule violations)"
    );
    expect(r).toEqual({
      kind: "remote_rejected",
      reason: "- Commits must have verified signatures.",
    });
  });

  it("carries a hook's reason", () => {
    expect(
      classifyPushRejection(
        " ! [remote rejected] main -> main (pre-receive hook declined)\nerror: failed to push some refs"
      )
    ).toEqual({ kind: "remote_rejected", reason: "pre-receive hook declined" });
  });

  it("reads a refused lease as stale, which a recreated repository also produces", () => {
    expect(
      classifyPushRejection(
        "To https://x/a/b.git\n ! [rejected]        main -> main (stale info)\nerror: failed to push some refs"
      )
    ).toEqual({ kind: "stale_lease" });
  });

  it.each([
    ["504", "error: RPC failed; HTTP 504 curl 22 The requested URL returned error: 504"],
    ["RPC", "error: RPC failed; curl 92 HTTP/2 stream 7 was not closed cleanly"],
    ["missing", "remote: Repository not found.\nfatal: repository 'https://x/a/b.git/' not found"],
    ["403", "remote: Permission to a/b.git denied to c.\nfatal: unable to access 'https://x/a/b.git/': The requested URL returned error: 403"],
    [
      "workflow",
      " ! [remote rejected] main -> main (refusing to allow an OAuth App to create or update workflow `.github/workflows/a.yml` without `workflow` scope)",
    ],
  ])("ignores %s", (_name, raw) => {
    expect(classifyPushRejection(raw)).toBeNull();
  });
});

describe("isDivergedPullError", () => {
  it("matches git's advice", () => {
    expect(
      isDivergedPullError(
        "hint: You have divergent branches and need to specify how to reconcile them."
      )
    ).toBe(true);
    expect(isDivergedPullError("fatal: Not possible to fast-forward, aborting.")).toBe(true);
    expect(isDivergedPullError("fatal: unable to access")).toBe(false);
  });
});

describe("parseDeniedAccount", () => {
  it("reads repo and account", () => {
    expect(
      parseDeniedAccount(
        "remote: Permission to acme/widgets.git denied to alice.\nfatal: x"
      )
    ).toEqual({ repo: "acme/widgets", account: "alice" });
  });
  it("returns null without the sentence", () => {
    expect(parseDeniedAccount("fatal: returned error: 403")).toBeNull();
  });
});

describe("parseSamlInfo", () => {
  it("reads org and authorization link, not the repo URL", () => {
    expect(
      parseSamlInfo(
        "remote: The `acme' organization has enabled or enforced SAML SSO.\nremote: https://github.com/orgs/acme/sso?authorization_request=abc\nfatal: unable to access 'https://github.com/acme/r.git/': The requested URL returned error: 403"
      )
    ).toEqual({
      org: "acme",
      authorizeUrl: "https://github.com/orgs/acme/sso?authorization_request=abc",
    });
  });
  it("offers no link when only the repo URL appears", () => {
    expect(
      parseSamlInfo(
        "remote: The 'acme' organization has enforced SAML SSO.\nfatal: unable to access 'https://github.com/acme/r.git/': returned error: 403"
      ).authorizeUrl
    ).toBeNull();
  });
});

describe("parseWorkflowPath", () => {
  it("reads the file", () => {
    expect(
      parseWorkflowPath(
        "refusing to allow an OAuth App to create or update workflow `.github/workflows/a.yml` without `workflow` scope"
      )
    ).toBe(".github/workflows/a.yml");
  });
});
