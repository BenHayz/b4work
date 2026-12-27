import type { CreateItemInput, SpaceWithMeta } from "@b4work/contracts";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { useSpaceFilters } from "../modules/board/useSpaceFilters.ts";
import CalendarView from "../modules/calendar/CalendarView.tsx";
import SpaceCalendarView from "../modules/calendar/SpaceCalendarView.tsx";
import { periodOf, stepTo } from "../modules/calendar/days.ts";
import { TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

let server: RealServer;
let houseId: string;

beforeEach(async () => {
  server = await startServer();
  await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
  houseId = (await api.createSpace({ name: "House", template: "project" })).space.id;
});

afterEach(async () => {
  cleanup();
  await server.stop();
  localStorage.clear();
  vi.restoreAllMocks();
  resetItemMutationStateForTests();
});

const add = async (title: string, input: Partial<CreateItemInput> = {}) =>
  (await api.createItem({ title, spaceId: houseId, ...input })).item;
const due = (dateKey: string) => `${dateKey}T23:59:59.000Z`;
const weekly = { frequency: "weekly", interval: 1, from: "scheduled" } as const;

/** What the server has for the item with this title. */
async function saved(title: string) {
  const { items } = await api.listItems({ titleContains: title, includeCompleted: true });
  const [item] = items;
  if (!item) throw new Error(`There is no "${title}"`);
  return item;
}

async function open(address = "/calendar") {
  const bootstrap = await api.getBootstrap(TODAY);
  const onOpenItem = vi.fn();
  const module = bootstrap.modules.find(({ manifest }) => manifest.id === "calendar");
  if (!module) throw new Error("There is no calendar");
  const shown = showAt(
    address,
    <CalendarView bootstrap={bootstrap} moduleState={module} onOpenItem={onOpenItem} />,
  );
  await screen.findByRole("heading", { level: 1 });
  await loaded();
  return { ...shown, onOpenItem, where: () => shown.history.location.search };
}

/** The line below the name of the month says something once the items are there. */
const facts = () => screen.getByRole("heading", { level: 1 }).parentElement?.nextElementSibling;
const loaded = () => waitFor(() => expect(facts()?.textContent).not.toBe(""));

const day = (dateKey: string) => {
  const found = document.querySelector<HTMLElement>(`[data-date-key="${dateKey}"]`);
  if (!found) throw new Error(`${dateKey} isn't on the calendar`);
  return found;
};
/** What a day has, with what only a screen reader or the looks say about it. */
const on = (dateKey: string) =>
  within(day(dateKey))
    .queryAllByRole("listitem")
    .map((row) => row.querySelector("[data-stop]")?.textContent);
const click = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole("button", { name }));
const choose = async (name: string) => {
  await click("More for the calendar");
  fireEvent.click(screen.getByRole("menuitem", { name }));
};
const title = (dateKey: string, name: string) =>
  within(day(dateKey)).getByRole("button", { name: new RegExp(`^${name}`) });

describe("a month or a week", () => {
  it("is made of whole weeks from Monday to Sunday", () => {
    const december = periodOf("month", "2026-12-22");
    expect([december.weeks.length, december.from, december.to]).toEqual([
      5,
      "2026-11-30",
      "2027-01-03",
    ]);
    expect(december.has("2026-11-30")).toBe(false);
    expect(december.has("2026-12-31")).toBe(true);
    // Six weeks touch this month, and only four touch that one
    expect(periodOf("month", "2027-05-31").weeks).toHaveLength(6);
    expect(periodOf("month", "2027-02-01").weeks).toHaveLength(4);
    const week = periodOf("week", "2027-01-02");
    expect([week.from, week.to]).toEqual(["2026-12-28", "2027-01-03"]);
  });

  it("leads to the one before and after, and to today when it is in there", () => {
    expect(stepTo("month", "2027-01-31", 1, TODAY)).toBe("2027-02-01");
    expect(stepTo("month", "2027-01-31", -1, TODAY)).toBe(TODAY);
    expect(stepTo("month", TODAY, -1, TODAY)).toBe("2026-11-01");
    expect(stepTo("week", TODAY, 1, TODAY)).toBe("2026-12-28");
    expect(stepTo("week", "2026-12-28", -1, TODAY)).toBe(TODAY);
  });
});

