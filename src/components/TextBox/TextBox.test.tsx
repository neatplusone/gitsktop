// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { TextBox } from "./TextBox";

afterEach(cleanup);

/** A keydown as an IME sends it while a candidate window is open. jsdom does
 *  not model composition, so `isComposing` is set explicitly — which is the
 *  whole point: this is the event shape the guard exists for, and no amount
 *  of manual clicking in a browser reproduces it without an IME installed. */
function composingKey(el: Element, key: string) {
  const e = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(e, "isComposing", { value: true });
  el.dispatchEvent(e);
  return e;
}

describe("TextBox keyboard handling", () => {
  it("reports the value, not the event", () => {
    const onValueChange = vi.fn();
    render(<TextBox value="" onValueChange={onValueChange} />);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "hello" },
    });
    expect(onValueChange).toHaveBeenCalledWith("hello");
  });

  it("fires onEnter for a plain Enter", () => {
    const onEnter = vi.fn();
    render(<TextBox value="branch" onEnter={onEnter} />);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    expect(onEnter).toHaveBeenCalledWith("branch");
  });

  it("does not fire onEnter for the Enter that confirms an IME candidate", () => {
    const onEnter = vi.fn();
    render(<TextBox value="ろーま" onEnter={onEnter} />);
    composingKey(screen.getByRole("textbox"), "Enter");
    expect(onEnter).not.toHaveBeenCalled();
  });

  it("swallows a composing Enter even with no handler, so a form cannot submit", () => {
    // The variant that has nothing to guard it at the call site: inside a
    // <form>, the browser submits implicitly with no JavaScript involved.
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <TextBox value="ろーま" />
      </form>
    );
    const e = composingKey(screen.getByRole("textbox"), "Enter");
    expect(e.defaultPrevented).toBe(true);
  });

  it("leaves a modified Enter to whoever bound the shortcut", () => {
    // CommitArea's Ctrl+Enter lives on a wrapper above the field. Consuming
    // it here would break the commit shortcut.
    const onEnter = vi.fn();
    const onKeyDown = vi.fn();
    render(<TextBox value="x" onEnter={onEnter} onKeyDown={onKeyDown} />);
    fireEvent.keyDown(screen.getByRole("textbox"), {
      key: "Enter",
      ctrlKey: true,
    });
    expect(onEnter).not.toHaveBeenCalled();
    expect(onKeyDown).toHaveBeenCalled();
  });

  it("fires onEscape for a plain Escape but not a composing one", () => {
    const onEscape = vi.fn();
    render(<TextBox value="x" onEscape={onEscape} />);
    const input = screen.getByRole("textbox");
    composingKey(input, "Escape");
    expect(onEscape).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it("passes unrelated keys through to onKeyDown", () => {
    const onKeyDown = vi.fn();
    render(<TextBox value="x" onKeyDown={onKeyDown} />);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "ArrowDown" });
    expect(onKeyDown).toHaveBeenCalled();
  });

  it("does not forward any key to onKeyDown mid-composition", () => {
    // While a candidate window is open, arrows move through candidates.
    const onKeyDown = vi.fn();
    render(<TextBox value="x" onKeyDown={onKeyDown} />);
    composingKey(screen.getByRole("textbox"), "ArrowDown");
    expect(onKeyDown).not.toHaveBeenCalled();
  });
});

describe('TextBox commitOn="blur"', () => {
  /** The diff-font field's shape: the parent normalizes and may decline. */
  function Clamped({ onCommit }: { onCommit: (v: string) => void }) {
    const [stored, setStored] = useState("12");
    return (
      <TextBox
        commitOn="blur"
        value={stored}
        onValueChange={(v) => {
          onCommit(v);
          const n = Number(v);
          if (Number.isFinite(n) && n >= 8 && n <= 32) setStored(String(n));
        }}
      />
    );
  }

  it("does not report while typing", () => {
    const onCommit = vi.fn();
    render(<Clamped onCommit={onCommit} />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "1" } });
    fireEvent.change(input, { target: { value: "14" } });
    // The bug this mode exists for: normalizing per keystroke round-tripped
    // "1" back as the clamped minimum and snapped the box, so every size
    // below 10 was untypable. Here the box still says what was typed.
    expect(onCommit).not.toHaveBeenCalled();
    expect(input.value).toBe("14");
  });

  it("reports on blur", () => {
    const onCommit = vi.fn();
    render(<Clamped onCommit={onCommit} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "14" } });
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith("14");
  });

  it("reports on Enter too", () => {
    const onCommit = vi.fn();
    render(<Clamped onCommit={onCommit} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "20" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCommit).toHaveBeenCalledExactlyOnceWith("20");
  });

  it("falls back to the stored value when the caller declines, with no reset call", () => {
    const onCommit = vi.fn();
    render(<Clamped onCommit={onCommit} />);
    const input = screen.getByRole("textbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "999" } });
    expect(input.value).toBe("999");
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledWith("999");
    // The parent refused it, so the box shows the truth again. This is the
    // property that let four hand-rolled draft-state pairs be deleted.
    expect(input.value).toBe("12");
  });

  it("discards the draft on Escape rather than committing it", () => {
    const onCommit = vi.fn();
    const onEscape = vi.fn();
    render(
      <TextBox
        commitOn="blur"
        value="12"
        onValueChange={onCommit}
        onEscape={onEscape}
      />
    );
    const input = screen.getByRole("textbox") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "99" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onEscape).toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
    expect(input.value).toBe("12");
  });

  it("does not report an unchanged value", () => {
    const onCommit = vi.fn();
    render(<Clamped onCommit={onCommit} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "12" } });
    fireEvent.blur(input);
    expect(onCommit).not.toHaveBeenCalled();
  });
});
