import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider, pushToast } from "../lib/toast.tsx";
import { Dialog } from "../ui/Dialog.tsx";

/** A page with messages, where a dialog can be open. */
const page = (hasDialog: boolean) => (
  <ToastProvider>
    {hasDialog && (
      <Dialog title="Delete it?" onClose={() => {}}>
        It is gone then.
      </Dialog>
    )}
  </ToastProvider>
);

describe("messages", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  const say = (message: string) => act(() => pushToast({ tone: "info", message }));
  const pass = (seconds: number) => act(() => vi.advanceTimersByTime(seconds * 1000));
  const isThere = (message: string) => screen.queryByText(message) !== null;

  it("stay long enough to read them", () => {
    render(page(false));
    const long = "This takes a while to read, ".repeat(5);
    say("Saved");
    say(long);
    pass(4);
    expect([isThere("Saved"), isThere(long.trim())]).toEqual([true, true]);
    pass(1);
    expect([isThere("Saved"), isThere(long.trim())]).toEqual([false, true]);
    pass(8);
    expect(isThere(long.trim())).toBe(false);
  });

  it("wait while a dialog covers them", () => {
    const { rerender } = render(page(false));
    say("Saved");
    pass(2);
    rerender(page(true));
    pass(60);
    expect(isThere("Saved")).toBe(true);
    rerender(page(false));
    pass(2);
    expect(isThere("Saved")).toBe(true);
    pass(1);
    expect(isThere("Saved")).toBe(false);
  });
});