describe("the calendar", () => {
  it("has every item on the day it is planned for and on the day it is due", async () => {
    await add("Any time", { scheduledFor: TODAY });
    await add("In the evening", { scheduledFor: TODAY, daySlot: "evening" });
    await add("In the morning", { scheduledFor: TODAY, daySlot: "morning" });
    await add("Planned and due", { scheduledFor: TODAY, dueAt: due(TODAY) });
    await add("Late", { dueAt: due("2026-12-21") });
    await add("Later", { scheduledFor: "2026-12-23", dueAt: due("2027-01-02") });
    await add("Without a day");
    const gone = await add("Archived", { scheduledFor: TODAY });
    await api.updateItem(gone.id, { archivedAt: new Date().toISOString() });
    const done = await add("Already done", { scheduledFor: TODAY, dueAt: due("2026-12-25") });
    await api.updateItem(done.id, { completedAt: new Date().toISOString() });
    await open();
    // A full day keeps some of them back
    await click(/^Show \d more for today$/);
    expect(on(TODAY)).toEqual([
      "Planned and due, due",
      "In the morning",
      "In the evening",
      "Any time",
      "Already done",
    ]);
    expect(on("2026-12-21")).toEqual(["Late, overdue"]);
    expect(on("2026-12-23")).toEqual(["Later"]);
    // The last week shows some days of the next month too
    expect(on("2027-01-02")).toEqual(["Later, due"]);
    // Nothing is due any more once it is done
    expect(on("2026-12-25")).toEqual([]);
    expect(facts()?.textContent).toBe("1 of 7 done");
  });

  it("shows on which days an item comes back, unless someone hides that", async () => {
    await add("Water the plants", { scheduledFor: TODAY, repeatRule: weekly });
    const filter = await add("Clean the filter", {
      scheduledFor: "2026-12-23",
      repeatRule: { ...weekly, from: "completion" },
    });
    await open();
    expect(on(TODAY)).toEqual(["Water the plants"]);
    expect(on("2026-12-29")).toEqual(["Water the plants, comes back"]);
    // Nobody knows yet when this one comes back
    expect(on("2026-12-30")).toEqual([]);
    expect(facts()?.textContent).toBe("0 of 2 done");
    // They are not there yet, so nobody can mark or move them
    const next = within(day("2026-12-29"));
    expect(next.queryByRole("button", { name: /^Mark/ })).toBeNull();
    fireEvent.keyDown(title("2026-12-29", "Water"), { key: "ArrowRight", shiftKey: true });

    await choose("Hide repeats to come");
    expect(on("2026-12-29")).toEqual([]);
    await choose("Show repeats to come");
    expect(on("2026-12-29")).toEqual(["Water the plants, comes back"]);

    // Once it is done, the next one is real
    await click('Mark "Water the plants" as complete');
    await waitFor(() => expect(on("2026-12-29")).toEqual(["Water the plants"]));
    expect((await saved("Clean the filter")).scheduledFor).toBe(filter.scheduledFor);
  });

  it("loads all items of a month, however many there are", async () => {
    // As if the server sent one item at a time
    const listItems = api.listItems.bind(api);
    vi.spyOn(api, "listItems").mockImplementation(async (params) =>
      params?.scheduledFrom ? listItems({ ...params, limit: 1 }) : listItems(params),
    );
    for (const name of ["First", "Second", "Third"]) await add(name, { scheduledFor: TODAY });
    await open();
    expect(on(TODAY).sort()).toEqual(["First", "Second", "Third"]);
  });

  it("says when it can't load, and tries again", async () => {
    await add("Call the bank", { scheduledFor: TODAY });
    server.answerInstead = (request) =>
      request.includes("scheduledFrom=")
        ? Response.json({ error: "The disk is full" }, { status: 500 })
        : undefined;
    const bootstrap = await api.getBootstrap(TODAY);
    showAt(
      "/calendar",
      <CalendarView
        bootstrap={bootstrap}
        moduleState={bootstrap.modules[0] as never}
        onOpenItem={() => {}}
      />,
    );
    await screen.findByText("Could not load everything on the calendar.");
    server.answerInstead = null;
    await click("Try again");
    await waitFor(() => expect(on(TODAY)).toEqual(["Call the bank"]));
  });

  it("hides what is done, and what belongs to another Space", async () => {
    const work = (await api.createSpace({ name: "Work", template: "project" })).space;
    const quiet = (await api.createSpace({ name: "Quiet", template: "project" })).space;
    await api.setModule("calendar", { spaceId: quiet.id, enabled: false });
    await add("Paint", { scheduledFor: TODAY });
    await add("Meeting", { scheduledFor: TODAY, spaceId: work.id });
    await add("Alone", { scheduledFor: TODAY, spaceId: null });
    await add("In a Space without a calendar", { scheduledFor: TODAY, spaceId: quiet.id });
    const done = await add("Done", { scheduledFor: "2026-12-23" });
    await api.updateItem(done.id, { completedAt: new Date().toISOString() });
    await open();
    expect(on(TODAY).sort()).toEqual(["Alone", "Meeting", "Paint"]);
    await choose("Hide completed items");
    expect(on("2026-12-23")).toEqual([]);

    const places = screen.getByLabelText<HTMLSelectElement>("Show items from");
    expect([...places.options].map(({ text }) => text)).toEqual([
      "All Spaces",
      "House",
      "Work",
      "No Space",
    ]);
    fireEvent.change(places, { target: { value: work.id } });
    await waitFor(() => expect(on(TODAY)).toEqual(["Meeting"]));
    fireEvent.change(places, { target: { value: "none" } });
    await waitFor(() => expect(on(TODAY)).toEqual(["Alone"]));
  });
});

