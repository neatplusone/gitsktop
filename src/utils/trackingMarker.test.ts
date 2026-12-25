import { describe, expect, it } from "vitest";
import { trackingMarker } from "./trackingMarker";

describe("trackingMarker", () => {
  it("marks a branch with no upstream", () => {
    expect(trackingMarker({ upstream: null, upstream_gone: false })).toEqual({
      gone: false,
      title: "No upstream configured",
    });
  });

  it("marks a configured upstream that is gone", () => {
    expect(
      trackingMarker({ upstream: "origin/x", upstream_gone: true })
    ).toEqual({ gone: true, title: "Upstream tracking branch is missing" });
  });

  it("stays out of the way of a live upstream", () => {
    expect(
      trackingMarker({ upstream: "origin/x", upstream_gone: false })
    ).toBeNull();
  });
});
