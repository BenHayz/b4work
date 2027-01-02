import type { BootstrapPayload, Item, ItemComment, TodaySummary } from "@b4work/contracts";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { ApiError, api } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { byDueDate, bySchedule, splitIntoSections } from "../lib/itemSections.ts";
import * as groupDrag from "../lib/useGroupDrag.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import TodayView from "../modules/today/TodayView.tsx";
import {
  itemPage,
  makeBootstrap,
  makeFocusSession,
  makeItem,
  makeSpace,
  show,
  TODAY,
} from "./fixtures.tsx";

vi.mock("@tanstack/react-router", () => ({ Link: "a", useNavigate: () => vi.fn() }));

const TOMORROW = "2026-12-23";
const SATURDAY = "2026-12-19";
const BATCH = { batchId: expect.any(String) };

const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const findButton = (name: string | RegExp) => screen.findByRole("button", { name });
const press = (key: string) => fireEvent.keyDown(document.body, { key });
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const sections = () =>
  screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
/** The titles in a part of the page, from top to bottom. */
const itemsIn = (name: string) =>
  within(screen.getByRole("region", { name }))
    .queryAllByRole("button", { name: /^Mark ".*" as (in)?complete$/ })
    .map((mark) => mark.getAttribute("aria-label")?.split('"')[1]);
/** The text of the badges in a row. */
const badgesOf = (title: string) =>
  (screen.getByText(title).closest("[data-kb-item-id], section")?.textContent ?? "").replace(
    title,
    "",
  );

