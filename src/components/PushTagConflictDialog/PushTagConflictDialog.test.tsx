// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TagExistsOnRemoteFailure } from "../../types";

const h = vi.hoisted(() => ({ pushTag: vi.fn() }));

vi.mock("../../api", async (orig) => ({
  ...(await orig<typeof import("../../api")>()),
  api: { pushTag: h.pushTag },
}));

import { forcePushTagCommand, PushTagConflictDialog } from "./PushTagConflictDialog";
import { parseAppError } from "../../api";

const REMOTE_SHA = "b".repeat(40);
const conflict: TagExistsOnRemoteFailure = {
  kind: "tag_exists_on_remote",
  raw: "! [rejected] v0.2.0 -> v0.2.0 (already exists)",
  name: "v0.2.0",
  remote: "origin",
  local_commit: "a".repeat(40),
  remote_sha: REMOTE_SHA,
  remote_commit: "c".repeat(40),
};

afterEach(() => {
  cleanup();
  h.pushTag.mockReset();
});

const renderDialog = (hintMode = false) => {
  const onClose = vi.fn();
  const onDone = vi.fn();
  const r = render(
    <PushTagConflictDialog
      repoPath="/r"
      conflict={conflict}
      hintMode={hintMode}
      onClose={onClose}
      onDone={onDone}
    />
  );
  const force = () =>
    [...r.container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Force push tag")
    )!;
  return { ...r, onClose, onDone, force };
};

describe("PushTagConflictDialog", () => {
  it("is closed without a conflict", () => {
    const r = render(
      <PushTagConflictDialog
        repoPath="/r"
        conflict={null}
        hintMode
        onClose={() => {}}
        onDone={() => {}}
      />
    );
    expect(r.container.innerHTML).toBe("");
  });

  it("shows both short shas, and the command only in hint mode", () => {
    const plain = renderDialog();
    expect(plain.container.innerHTML).toContain("aaaaaaa");
    expect(plain.container.innerHTML).toContain("ccccccc");
    expect(plain.container.innerHTML).not.toContain("--force-with-lease");
    cleanup();
    const hinted = renderDialog(true);
    expect(hinted.container.innerHTML).toContain(forcePushTagCommand(conflict));
  });

  it("force pushes with the remote sha it showed as the lease", async () => {
    h.pushTag.mockResolvedValue("");
    const r = renderDialog();
    await act(async () => {
      fireEvent.click(r.force());
    });
    expect(h.pushTag).toHaveBeenCalledWith("/r", "origin", "v0.2.0", true, REMOTE_SHA);
    expect(r.onDone).toHaveBeenCalledWith("origin", "v0.2.0");
    expect(r.onClose).toHaveBeenCalled();
  });

  it("says nothing was overwritten when the lease is stale", async () => {
    h.pushTag.mockRejectedValue(
      "git push failed: ! [rejected]        v0.2.0 -> v0.2.0 (stale info)"
    );
    const r = renderDialog();
    await act(async () => {
      fireEvent.click(r.force());
    });
    expect(r.container.innerHTML).toContain("nothing was overwritten");
    expect(r.onClose).not.toHaveBeenCalled();
  });
});

describe("forcePushTagCommand", () => {
  it("names the lease and the full refspec", () => {
    expect(forcePushTagCommand(conflict)).toBe(
      `git push --force-with-lease=refs/tags/v0.2.0:${REMOTE_SHA} origin refs/tags/v0.2.0:refs/tags/v0.2.0`
    );
  });
});

describe("parseAppError", () => {
  it("routes the backend's tag refusal as its own kind", () => {
    expect(parseAppError(conflict).kind).toBe("tag_exists_on_remote");
    expect(parseAppError(JSON.stringify(conflict)).kind).toBe("tag_exists_on_remote");
  });
});
