import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isModalOrDialogOpen } from "../lib/shortcutState.ts";
import type { ItemActions } from "../lib/useItemActions.ts";
import { ItemMenu } from "../ui/ItemMenu.tsx";
import { buildSnoozeOptions, SnoozePopover } from "../ui/SnoozePopover.tsx";
import { makeItem, show, TODAY } from "./fixtures.tsx";

afterEach(cleanup);

function assertStrictlyChronological(
  options: ReadonlyArray<{ dateKey: string }>,
  exclude?: string,
) {
  for (let i = 0; i < options.length; i += 1) {
    if (exclude) expect(options[i]?.dateKey).not.toBe(exclude);
    if (i > 0) {
      expect(options[i - 1]?.dateKey.localeCompare(options[i]?.dateKey ?? "")).toBeLessThan(0);
    }
  }
}

describe("buildSnoozeOptions", () => {
  it("builds unique, chronological choices for items on Today across all seven days of the week", () => {
    const cases: Array<{
      day: string;
      todayKey: string;
      expected: Array<[string, string]>;
    }> = [
      {
        day: "Monday",
        todayKey: "2026-12-21",
        expected: [
          ["Tomorrow", "2026-12-22"],
          ["In 3 days", "2026-12-24"],
          ["Next Monday", "2026-12-28"],
          ["In a month", "2027-01-21"],
        ],
      },
      {
        day: "Tuesday",
        todayKey: "2026-12-22",
        expected: [
          ["Tomorrow", "2026-12-23"],
          ["In 3 days", "2026-12-25"],
          ["Next Monday", "2026-12-28"],
          ["In a week", "2026-12-29"],
          ["In a month", "2027-01-22"],
        ],
      },
      {
        day: "Wednesday",
        todayKey: "2026-12-23",
        expected: [
          ["Tomorrow", "2026-12-24"],
          ["In 3 days", "2026-12-26"],
          ["Next Monday", "2026-12-28"],
          ["In a week", "2026-12-30"],
          ["In a month", "2027-01-23"],
        ],
      },
      {
        day: "Thursday",
        todayKey: "2026-12-24",
        expected: [
          ["Tomorrow", "2026-12-25"],
          ["In 3 days", "2026-12-27"],
          ["Next Monday", "2026-12-28"],
          ["In a week", "2026-12-31"],
          ["In a month", "2027-01-24"],
        ],
      },
      {
        day: "Friday",
        todayKey: "2026-12-25",
        expected: [
          ["Tomorrow", "2026-12-26"],
          ["Next Monday", "2026-12-28"],
          ["In a week", "2027-01-01"],
          ["In a month", "2027-01-25"],
        ],
      },
      {
        day: "Saturday",
        todayKey: "2026-12-26",
        expected: [
          ["Tomorrow", "2026-12-27"],
          ["Next Monday", "2026-12-28"],
          ["In 3 days", "2026-12-29"],
          ["In a week", "2027-01-02"],
          ["In a month", "2027-01-26"],
        ],
      },
      {
        day: "Sunday",
        todayKey: "2026-12-27",
        expected: [
          ["Tomorrow", "2026-12-28"],
          ["In 3 days", "2026-12-30"],
          ["In a week", "2027-01-03"],
          ["In a month", "2027-01-27"],
        ],
      },
    ];

    for (const { day, todayKey, expected } of cases) {
      const options = buildSnoozeOptions(todayKey);
      expect(
        options.map((o) => [o.label, o.dateKey]),
        day,
      ).toEqual(expected);
      assertStrictlyChronological(options, todayKey);
    }
  });

  it("builds unique, chronological choices for items planned on another future day across all seven weekdays", () => {
    const monday = "2026-12-21";
    const cases: Array<{
      name: string;
      todayKey: string;
      currentDateKey: string;
      expected: Array<[string, string]>;
    }> = [
      {
        name: "planned on Tuesday (tomorrow)",
        todayKey: monday,
        currentDateKey: "2026-12-22",
        expected: [
          ["Today", "2026-12-21"],
          ["A day later", "2026-12-23"],
          ["3 days later", "2026-12-25"],
          ["Next Monday", "2026-12-28"],
          ["A week later", "2026-12-29"],
          ["A month later", "2027-01-22"],
        ],
      },
      {
        name: "planned on Wednesday",
        todayKey: monday,
        currentDateKey: "2026-12-23",
        expected: [
          ["Today", "2026-12-21"],
          ["Tomorrow", "2026-12-22"],
          ["3 days later", "2026-12-26"],
          ["Next Monday", "2026-12-28"],
          ["A week later", "2026-12-30"],
          ["A month later", "2027-01-23"],
        ],
      },
      {
        name: "planned on Thursday",
        todayKey: monday,
        currentDateKey: "2026-12-24",
        expected: [
          ["Today", "2026-12-21"],
          ["Tomorrow", "2026-12-22"],
          ["3 days later", "2026-12-27"],
          ["Next Monday", "2026-12-28"],
          ["A week later", "2026-12-31"],
          ["A month later", "2027-01-24"],
        ],
      },
      {
        name: "planned on Friday (Next Monday beats 3 days later)",
        todayKey: monday,
        currentDateKey: "2026-12-25",
        expected: [
          ["Today", "2026-12-21"],
          ["Tomorrow", "2026-12-22"],
          ["Next Monday", "2026-12-28"],
          ["A week later", "2027-01-01"],
          ["A month later", "2027-01-25"],
        ],
      },
      {
        name: "planned on Saturday (Next Monday comes before 3 days later)",
        todayKey: monday,
        currentDateKey: "2026-12-26",
        expected: [
          ["Today", "2026-12-21"],
          ["Tomorrow", "2026-12-22"],
          ["Next Monday", "2026-12-28"],
          ["3 days later", "2026-12-29"],
          ["A week later", "2027-01-02"],
          ["A month later", "2027-01-26"],
        ],
      },
      {
        name: "planned on Sunday (next week)",
        todayKey: monday,
        currentDateKey: "2026-12-27",
        expected: [
          ["Today", "2026-12-21"],
          ["Tomorrow", "2026-12-22"],
          ["Next Monday", "2026-12-28"],
          ["3 days later", "2026-12-30"],
          ["A week later", "2027-01-03"],
          ["A month later", "2027-01-27"],
        ],
      },
      {
        name: "planned on next Monday (Next Monday beats A week later)",
        todayKey: monday,
        currentDateKey: "2026-12-28",
        expected: [
          ["Today", "2026-12-21"],
          ["Tomorrow", "2026-12-22"],
          ["3 days later", "2026-12-31"],
          ["Next Monday", "2027-01-04"],
          ["A month later", "2027-01-28"],
        ],
      },
      {
        name: "today is Saturday and item is planned on Sunday (A day later beats Next Monday)",
        todayKey: "2026-12-26",
        currentDateKey: "2026-12-27",
        expected: [
          ["Today", "2026-12-26"],
          ["A day later", "2026-12-28"],
          ["3 days later", "2026-12-30"],
          ["A week later", "2027-01-03"],
          ["A month later", "2027-01-27"],
        ],
      },
    ];

    for (const { name, todayKey, currentDateKey, expected } of cases) {
      const options = buildSnoozeOptions(todayKey, currentDateKey);
      expect(
        options.map((o) => [o.label, o.dateKey]),
        name,
      ).toEqual(expected);
      assertStrictlyChronological(options, currentDateKey);
    }
  });
});