describe("a day", () => {
  it("adds one item after the other, with what someone types about them", async () => {
    const { where } = await open();
    expect(facts()?.textContent).toBe("Nothing planned yet. Click a day to add something.");
    fireEvent.click(day("2026-12-24"));
    const field = () => screen.getByLabelText<HTMLInputElement>("New item for Thu, Dec 24");
    expect(document.activeElement).toBe(field());
    const type = (value: string) => {
      fireEvent.change(field(), { target: { value } });
      fireEvent.submit(field());
    };
    type("Wrap the presents !high ~45m @evening #House");
    await waitFor(() => expect(on("2026-12-24")).toEqual(["Wrap the presents"]));
    expect(await saved("Wrap the presents")).toMatchObject({
      spaceId: houseId,
      priority: "high",
      estimatedMinutes: 45,
      daySlot: "evening",
      scheduledFor: "2026-12-24",
    });
    expect(field().value).toBe("");
    expect(facts()?.textContent).toBe("0 of 1 done · ~45m to do");

    // Something for another day says where it went
    type("Bake a cake tomorrow");
    await screen.findByText('Added "Bake a cake" for tomorrow');
    expect((await saved("Bake a cake")).scheduledFor).toBe("2026-12-23");
    // An empty line ends it
    fireEvent.submit(field());
    expect(screen.queryByLabelText(/^New item/)).toBeNull();
    expect(where()).toBe("");
  });

  it("takes text that someone started along to another day, and gives it back when it fails", async () => {
    await open();
    await click("Add an item for tomorrow");
    fireEvent.change(screen.getByLabelText("New item for tomorrow"), {
      target: { value: "Bake a cake" },
    });
    fireEvent.click(day("2026-12-24"));
    const field = () => screen.getByLabelText<HTMLInputElement>("New item for Thu, Dec 24");
    expect(field().value).toBe("Bake a cake");
    server.answerInstead = (request) =>
      request === "POST /api/items"
        ? Response.json({ error: "The disk is full" }, { status: 500 })
        : undefined;
    fireEvent.submit(field());
    await screen.findByText("The disk is full");
    expect(field().value).toBe("Bake a cake");
    // Escape closes it, and leaves the keyboard where it was
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Add an item for Thu, Dec 24");
  });

  it("opens an item, and its own page", async () => {
    const { id } = await add("Call the bank", { scheduledFor: TODAY });
    const { onOpenItem } = await open();
    fireEvent.click(title(TODAY, "Call the bank"));
    expect(onOpenItem.mock.calls).toEqual([[id]]);
    const link = (name: string) => screen.getByRole("link", { name }).getAttribute("href");
    expect(link("Open today")).toBe("/today");
    expect(link("Open tomorrow")).toBe("/today?date=2026-12-23");
  });

  it("goes by the time of day in a week, with all it has", async () => {
    for (const name of ["One", "Two", "Three", "Four"]) await add(name, { scheduledFor: TODAY });
    await add("Swim", { scheduledFor: TODAY, daySlot: "morning", estimatedMinutes: 50 });
    await add("Rent", { dueAt: due(TODAY), estimatedMinutes: 5 });
    await add("Ask Sam", { scheduledFor: "2026-12-23", waitingOn: "me", estimatedMinutes: 90 });
    const done = await add("Post", { scheduledFor: TODAY });
    await api.updateItem(done.id, { completedAt: new Date().toISOString() });
    await open();
    fireEvent.click(screen.getByRole("radio", { name: "Week" }));
    await loaded();
    const parts = [...day(TODAY).querySelectorAll("h3, [data-stop]")].map(
      ({ textContent }) => textContent,
    );
    expect(parts[0]).toBe("Rent, due");
    expect(parts.slice(1, 4)).toEqual(["Morning", "Swim", "Any time"]);
    expect(parts.slice(4, 8).sort()).toEqual(["Four", "One", "Three", "Two"]);
    expect(parts.slice(8)).toEqual(["Done", "Post"]);
    // What is only due isn't work that is planned for this day
    expect(within(day(TODAY)).getByTitle("Work that is planned for this day").textContent).toBe(
      "~50m",
    );
    // A day where nothing has a time needs no headings
    expect(within(day("2026-12-23")).queryByRole("heading")).toBeNull();
    expect(within(day("2026-12-23")).getByText("Needs me")).toBeTruthy();
    // The browser remembers it
    cleanup();
    await open();
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Week" }).checked).toBe(true);
  });
});

