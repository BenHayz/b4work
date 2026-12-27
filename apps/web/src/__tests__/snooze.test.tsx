import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isModalOrDialogOpen } from "../lib/shortcutState.ts";
import { SnoozePopover } from "../ui/SnoozePopover.tsx";
import { TODAY } from "./fixtures.tsx";

const onSelectDate = vi.fn();
const onSelectLater = vi.fn();

beforeEach(() => {
  onSelectDate.mockReset();
  onSelectLater.mockReset();
  render(
    <SnoozePopover
      todayKey={TODAY}
      itemTitle="Pay rent"
      onSelectDate={onSelectDate}
      onSelectLater={onSelectLater}
    />,
  );
});

afterEach(cleanup);

const trigger = () => screen.getByRole("button", { name: 'Snooze "Pay rent"' });
const pick = (entry: RegExp) => {
  fireEvent.click(trigger());
  fireEvent.click(screen.getByRole("menuitem", { name: entry }));
};

describe("putting an item off", () => {
  it("goes to a later day including in a month, or to no day at all", () => {
    pick(/^Next Mon/);
    expect(onSelectDate).toHaveBeenCalledWith("2026-12-28");
    pick(/^In a month/);
    expect(onSelectDate).toHaveBeenCalledWith("2027-01-22");
    pick(/^Later/);
    expect(onSelectLater).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("omits Later when the item is already in Later", () => {
    cleanup();
    render(<SnoozePopover todayKey={TODAY} itemTitle="Old idea" onSelectDate={onSelectDate} />);
    fireEvent.click(screen.getByRole("button", { name: 'Snooze "Old idea"' }));
    expect(screen.queryByRole("menuitem", { name: /^Later/ })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: /^In a month/ }));
    expect(onSelectDate).toHaveBeenCalledWith("2027-01-22");
  });

  it("works with the keyboard, which nothing else gets meanwhile", () => {
    const onKeyDown = vi.fn();
    document.addEventListener("keydown", onKeyDown);
    expect(isModalOrDialogOpen()).toBe(false);
    fireEvent.click(trigger());
    expect(isModalOrDialogOpen()).toBe(true); // So the keys of a list wait
    const entries = screen.getAllByRole("menuitem");
    expect(document.activeElement).toBe(entries[0]);
    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(document.activeElement).toBe(entries[1]);

    onKeyDown.mockReset();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onKeyDown).not.toHaveBeenCalled(); // The item panel would close too
    expect(isModalOrDialogOpen()).toBe(false);
    expect(document.activeElement).toBe(trigger());
    document.removeEventListener("keydown", onKeyDown);
  });
});
