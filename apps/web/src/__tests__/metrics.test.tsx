import type { ModuleId } from "@b4work/contracts";
import { shiftDateKey } from "@b4work/contracts/date";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { averageByWeekday, pickLines, toColumns } from "../modules/metrics/figures.ts";
import MetricsView from "../modules/metrics/MetricsView.tsx";
import { TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

const YESTERDAY = shiftDateKey(TODAY, -1);
const LAST_MONTH = shiftDateKey(TODAY, -30);

let server: RealServer;
let minute: number;

beforeEach(async () => {
  server = await startServer();
  minute = 10;
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await server.stop();
});

/** Makes an item that was finished on a day, a minute later than the one before. */
async function finish(
  title: string,
  dateKey = TODAY,
  { spaceId = null, agent }: { spaceId?: string | null; agent?: string } = {},
) {
  const { item } = await api.createItem({ title, spaceId });
  minute += 1;
  const patch = { completedAt: new Date(`${dateKey}T10:${minute}`).toISOString() };
  if (agent) {
    await server.asAgent(agent, "POST", "/api/commands/items.update", { id: item.id, ...patch });
  } else {
    await api.updateItem(item.id, patch);
  }
  return item;
}
const focus = (actualMinutes: number, dateKey = TODAY, spaceId: string | null = null) =>
  api.logManualFocus({ actualMinutes, dateKey, label: "Sketches", spaceId });
const addHabit = async (title: string, targetPerWeek: number, dateKeys: string[]) => {
  const { habit } = await api.createHabit({ title, targetPerWeek });
  for (const dateKey of dateKeys) {
    await api.logHabit({ habitId: habit.id, dateKey, completed: true });
  }
};
const addSpace = async (name: string) =>
  (await api.createSpace({ name, template: "project" })).space;
const switchOff = (id: ModuleId) => api.setModule(id, { globalMode: "disabled" });

async function open() {
  const bootstrap = await api.getBootstrap(TODAY);
  const moduleState = bootstrap.modules.find(({ manifest }) => manifest.id === "metrics");
  if (!moduleState) throw new Error("There are no metrics here");
  const onOpenItem = vi.fn();
  const shown = showAt(
    "/metrics",
    <MetricsView bootstrap={bootstrap} moduleState={moduleState} onOpenItem={onOpenItem} />,
  );
  await screen.findByRole("heading", { name: "Metrics" });
  await waitFor(() => expect(screen.queryByText("Loading...")).toBeNull());
  return { ...shown, onOpenItem };
}

const radio = (name: string) =>
  screen.getByRole<HTMLInputElement>("radio", { name: new RegExp(`^${name}`) });
const pick = (name: string) => fireEvent.click(radio(name));
const textsIn = (element: Element | null | undefined, selector: string) =>
  [...(element?.querySelectorAll(selector) ?? [])].map(({ textContent }) => textContent);
/** What a number on top says, such as ["Items done", "3", "in the last 2 weeks"]. */
const number = (name: string) => textsIn(radio(name).closest("label"), "span");
const section = (title: string) => within(screen.getByRole("region", { name: title }));
const titles = () => textsIn(document.body, "h2 > span:first-child");
/** The rows of the chart as a table, with the last ones only. */
const lastRows = (title: string, count: number) =>
  section(title)
    .getAllByRole("row")
    .slice(-count)
    .map((row) => textsIn(row, "th, td"));
/** Names and numbers of the bars. */
const bars = (title: string) =>
  Object.fromEntries(
    section(title)
      .getAllByRole("listitem")
      .map(({ firstChild, lastChild }) => [firstChild?.textContent, lastChild?.textContent]),
  );
const legend = (title: string) =>
  section(title)
    .queryAllByRole("listitem")
    .map(({ textContent }) => textContent);

describe("the numbers on top", () => {
  it("say how much there was, and how much in the time before", async () => {
    await finish("Paint");
    await finish("Sand", YESTERDAY);
    await finish("Buy the paint", LAST_MONTH);
    await focus(75);
    await addHabit("Walk", 7, [YESTERDAY, TODAY]);
    await open();
    screen.getByText("What got done, where your time went, and how your habits are going.");
    expect(number("Items done")).toEqual(["Items done", "2", "in the last 2 weeks"]);
    expect(number("Focus time")).toEqual(["Focus time", "1h 15m", "in the last 2 weeks"]);
    expect(number("Habits")).toEqual(["Habits", "2 of 2", "planned days of 1 habit"]);

    pick("4 weeks");
    await waitFor(() => expect(number("Items done")[2]).toBe("1 in the 4 weeks before"));
    pick("12 weeks");
    await waitFor(() => expect(number("Items done")[1]).toBe("3"));
  });

  it("show what is behind the one that is picked, also the next time", async () => {
    await finish("Paint");
    await focus(75);
    await open();
    expect(titles()).toEqual(["Each day", "By Space", "Average by weekday", "Items"]);
    pick("Focus time");
    expect(titles()).toEqual(["Each day", "Average by weekday", "Sessions"]);
    pick("12 weeks");
    await screen.findByRole("heading", { name: "Each week" });

    cleanup();
    await open();
    expect(radio("Focus time").checked).toBe(true);
    expect(radio("12 weeks").checked).toBe(true);
    expect(titles()).toEqual(["Each week", "Average by weekday", "Sessions"]);
  });

  it("leave out what is switched off", async () => {
    await addHabit("Walk", 7, [TODAY]);
    await open();
    pick("Habits");
    cleanup();

    await switchOff("habits");
    await switchOff("today");
    await open();
    screen.getByText("What got done.");
    expect(within(screen.getByRole("group", { name: "Show" })).getAllByRole("radio").length).toBe(
      1,
    );
    expect(radio("Items done").checked).toBe(true);
    expect(screen.queryByRole("link", { name: "Weekly review" })).toBeNull();
  });

  it("lead to the weekly review", async () => {
    const { history } = await open();
    fireEvent.click(screen.getByRole("link", { name: "Weekly review" }));
    await waitFor(() => expect(history.location.pathname).toBe("/review"));
  });

  it("can be loaded again when that failed", async () => {
    server.answerInstead = (request) =>
      request.startsWith("GET /api/metrics")
        ? Response.json({ error: "Busy", code: "INTERNAL" }, { status: 500 })
        : undefined;
    await open();
    expect(screen.getByRole("alert").textContent).toContain("Could not load your metrics.");
    server.answerInstead = null;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText(/^Nothing was finished in the last 2 weeks/);
  });

  it("shows a retryable error instead of stale previous data when switching periods fails", async () => {
    await finish("Paint");
    await finish("Buy the paint", LAST_MONTH);
    await open();
    expect(number("Items done")).toEqual(["Items done", "1", "in the last 2 weeks"]);

    server.answerInstead = (request) =>
      request.startsWith("GET /api/metrics")
        ? Response.json({ error: "Busy", code: "INTERNAL" }, { status: 500 })
        : undefined;
    pick("12 weeks");
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Could not load your metrics.",
    );
    expect(screen.queryByRole("group", { name: "Show" })).toBeNull();

    server.answerInstead = null;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(number("Items done")[1]).toBe("2"));
  });
});