describe("Today", () => {
  const onOpenItem = vi.fn();
  let load: MockInstance<typeof api.getTodaySummary>;
  let update: MockInstance<typeof api.updateItem>;
  let undo: MockInstance<typeof api.undoBatch>;
  let find: MockInstance<typeof api.listItems>;

  /** The page with these lists. It can go to other days, which have the same ones. */
  function showToday(
    lists: Partial<TodaySummary> = {},
    overrides: Partial<BootstrapPayload> = {},
    initialDateKey?: string,
  ): void {
    load.mockImplementation(async (dateKey) => ({
      summary: {
        dateKey,
        needsMeItems: [],
        dueItems: [],
        rolloverItems: [],
        scheduledItems: [],
        waitingOnAgentItems: [],
        laterCount: 0,
        ...lists,
      },
    }));
    const bootstrap = makeBootstrap(overrides);
    function Page() {
      const [dateKey, setDateKey] = useState<string | undefined>(initialDateKey);
      return (
        <TodayView
          bootstrap={bootstrap}
          moduleState={bootstrap.modules[0] as BootstrapPayload["modules"][number]}
          selectedDateKey={dateKey}
          onChangeDateKey={setDateKey}
          onOpenItem={onOpenItem}
        />
      );
    }
    show(<Page />);
  }
  const planned = (title: string, overrides: Partial<Item> = {}) =>
    makeItem(title, { scheduledFor: TODAY, ...overrides });

  beforeEach(() => {
    load = vi.spyOn(api, "getTodaySummary");
    vi.spyOn(api, "getFocus").mockResolvedValue({
      dateKey: TODAY,
      active: null,
      sessions: [],
      todayMinutes: 0,
      todaySessionsCount: 0,
    });
    vi.spyOn(api, "listHabits").mockResolvedValue({ habits: [] });
    vi.spyOn(api, "listPages").mockResolvedValue({ pages: [] });
    vi.spyOn(api, "listProposals").mockResolvedValue({
      proposals: [],
      diffs: {},
      harmlessIds: [],
    });
    vi.spyOn(api, "listStandingOrders").mockResolvedValue({ standingOrders: [] });
    find = vi.spyOn(api, "listItems").mockResolvedValue(itemPage([]));
    undo = vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });
    update = vi.spyOn(api, "updateItem").mockImplementation(async (id, patch) => ({
      item: { ...makeItem(id), ...patch, version: 2 } as Item,
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    onOpenItem.mockReset();
    resetItemMutationStateForTests();
    window.localStorage.clear();
  });

  describe("shows a day", () => {
    it("and says how it is going", async () => {
      vi.mocked(api.getFocus).mockResolvedValue({
        dateKey: TODAY,
        active: null,
        sessions: [],
        todayMinutes: 75,
        todaySessionsCount: 2,
      });
      showToday({
        scheduledItems: [
          planned("Order flour", { estimatedMinutes: 45 }),
          planned("Call the bakery", { estimatedMinutes: 30 }),
          planned("Sweep", { estimatedMinutes: 10, completedAt: `${TODAY}T08:00:00.000Z` }),
        ],
        waitingOnAgentItems: [makeItem("Compare prices", { waitingOn: "agent" })],
      });
      expect((await screen.findByText(/1 of 3 done/)).textContent).toBe(
        "Tue, Dec 22 · 1 of 3 done · ~1h 15m to do · 1h 15m of focus · 1 with agents",
      );
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Today");
      // What is done comes last, wherever it was
      expect(itemsIn("Plan for today")).toEqual(["Order flour", "Call the bakery", "Sweep"]);
    });

    it("and the days around it, with only what belongs to them", async () => {
      showToday({
        needsMeItems: [makeItem("Pick a color", { waitingOn: "me" })],
        dueItems: [makeItem("Pay rent", { dueAt: `${TODAY}T23:59:59.000Z` })],
        rolloverItems: [makeItem("Fix the tap", { scheduledFor: SATURDAY })],
      });
      await screen.findByText("Pick a color");
      await waitFor(() => screen.getByText(/No habits yet/));
      expect(sections()).toEqual([
        "Needs me1",
        "Due soon1",
        "Left from earlier1",
        "Plan for today",
        "Habits",
        "Daily log",
      ]);

      fireEvent.click(button("Next day"));
      await screen.findByText("Nothing planned for tomorrow yet.");
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Tomorrow");
      expect(sections()).toEqual(["Plan for tomorrow", "Daily log"]);
      // Nobody did anything yet
      expect(screen.queryByRole("button", { name: "Focus" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Draft a recap" })).toBeNull();
      fireEvent.click(button("Back to today"));
      await screen.findByText("Pick a color");

      press("[");
      await screen.findByText("Nothing was planned for yesterday.");
      expect(sections()).toEqual(["Plan for yesterday", "Habits", "Daily log"]);
      // It is too late to plan it
      expect(screen.queryByRole("button", { name: "Plan the day" })).toBeNull();
      expect(screen.queryByLabelText(/^Add something/)).toBeNull();
      press("p");
      expect(screen.queryByLabelText("Search items without a day")).toBeNull();
      press("]");
      await screen.findByText("Pick a color");
    });

    it("and can try again when it could not load it", async () => {
      load.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      showToday();
      await screen.findByText("Could not load this day.");
      fireEvent.click(button("Try again"));
      await screen.findByText("Nothing planned for today yet.");
    });

    it("with the same badges in every section", async () => {
      showToday({
        needsMeItems: [
          makeItem("Pick a vendor", {
            priority: "medium",
            waitingOn: "me",
            dueAt: `${TODAY}T17:00:00.000Z`,
          }),
        ],
        dueItems: [makeItem("File taxes", { priority: "low", dueAt: "2026-12-24T17:00:00.000Z" })],
        rolloverItems: [
          makeItem("Renew passport", {
            priority: "high",
            scheduledFor: SATURDAY,
            dueAt: "2026-12-21T17:00:00.000Z",
          }),
        ],
        scheduledItems: [
          planned("Fix login", { priority: "urgent", dueAt: `${TOMORROW}T17:00:00.000Z` }),
          planned("Check backups", {
            repeatRule: { frequency: "monthly", interval: 2, from: "scheduled" },
          }),
          planned("Water plants"),
          planned("Pay rent", {
            priority: "urgent",
            daySlot: "morning",
            estimatedMinutes: 5,
            dueAt: `${TODAY}T17:00:00.000Z`,
            completedAt: `${TODAY}T09:00:00.000Z`,
          }),
        ],
      });
      await screen.findByText("Fix login");
      expect(badgesOf("Pick a vendor")).toMatch(/medium.*Due today/);
      expect(badgesOf("File taxes")).toMatch(/low.*Due Dec 24/);
      expect(badgesOf("Renew passport")).toMatch(/high.*Overdue · Dec 21/);
      expect(badgesOf("Fix login")).toMatch(/urgent.*Due tomorrow/);
      expect(badgesOf("Check backups")).toBe("Every 2 months");
      expect(badgesOf("Water plants")).toBe("");
      // Neither the time nor the deadline matters once something is done
      expect(badgesOf("Pay rent")).toBe("urgent");
    });
  });

  describe("helps to decide about what is due or left from earlier", () => {
    it("one item at a time", async () => {
      showToday({
        dueItems: [makeItem("Pay rent", { dueAt: `${TODAY}T23:59:59.000Z` })],
        rolloverItems: [makeItem("Fix the tap", { scheduledFor: SATURDAY })],
      });
      fireEvent.click(await findButton('Schedule "Pay rent" for today'));
      await screen.findByText('Scheduled "Pay rent" for today');
      expect(update).toHaveBeenLastCalledWith("Pay rent", { scheduledFor: TODAY }, BATCH);

      fireEvent.click(button('Snooze "Fix the tap"'));
      fireEvent.click(screen.getByRole("menuitem", { name: /^Later/ }));
      await screen.findByText('Moved "Fix the tap" to Later');
      expect(update).toHaveBeenLastCalledWith("Fix the tap", { waitingOn: "date" }, BATCH);
    });

    it("by finishing one right there, which Undo takes back", async () => {
      showToday({ dueItems: [makeItem("Pay rent", { dueAt: `${TODAY}T23:59:59.000Z` })] });
      fireEvent.click(await findButton('Mark "Pay rent" as complete'));
      await screen.findByText('Completed "Pay rent"');
      expect(update).toHaveBeenCalledWith("Pay rent", { completedAt: expect.any(String) }, BATCH);
      fireEvent.click(button("Undo"));
      await waitFor(() => expect(undo).toHaveBeenCalledWith(update.mock.calls[0]?.[2]?.batchId));
    });

    it("or all at once", async () => {
      const clear = vi
        .spyOn(api, "welcomeBackClear")
        .mockImplementation(async (_input, options) => ({
          batchId: options?.batchId ?? "",
          count: 7,
          items: [],
        }));
      const titles = ["Dust", "Iron", "Mop", "Paint", "Sew", "Sort", "Wash"];
      showToday({
        rolloverItems: titles.map((title) => makeItem(title, { scheduledFor: SATURDAY })),
      });
      // The plan for the day stays in sight
      await screen.findByText("Dust");
      expect(itemsIn("Left from earlier")).toEqual(titles.slice(0, 5));
      fireEvent.click(button("Show all 7"));
      expect(itemsIn("Left from earlier")).toEqual(titles);
      fireEvent.click(button("Show the first 5"));
      expect(itemsIn("Left from earlier")).toHaveLength(5);

      fireEvent.click(button("Move all to today"));
      await screen.findByText("Moved 7 items to today");
      expect(clear).toHaveBeenLastCalledWith({ action: "keep_today", dateKey: TODAY }, BATCH);
      fireEvent.click(button("Undo"));
      await waitFor(() => expect(undo).toHaveBeenCalledWith(clear.mock.calls[0]?.[1]?.batchId));

      const fromMenu = async (entry: string) => {
        fireEvent.click(button("More for everything from earlier"));
        fireEvent.click(await screen.findByRole("menuitem", { name: entry }));
      };
      await fromMenu("Move all to Later");
      await screen.findByText("Moved 7 items to Later");
      expect(clear).toHaveBeenLastCalledWith({ action: "park_later", dateKey: TODAY }, BATCH);
      await fromMenu("Archive all");
      await screen.findByText("Archived 7 items");
      expect(clear).toHaveBeenLastCalledWith({ action: "drop_all", dateKey: TODAY }, BATCH);

      clear.mockResolvedValueOnce({ batchId: "b-rep-3", count: 7, items: [], endedRepeatCount: 3 });
      await fromMenu("Archive all");
      await screen.findByText("Archived 7 items. 3 of them repeat and won't come back.");

      clear.mockResolvedValueOnce({ batchId: "b-rep-1", count: 7, items: [], endedRepeatCount: 1 });
      await fromMenu("Archive all");
      await screen.findByText("Archived 7 items. 1 of them repeats and won't come back.");
    });
  });

  describe("has a plan", () => {
    const items = [
      planned("Read the mail", { daySlot: "morning", estimatedMinutes: 15 }),
      planned("10:30 Dentist", { meta: { connector: "ics", startTime: "10:30" } }),
      planned("Bake", { daySlot: "evening", estimatedMinutes: 90 }),
      planned("Sweep"),
      planned("Shop", { daySlot: "morning", completedAt: `${TODAY}T08:00:00.000Z` }),
    ];
    const showByTime = () => fireEvent.click(screen.getByRole("radio", { name: "Time of day" }));

    it("in the order of the day, or by time of day", async () => {
      showToday({ scheduledItems: items });
      await screen.findByText("Sweep");
      expect(itemsIn("Plan for today")).toEqual(items.map(({ title }) => title));
      expect(badgesOf("Read the mail")).toBe("Morning~15m");
      expect(badgesOf("Shop")).toBe("");

      showByTime();
      const byTime = () =>
        ["Morning", "Afternoon", "Evening", "Any time", "Done"].map((name) => itemsIn(name));
      expect(byTime()).toEqual([
        ["Read the mail", "10:30 Dentist"],
        [],
        ["Bake"],
        ["Sweep"],
        ["Shop"],
      ]);
      expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
        "Morning~15m",
        "AfternoonNothing yet",
        "Evening~1h 30m",
        "Any time",
        "Done",
      ]);
      expect(badgesOf("Read the mail")).toBe("~15m");

      // It stays like that
      cleanup();
      showToday({ scheduledItems: items });
      await screen.findByText("Sweep");
      expect(byTime()[0]).toEqual(["Read the mail", "10:30 Dentist"]);
    });

    it("sorts timed items chronologically in Time of day view while preserving order in List view (#122)", async () => {
      const mixed = [
        planned("Late sync", { meta: { connector: "ics", startTime: "15:00" } }),
        planned("Dentist", { meta: { startTime: "14:30" } }),
        planned("09:05 Standup", { meta: { connector: "ics", startTime: "09:05" } }),
        planned("Train to Lyon", { meta: { startTime: "08:05" } }),
        planned("Read the mail", { daySlot: "morning" }),
      ];
      showToday({ scheduledItems: mixed });
      await screen.findByText("Dentist");

      // List ("in my order") keeps the exact order and shows clock-time badges
      expect(itemsIn("Plan for today")).toEqual([
        "Late sync",
        "Dentist",
        "09:05 Standup",
        "Train to Lyon",
        "Read the mail",
      ]);
      expect(badgesOf("Dentist")).toBe("14:30");
      expect(badgesOf("09:05 Standup")).toBe("");

      // Time of day places timed items in their matching slot sorted chronologically alongside calendar events
      showByTime();
      expect(itemsIn("Morning")).toEqual(["Read the mail", "Train to Lyon", "09:05 Standup"]);
      expect(itemsIn("Afternoon")).toEqual(["Dentist", "Late sync"]);
      expect(itemsIn("Evening")).toEqual([]);
      expect(itemsIn("Any time")).toEqual([]);
      expect(badgesOf("Dentist")).toBe("14:30");
    });

    it("where every item can get another time", async () => {
      showToday({ scheduledItems: items });
      await screen.findByText("Sweep");
      const choose = (title: string, time: string) => {
        fireEvent.click(button(`Actions for "${title}"`));
        fireEvent.click(screen.getByRole("menuitemradio", { name: time }));
      };
      choose("Sweep", "Afternoon");
      await screen.findByText('Planned "Sweep" for the afternoon');
      expect(update).toHaveBeenLastCalledWith("Sweep", { daySlot: "afternoon" }, BATCH);

      // An event keeps its time, unless someone wants another one
      fireEvent.click(button('Actions for "10:30 Dentist"'));
      const times = () =>
        screen
          .getAllByRole("menuitemradio")
          .map((entry) => [entry.textContent, entry.getAttribute("aria-checked")]);
      expect(times()).toEqual([
        ["Morning", "false"],
        ["Afternoon", "false"],
        ["Evening", "false"],
        ["At 10:30", "true"],
      ]);
      fireEvent.click(button('Actions for "10:30 Dentist"'));
      choose("Bake", "Any time");
      await screen.findByText('Planned "Bake" for any time');
      expect(update).toHaveBeenLastCalledWith("Bake", { daySlot: null }, BATCH);
    });

    it("clears startTime for non-calendar timed items when moved to a slot or dragged to Any time, and avoids showing 'Morning · 14:30'", async () => {
      let capturedOnDrop: ((itemId: string, group: string, toIndex: number) => void) | undefined;
      const realUseGroupDrag = groupDrag.useGroupDrag;
      vi.spyOn(groupDrag, "useGroupDrag").mockImplementation((opts) => {
        capturedOnDrop = opts.onDrop;
        return realUseGroupDrag(opts);
      });
      const reorder = vi.spyOn(api, "reorderTodayItems").mockResolvedValue({ items: [] });

      const mixed = [
        planned("Dentist", { meta: { startTime: "14:30" } }),
        planned("Legacy mixed", { daySlot: "morning", meta: { startTime: "14:30" } }),
        planned("Late sync", {
          daySlot: "morning",
          meta: { connector: "ics", startTime: "15:00" },
        }),
        planned("Calendar call", { meta: { connector: "ics", startTime: "16:00" } }),
      ];
      showToday({ scheduledItems: mixed });
      await screen.findByText("Dentist");

      // Non-calendar item never renders mixed "Morning · 14:30", while a moved calendar event still shows its time
      expect(badgesOf("Legacy mixed")).toBe("Morning");
      expect(badgesOf("Late sync")).toBe("Morning · 15:00");

      // Non-calendar timed item menu offers Any time (not "At 14:30") and clears startTime on selection
      fireEvent.click(button('Actions for "Dentist"'));
      expect(
        screen
          .getAllByRole("menuitemradio")
          .map((entry) => [entry.textContent, entry.getAttribute("aria-checked")]),
      ).toEqual([
        ["Morning", "false"],
        ["Afternoon", "false"],
        ["Evening", "false"],
        ["Any time", "false"],
      ]);
      fireEvent.click(screen.getByRole("menuitemradio", { name: "Any time" }));
      await screen.findByText('Planned "Dentist" for any time');
      expect(update).toHaveBeenLastCalledWith("Dentist", { daySlot: null, startTime: null }, BATCH);

      // Choosing Morning on a non-calendar timed item also clears startTime
      fireEvent.click(button('Actions for "Dentist"'));
      fireEvent.click(screen.getByRole("menuitemradio", { name: "Morning" }));
      await screen.findByText('Planned "Dentist" for the morning');
      expect(update).toHaveBeenLastCalledWith(
        "Dentist",
        { daySlot: "morning", startTime: null },
        BATCH,
      );

      // In Time of day view, dragging non-calendar timed item to Any time calls reorderTodayItems with daySlot: null
      showByTime();
      expect(capturedOnDrop).toBeTypeOf("function");
      act(() => {
        capturedOnDrop?.("Dentist", "any", 0);
      });
      await waitFor(() =>
        expect(reorder).toHaveBeenCalledWith(
          expect.objectContaining({
            dateKey: TODAY,
            moves: expect.arrayContaining([
              expect.objectContaining({ id: "Dentist", daySlot: null }),
            ]),
          }),
          BATCH,
        ),
      );
      await screen.findByText('Planned "Dentist" for any time');

      // Dragging an ICS calendar event to Any time still keeps its calendar time and shows info toast
      const reorderCountBefore = reorder.mock.calls.length;
      act(() => {
        capturedOnDrop?.("Calendar call", "any", 0);
      });
      await screen.findByText('"Calendar call" is at 16:00, so it stays in the afternoon');
      expect(reorder).toHaveBeenCalledTimes(reorderCountBefore);
    });

    it("to add something to", async () => {
      const create = vi.spyOn(api, "createItem").mockImplementation(async (input) => ({
        item: { ...makeItem(input.title), ...input } as Item,
      }));
      showToday();
      await screen.findByText("Nothing planned for today yet.");
      const add = (text: string) => {
        type("Add something for today", text);
        fireEvent.click(button("Add"));
      };
      add("Buy yeast @evening ~20m");
      await waitFor(() =>
        expect(create).toHaveBeenLastCalledWith(
          expect.objectContaining({
            title: "Buy yeast",
            scheduledFor: TODAY,
            daySlot: "evening",
            estimatedMinutes: 20,
          }),
          BATCH,
        ),
      );
      expect(screen.queryByText(/^Added/)).toBeNull();
      // What goes to another day says so
      add("Buy flour tomorrow");
      await screen.findByText('Added "Buy flour" for tomorrow');
      // Clock times parse cleanly and forward startTime
      add("Dentist tomorrow 14:30");
      await waitFor(() =>
        expect(create).toHaveBeenLastCalledWith(
          expect.objectContaining({
            title: "Dentist",
            scheduledFor: TOMORROW,
            startTime: "14:30",
          }),
          BATCH,
        ),
      );
    });

    it("that the keyboard can go through", async () => {
      const copied = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal(
        "navigator",
        Object.create(navigator, { clipboard: { value: { writeText: copied } } }),
      );
      vi.spyOn(api, "getItem").mockResolvedValue({
        item: planned("Read the mail"),
        subtasks: [],
        parent: null,
        blockedBy: [],
        blocking: [],
        comments: [],
      });
      const start = vi
        .spyOn(api, "startFocus")
        .mockResolvedValue({ session: makeFocusSession({ itemId: "Read the mail" }) });
      showToday({ scheduledItems: items });
      await screen.findByText("Sweep");

      press("j");
      press("o");
      expect(onOpenItem).toHaveBeenCalledWith("Read the mail");
      press("d");
      await screen.findByText('Planned "Read the mail" for the afternoon');
      press("y");
      await waitFor(() => expect(copied).toHaveBeenCalledOnce());
      press("f");
      await waitFor(() =>
        expect(start).toHaveBeenCalledWith({ itemId: "Read the mail", plannedMinutes: 25 }, BATCH),
      );
      press("m");
      await screen.findByText('Scheduled "Read the mail" for tomorrow');

      // An event starts from the time that it has
      press("j");
      press("d");
      await screen.findByText('Planned "10:30 Dentist" for the afternoon');
      // It is here already
      const changes = update.mock.calls.length;
      press("t");
      expect(update).toHaveBeenCalledTimes(changes);
      press("x");
      await screen.findByText('Completed "10:30 Dentist"');
    });

    it("where several items can change at once", async () => {
      showToday({ scheduledItems: items });
      await screen.findByText("Sweep");
      expect(screen.queryByRole("checkbox")).toBeNull();
      fireEvent.click(button("Select"));
      fireEvent.click(screen.getByRole("checkbox", { name: 'Select "Sweep"' }));
      const bar = screen.getByRole("region", { name: "Bulk actions" });
      expect(within(bar).getByText("1 selected")).toBeTruthy();
    });
  });

  describe("lets the user pick items for the day", () => {
    beforeEach(() => {
      Element.prototype.scrollIntoView ??= () => {};
      find.mockResolvedValue({
        ...itemPage([
          makeItem("Paint the fence", { priority: "high" }),
          makeItem("Learn a song", { waitingOn: "date" }),
          makeItem("Oil the gate"),
        ]),
        activeBlockerCounts: { "Paint the fence": 2 },
      });
    });
    const picker = (day = "today") =>
      screen.findByRole("region", { name: `Items to add for ${day}` });

    it("from everything that has no day yet", async () => {
      showToday();
      await screen.findByText("Nothing planned for today yet.");
      press("p");
      const list = await picker();
      await within(list).findByText("Oil the gate");
      expect(button("Plan the day").getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(screen.getByLabelText("Search items without a day"));
      expect(find).toHaveBeenLastCalledWith(
        expect.objectContaining({
          unscheduled: true,
          topLevelOnly: true,
          includeCompleted: false,
          urgentFirst: true,
        }),
      );
      // What can't start yet comes last, as urgent as it may be
      expect(itemsIn("Items to add for today")).toEqual([
        "Learn a song",
        "Oil the gate",
        "Paint the fence",
      ]);

      fireEvent.click(button('Add "Oil the gate" to the plan'));
      await screen.findByText('Added "Oil the gate" to the plan');
      expect(update).toHaveBeenLastCalledWith("Oil the gate", { scheduledFor: TODAY }, BATCH);
      // Core clears waitingOn="date" once the item gets a day
      fireEvent.click(button('Add "Learn a song" to the plan'));
      await screen.findByText('Added "Learn a song" to the plan');
      expect(update).toHaveBeenLastCalledWith("Learn a song", { scheduledFor: TODAY }, BATCH);

      fireEvent.click(button("Done"));
      expect(screen.queryByRole("region", { name: "Items to add for today" })).toBeNull();
    });

    it("with a time, on another day too", async () => {
      window.localStorage.setItem("b4work-today-mode", JSON.stringify("time"));
      showToday();
      fireEvent.click(button("Next day"));
      await screen.findByText("Nothing planned for tomorrow yet.");
      fireEvent.click(button("Pick from your items"));
      await within(await picker("tomorrow")).findByText("Oil the gate");
      fireEvent.click(button('Plan "Oil the gate" for the morning'));
      await screen.findByText('Added "Oil the gate" to the plan');
      expect(update).toHaveBeenLastCalledWith(
        "Oil the gate",
        { scheduledFor: TOMORROW, daySlot: "morning" },
        BATCH,
      );
    });

    it("by name, or by where they are", async () => {
      showToday({}, { spaces: [makeSpace("garden", "Garden")] });
      await screen.findByText("Nothing planned for today yet.");
      fireEvent.click(button("Plan the day"));
      await within(await picker()).findByText("Oil the gate");
      const from = screen.getByLabelText("Show items from") as HTMLSelectElement;
      expect([...from.options].map((option) => option.text)).toEqual([
        "Everything",
        "Urgent and high priority",
        "Intake",
        "Garden",
      ]);

      find.mockResolvedValue(itemPage([]));
      fireEvent.change(from, { target: { value: "garden" } });
      await screen.findByText("No items without a day match this.");
      expect(find).toHaveBeenLastCalledWith(expect.objectContaining({ spaceId: "garden" }));
      type("Search items without a day", " gate ");
      await waitFor(() =>
        expect(find).toHaveBeenLastCalledWith(
          expect.objectContaining({ spaceId: "garden", titleContains: "gate" }),
        ),
      );
    });
  });

  describe("keeps the time that someone focused", () => {
    const openMenu = async (entry: string) => {
      fireEvent.click(await findButton("Focus"));
      fireEvent.click(screen.getByRole("menuitem", { name: entry }));
    };

    it("with a timer of any length", async () => {
      const start = vi
        .spyOn(api, "startFocus")
        .mockResolvedValue({ session: makeFocusSession({ plannedMinutes: 50 }) });
      showToday();
      await openMenu("For 50 minutes");
      await waitFor(() => expect(start).toHaveBeenLastCalledWith({ plannedMinutes: 50 }, BATCH));

      await openMenu("Another length…");
      const dialog = screen.getByRole("dialog", { name: "Focus for how long?" });
      type("Minutes", "15");
      type("What do you want to focus on? (optional)", " Sketch the menu ");
      fireEvent.click(within(dialog).getByRole("button", { name: "Start" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(start).toHaveBeenLastCalledWith(
        { plannedMinutes: 15, label: "Sketch the menu" },
        BATCH,
      );
    });

    it("or by hand, for the day that shows", async () => {
      const log = vi
        .spyOn(api, "logManualFocus")
        .mockRejectedValueOnce(new Error("Try fewer minutes"));
      showToday({}, { spaces: [makeSpace("garden", "Garden")] });
      press("[");
      await screen.findByText("Nothing was planned for yesterday.");
      await openMenu("Add time by hand…");
      const dialog = screen.getByRole("dialog", { name: "Add focus time" });
      expect(within(dialog).getByLabelText<HTMLInputElement>("Day").value).toBe("2026-12-21");
      type("What did you focus on? (optional)", "Weeding");
      type("Minutes", "40");
      type("Space", "garden");
      const add = () => fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
      add();
      // It stays open, so that nothing has to be typed again
      expect((await within(dialog).findByRole("alert")).textContent).toBe("Try fewer minutes");
      log.mockResolvedValue({ session: makeFocusSession({ status: "completed" }) });
      add();
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(log).toHaveBeenLastCalledWith(
        { dateKey: "2026-12-21", actualMinutes: 40, spaceId: "garden", label: "Weeding" },
        BATCH,
      );
    });

    it("in a list, where it can be deleted", async () => {
      vi.mocked(api.getFocus).mockResolvedValue({
        dateKey: TODAY,
        active: null,
        sessions: [
          makeFocusSession({
            id: "first",
            itemId: "Write the menu",
            label: "Write the menu",
            status: "completed",
            actualMinutes: 25,
            note: "Soups are done",
          }),
          makeFocusSession({ id: "stopped", status: "canceled" }),
        ],
        todayMinutes: 25,
        todaySessionsCount: 1,
      });
      const remove = vi.spyOn(api, "deleteFocus").mockResolvedValue({ deleted: true });
      showToday();
      const log = (await screen.findByText("25m of focus in 1 session")).closest(
        "details",
      ) as HTMLElement;
      expect(within(log).getByText("Soups are done")).toBeTruthy();
      fireEvent.click(within(log).getByRole("button", { name: "Write the menu" }));
      expect(onOpenItem).toHaveBeenCalledWith("Write the menu");
      fireEvent.click(
        within(log).getByRole("button", { name: "Remove 25m of focus: Write the menu" }),
      );
      await waitFor(() => expect(remove).toHaveBeenCalledWith("first", BATCH));
      fireEvent.click(await findButton("Undo"));
      await waitFor(() => expect(undo).toHaveBeenCalledWith(remove.mock.calls[0]?.[1]?.batchId));
    });
  });

  describe("shows what waits for the user", () => {
    it("and offers agents only where they are on", async () => {
      const { modules } = makeBootstrap();
      const withAgents = (effectiveEnabled: boolean): BootstrapPayload["modules"] =>
        modules.map((module) =>
          module.manifest.id === "agents"
            ? { ...module, globalMode: "per_space", effectiveEnabled }
            : module,
        );
      showToday(
        {
          needsMeItems: [
            makeItem("Review the code", { spaceId: "work", waitingOn: "me" }),
            makeItem("Choose a gift", { spaceId: "family", waitingOn: "me" }),
            makeItem("Pick a color", { waitingOn: "me" }),
          ],
        },
        {
          modules: withAgents(false),
          spaces: [
            makeSpace("work", "Work", { modules: withAgents(true) }),
            makeSpace("family", "Family", { modules: withAgents(false) }),
          ],
        },
      );
      await screen.findByText("Review the code");
      const canGoToAgent = (title: string) => {
        const menu = button(`Actions for "${title}"`);
        fireEvent.click(menu);
        const entry = screen.queryByRole("menuitem", { name: "Hand to an agent" });
        fireEvent.click(menu);
        return entry !== null;
      };
      expect(["Review the code", "Choose a gift", "Pick a color"].map(canGoToAgent)).toEqual([
        true,
        false,
        false,
      ]);
      fireEvent.click(button('Reply to "Choose a gift"'));
      expect(screen.queryByRole("button", { name: "Reply to the agent" })).toBeNull();
      expect(button("Reply")).toBeTruthy();
    });

    it("and can finish it with a reply", async () => {
      const item = makeItem("Approve the menu", { waitingOn: "me", version: 3 });
      const reply = vi.spyOn(api, "replyToItem").mockResolvedValue({
        item: { ...item, waitingOn: null, completedAt: `${TODAY}T12:00:00.000Z`, version: 4 },
        comment: {} as ItemComment,
        batchId: "reply",
      });
      showToday({ needsMeItems: [item] });
      fireEvent.click(await findButton('Reply to "Approve the menu"'));
      fireEvent.change(screen.getByRole("textbox", { name: 'Reply to "Approve the menu"' }), {
        target: { value: "Looks good" },
      });
      fireEvent.click(button("Reply and finish"));
      await waitFor(() =>
        expect(reply).toHaveBeenCalledWith("Approve the menu", {
          body: "Looks good",
          handback: "complete",
          expectedVersion: 3,
        }),
      );
    });
  });

  describe("has the habits of the day", () => {
    const run = {
      habit: { id: "run", title: "Go for a run", color: "#10b981", targetPerWeek: 3 },
      completedToday: false,
      completedThisWeek: 2,
      daysToSpare: 4,
      weeksInARow: 0,
    };

    it("to tick off", async () => {
      vi.mocked(api.listHabits).mockResolvedValue({ habits: [run] } as never);
      const log = vi.spyOn(api, "logHabit").mockResolvedValue({ entry: {} } as never);
      showToday();
      const habit = await findButton(/^Go for a run/);
      expect(habit.textContent).toBe("Go for a run2 of 3");
      expect(habit.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(habit);
      await waitFor(() =>
        expect(log).toHaveBeenCalledWith({ habitId: "run", completed: true, dateKey: TODAY }),
      );
    });

    it("and doesn't say that there are none when it could not load them", async () => {
      vi.mocked(api.listHabits).mockRejectedValueOnce(new TypeError("Failed to fetch"));
      showToday();
      await screen.findByText("Could not load your habits.");
      expect(screen.queryByText(/No habits yet/)).toBeNull();
      fireEvent.click(button("Try again"));
      await screen.findByText(/No habits yet/);
    });

    it("hides paused habits and logs numeric amounts with + and text input (#97, #126)", async () => {
      const pushups = {
        habit: {
          id: "pushups",
          title: "Push-ups",
          color: "#10b981",
          targetPerWeek: 5,
          dailyTarget: 30,
          unit: "push-ups",
          breaks: [],
        },
        completedToday: false,
        valueToday: 10,
        completedThisWeek: 1,
        targetThisWeek: 4,
        daysToSpare: 2,
        weeksInARow: 0,
        onBreak: false,
      };
      const paused = {
        habit: {
          id: "meditate",
          title: "Meditate",
          color: "#6366f1",
          targetPerWeek: 7,
          dailyTarget: null,
          unit: "",
          breaks: [{ from: TODAY, to: null }],
        },
        completedToday: false,
        completedThisWeek: 0,
        targetThisWeek: 0,
        daysToSpare: null,
        weeksInARow: 4,
        onBreak: true,
        activeBreak: { from: TODAY, to: null },
      };
      vi.mocked(api.listHabits).mockResolvedValue({ habits: [pushups, paused] } as never);
      const log = vi.spyOn(api, "logHabit").mockResolvedValue({ entry: {} } as never);
      showToday();

      // Paused habit is hidden on Today; numeric habit shows "10 of 30 push-ups"
      await screen.findByText("10 of 30 push-ups");
      expect(screen.queryByText("Meditate")).toBeNull();

      // Typing 20 into the input and clicking "+" logs 30 (completing the goal!)
      const input = screen.getByRole<HTMLInputElement>("textbox", {
        name: "Add amount for Push-ups",
      });
      fireEvent.change(input, { target: { value: "20" } });
      fireEvent.click(button("Add to Push-ups"));
      await waitFor(() =>
        expect(log).toHaveBeenCalledWith({
          habitId: "pushups",
          dateKey: TODAY,
          value: 30,
        }),
      );
    });
  });

  describe("backup copy problems", () => {
    it("shows a notice on Today with a link to Backups when copies have failed for more than a day", async () => {
      showToday(
        {},
        {
          backupCopyProblem: {
            since: "2026-12-20T09:00:00.000Z",
            message: "The folder for backup copies is gone.",
          },
        },
      );
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("Backup copies haven't worked since");
      expect(alert.textContent).toContain("The folder for backup copies is gone.");
      expect(within(alert).getByText("Open Backups")).toBeTruthy();
    });

    it("stays quiet when backup copies are healthy", async () => {
      showToday({}, { backupCopyProblem: null });
      await screen.findByRole("heading", { name: "Today" });
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("shows a notice on Today when local backups have failed for more than a day", async () => {
      showToday(
        {},
        {
          backupProblem: {
            since: "2026-12-20T09:00:00.000Z",
            message: "the disk is full",
            corrupt: false,
            lastGoodBackup: {
              filename: "b4work-2026-12-20-090000.sqlite",
              createdAt: "2026-12-20T09:00:00.000Z",
            },
          },
        },
      );
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("B4Work couldn't make a backup since");
      expect(alert.textContent).toContain("the disk is full.");
      expect(within(alert).getByText("Open Backups")).toBeTruthy();
    });

    it("shows an immediate damaged-database alert with last good backup date and direct restore even when Today fails to load", async () => {
      const lastGoodAt = "2026-12-21T08:00:00.000Z";
      vi.spyOn(api, "verifyBackup").mockResolvedValue({
        verification: {
          ok: true,
          filePath: "b4work-2026-12-21-080000.sqlite",
          sizeBytes: 500_000,
          integrityOk: true,
          foreignKeysOk: true,
          fts5Ok: true,
          schemaValid: true,
          counts: {
            spaces: 2,
            items: 10,
            pages: 3,
            habits: 1,
            cycles: 0,
            standingOrders: 0,
            focusSessions: 0,
            events: 50,
          },
          errors: [],
        },
      });

      showToday(
        {},
        {
          backupProblem: {
            since: "2026-12-22T09:00:00.000Z",
            message: "the database is damaged",
            corrupt: true,
            lastGoodBackup: {
              filename: "b4work-2026-12-21-080000.sqlite",
              createdAt: lastGoodAt,
            },
          },
        },
      );
      vi.mocked(api.getTodaySummary).mockRejectedValue(
        new ApiError("Your B4Work database is damaged.", 500, "DATABASE_CORRUPT", {
          corrupt: true,
          lastGoodBackup: {
            filename: "b4work-2026-12-21-080000.sqlite",
            createdAt: lastGoodAt,
          },
        }),
      );

      const alerts = await screen.findAllByRole("alert");
      const mainAlert = alerts[0];
      expect(mainAlert?.textContent).toContain("Your B4Work database is damaged");
      expect(mainAlert?.textContent).toContain(formatMoment(lastGoodAt));
      fireEvent.click(screen.getByRole("button", { name: "Restore last good backup" }));
      const dialog = await screen.findByRole("dialog", {
        name: `Go back to ${formatMoment(lastGoodAt)}?`,
      });
      expect(
        await within(dialog).findByText(
          "This backup has 2 Spaces, 10 items, 3 pages, and 1 habit.",
        ),
      ).toBeTruthy();
    });

    it("offers restoring the last good backup when Today itself fails with DATABASE_CORRUPT", async () => {
      const lastGoodAt = "2026-12-21T08:00:00.000Z";
      vi.mocked(api.getTodaySummary).mockRejectedValueOnce(
        new ApiError("Your B4Work database is damaged.", 500, "DATABASE_CORRUPT", {
          corrupt: true,
          lastGoodBackup: {
            filename: "b4work-2026-12-21-080000.sqlite",
            createdAt: lastGoodAt,
          },
        }),
      );
      showToday({}, { backupProblem: null });
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain(
        "Could not load this day because your B4Work database is damaged.",
      );
      expect(alert.textContent).toContain(formatMoment(lastGoodAt));
      expect(within(alert).getByRole("button", { name: "Restore last good backup" })).toBeTruthy();
      expect(within(alert).getByText("Open Backups")).toBeTruthy();
    });

    it("shows a notice on Today with a link to Connections when GitHub sync has failed for more than a day", async () => {
      showToday(
        {},
        {
          githubSyncProblem: {
            since: "2026-12-20T09:00:00.000Z",
            message: "GitHub can't be reached. B4Work tries again in 15 minutes.",
          },
        },
      );
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("GitHub sync hasn't worked since");
      expect(alert.textContent).toContain(
        "GitHub can't be reached. B4Work tries again in 15 minutes.",
      );
      expect(within(alert).getByText("Open Connections")).toBeTruthy();
    });
  });

  describe("large lists past display limits (#178)", () => {
    it("shows X of Y headings, keeps urgent/upcoming due items visible above a collapsed overdue group, and links to full views", async () => {
      const needsMe = Array.from({ length: 50 }, (_, i) =>
        makeItem(`Waiting ${i}`, { waitingOn: "me" }),
      );
      const urgentTomorrow = makeItem("Urgent bill for tomorrow", {
        priority: "urgent",
        dueAt: `${TOMORROW}T23:59:59.000Z`,
      });
      const overdue = Array.from({ length: 29 }, (_, i) =>
        makeItem(`Overdue ${i}`, { dueAt: "2026-11-01T23:59:59.000Z" }),
      );
      const rollover = Array.from({ length: 200 }, (_, i) =>
        makeItem(`Earlier ${i}`, { scheduledFor: SATURDAY }),
      );
      const scheduled = Array.from({ length: 200 }, (_, i) => planned(`Today ${i}`));

      showToday({
        needsMeItems: needsMe,
        needsMeTotal: 63,
        dueItems: [urgentTomorrow, ...overdue],
        dueTotal: 46,
        overdueCount: 45,
        rolloverItems: rollover,
        rolloverTotal: 230,
        scheduledItems: scheduled,
        scheduledTotal: 320,
        scheduledOpenTotal: 320,
        scheduledDoneTotal: 0,
      });

      await screen.findByText("Urgent bill for tomorrow");
      expect(sections()).toContain("Needs me50 of 63");
      expect(sections()).toContain("Due soon30 of 46");
      expect(sections()).toContain("Left from earlier200 of 230");
      expect(sections()).toContain("Plan for today200 of 320");
      expect(screen.getByText("Show all 63")).toBeTruthy();
      expect(screen.getByText("45 overdue (showing 29)")).toBeTruthy();
      expect(screen.getByText("Open Overdue")).toBeTruthy();
      expect(screen.getByText("Show 200 of 230")).toBeTruthy();
      expect(screen.getByText("Showing 200 of 320 planned for today")).toBeTruthy();
    });
  });

  describe("multi-day events, honest effort totals, and day capacity (#106)", () => {
    it("labels ongoing multi-day events as day N of M and calls out unestimated items", async () => {
      showToday({
        scheduledItems: [
          makeItem("Trip to the coast", {
            scheduledFor: "2026-12-21",
            meta: { connector: "ics", allDay: true, endDate: "2026-12-25" },
          }),
          planned("Read chapter 2", { estimatedMinutes: 60 }),
          planned("Sheet 2", { estimatedMinutes: null }),
        ],
      });

      await screen.findByText("Trip to the coast (day 2 of 5)");
      const headerSummary = screen.getByText(/0 of 3 done/).textContent;
      expect(headerSummary).toBe(
        "Tue, Dec 22 · 0 of 3 done · ~1h to do, and 1 without an estimate",
      );
    });

    it("counts unscheduled due-today items and warns in amber on Today and Plan the day when over daily capacity", async () => {
      const heavy = Array.from({ length: 6 }, (_, i) =>
        planned(`Block ${i + 1}`, { estimatedMinutes: 150 }),
      );
      const dueForm = makeItem("Tax form", {
        scheduledFor: null,
        dueAt: `${TODAY}T23:59:59.000Z`,
        estimatedMinutes: 150,
      });

      showToday(
        {
          scheduledItems: heavy,
          dueItems: [dueForm],
        },
        { dailyCapacityMinutes: 360 },
      );

      // 6 x 2h 30m planned + 2h 30m unscheduled due = 17h 30m, exceeding 6h capacity
      const overEl = await waitFor(() => {
        const el = document.querySelector<HTMLElement>("[data-over-capacity='true']");
        if (!el) throw new Error("expected over-capacity warning in TodayHeader");
        return el;
      });
      expect(overEl.textContent).toBe("~17h 30m, of 6h");

      // Opening "Plan the day" also displays the amber over-capacity status right inside the picker
      fireEvent.click(button("Plan the day"));
      const pickerStatus = await waitFor(() => {
        const el = document.querySelector<HTMLElement>("[data-plan-effort]");
        if (!el) throw new Error("expected plan effort status bar");
        return el;
      });
      expect(pickerStatus.getAttribute("data-over-capacity")).toBe("true");
      expect(pickerStatus.textContent).toContain("~17h 30m, of 6h");
    });

    it("counts unscheduled waitingOn='me' items due on future days in TodayHeader and PlanPicker (#284)", async () => {
      const tomorrowWaiting = makeItem("Approve vendor quote", {
        waitingOn: "me",
        scheduledFor: null,
        dueAt: `${TOMORROW}T23:59:59.000Z`,
        estimatedMinutes: 120,
      });

      showToday(
        {
          dateKey: TOMORROW,
          needsMeItems: [tomorrowWaiting],
          dueItems: [tomorrowWaiting],
          scheduledItems: [planned("Draft memo", { scheduledFor: TOMORROW, estimatedMinutes: 60 })],
        },
        { dailyCapacityMinutes: 150 },
        TOMORROW,
      );

      const overEl = await waitFor(() => {
        const el = document.querySelector<HTMLElement>("[data-over-capacity='true']");
        if (!el) throw new Error("expected over-capacity warning on tomorrow");
        return el;
      });
      expect(overEl.textContent).toBe("~3h, of 2h 30m");

      fireEvent.click(button("Plan the day"));
      const pickerStatus = await waitFor(() => {
        const el = document.querySelector<HTMLElement>("[data-plan-effort]");
        if (!el) throw new Error("expected plan effort status bar on tomorrow");
        return el;
      });
      expect(pickerStatus.getAttribute("data-over-capacity")).toBe("true");
      expect(pickerStatus.textContent).toContain("~3h, of 2h 30m");
    });

    it("uses canonical today+6 for byDueDate 'Due in the next 7 days' and effective endDate for bySchedule (#284)", () => {
      const day7 = makeItem("Day seven", { dueAt: "2026-12-28T23:59:59.000Z" });
      const day8 = makeItem("Day eight", { dueAt: "2026-12-29T23:59:59.000Z" });
      const dueSections = splitIntoSections([day7, day8], byDueDate(TODAY));
      expect(dueSections.find((s) => s.key === "due:week")?.items.map((i) => i.id)).toEqual([
        day7.id,
      ]);
      expect(dueSections.find((s) => s.key === "due:later")?.items.map((i) => i.id)).toEqual([
        day8.id,
      ]);

      const ongoing = makeItem("Conference", {
        scheduledFor: "2026-12-20",
        meta: { endDate: "2026-12-25" },
      });
      const finishedSpan = makeItem("Old trip", {
        scheduledFor: "2026-12-18",
        meta: { endDate: "2026-12-21" },
      });
      const schedSections = splitIntoSections([ongoing, finishedSpan], bySchedule(TODAY));
      expect(schedSections.find((s) => s.key === "schedule:today")?.items.map((i) => i.id)).toEqual(
        [ongoing.id],
      );
      expect(
        schedSections.find((s) => s.key === "schedule:earlier")?.items.map((i) => i.id),
      ).toEqual([finishedSpan.id]);
    });
  });

  describe("international keyboard shortcuts (#112)", () => {
    const heading = () => screen.getByRole("heading", { level: 1 }).textContent;

    it("steps between days with Shift+Arrow, German/French Option/AltGr brackets, and Russian keys", async () => {
      showToday();
      await screen.findByRole("heading", { level: 1 });
      expect(heading()).toBe("Today");

      // Universal secondary shortcuts: Shift+ArrowLeft / Shift+ArrowRight
      fireEvent.keyDown(document.body, { key: "ArrowRight", shiftKey: true });
      await waitFor(() => expect(heading()).toBe("Tomorrow"));
      // Plain ArrowLeft without Shift does nothing
      fireEvent.keyDown(document.body, { key: "ArrowLeft" });
      expect(heading()).toBe("Tomorrow");
      fireEvent.keyDown(document.body, { key: "ArrowLeft", shiftKey: true });
      await waitFor(() => expect(heading()).toBe("Today"));

      // German Mac Option+5 / Option+6
      vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh)" });
      fireEvent.keyDown(document.body, { key: "[", code: "Digit5", altKey: true });
      await waitFor(() => expect(heading()).toBe("Yesterday"));
      fireEvent.keyDown(document.body, { key: "]", code: "Digit6", altKey: true });
      await waitFor(() => expect(heading()).toBe("Today"));

      // French Mac Option+Shift+5 / Option+Shift+°
      fireEvent.keyDown(document.body, { key: "]", code: "Minus", altKey: true, shiftKey: true });
      await waitFor(() => expect(heading()).toBe("Tomorrow"));
      fireEvent.keyDown(document.body, { key: "[", code: "Digit5", altKey: true, shiftKey: true });
      await waitFor(() => expect(heading()).toBe("Today"));

      // German Windows AltGr+8 / AltGr+9 (Ctrl+Alt)
      vi.stubGlobal("navigator", { platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0)" });
      fireEvent.keyDown(document.body, { key: "[", code: "Digit8", ctrlKey: true, altKey: true });
      await waitFor(() => expect(heading()).toBe("Yesterday"));
      fireEvent.keyDown(document.body, { key: "]", code: "Digit9", ctrlKey: true, altKey: true });
      await waitFor(() => expect(heading()).toBe("Today"));

      // Russian BracketLeft/BracketRight (х/ъ) and KeyP (з) for Plan the day
      fireEvent.keyDown(document.body, { key: "ъ", code: "BracketRight" });
      await waitFor(() => expect(heading()).toBe("Tomorrow"));
      fireEvent.keyDown(document.body, { key: "х", code: "BracketLeft" });
      await waitFor(() => expect(heading()).toBe("Today"));
      fireEvent.keyDown(document.body, { key: "з", code: "KeyP" });
      await waitFor(() =>
        expect(button("Plan the day").getAttribute("aria-expanded")).toBe("true"),
      );

      // Shift+Arrow inside an editable input never hijacks text selection
      const input = document.createElement("input");
      document.body.append(input);
      try {
        input.focus();
        fireEvent.keyDown(input, { key: "ArrowRight", shiftKey: true });
        expect(heading()).toBe("Today");
      } finally {
        input.remove();
      }
    });
  });
});