describe("the keys of the calendar", () => {
  const press = (key: string, more: KeyboardEventInit = {}) =>
    act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key, ...more });
    });
  const heading = () => screen.getByRole("heading", { level: 1 }).textContent;

  it("go through the months, and the address keeps up", async () => {
    const { where } = await open();
    await press("]");
    await press("]");
    await waitFor(() => expect(heading()).toBe("February 2027"));
    expect(where()).toBe("?date=2027-02-01");
    await press("[");
    await waitFor(() => expect(heading()).toBe("January 2027"));
    await press("t");
    await waitFor(() => expect(heading()).toBe("December 2026"));
    expect(where()).toBe("");
    cleanup();
    await open("/calendar?date=2027-03-09");
    expect(heading()).toBe("March 2027");
    await click("Back to today");
    await waitFor(() => expect(heading()).toBe("December 2026"));
  });

  it("go from item to item, and move one with Shift", async () => {
    await add("Call the bank", { scheduledFor: TODAY });
    await add("Rent", { dueAt: due("2026-12-29"), scheduledFor: "2026-12-01" });
    await open();
    const focused = () =>
      document.activeElement?.closest<HTMLElement>("[data-date-key]")?.dataset.dateKey;
    act(() => title(TODAY, "Call the bank").focus());
    await press("ArrowDown");
    expect([focused(), document.activeElement?.textContent]).toEqual(["2026-12-29", "Rent, due"]);
    // What is due gets another due date, and stays planned
    await press("ArrowLeft", { shiftKey: true });
    await waitFor(() => expect(on("2026-12-28")).toEqual(["Rent, due"]));
    await waitFor(() => expect(focused()).toBe("2026-12-28"));
    await screen.findByText('Moved the due date of "Rent" to Mon, Dec 28');
    expect(await saved("Rent")).toMatchObject({
      dueAt: due("2026-12-28"),
      scheduledFor: "2026-12-01",
    });

    // There and back again before anything had time to answer
    act(() => title(TODAY, "Call the bank").focus());
    const card = document.activeElement as HTMLElement;
    fireEvent.keyDown(card, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(card, { key: "ArrowLeft", shiftKey: true });
    await waitFor(async () => expect((await saved("Call the bank")).version).toBe(3));
    expect((await saved("Call the bank")).scheduledFor).toBe(TODAY);
    expect(on(TODAY)).toEqual(["Call the bank"]);
  });
});

describe("the list of items without a day", () => {
  it("opens with P, finds items on the server, and gives one a day", async () => {
    await add("Paint the hall");
    await add("Buy paint");
    await add("Planned already", { scheduledFor: "2027-06-01" });
    await open();
    const list = () => screen.queryByRole("complementary", { name: "Items without a day" });
    expect(list()).toBeNull();
    fireEvent.keyDown(document.body, { key: "p" });
    await screen.findByText("Paint the hall");
    const titles = () =>
      within(list() as HTMLElement)
        .getAllByRole("listitem")
        .map((row) => row.querySelector("button:not([aria-label])")?.textContent)
        .sort();
    expect(titles()).toEqual(["Buy paint", "Paint the hall"]);
    const search = screen.getByLabelText("Search items without a day");
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: "hall" } });
    expect(titles()).toEqual(["Paint the hall"]);
    fireEvent.change(screen.getByLabelText('Day for "Paint the hall"'), {
      target: { value: "2026-12-30" },
    });
    await waitFor(() => expect(on("2026-12-30")).toEqual(["Paint the hall"]));
    await screen.findByText('Scheduled "Paint the hall" for Wed, Dec 30');
    expect((await saved("Paint the hall")).scheduledFor).toBe("2026-12-30");
    await screen.findByText("No items without a day match this.");
    await click("Close the list");
    expect(list()).toBeNull();
  });
});