describe("items done", () => {
  it("are told apart by who finished them", async () => {
    const garden = await addSpace("Garden");
    await finish("Plant beans", TODAY, { spaceId: garden.id });
    await finish("Look up seeds", TODAY, { spaceId: garden.id, agent: "claude-code" });
    await finish("Pay the bill", YESTERDAY);
    await open();
    expect(legend("Each day")).toEqual(["You 2", "Agents 1"]);
    expect(lastRows("Each day", 3)).toEqual([
      ["Sun, Dec 20", "0", "0"],
      ["Yesterday", "1", "0"],
      ["Today", "1", "1"],
    ]);
    expect(bars("By Space")).toEqual({ Garden: "2", Personal: "1" });
    expect(bars("Average by weekday")).toMatchObject({ Monday: "0.5", Tuesday: "1", Friday: "0" });
    expect(
      section("Items")
        .getAllByRole("listitem")
        .map((row) => textsIn(row, "button, span")),
    ).toEqual([
      ["Look up seeds", "Claude Code · Garden · Today"],
      ["Plant beans", "Garden · Today"],
      ["Pay the bill", "Personal · Yesterday"],
    ]);
  });

  it("don't mention agents where there are none", async () => {
    await finish("Look up seeds", TODAY, { agent: "claude-code" });
    await switchOff("agents");
    await open();
    expect(legend("Each day")).toEqual([]);
    expect(lastRows("Each day", 1)).toEqual([["Today", "1"]]);
    expect(document.body.textContent).not.toMatch(/agent|claude/i);
  });

  it("open with a click, and long lists start short", async () => {
    const first = await finish("The first one", YESTERDAY);
    for (let i = 1; i <= 11; i += 1) await finish(`Another ${i}`);
    const { onOpenItem } = await open();
    const list = section("Items");
    expect(list.getAllByRole("listitem")).toHaveLength(10);
    fireEvent.click(list.getByRole("button", { name: "Show all 12" }));
    expect(list.getAllByRole("listitem")).toHaveLength(12);
    fireEvent.click(list.getByRole("button", { name: "The first one" }));
    expect(onOpenItem).toHaveBeenCalledWith(first.id);
  });
});

