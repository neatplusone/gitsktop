// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider, useToast } from "./ToastContext";
import { ErrorToastHost } from "../components/ErrorToast/ErrorToast";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

let toast: ReturnType<typeof useToast>;
function Probe() {
  toast = useToast();
  return null;
}
const mount = () =>
  render(
    <ToastProvider>
      <Probe />
      <ErrorToastHost />
    </ToastProvider>
  );

const LOCK = "git add failed: fatal: Unable to create '/r/.git/index.lock': File exists.";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("showGitError", () => {
  it("says a known failure plainly, with git's text one click away", () => {
    const view = mount();
    act(() => toast.showGitError(LOCK));
    expect(view.queryByText(/Another git process/)).not.toBeNull();
    expect(view.queryByText(LOCK)).toBeNull();
    fireEvent.click(view.getByText("Details"));
    expect(view.queryByText(LOCK)).not.toBeNull();
  });

  it("shows an unknown failure as it came, with no empty disclosure", () => {
    const view = mount();
    act(() => toast.showGitError("git x failed: fatal: odd"));
    expect(view.queryByText("git x failed: fatal: odd")).not.toBeNull();
    expect(view.queryByText("Details")).toBeNull();
  });

  it("reads a typed error's message rather than [object Object]", () => {
    const view = mount();
    act(() => toast.showGitError({ kind: "repo_path_missing", path: "/r" }));
    expect(view.queryByText("repo path missing: /r")).not.toBeNull();
  });

  it("puts what was being attempted first", () => {
    const view = mount();
    act(() => toast.showGitError("boom", { prefix: "Couldn't rebase" }));
    expect(view.queryByText("Couldn't rebase: boom")).not.toBeNull();
  });
});

describe("toast lifetime", () => {
  it("times out", () => {
    const view = mount();
    act(() => toast.showGitError(LOCK));
    act(() => {
      vi.advanceTimersByTime(8000);
    });
    expect(view.queryByText(/Another git process/)).toBeNull();
  });

  it("stops timing out once its details are opened, and stays until dismissed", () => {
    const view = mount();
    act(() => toast.showGitError(LOCK));
    fireEvent.click(view.getByText("Details"));
    act(() => {
      vi.advanceTimersByTime(60000);
    });
    expect(view.queryByText(/Another git process/)).not.toBeNull();
    fireEvent.click(view.getByLabelText("Dismiss"));
    expect(view.queryByText(/Another git process/)).toBeNull();
  });

  it("leaves other toasts' timers running when one is held", () => {
    const view = mount();
    act(() => {
      toast.showGitError(LOCK);
      toast.showError("other");
    });
    fireEvent.click(view.getByText("Details"));
    act(() => {
      vi.advanceTimersByTime(8000);
    });
    expect(view.queryByText("other")).toBeNull();
    expect(view.queryByText(/Another git process/)).not.toBeNull();
  });
});
