import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTodayDateKey } from "../lib/date.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

function Day(props: { name: string }) {
  return <output aria-label={props.name}>{useTodayDateKey()}</output>;
}

const shownDays = () => ["Header", "List"].map((name) => screen.getByLabelText(name).textContent);
const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));

describe("a page that is open when a new day begins", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 11, 22, 23, 59, 30) });
    render(
      <>
        <Day name="Header" />
        <Day name="List" />
        <textarea aria-label="Daily log" />
      </>,
    );
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("goes on to the next day by itself, and to the one after that", () => {
    pass(20 * SECOND);
    expect(shownDays()).toEqual(["2026-12-22", "2026-12-22"]);
    pass(20 * SECOND);
    expect(shownDays()).toEqual(["2026-12-23", "2026-12-23"]);
    pass(24 * 60 * MINUTE);
    expect(shownDays()).toEqual(["2026-12-24", "2026-12-24"]);
  });

  it("waits until someone has finished typing", () => {
    for (let n = 0; n < 6; n += 1) {
      pass(25 * SECOND);
      fireEvent.input(screen.getByLabelText("Daily log"), { target: { value: `Line ${n}` } });
    }
    expect(shownDays()).toEqual(["2026-12-22", "2026-12-22"]);
    pass(70 * SECOND);
    expect(shownDays()).toEqual(["2026-12-23", "2026-12-23"]);
  });

  it("knows the day as soon as the computer has slept, whatever was typed before", () => {
    fireEvent.input(screen.getByLabelText("Daily log"), { target: { value: "Good night" } });
    vi.setSystemTime(new Date(2026, 11, 23, 8));
    fireEvent(document, new Event("visibilitychange"));
    expect(shownDays()).toEqual(["2026-12-23", "2026-12-23"]);
  });

  it("starts with the right day after nothing has asked for a while", () => {
    cleanup();
    vi.setSystemTime(new Date(2026, 11, 25, 8));
    render(<Day name="Header" />);
    expect(screen.getByLabelText("Header").textContent).toBe("2026-12-25");
  });
});