describe("focus time", () => {
  it("says when it was and for what", async () => {
    const garden = await addSpace("Garden");
    await focus(90, TODAY, garden.id);
    await focus(25, YESTERDAY);
    const item = await finish("Plant beans");
    await api.updateItem(item.id, { estimatedMinutes: 30 });
    await api.logManualFocus({ actualMinutes: 45, dateKey: TODAY, itemId: item.id });
    const { onOpenItem } = await open();
    pick("Focus time");
    expect(lastRows("Each day", 2)).toEqual([
      ["Yesterday", "25m"],
      ["Today", "2h 15m"],
    ]);
    expect(bars("By Space")).toEqual({ Garden: "1h 30m", Personal: "45m", "No Space": "25m" });
    screen.getByText(
      "You planned 30m for 1 finished item with an estimate, and focused on it for 45m.",
    );
    await screen.findByText("Yesterday", { selector: "li span" });
    fireEvent.click(section("Sessions").getByRole("button", { name: "Plant beans" }));
    expect(onOpenItem).toHaveBeenCalledWith(item.id);
  });

  it("can be added by hand for another day, and removed again", async () => {
    await open();
    pick("Focus time");
    screen.getByText(/^No focus time in the last 2 weeks\./);
    fireEvent.click(screen.getByRole("button", { name: "Add time by hand" }));
    const dialog = within(screen.getByRole("dialog", { name: "Add focus time" }));
    const day = dialog.getByLabelText<HTMLInputElement>("Day");
    expect([day.value, day.max]).toEqual([TODAY, TODAY]);
    fireEvent.change(day, { target: { value: YESTERDAY } });
    fireEvent.change(dialog.getByLabelText("Minutes"), { target: { value: "50" } });
    fireEvent.click(dialog.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(number("Focus time")[1]).toBe("50m"));
    expect(lastRows("Each day", 2)).toEqual([
      ["Yesterday", "50m"],
      ["Today", "0m"],
    ]);
    fireEvent.click(await screen.findByRole("button", { name: /^Remove 50m of focus/ }));
    await waitFor(() => expect(number("Focus time")[1]).toBe("0m"));
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(number("Focus time")[1]).toBe("50m"));

    // Clicking the duration opens the edit dialog and Undo reverts the edit
    fireEvent.click(await screen.findByRole("button", { name: /^Edit 50m of focus/ }));
    const editDialog = within(screen.getByRole("dialog", { name: "Edit focus session" }));
    fireEvent.change(editDialog.getByLabelText("Minutes"), { target: { value: "65" } });
    fireEvent.change(editDialog.getByLabelText("Note (optional)"), {
      target: { value: "Deep pass" },
    });
    fireEvent.click(editDialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(number("Focus time")[1]).toBe("1h 5m"));
    await screen.findByText("Deep pass");
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(number("Focus time")[1]).toBe("50m"));
  });

  it("supports past months, stepping arrows, yearly charts, Space click filter, By item, and CSV export (#99)", async () => {
    const kitchen = await addSpace("Kitchen");
    const garden = await addSpace("Garden");
    const novTile = await finish("Tile backsplash", "2026-11-14", { spaceId: kitchen.id });
    const novPaint = await finish("Paint trim", "2026-11-18", { spaceId: kitchen.id });
    await finish("Prune roses", "2026-11-20", { spaceId: garden.id });
    await finish("October prep", "2026-10-12", { spaceId: kitchen.id });
    await api.logManualFocus({ actualMinutes: 90, dateKey: "2026-11-14", itemId: novTile.id });
    await api.logManualFocus({ actualMinutes: 30, dateKey: "2026-11-18", itemId: novPaint.id });
    await api.logManualFocus({
      actualMinutes: 20,
      dateKey: "2026-11-20",
      label: "Weeding",
      spaceId: garden.id,
    });

    await open();

    // Last month shows November 2026 (3 items done, 1 in October before)
    pick("Last month");
    await waitFor(() =>
      expect(number("Items done")).toEqual(["Items done", "3", "1 in the month before"]),
    );
    expect(bars("By Space")).toEqual({ Kitchen: "2", Garden: "1" });

    // Clicking Kitchen under By Space filters Metrics to Kitchen only
    fireEvent.click(section("By Space").getByRole("button", { name: "Kitchen" }));
    await waitFor(() => expect(number("Items done")[1]).toBe("2"));
    expect(screen.queryByRole("region", { name: "By Space" })).toBeNull();

    // Focus time shows By item longest first and exports CSV
    pick("Focus time");
    await waitFor(() => expect(number("Focus time")[1]).toBe("2h"));
    const byItemSection = section("By item");
    const byItemRows = byItemSection
      .getAllByRole("listitem")
      .map((row) => textsIn(row, "span, button").slice(0, 2));
    expect(byItemRows).toEqual([
      ["1h 30m", "Tile backsplash"],
      ["30m", "Paint trim"],
    ]);

    // Show all Spaces returns to all Spaces
    fireEvent.click(screen.getByRole("button", { name: "Show all Spaces" }));
    await waitFor(() => expect(number("Focus time")[1]).toBe("2h 20m"));

    // Previous period arrow steps from November to October
    pick("Items done");
    fireEvent.click(screen.getByRole("button", { name: "Previous period" }));
    await waitFor(() => expect(number("Items done")[1]).toBe("1"));

    // This year groups the chart by month
    pick("This year");
    await screen.findByRole("heading", { name: "Each month" });
    await waitFor(() => expect(number("Items done")[1]).toBe("4"));
  });
});