describe("the calendar without room for a table", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(358);
  });

  it("shows the items of the day that someone taps on", async () => {
    await add("Call the bank", { scheduledFor: TODAY });
    await add("Water the plants", { scheduledFor: TODAY, repeatRule: weekly });
    await add("Paint the hall");
    const { where, onOpenItem } = await open();
    const list = (name: string) => within(screen.getByRole("region", { name }));
    list("Today").getByText("Call the bank");
    await click("Tue, Dec 29, 1 item");
    await waitFor(() => expect(where()).toBe("?date=2026-12-29"));
    fireEvent.click(list("Tue, Dec 29").getByRole("button", { name: /Water the plants.*Comes/ }));
    expect(onOpenItem).toHaveBeenCalledOnce();

    await click("Pick items for Tue, Dec 29");
    await click('Plan "Paint the hall" for Tue, Dec 29');
    await waitFor(async () =>
      expect((await saved("Paint the hall")).scheduledFor).toBe("2026-12-29"),
    );
    await click("Add an item for Tue, Dec 29");
    const field = screen.getByLabelText("New item for Tue, Dec 29");
    fireEvent.change(field, { target: { value: "Buy brushes" } });
    fireEvent.submit(field);
    await list("Tue, Dec 29").findByText("Buy brushes");

    fireEvent.click(screen.getByRole("radio", { name: "Week" }));
    await screen.findByRole("region", { name: /^Sun, Jan 3/ });
    list("Tue, Dec 29").getByText("Buy brushes");
    expect(list("Wed, Dec 30").getByText("Nothing planned.")).toBeTruthy();
  });
});

describe("the calendar of a Space", () => {
  /** The tab with the calendar, next to a button that filters the Space by a status. */
  async function openSpace() {
    const bootstrap = await api.getBootstrap(TODAY);
    const space = bootstrap.spaces.find((each) => each.space.id === houseId);
    if (!space) throw new Error("There is no Space");
    const doing = space.statuses.find(({ group }) => group === "in_progress")?.id ?? "";
    function SpacePage(props: { space: SpaceWithMeta }) {
      const filtering = useSpaceFilters(props.space, []);
      return (
        <>
          <button type="button" onClick={() => filtering.setFilters({ statusIds: [doing] })}>
            Only in progress
          </button>
          <SpaceCalendarView
            space={props.space}
            allSpaces={bootstrap.spaces}
            items={[]}
            subtaskCounts={{}}
            customFieldsEnabled={false}
            filtering={filtering}
            onOpenItem={() => {}}
          />
        </>
      );
    }
    showAt("/s/house?view=calendar", <SpacePage space={space} />);
    await screen.findByRole("heading", { level: 2, name: "December 2026" });
    return { doing };
  }
  const addOnThursday = (value: string) => {
    const field = screen.getByLabelText("New item for Thu, Dec 24");
    fireEvent.change(field, { target: { value } });
    fireEvent.submit(field);
  };

  it("has the items of that Space only, and adds to it", async () => {
    await add("Paint", { scheduledFor: TODAY });
    await add("Alone", { scheduledFor: TODAY, spaceId: null });
    await openSpace();
    await waitFor(() => expect(on(TODAY)).toEqual(["Paint"]));
    expect(screen.queryByLabelText("Show items from")).toBeNull();
    // Without the Today page, a day has nowhere to lead to
    expect(screen.queryByRole("link", { name: "Open today" })).toBeNull();
    fireEvent.click(day("2026-12-24"));
    addOnThursday("Order tiles");
    await waitFor(() => expect(on("2026-12-24")).toEqual(["Order tiles"]));
    expect((await saved("Order tiles")).spaceId).toBe(houseId);
  });

  it("gives new items what the Space is filtered by, unless they go to another one", async () => {
    const work = (await api.createSpace({ name: "Work", template: "project" })).space;
    await add("Paint", { scheduledFor: TODAY });
    const { doing } = await openSpace();
    await waitFor(() => expect(on(TODAY)).toEqual(["Paint"]));
    await click("Only in progress");
    expect(on(TODAY)).toEqual([]);
    await screen.findByText("Nothing here matches the filters.");
    fireEvent.click(day("2026-12-24"));
    addOnThursday("Order tiles");
    await waitFor(() => expect(on("2026-12-24")).toEqual(["Order tiles"]));
    expect(await saved("Order tiles")).toMatchObject({ spaceId: houseId, statusId: doing });

    addOnThursday("Ask for a day off #Work");
    await screen.findByText('Added "Ask for a day off" to Work');
    expect((await saved("Ask for a day off")).spaceId).toBe(work.id);
    expect(on("2026-12-24")).toEqual(["Order tiles"]);
    expect(screen.queryByText(/the filters hide it/)).toBeNull();
  });
});