describe("putting an item off", () => {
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

  const trigger = () => screen.getByRole("button", { name: 'Snooze "Pay rent"' });
  const pick = (entry: RegExp) => {
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("menuitem", { name: entry }));
  };

  it("goes to a later day including in a month, or to no day at all", () => {
    pick(/^Next Mon/);
    expect(onSelectDate).toHaveBeenCalledWith("2026-12-28");
    pick(/^In a month/);
    expect(onSelectDate).toHaveBeenCalledWith("2027-01-22");
    pick(/^Later/);
    expect(onSelectLater).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("omits Later when the item is already in Later, while keeping In a month and Pick a day…", () => {
    cleanup();
    render(<SnoozePopover todayKey={TODAY} itemTitle="Old idea" onSelectDate={onSelectDate} />);
    fireEvent.click(screen.getByRole("button", { name: 'Snooze "Old idea"' }));
    expect(screen.queryByRole("menuitem", { name: /^Later/ })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Pick a day…" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: /^In a month/ }));
    expect(onSelectDate).toHaveBeenCalledWith("2027-01-22");
  });

  it("shows Next Monday instead of In 3 days on Friday and keeps Saturday days in order", () => {
    cleanup();
    render(
      <SnoozePopover
        todayKey="2026-12-25"
        itemTitle="Friday task"
        onSelectDate={onSelectDate}
        onSelectLater={onSelectLater}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: 'Snooze "Friday task"' }));
    const fridayLabels = screen
      .getAllByRole("menuitem")
      .map((el) => el.querySelector("span")?.textContent);
    expect(fridayLabels).toEqual([
      "Tomorrow",
      "Next Monday",
      "In a week",
      "In a month",
      "Later",
      "Pick a day…",
    ]);

    cleanup();
    render(
      <SnoozePopover
        todayKey="2026-12-26"
        itemTitle="Saturday task"
        onSelectDate={onSelectDate}
        onSelectLater={onSelectLater}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: 'Snooze "Saturday task"' }));
    const saturdayLabels = screen
      .getAllByRole("menuitem")
      .map((el) => el.querySelector("span")?.textContent);
    expect(saturdayLabels).toEqual([
      "Tomorrow",
      "Next Monday",
      "In 3 days",
      "In a week",
      "In a month",
      "Later",
      "Pick a day…",
    ]);
  });

  it("lets someone pick any day via Pick a day… by typing or using the calendar button", () => {
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("menuitem", { name: "Pick a day…" }));

    expect(screen.getByRole("dialog", { name: 'Pick a day for "Pay rent"' })).toBeTruthy();
    expect(isModalOrDialogOpen()).toBe(true);
    const input = screen.getByLabelText<HTMLInputElement>("Pick a day");
    expect(document.activeElement).toBe(input);

    // Arrow keys stay inside the date input instead of being hijacked by menu navigation
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(document.activeElement).toBe(input);

    // Typing a custom date two months out and pressing Enter reschedules and closes cleanly
    fireEvent.keyDown(input, { key: "2" });
    fireEvent.change(input, { target: { value: "2027-02-22" } });
    expect(onSelectDate).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onSelectDate).toHaveBeenCalledTimes(1);
    expect(onSelectDate).toHaveBeenCalledWith("2027-02-22");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(isModalOrDialogOpen()).toBe(false);
    expect(document.activeElement).toBe(trigger());

    // Opening again starts on the Snooze menu and supports the calendar button picker
    onSelectDate.mockReset();
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("menuitem", { name: "Pick a day…" }));
    const nextInput = screen.getByLabelText<HTMLInputElement>("Pick a day");
    const showPicker = vi.fn();
    nextInput.showPicker = showPicker;
    const calendarButton = screen.getByRole("button", { name: "Open calendar" });
    fireEvent.pointerDown(calendarButton, { pointerType: "mouse" });
    fireEvent.click(calendarButton);
    expect(showPicker).toHaveBeenCalledTimes(1);
    fireEvent.change(nextInput, { target: { value: "2027-03-15" } });

    expect(onSelectDate).toHaveBeenCalledTimes(1);
    expect(onSelectDate).toHaveBeenCalledWith("2027-03-15");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("closes Pick a day… on Escape without committing a draft or losing focus to body", () => {
    const onDocKeyDown = vi.fn();
    document.addEventListener("keydown", onDocKeyDown);

    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("menuitem", { name: "Pick a day…" }));
    const input = screen.getByLabelText<HTMLInputElement>("Pick a day");
    fireEvent.keyDown(input, { key: "2" });
    fireEvent.change(input, { target: { value: "2027-04-01" } });

    onDocKeyDown.mockReset();
    fireEvent.keyDown(input, { key: "Escape" });

    expect(onSelectDate).not.toHaveBeenCalled();
    expect(onDocKeyDown).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(isModalOrDialogOpen()).toBe(false);
    expect(document.activeElement).toBe(trigger());
    expect(document.activeElement).not.toBe(document.body);
    document.removeEventListener("keydown", onDocKeyDown);
  });

  it("returns to the Snooze menu via Back without committing a draft or dropping focus", () => {
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("menuitem", { name: "Pick a day…" }));
    const input = screen.getByLabelText<HTMLInputElement>("Pick a day");
    fireEvent.keyDown(input, { key: "2" });
    fireEvent.change(input, { target: { value: "2027-04-01" } });

    const backButton = screen.getByRole("button", { name: "Back" });
    fireEvent.pointerDown(backButton);
    fireEvent.mouseDown(backButton);
    fireEvent.click(backButton);

    expect(onSelectDate).not.toHaveBeenCalled();
    expect(screen.getByRole("menu", { name: 'Snooze "Pay rent"' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getAllByRole("menuitem")[0]);

    // Dismissing via the trigger while in Pick a day… also discards a typed draft and resets state
    fireEvent.click(screen.getByRole("menuitem", { name: "Pick a day…" }));
    const secondInput = screen.getByLabelText<HTMLInputElement>("Pick a day");
    fireEvent.keyDown(secondInput, { key: "2" });
    fireEvent.change(secondInput, { target: { value: "2027-05-01" } });
    fireEvent.mouseDown(trigger());
    fireEvent.click(trigger());

    expect(onSelectDate).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(trigger());
    expect(screen.getByRole("menu", { name: 'Snooze "Pay rent"' })).toBeTruthy();

    // Clicking outside while in Pick a day… also discards a typed draft without committing
    fireEvent.click(screen.getByRole("menuitem", { name: "Pick a day…" }));
    const thirdInput = screen.getByLabelText<HTMLInputElement>("Pick a day");
    fireEvent.keyDown(thirdInput, { key: "2" });
    fireEvent.change(thirdInput, { target: { value: "2027-06-01" } });
    fireEvent.pointerDown(document.body);
    fireEvent.mouseDown(document.body);
    thirdInput.blur();

    expect(onSelectDate).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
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

describe("Pick a day… in the item menu", () => {
  function fakeActions() {
    const schedule = vi.fn();
    const actions = {
      todayKey: TODAY,
      schedule,
      scheduleToday: vi.fn(),
      scheduleTomorrow: vi.fn(),
      unschedule: vi.fn(),
      moveToLater: vi.fn(),
      moveToSpace: vi.fn(),
      makeStandalone: vi.fn(),
      setStatus: vi.fn(),
      archive: vi.fn(),
      restore: vi.fn(),
      skip: vi.fn(),
      remove: vi.fn(),
      setPriority: vi.fn(),
      startFocus: vi.fn(),
      change: vi.fn(),
      toggleDone: vi.fn(),
      acceptWork: vi.fn(),
    } as unknown as ItemActions;
    return { actions, schedule };
  }

  it("opens the same date field, schedules on confirm, and cancels cleanly on Escape", () => {
    const item = makeItem("Renew lease");
    const { actions, schedule } = fakeActions();
    show(<ItemMenu item={item} actions={actions} canFocus={false} />);

    const menuTrigger = screen.getByRole("button", { name: 'Actions for "Renew lease"' });
    fireEvent.click(menuTrigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "Pick a day…" }));

    const input = screen.getByLabelText<HTMLInputElement>("Pick a day");
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "2" });
    fireEvent.change(input, { target: { value: "2027-02-22" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledWith(item, "2027-02-22");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(menuTrigger);

    // Escape discards a typed date without scheduling and restores focus to the trigger
    schedule.mockReset();
    fireEvent.click(menuTrigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "Pick a day…" }));
    const nextInput = screen.getByLabelText<HTMLInputElement>("Pick a day");
    fireEvent.keyDown(nextInput, { key: "2" });
    fireEvent.change(nextInput, { target: { value: "2027-03-01" } });
    fireEvent.keyDown(nextInput, { key: "Escape" });

    expect(schedule).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(menuTrigger);
  });

  it("omits Pick a day… when scheduling is disabled", () => {
    const item = makeItem("Backlog note");
    const { actions } = fakeActions();
    show(<ItemMenu item={item} actions={actions} canFocus={false} canSchedule={false} />);

    fireEvent.click(screen.getByRole("button", { name: 'Actions for "Backlog note"' }));
    expect(screen.queryByRole("menuitem", { name: "Pick a day…" })).toBeNull();
  });
});