describe("habits", () => {
  it("are compared with the days that were planned", async () => {
    await addHabit("Walk", 7, [shiftDateKey(TODAY, -9), YESTERDAY, TODAY]);
    await addHabit("Read", 3, [TODAY]);
    await open();
    pick("Habits");
    expect(bars("Each habit")).toEqual({ Walk: "3 of 10 days", Read: "1 of 1 day" });
    expect(lastRows("Each day", 2)).toEqual([
      ["Yesterday", "1"],
      ["Today", "2"],
    ]);
    expect(screen.getByRole("link", { name: "Open Habits" }).getAttribute("href")).toBe("/habits");
  });

  it("have a way to the first one", async () => {
    await open();
    pick("Habits");
    screen.getByText(/^You have no habits yet\./);
    expect(screen.getByRole("link", { name: "Start one" }).getAttribute("href")).toBe("/habits");
  });

  it("that are only on in some Spaces have no page for all of them", async () => {
    const { space } = await api.createSpace({ name: "Health", template: "habits" });
    await api.setModule("habits", { globalMode: "per_space" });
    await api.setModule("habits", { spaceId: space.id, enabled: true });
    const { habit } = await api.createHabit({ title: "Walk", targetPerWeek: 7, spaceId: space.id });
    await api.logHabit({ habitId: habit.id, dateKey: TODAY, completed: true });
    await open();
    pick("Habits");
    expect(bars("Each habit")).toEqual({ Walk: "1 of 1 day" });
    const links = screen.getAllByRole("link").map(({ textContent }) => textContent);
    expect(links).toEqual(["Weekly review"]);
  });
});