describe("the link for calendar apps", () => {
  const link = () => screen.getByLabelText<HTMLInputElement>("Calendar link").value;

  it("has what someone chose, and can be replaced", async () => {
    await open();
    fireEvent.change(screen.getByLabelText("Show items from"), { target: { value: houseId } });
    await choose("Show in a calendar app...");
    await waitFor(() => expect(link()).toContain("/api/calendar.ics?token="));
    const first = new URL(link());
    expect(first.searchParams.get("spaceId")).toBe(houseId);
    expect(first.searchParams.has("summaryOnly")).toBe(false);
    fireEvent.click(screen.getByLabelText("Only House"));
    fireEvent.click(screen.getByLabelText("Include notes"));
    fireEvent.click(screen.getByLabelText("Include completed items"));
    const second = Object.fromEntries(new URL(link()).searchParams);
    expect(second).toEqual({
      token: first.searchParams.get("token"),
      summaryOnly: "false",
      includeCompleted: "true",
    });

    await click("Make a new link");
    await click("Keep it");
    expect(new URL(link()).searchParams.get("token")).toBe(second.token);
    await click("Make a new link");
    await click("Replace it");
    await screen.findByText("This is a new link. The old one no longer works.");
    expect(new URL(link()).searchParams.get("token")).not.toBe(second.token);
  });

  it("says what went wrong in the dialog", async () => {
    await open();
    await choose("Show in a calendar app...");
    await waitFor(() => expect(link()).toContain("token="));
    server.answerInstead = (request) =>
      request.startsWith("GET /api/calendar.ics")
        ? Response.json({ error: "The disk is full" }, { status: 500 })
        : undefined;
    await click("Download as a file");
    const alert = await within(screen.getByRole("dialog")).findByRole("alert");
    expect(alert.textContent).toBe("The disk is full");
  });

  it('toggles "Remind me of deadlines", persists it, updates the link, and includes VALARM in downloads', async () => {
    const rent = await add("Pay the rent", { dueAt: due("2026-12-28") });
    await open();
    await choose("Show in a calendar app...");
    await waitFor(() => expect(link()).toContain("/api/calendar.ics?token="));

    const remindBox = screen.getByLabelText<HTMLInputElement>("Remind me of deadlines");
    expect(remindBox.checked).toBe(false);
    expect(new URL(link()).searchParams.has("reminders")).toBe(false);

    // Turning it on persists calendarFeedReminders and adds reminders=1 to the link
    fireEvent.click(remindBox);
    await waitFor(() => expect(new URL(link()).searchParams.get("reminders")).toBe("1"));
    await waitFor(async () =>
      expect((await api.getReminderSettings()).calendarFeedReminders).toBe(true),
    );

    // Downloaded feed carries both VALARM and the item URL
    const icsText = await api.downloadCalendarIcs({ reminders: true });
    expect(icsText).toContain("BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:PT9H\r\n");
    expect(icsText.replace(/\r\n /g, "")).toContain(`/?item=${rent.id}\r\n`);

    // Closing and reopening remembers the saved setting
    await click("Close");
    await choose("Show in a calendar app...");
    await waitFor(() => expect(link()).toContain("/api/calendar.ics?token="));
    expect(screen.getByLabelText<HTMLInputElement>("Remind me of deadlines").checked).toBe(true);
    expect(new URL(link()).searchParams.get("reminders")).toBe("1");
  });
});
