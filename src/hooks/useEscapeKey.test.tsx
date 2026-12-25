// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useEscapeKey } from "./useEscapeKey";

afterEach(cleanup);

function Listener({
  enabled = true,
  onEscape,
  claim,
}: {
  enabled?: boolean;
  onEscape: () => void;
  claim?: boolean;
}) {
  useEscapeKey(enabled, onEscape, { claim });
  return null;
}

/** Escape as it arrives while an IME candidate popup is open. jsdom does not
 *  model composition, so the flag is set explicitly — which is the point:
 *  this is a case no amount of clicking reproduces without an IME. */
function dispatchEscape(composing = false) {
  const e = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  });
  if (composing) Object.defineProperty(e, "isComposing", { value: true });
  document.dispatchEvent(e);
  return e;
}

describe("useEscapeKey", () => {
  it("fires on Escape", () => {
    const onEscape = vi.fn();
    render(<Listener onEscape={onEscape} />);
    dispatchEscape();
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it("ignores other keys", () => {
    const onEscape = vi.fn();
    render(<Listener onEscape={onEscape} />);
    fireEvent.keyDown(document, { key: "Enter" });
    fireEvent.keyDown(document, { key: "a" });
    expect(onEscape).not.toHaveBeenCalled();
  });

  it("ignores the Escape that dismisses an IME candidate popup", () => {
    // Without this, a dialog with a text field cannot be typed into with a
    // Japanese, Chinese or Korean input method: backing out of a conversion
    // throws away the dialog and everything entered in it.
    const onEscape = vi.fn();
    render(<Listener onEscape={onEscape} />);
    dispatchEscape(true);
    expect(onEscape).not.toHaveBeenCalled();
  });

  it("installs nothing when disabled", () => {
    const onEscape = vi.fn();
    render(<Listener enabled={false} onEscape={onEscape} />);
    dispatchEscape();
    expect(onEscape).not.toHaveBeenCalled();
  });

  it("removes its listener on unmount", () => {
    const onEscape = vi.fn();
    const { unmount } = render(<Listener onEscape={onEscape} />);
    unmount();
    dispatchEscape();
    expect(onEscape).not.toHaveBeenCalled();
  });

  it("without claim, a host and a nested surface both fire — the bug", () => {
    // Two document-level listeners, one keypress. Bubble order does not
    // separate them because they are on the same node. This is what closed
    // the workspace picker AND the Clone dialog behind it.
    const host = vi.fn();
    const nested = vi.fn();
    render(
      <>
        <Listener onEscape={host} />
        <Listener onEscape={nested} />
      </>
    );
    dispatchEscape();
    expect(host).toHaveBeenCalledTimes(1);
    expect(nested).toHaveBeenCalledTimes(1);
  });

  it("with claim, the nested surface takes the key and the host never sees it", () => {
    const host = vi.fn();
    const nested = vi.fn();
    render(
      <>
        <Listener onEscape={host} />
        <Listener onEscape={nested} claim />
      </>
    );
    dispatchEscape();
    expect(nested).toHaveBeenCalledTimes(1);
    expect(host).not.toHaveBeenCalled();
  });

  it("claims regardless of which mounted first", () => {
    // Capture beats bubble no matter the registration order, which is what
    // makes this safe to use without thinking about render order.
    const host = vi.fn();
    const nested = vi.fn();
    render(
      <>
        <Listener onEscape={nested} claim />
        <Listener onEscape={host} />
      </>
    );
    dispatchEscape();
    expect(nested).toHaveBeenCalledTimes(1);
    expect(host).not.toHaveBeenCalled();
  });

  it("a disabled claimer does not block the host", () => {
    // The always-mounted case: WorkspacePicker renders whether or not its
    // list is open, so an unconditional claim would stop the host dialog
    // closing at all.
    const host = vi.fn();
    const nested = vi.fn();
    render(
      <>
        <Listener onEscape={host} />
        <Listener enabled={false} onEscape={nested} claim />
      </>
    );
    dispatchEscape();
    expect(host).toHaveBeenCalledTimes(1);
    expect(nested).not.toHaveBeenCalled();
  });

  it("a claimed Escape mid-composition reaches nobody and blocks nobody", () => {
    const host = vi.fn();
    const nested = vi.fn();
    render(
      <>
        <Listener onEscape={host} />
        <Listener onEscape={nested} claim />
      </>
    );
    dispatchEscape(true);
    expect(nested).not.toHaveBeenCalled();
    // The host must not fire either — it has the same guard — but the key
    // must not have been swallowed on the way, or the IME would lose it.
    expect(host).not.toHaveBeenCalled();
  });
});