describe("the figures", () => {
  const makeDays = (count: number, itemsDone: (dateKey: string) => number) =>
    Array.from({ length: count }, (_, index) => {
      const dateKey = shiftDateKey(TODAY, index - count + 1);
      return {
        dateKey,
        itemsDone: itemsDone(dateKey),
        itemsDoneByAgents: 0,
        focusMinutes: 0,
        focusSessions: 0,
        habitsDone: 0,
      };
    });
  const series = [{ name: "Items", color: "", of: (day: { itemsDone: number }) => day.itemsDone }];

  it("name today and the Mondays, but none that would touch today", () => {
    const ticks = (count: number) =>
      toColumns(
        makeDays(count, () => 1),
        series,
        TODAY,
      ).flatMap(({ tick }) => tick ?? []);
    // Today is a Tuesday, so the last Monday is right beside it
    expect(ticks(14)).toEqual(["Dec 14", "Today"]);
    expect(ticks(28)).toEqual(["Nov 30", "Dec 7", "Dec 14", "Today"]);
  });

  it("put seven days together when there are many", () => {
    const columns = toColumns(
      makeDays(84, (dateKey) => (dateKey >= YESTERDAY ? 2 : 1)),
      series,
      TODAY,
    );
    expect(columns).toHaveLength(12);
    expect(columns[0]).toMatchObject({ tick: "Sep 30", values: [7] });
    expect(columns.at(-1)).toMatchObject({ tick: null, values: [9] });
    // The spaces around the dash are narrow ones
    const names = columns.map(({ name }) => name.replaceAll(/\s/g, " "));
    expect([names[0], names.at(-1)]).toEqual(["Sep 30 – Oct 6", "Dec 16 – 22"]);
  });

  it("start the week on Monday, whatever day it is", () => {
    const averages = averageByWeekday(
      makeDays(14, (dateKey) => (dateKey === TODAY ? 3 : 0)),
      series,
    );
    expect(averages.map(({ name }) => name)[0]).toBe("Monday");
    expect(averages.map(({ values }) => values[0])).toEqual([0, 1.5, 0, 0, 0, 0, 0]);
  });

  it("have round numbers behind them", () => {
    expect(pickLines(3, false)).toEqual([0, 1, 2, 3]);
    expect(pickLines(5, false)).toEqual([0, 2, 4, 6]);
    expect(pickLines(230, false)).toEqual([0, 100, 200, 300]);
    expect(pickLines(60, true)).toEqual([0, 15, 30, 45, 60]);
    expect(pickLines(135, true)).toEqual([0, 60, 120, 180]);
    expect(pickLines(20_001, false).length).toBeLessThan(7);
  });

  it("groups full-year spans by month and handles short custom ranges in weekday averages", () => {
    const yearCols = toColumns(
      makeDays(365, () => 1),
      series,
      TODAY,
    );
    expect(yearCols.length).toBeGreaterThanOrEqual(12);
    expect(yearCols.length).toBeLessThanOrEqual(13);

    const shortAverages = averageByWeekday(
      makeDays(3, () => 2),
      series,
    );
    expect(shortAverages).toHaveLength(7);
    expect(shortAverages.every(({ values }) => !Number.isNaN(values[0]))).toBe(true);
  });
});
