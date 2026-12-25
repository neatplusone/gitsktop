import { describe, expect, it } from "vitest";
import { githubAppAccessUrl, oauthAppLabel, repoWebUrl } from "./oauthApp";

describe("oauthAppLabel", () => {
  it("names the fallback app", () => {
    expect(oauthAppLabel("b895675a4e2cf54d5c6c")).toBe("git-credential-oauth");
  });
  it("names baked-in and custom apps", () => {
    expect(oauthAppLabel("Ov23liExample")).toBe("Gitsktop's app");
    expect(oauthAppLabel("Ov23liExample", true)).toBe("your custom app");
  });
});

describe("githubAppAccessUrl", () => {
  it("links to the app when known", () => {
    expect(githubAppAccessUrl("github.com", "abc")).toBe(
      "https://github.com/settings/connections/applications/abc"
    );
  });
  it("falls back to the list", () => {
    expect(githubAppAccessUrl("github.com", null)).toBe(
      "https://github.com/settings/applications"
    );
  });
});

describe("repoWebUrl", () => {
  it("strips .git and credentials", () => {
    expect(repoWebUrl("https://oauth2:secret@github.com/a/b.git")).toBe(
      "https://github.com/a/b"
    );
  });
  it("declines non-http remotes", () => {
    expect(repoWebUrl("git@github.com:a/b.git")).toBeNull();
    expect(repoWebUrl(null)).toBeNull();
  });
});
