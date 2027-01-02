import type { FieldType, Item } from "@b4work/contracts";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { TODAY } from "./fixtures.tsx";
import {
  button,
  choices,
  choose,
  chosen,
  click,
  fillIn,
  openPanel,
  pickAction,
  select,
  textbox,
  undo,
} from "./openPanel.tsx";
import { type RealServer, startServer } from "./realServer.ts";

const TOMORROW = "2026-12-23";
let server: RealServer;

beforeEach(async () => {
  server = await startServer();
});

afterEach(async () => {
  cleanup();
  await server.stop();
  vi.restoreAllMocks();
  resetItemMutationStateForTests();
});

type NewItem = Partial<Parameters<typeof api.createItem>[0]>;

const addItem = async (title: string, more: NewItem = {}) =>
  (await api.createItem({ title, type: "task", ...more })).item;
const addSpace = async (name: string) =>
  (await api.createSpace({ name, template: "project" })).space;
const saved = async ({ id }: Pick<Item, "id">) => (await api.getItem(id)).item;
/** Waits until the server has these values. */
const expectSaved = (item: Item, values: Partial<Item>) =>
  waitFor(async () => expect(await saved(item)).toMatchObject(values));

const messages = () =>
  screen
    .queryAllByRole("status")
    .map(({ textContent }) => textContent)
    .filter(Boolean);
const dateField = (name: string) => screen.getByLabelText<HTMLInputElement>(name);
/** The day that a date field shows in words. */
const dayIn = (name: string) => dateField(name).nextElementSibling?.textContent;

/** Types a day, as people do: the digits first, and then the Enter key. */
function typeDay(name: string, dateKey: string) {
  const field = dateField(name);
  field.focus();
  fireEvent.keyDown(field, { key: "2" });
  fireEvent.change(field, { target: { value: dateKey } });
  fireEvent.keyDown(field, { key: "Enter" });
}

describe("the fields of an item", () => {
  it("save a choice without a word, and the last one counts", async () => {
    const item = await addItem("Buy ovens");
    await openPanel(item.id);
    expect(choices("Priority")).toEqual([
      "No priority",
      ["Urgent", "High", "Medium", "Low", "No priority"],
    ]);
    choose("Priority", "Low");
    await waitFor(() => expect(choices("Priority")[0]).toBe("Low"));
    choose("Priority", "High");
    choose("Priority", "Urgent");
    await expectSaved(item, { priority: "urgent" });
    expect(choices("Priority")[0]).toBe("Urgent");
    expect(messages()).toEqual([]);
  });

  it("keep what an agent changes at the same time", async () => {
    const item = await addItem("Buy ovens");
    await openPanel(item.id);
    await server.asAgent("codex", "POST", "/api/commands/items.update", {
      id: item.id,
      estimatedMinutes: 45,
    });
    choose("Priority", "High");
    await waitFor(() => expect(choices("Estimate")[0]).toBe("45m"));
    await expectSaved(item, { priority: "high", estimatedMinutes: 45 });
  });

  it("go back when a change doesn't work, with one message about it", async () => {
    await openPanel((await addItem("Buy ovens")).id);
    server.answerInstead = (request) =>
      request.startsWith("PATCH")
        ? Response.json({ error: "The disk is full." }, { status: 500 })
        : undefined;
    choose("Priority", "High");
    expect((await screen.findByRole("alert")).textContent).toBe("The disk is full.");
    await waitFor(() => expect(choices("Priority")[0]).toBe("No priority"));
  });

  it("offer what is missing, and give it the keyboard", async () => {
    const space = await addSpace("Bakery");
    await openPanel((await addItem("Buy ovens", { spaceId: space.id })).id);
    const offers = () =>
      within(screen.getByRole("group", { name: "Add to this item" }))
        .getAllByRole("button")
        .map(({ textContent }) => textContent);
    expect(offers()).toEqual([
      "Subtask",
      "Link",
      "Blocker",
      "Page",
      "Labels",
      "Estimate",
      "Time of day",
      "Repeat",
    ]);
    click("Add estimate");
    expect(document.activeElement).toBe(select("Estimate"));
    click("Add subtask");
    expect(document.activeElement).toBe(textbox("Add subtask to Buy ovens"));
    click("Add labels");
    expect(document.activeElement).toBe(textbox("Find or add a label"));
    expect(offers()).toEqual(["Link", "Blocker", "Page", "Time of day", "Repeat"]);
  });

  it("stay in place when someone takes a value away", async () => {
    const item = await addItem("Buy ovens", { estimatedMinutes: 25 });
    const { refresh } = await openPanel(item.id);
    expect(choices("Estimate")[1]).toContain("25m"); // Nobody can choose it otherwise
    choose("Estimate", "None");
    await expectSaved(item, { estimatedMinutes: null });
    await refresh();
    expect(choices("Estimate")[0]).toBe("None");

    click("Close the item");
    click("Open the first item");
    await screen.findByRole("button", { name: "Add estimate" });
  });

  it("supports multi-day and multi-week estimates above 8 hours (#127)", async () => {
    const item = await addItem("Renovate bakery", { estimatedMinutes: 600 });
    await openPanel(item.id);
    expect(choices("Estimate")[0]).toBe("10h");
    expect(choices("Estimate")[1]).toContain("2 days (16h)");
    expect(choices("Estimate")[1]).toContain("3 days (24h)");
    expect(choices("Estimate")[1]).toContain("1 week (40h)");

    choose("Estimate", "2 days (16h)");
    await expectSaved(item, { estimatedMinutes: 960 });

    choose("Estimate", "1 week (40h)");
    await expectSaved(item, { estimatedMinutes: 2400 });
  });

  it("move it to another status and another Space, which can be undone", async () => {
    const [bakery, home] = [await addSpace("Bakery"), await addSpace("Home")];
    const { label } = await api.createLabel({ spaceId: bakery.id, name: "big", color: "#10b981" });
    const item = await addItem("Buy ovens", { spaceId: bakery.id, labelIds: [label.id] });
    await openPanel(item.id);
    expect(choices("Status")).toEqual([
      "Todo",
      ["Backlog", "Todo", "In Progress", "Done", "Canceled"],
    ]);
    choose("Status", "In Progress");
    await screen.findByText('Moved "Buy ovens" to In Progress');
    choose("Status", "Done");
    await screen.findByText('Moved "Buy ovens" to Done');
    await screen.findByRole("button", { name: 'Mark "Buy ovens" as incomplete' });

    choose("Space", "Home");
    await screen.findByText('Moved "Buy ovens" to Home. The label "big" stayed in Bakery.');
    await expectSaved(item, { spaceId: home.id, labelIds: [] });
    await waitFor(() => expect(screen.queryByText("big")).toBeNull());
    await undo('Moved "Buy ovens" to Home. The label "big" stayed in Bakery.');
    await expectSaved(item, { spaceId: bakery.id, labelIds: [label.id] });
    await screen.findByText("big");
  });

  it("moves, archives, restores, and cancels subtasks with their parent, and offers Complete them on completion", async () => {
    const bakery = (await api.createSpace({ name: "Bakery", template: "project" })).space;
    const garden = (await api.createSpace({ name: "Garden", template: "blank" })).space;
    const parent = await addItem("Plan the party", { spaceId: bakery.id });
    const sub1 = await addItem("Buy candles", { spaceId: bakery.id, parentId: parent.id });
    const sub2 = await addItem("Bake the cake", { spaceId: bakery.id, parentId: parent.id });

    // Subtask panel hides Space field (it lives where its parent lives)
    await openPanel(sub1.id);
    expect(screen.queryByLabelText("Space")).toBeNull();
    cleanup();

    // Moving parent to Garden brings both subtasks along and says so
    await openPanel(parent.id);
    choose("Space", "Garden");
    await screen.findByText('Moved "Plan the party" and its 2 subtasks to Garden');
    await expectSaved(sub1, { spaceId: garden.id });
    await expectSaved(sub2, { spaceId: garden.id });

    // Undo moves parent and subtasks back to Bakery
    await undo('Moved "Plan the party" and its 2 subtasks to Garden');
    await expectSaved(sub1, { spaceId: bakery.id });
    await waitFor(() => expect(chosen("Space")).toBe("Bakery"));

    // Canceling parent cancels both subtasks and says so
    choose("Status", "Canceled");
    await screen.findByText('Moved "Plan the party" and 2 subtasks to Canceled');
    await undo('Moved "Plan the party" and 2 subtasks to Canceled');

    // Archiving parent archives both open subtasks and restoring brings them back
    pickAction("Archive");
    await screen.findByText('Archived "Plan the party" and 2 subtasks');
    await waitFor(async () => {
      expect((await saved(sub1)).archivedAt).not.toBeNull();
      expect((await saved(sub2)).archivedAt).not.toBeNull();
    });
    click("Restore");
    await screen.findByText('Restored "Plan the party" and 2 subtasks');
    await waitFor(async () => {
      expect((await saved(sub1)).archivedAt).toBeNull();
      expect((await saved(sub2)).archivedAt).toBeNull();
    });

    // Completing parent leaves subtasks open and offers "Complete them" next to Undo
    click('Mark "Plan the party" as complete');
    await screen.findByText('Completed "Plan the party". 2 subtasks are still open');
    expect((await saved(sub1)).completedAt).toBeNull();
    click("Complete them");
    await screen.findByText("Completed 2 subtasks");
    await waitFor(async () => {
      expect((await saved(sub1)).completedAt).not.toBeNull();
      expect((await saved(sub2)).completedAt).not.toBeNull();
    });
  });

  it("archives a canceled item instead of reopening it when moved to a Space without a canceled status", async () => {
    const bakery = (await api.createSpace({ name: "Bakery", template: "project" })).space;
    const garden = (await api.createSpace({ name: "Garden", template: "blank" })).space;
    const { spaces } = await api.getBootstrap(TODAY);
    const canceledStatus = spaces
      .find((s) => s.space.id === bakery.id)
      ?.statuses.find((st) => st.group === "canceled");
    const idea = await addItem("Old idea", { spaceId: bakery.id, statusId: canceledStatus?.id });

    await openPanel(idea.id);
    choose("Space", "Garden");
    await screen.findByText(
      'Moved "Old idea" to Garden. Archived it because Garden has no canceled status.',
    );
    await waitFor(async () => {
      const latest = await saved(idea);
      expect(latest.spaceId).toBe(garden.id);
      expect(latest.archivedAt).not.toBeNull();
    });
  });

  it("moves linked pages along with the item, counts them, and undoes everything together", async () => {
    const oldFlat = await addSpace("Old flat");
    const newFlat = await addSpace("New flat");
    const item = await addItem("Measure the rooms", { spaceId: oldFlat.id });
    const { page: page1 } = await api.createPage({
      spaceId: oldFlat.id,
      title: "Measure the rooms · Notes",
      contentMd: "Kitchen: 3.40 by 2.80",
      linkedItemId: item.id,
    });

    await openPanel(item.id);
    choose("Space", "New flat");
    await screen.findByText('Moved "Measure the rooms" and its page to New flat');
    await waitFor(async () => {
      expect((await api.getPage(page1.id)).page.spaceId).toBe(newFlat.id);
    });

    await undo('Moved "Measure the rooms" and its page to New flat');
    await waitFor(async () => {
      expect((await saved(item)).spaceId).toBe(oldFlat.id);
      expect((await api.getPage(page1.id)).page.spaceId).toBe(oldFlat.id);
    });

    // Moving with 2 linked pages counts both
    const { page: page2 } = await api.createPage({
      spaceId: oldFlat.id,
      title: "Floor plan",
      linkedItemId: item.id,
    });
    choose("Space", "New flat");
    await screen.findByText('Moved "Measure the rooms" and 2 pages to New flat');
    await waitFor(async () => {
      expect((await api.getPage(page1.id)).page.spaceId).toBe(newFlat.id);
      expect((await api.getPage(page2.id)).page.spaceId).toBe(newFlat.id);
    });
  });

  it("names Space-local labels and cycle that stayed behind when moving an item", async () => {
    const bakery = await addSpace("Bakery");
    const pantry = await addSpace("Pantry");
    await api.setModule("cycles", { spaceId: bakery.id, enabled: true });
    const { label: oven } = await api.createLabel({
      spaceId: bakery.id,
      name: "oven",
      color: "#f97316",
    });
    const { cycle: january } = await api.createCycle({
      spaceId: bakery.id,
      name: "January",
      startDate: "2026-12-20",
      endDate: "2026-12-27",
    });
    const flour = await addItem("Order flour", {
      spaceId: bakery.id,
      labelIds: [oven.id],
      cycleId: january.id,
    });

    await openPanel(flour.id);
    choose("Space", "Pantry");
    const expected =
      'Moved "Order flour" to Pantry. The label "oven" and the cycle "January" stayed in Bakery.';
    await screen.findByText(expected);
    await expectSaved(flour, { spaceId: pantry.id, labelIds: [], cycleId: null });

    await undo(expected);
    await expectSaved(flour, { spaceId: bakery.id, labelIds: [oven.id], cycleId: january.id });
  });

  it("lets a subtask become an item of its own and then move to another Space", async () => {
    const home = await addSpace("Home");
    const shop = await addSpace("Shop");
    const fence = await addItem("Paint the fence", { spaceId: home.id });
    const paint = await addItem("Buy the paint", { spaceId: home.id, parentId: fence.id });

    await openPanel(paint.id);
    expect(screen.queryByLabelText("Space")).toBeNull();
    pickAction("Make an item of its own");
    await screen.findByText('"Buy the paint" is an item of its own now.');
    await expectSaved(paint, { parentId: null });

    choose("Space", "Shop");
    await screen.findByText('Moved "Buy the paint" to Shop');
    await expectSaved(paint, { spaceId: shop.id, parentId: null });
    expect((await saved(fence)).spaceId).toBe(home.id);
  });
});

describe("the day of an item", () => {
  it("can be typed, picked and taken away", async () => {
    const item = await addItem("Buy ovens");
    await openPanel(item.id);
    expect(dayIn("Scheduled")).toBe("No day");
    typeDay("Scheduled", "2026-12-28");
    await screen.findByText('Scheduled "Buy ovens" for Mon, Dec 28');
    await waitFor(() => expect(dayIn("Scheduled")).toBe("Mon, Dec 28"));
    click("Today");
    await screen.findByText('Scheduled "Buy ovens" for today');
    await waitFor(() => expect(dayIn("Scheduled")).toBe("Today"));
    expect(screen.queryByRole("button", { name: "Today" })).toBeNull();

    click("Clear the day");
    await undo('Unscheduled "Buy ovens"');
    await expectSaved(item, { scheduledFor: TODAY });
  });

  it("can be put off, also without a new day", async () => {
    const item = await addItem("Buy ovens", { scheduledFor: TODAY });
    await openPanel(item.id);
    const snooze = (entry: RegExp) => {
      click('Snooze "Buy ovens"');
      fireEvent.click(screen.getByRole("menuitem", { name: entry }));
    };
    snooze(/^Tomorrow/);
    await screen.findByText('Scheduled "Buy ovens" for tomorrow');
    await waitFor(() => expect(dayIn("Scheduled")).toBe("Tomorrow"));
    snooze(/^Later/);
    await screen.findByText('Moved "Buy ovens" to Later');
    await waitFor(() => expect(dayIn("Scheduled")).toBe("Later"));
    await expectSaved(item, { scheduledFor: null, waitingOn: "date" });

    typeDay("Scheduled", TOMORROW);
    await expectSaved(item, { scheduledFor: TOMORROW, waitingOn: null });
  });

  it("can have a time, set an exact clock time, and keep a calendar event's time", async () => {
    const item = await addItem("Buy ovens");
    await openPanel(item.id);
    click("Add time of day");
    expect(choices("Time of day")).toEqual([
      "Any time",
      ["Morning", "Afternoon", "Evening", "Any time", "At a time…"],
    ]);
    choose("Time of day", "Evening");
    await expectSaved(item, { daySlot: "evening" });

    // Setting an exact clock time clears daySlot and stores meta.startTime
    choose("Time of day", "At a time…");
    const timeInput = await screen.findByLabelText<HTMLInputElement>("Start time");
    expect(document.activeElement).toBe(timeInput);
    fireEvent.change(timeInput, { target: { value: "14:30" } });
    await waitFor(async () => {
      const latest = await saved(item);
      expect(latest.daySlot).toBeNull();
      expect(latest.meta.startTime).toBe("14:30");
    });
    await waitFor(() => expect(choices("Time of day")[0]).toBe("At 14:30"));

    // Editing the clock time updates it in place, and clearing removes it cleanly
    fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "09:15" } });
    await waitFor(async () => expect((await saved(item)).meta.startTime).toBe("09:15"));
    click("Clear the time");
    await waitFor(async () => {
      const latest = await saved(item);
      expect(latest.daySlot).toBeNull();
      expect(latest.meta.startTime).toBeUndefined();
    });
    expect(choices("Time of day")[0]).toBe("Any time");
    cleanup();

    const event = await addItem("Meet the miller", {
      scheduledFor: TODAY,
      meta: { connector: "ics", startTime: "10:30" },
    });
    await openPanel(event.id);
    expect(choices("Time of day")).toEqual([
      "At 10:30",
      ["Morning", "Afternoon", "Evening", "At 10:30"],
    ]);
    expect(screen.queryByLabelText("Start time")).toBeNull();
  });

  it("is something else than the day when it is due", async () => {
    const item = await addItem("Buy ovens", { dueAt: "2026-12-20T23:59:59.000Z" });
    await openPanel(item.id);
    expect(dayIn("Due date")).toBe("Sun, Dec 20, overdue");
    typeDay("Due date", TOMORROW);
    await expectSaved(item, { dueAt: `${TOMORROW}T23:59:59.000Z`, scheduledFor: null });
    expect(dayIn("Due date")).toBe("Tomorrow");
    click("Clear the due date");
    await expectSaved(item, { dueAt: null });
    await waitFor(() => expect(dayIn("Due date")).toBe("None"));
    expect(messages()).toEqual([]);
  });
});

describe("an item that repeats", () => {
  it("says when the next time is, and can skip this one", async () => {
    const item = await addItem("Order flour", { scheduledFor: TODAY });
    await openPanel(item.id);
    click("Add repeat");
    expect(document.activeElement).toBe(select("Repeat"));
    choose("Repeat", "Weekly");
    await screen.findByText(/^Next: Tue, Dec 29/);
    await expectSaved(item, {
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
    });
    click("Skip this time, until Tue, Dec 29");
    await screen.findByText('Skipped "Order flour" until Tue, Dec 29');
    await waitFor(() => expect(dayIn("Scheduled")).toBe("Tue, Dec 29"));

    choose("Counted from", "The day it is done");
    await expectSaved(item, {
      repeatRule: { frequency: "weekly", interval: 1, from: "completion" },
    });
    choose("Repeat", "Never");
    await expectSaved(item, { repeatRule: null });
    await waitFor(() => expect(screen.queryByLabelText("Counted from")).toBeNull());
  });

  it("can do that at any interval", async () => {
    const item = await addItem("Order flour", { scheduledFor: TODAY });
    await openPanel(item.id);
    click("Add repeat");
    choose("Repeat", "Other…");
    const every = screen.getByRole<HTMLInputElement>("textbox", { name: "How many" });
    expect(every.inputMode).toBe("numeric");
    expect(document.activeElement).toBe(every);
    fireEvent.keyDown(every, { key: "Escape" });
    expect(document.activeElement).toBe(select("Repeat"));
    expect(choices("Repeat")[0]).toBe("Never");

    choose("Repeat", "Other…");
    fireEvent.change(screen.getByLabelText("How many"), { target: { value: "0" } });
    click("Set");
    expect(screen.getByRole("alert").textContent).toBe("Enter a whole number from 1 to 365.");
    fireEvent.change(screen.getByLabelText("How many"), { target: { value: "400" } });
    click("Set");
    expect(screen.getByRole("alert").textContent).toBe("Enter a whole number from 1 to 365.");
    fireEvent.change(screen.getByLabelText("How many"), { target: { value: "3" } });
    expect(screen.queryByRole("alert")).toBeNull();
    choose("Days, weeks, months or years", "weeks");
    click("Set");
    await expectSaved(item, {
      repeatRule: { frequency: "weekly", interval: 3, from: "scheduled" },
    });
    expect(document.activeElement).toBe(select("Repeat"));
    expect(choices("Repeat")[0]).toBe("Every 3 weeks");
  });

  it("shows the right next day for moved, month-end, and completion-based monthly items", async () => {
    // Stale anchor on a moved monthly item shows Mar 15 (never Mar 1) and skips to Mar 15
    const moved = await addItem("Pay the rent", {
      scheduledFor: "2027-02-15",
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
      meta: { recurrenceAnchorDay: 1 },
    });
    await openPanel(moved.id);
    await screen.findByText(/^Next: Mon, Mar 15, 2027/);
    click("Skip this time, until Mon, Mar 15, 2027");
    await waitFor(() => expect(dayIn("Scheduled")).toBe("Mon, Mar 15, 2027"));
    await waitFor(async () =>
      expect((await saved(moved)).meta.recurrenceAnchorDay).toBeUndefined(),
    );
    cleanup();

    // Month-end item on Feb 28 with anchor 31 shows Mar 31, and switching to completion updates to Mar 28
    const monthEnd = await addItem("Month-end review", {
      scheduledFor: "2027-02-28",
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
      meta: { recurrenceAnchorDay: 31 },
    });
    await openPanel(monthEnd.id);
    await screen.findByText(/^Next: Wed, Mar 31, 2027/);
    choose("Counted from", "The day it is done");
    await screen.findByText(/^Next: Sun, Mar 28, 2027/);
    await expectSaved(monthEnd, {
      repeatRule: { frequency: "monthly", interval: 1, from: "completion" },
    });
    expect((await saved(monthEnd)).meta.recurrenceAnchorDay).toBeUndefined();
    cleanup();

    // Overdue completion-based monthly item with stale anchor 1 counts from today (Dec 22 -> Jan 22)
    const overdue = await addItem("Change the water filter", {
      scheduledFor: "2026-12-01",
      repeatRule: { frequency: "monthly", interval: 1, from: "completion" },
      meta: { recurrenceAnchorDay: 1 },
    });
    await openPanel(overdue.id);
    await screen.findByText(/^Next: Fri, Jan 22, 2027/);
  });

  it("hides Next and Skip this time and explains it won't come back when canceled or archived, but never for already-done items (#32)", async () => {
    const work = await api.createSpace({ name: "Work", template: "project" });
    const plants = await addItem("Water the plants", {
      spaceId: work.space.id,
      scheduledFor: "2026-12-28",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
    });

    await openPanel(plants.id);
    await screen.findByText(/^Next: Mon, Jan 4, 2027/);
    expect(button(/^Skip this time/)).toBeTruthy();

    // Choosing Canceled shows "It won't come back." with Undo, hides Next + Skip this time (also in Snooze), and notes it won't come back
    choose("Status", "Canceled");
    await screen.findByText('Moved "Water the plants" to Canceled. It won\'t come back.');
    await screen.findByText("Won't come back while canceled.");
    expect(screen.queryByText(/^Next:/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Skip this time/ })).toBeNull();
    click(/^Snooze/);
    expect(screen.queryByRole("menuitem", { name: "Skip this time" })).toBeNull();
    click(/^Snooze/);

    // Undo restores the open status and brings back Next + Skip this time
    click("Undo");
    await screen.findByText(/^Next: Mon, Jan 4, 2027/);
    expect(button(/^Skip this time/)).toBeTruthy();
    expect(screen.queryByText(/Won't come back/)).toBeNull();

    // Reopening manually after canceling also restores Next + Skip this time
    choose("Status", "Canceled");
    await screen.findByText("Won't come back while canceled.");
    choose("Status", "Todo");
    await screen.findByText(/^Next: Mon, Jan 4, 2027/);
    expect(button(/^Skip this time/)).toBeTruthy();

    // Pressing E on an open repeating item archives it with "It won't come back." and hides Next + Skip this time
    fireEvent.keyDown(window, { key: "e" });
    await screen.findByText('Archived "Water the plants". It won\'t come back.');
    await screen.findByText("Won't come back while archived.");
    expect(screen.queryByText(/^Next:/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Skip this time/ })).toBeNull();

    // Restoring brings Next + Skip this time back cleanly
    click("Restore");
    await screen.findByText(/^Next: Mon, Jan 4, 2027/);
    expect(button(/^Skip this time/)).toBeTruthy();
    cleanup();

    // Archiving an ALREADY-DONE repeating item MUST NOT say "It won't come back."
    const doneItem = await addItem("Feed the cat", {
      spaceId: work.space.id,
      scheduledFor: TODAY,
      repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
    });
    await api.updateItem(doneItem.id, { completedAt: new Date().toISOString() });
    await openPanel(doneItem.id);
    fireEvent.keyDown(window, { key: "e" });
    await screen.findByText('Archived "Feed the cat"');
    expect(screen.queryByText(/It won't come back/)).toBeNull();
    expect(screen.queryByText(/Won't come back while archived/)).toBeNull();
    expect(screen.queryByText(/^Next:/)).toBeNull();
  });

  it("supports weekly weekday buttons, monthly ordinal/last-day, yearly, ends, breaks, and last-time notice (#100)", async () => {
    // 1. Weekly shows Mon-Sun buttons with item's day pressed (TODAY 2026-12-22 is Tuesday)
    const bins = await addItem("Take out the bins", { scheduledFor: TODAY });
    await openPanel(bins.id);
    click("Add repeat");
    choose("Repeat", "Weekly");
    await screen.findByText(/^Next: Tue, Dec 29/);
    expect(screen.getByRole("button", { name: "Tuesday" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByRole("button", { name: "Thursday" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    expect(screen.getByLabelText("Counted from")).toBeTruthy();

    // Pressing Thursday saves weekdays ["tue", "thu"], updates Next to Thu Dec 24, and hides Counted from
    click("Thursday");
    await screen.findByText(/^Next: Thu, Dec 24/);
    await expectSaved(bins, {
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled", weekdays: ["tue", "thu"] },
    });
    expect(screen.queryByLabelText("Counted from")).toBeNull();

    // Unpressing Thursday returns to plain Weekly and restores Counted from
    click("Thursday");
    await expectSaved(bins, {
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
    });
    expect(screen.getByLabelText("Counted from")).toBeTruthy();

    // Switching Counted from to completion hides the weekday buttons
    choose("Counted from", "The day it is done");
    await waitFor(() =>
      expect(screen.queryByRole("group", { name: "Days of the week" })).toBeNull(),
    );
    cleanup();

    // 2. Monthly offers "On the 5th", "On the first Tuesday", and "On the last day"
    const club = await addItem("Book club", { scheduledFor: "2027-01-05" });
    await openPanel(club.id);
    click("Add repeat");
    choose("Repeat", "Monthly");
    await screen.findByText(/^Next: Fri, Feb 5, 2027/);
    expect(choices("On")[1]).toEqual(["On the 5th", "On the first Tuesday", "On the last day"]);
    choose("On", "On the first Tuesday");
    await screen.findByText(/^Next: Tue, Feb 2, 2027/);
    await expectSaved(club, {
      repeatRule: {
        frequency: "monthly",
        interval: 1,
        from: "scheduled",
        monthWeekday: { week: 1, weekday: "tue" },
      },
    });
    expect(screen.queryByLabelText("Counted from")).toBeNull();
    choose("On", "On the last day");
    await screen.findByText(/^Next: Sun, Feb 28, 2027/);
    await expectSaved(club, {
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled", monthLastDay: true },
    });
    cleanup();

    // 3. Yearly preset + End after N times + completing the last occurrence says "That was the last time."
    const physio = await addItem("Physio", {
      scheduledFor: TODAY,
      repeatRule: { frequency: "yearly", interval: 1, from: "scheduled", count: 1 },
    });
    await openPanel(physio.id);
    await screen.findByText(/This is the last time\./);
    expect(choices("Repeat")[0]).toBe("Yearly");

    // Add and remove a break via UI
    click("Add a break");
    typeDay("Break start", "2027-03-08");
    typeDay("Break end", "2027-03-14");
    click("Add break");
    await expectSaved(physio, {
      repeatRule: {
        frequency: "yearly",
        interval: 1,
        from: "scheduled",
        count: 1,
        breaks: [{ from: "2027-03-08", to: "2027-03-14" }],
      },
    });
    click("Remove break Mar 8–14, 2027");
    await expectSaved(physio, {
      repeatRule: { frequency: "yearly", interval: 1, from: "scheduled", count: 1 },
    });

    click('Mark "Physio" as complete');
    await screen.findByText('Completed "Physio". That was the last time.');
  });
});

describe("a request that repeats", () => {
  it("is dated from the day that the last one arrived", async () => {
    const space = await addSpace("Lab");
    await api.setModule("custom_fields", { spaceId: space.id, enabled: true });
    for (const [label, type] of [
      ["Arrived", "date"],
      ["Lead", "number"],
      ["Wanted", "date"],
    ] as const) {
      await api.createFieldDefinition({ spaceId: space.id, label, type });
    }
    const requests = { arrived: "arrived", leadDays: "lead", target: "wanted" };
    await api.updateSpace(space.id, { settings: { requests } });
    const item = await addItem("Water report", {
      spaceId: space.id,
      dueAt: "2026-12-20T23:59:59.000Z",
      repeatRule: { frequency: "monthly", interval: 2, from: "scheduled" },
      fields: { lead: 12 },
    });
    const { refresh } = await openPanel(item.id);
    const next = () => screen.getByText(/the next request is due/).textContent;
    expect(next()).toBe(
      "If it arrives today, the next request is due Wed, Jan 20, 2027, for Mon, Feb 1, 2027.",
    );
    typeDay("Arrived", "2026-06-11");
    await waitFor(() =>
      expect(next()).toBe(
        "It arrived Thu, Jun 11, so the next request is due Tue, Dec 22, for Sun, Jan 3, 2027.",
      ),
    );
    // It can't be skipped, because nobody knows when the next one arrives
    expect(screen.queryByRole("button", { name: /^Skip this time/ })).toBeNull();
    expect(screen.queryByLabelText("Counted from")).toBeNull();
    click(/^Snooze/);
    screen.getByRole("menuitem", { name: /^Tomorrow/ });
    expect(screen.queryByRole("menuitem", { name: /^Skip/ })).toBeNull();

    await api.setModule("custom_fields", { spaceId: space.id, enabled: false });
    await refresh();
    expect(screen.queryByText(/the next request is due/)).toBeNull();
    expect(button(/^Skip this time/)).toBeTruthy();
    expect(select("Counted from")).toBeTruthy();
  });
});

describe("what an item waits for", () => {
  it("can be the user, who answers further down", async () => {
    const item = await addItem("Buy ovens");
    await openPanel(item.id);
    expect(screen.queryByLabelText("What for")).toBeNull();
    choose("Waiting on", "Me");
    await screen.findByRole("textbox", { name: "What for" });
    fillIn("What for", "Gas or\nelectric?");
    await expectSaved(item, { waitingOn: "me", waitingNote: "Gas or electric?" });
    await waitFor(() => expect(button("Reply")).toBeTruthy());
    fireEvent.click(screen.getAllByRole("button", { name: "Reply" })[0] as HTMLElement);
    expect(document.activeElement).toBe(textbox('Reply to "Buy ovens"'));

    choose("Waiting on", "Nobody");
    await expectSaved(item, { waitingOn: null, waitingNote: null });
    await waitFor(() => expect(textbox("What for").value).toBe(""));
  });

  it("clears the planned day when changed to A later date, but keeps it for someone else or an agent", async () => {
    const item = await addItem("Ask about delivery", { scheduledFor: TODAY });
    await openPanel(item.id);
    expect(dayIn("Scheduled")).toBe("Today");

    // Waiting on someone else or an agent keeps the planned day
    choose("Waiting on", "Someone else");
    await expectSaved(item, { scheduledFor: TODAY, waitingOn: "other" });
    expect(dayIn("Ask again on")).toBe("Today");

    choose("Waiting on", "Agent");
    await expectSaved(item, { scheduledFor: TODAY, waitingOn: "agent" });
    expect(dayIn("Scheduled")).toBe("Today");

    // Switching to A later date clears the planned day immediately and on the server
    choose("Waiting on", "A later date");
    await waitFor(() => expect(dayIn("Scheduled")).toBe("Later"));
    await expectSaved(item, { scheduledFor: null, waitingOn: "date" });

    // Typing a scheduled day ends A later date immediately and on the server
    typeDay("Scheduled", TOMORROW);
    await waitFor(() => expect(chosen("Waiting on")).toBe("Nobody"));
    await expectSaved(item, { scheduledFor: TOMORROW, waitingOn: null });
  });

  it("can be an agent, with the branch that it works on", async () => {
    vi.spyOn(api, "getSpaceRepo").mockResolvedValue({
      repo: { available: true, branch: "feat/ovens" },
    } as Awaited<ReturnType<typeof api.getSpaceRepo>>);
    const space = await addSpace("Bakery");
    await api.updateSpace(space.id, { repoPath: "/Users/alex/bakery" });
    const item = await addItem("Buy ovens", { spaceId: space.id });
    await openPanel(item.id);
    const linkBranch = await screen.findByRole("button", { name: "Link to feat/ovens" });
    expect(linkBranch.getAttribute("title")).toBe(
      "Save branch “feat/ovens” in this item's Agent field",
    );
    fireEvent.click(linkBranch);
    await expectSaved(item, { agentRef: "feat/ovens" });
    await waitFor(() => expect(textbox("Agent").value).toBe("feat/ovens"));
    expect(screen.queryByRole("button", { name: "Use feat/ovens" })).toBeNull();

    fillIn("Agent", "https://example.com/chat/7");
    const link = await screen.findByRole("link", { name: "Open the link to the agent" });
    expect(link.getAttribute("href")).toBe("https://example.com/chat/7");
    click("Use feat/ovens");
    await expectSaved(item, { agentRef: "feat/ovens" });
  });
});

describe("the cycle of an item", () => {
  it("is there once its Space has one that isn't finished", async () => {
    const space = await addSpace("Bakery");
    const item = await addItem("Buy ovens", { spaceId: space.id });
    const { refresh } = await openPanel(item.id);
    expect(screen.queryByRole("button", { name: "Add cycle" })).toBeNull();
    const add = async (name: string, startDate: string, endDate: string) =>
      (await api.createCycle({ spaceId: space.id, name, startDate, endDate })).cycle;
    const old = await add("Autumn", "2026-10-01", "2026-10-31");
    await api.finishCycle(space.id, old.id, {});
    const cycle = await add("Opening", "2026-12-21", "2027-01-03");
    await refresh();
    click("Add cycle");
    expect(choices("Cycle")).toEqual(["None", ["None", "Opening"]]);
    choose("Cycle", "Opening");
    await expectSaved(item, { cycleId: cycle.id });
  });
});

describe("the labels of an item", () => {
  const names = () =>
    screen
      .queryAllByRole("button", { name: /^Remove the label/ })
      .map((remove) => remove.parentElement?.textContent);
  const type = (value: string) =>
    fireEvent.change(textbox("Find or add a label"), { target: { value } });
  const pressEnter = () => fireEvent.keyDown(textbox("Find or add a label"), { key: "Enter" });

  it("are found by their name, or made if there are none", async () => {
    const { label: big } = await api.createLabel({ spaceId: null, name: "big", color: "#ef4444" });
    await api.createLabel({ spaceId: null, name: "not so big", color: "#f97316" });
    const item = await addItem("Buy ovens");
    await openPanel(item.id);
    click("Add labels");
    type("BIG");
    const found = () =>
      screen.getAllByRole("checkbox").map((box) => box.closest("label")?.textContent);
    expect(found()).toEqual(["big", "not so big"]);
    expect(screen.queryByRole("button", { name: /^Add “/ })).toBeNull();
    pressEnter();
    await waitFor(() => expect(names()).toEqual(["big"]));
    expect(textbox("Find or add a label").value).toBe("");

    type("  for the   kitchen ");
    screen.getByRole("button", { name: "Add “for the kitchen”" });
    fireEvent.click(screen.getByRole("button", { name: "Add “for the kitchen” for all Spaces" }));
    await screen.findByText("Added the label “for the kitchen” for all Spaces");
    await waitFor(() => expect(names()).toEqual(["big", "for the kitchen"]));
    const { labels } = await api.getBootstrap(TODAY);
    const colors = labels.map(({ color }) => color);
    expect(new Set(colors).size).toBe(3); // A new one stands out
    await undo("Added the label “for the kitchen” for all Spaces");
    await expectSaved(item, { labelIds: [big.id] });
    await waitFor(() => expect(names()).toEqual(["big"]));
    expect((await api.getBootstrap(TODAY)).labels).toHaveLength(2);
  });

  it("distinguishes duplicate Space and all-Spaces labels and offers creating for all Spaces from a Space item", async () => {
    const home = await addSpace("Home");
    await api.createLabel({ spaceId: home.id, name: "phone", color: "#3b82f6" });
    await api.createLabel({ spaceId: null, name: "phone", color: "#f59e0b" });
    const item = await addItem("Call plumber", { spaceId: home.id });
    await openPanel(item.id);

    click("Add labels");
    const found = () =>
      screen.getAllByRole("checkbox").map((box) => box.closest("label")?.textContent);
    expect(found()).toEqual(["phoneIn all Spaces", "phone"]);

    // Typing a new label on a Space item offers both Space-local and all-Spaces creation
    type("errand");
    screen.getByRole("button", { name: "Add “errand”" });
    fireEvent.click(screen.getByRole("button", { name: "Add “errand” for all Spaces" }));
    await screen.findByText("Added the label “errand” for all Spaces");
    await waitFor(() => expect(names()).toEqual(["errand"]));
    const created = (await api.getBootstrap(TODAY)).labels.find(({ name }) => name === "errand");
    expect(created?.spaceId).toBeNull();
  });

  it("remaps matching-name labels when moving an item to another Space and restores original on Undo", async () => {
    const shop = await addSpace("Shop");
    const home = await addSpace("Home");
    const { label: shopPhone } = await api.createLabel({
      spaceId: shop.id,
      name: "phone",
      color: "#3b82f6",
    });
    const { label: shopOven } = await api.createLabel({
      spaceId: shop.id,
      name: "oven",
      color: "#ef4444",
    });
    const { label: homePhone } = await api.createLabel({
      spaceId: home.id,
      name: "Phone",
      color: "#10b981",
    });
    const item = await addItem("Call the baker", {
      spaceId: shop.id,
      labelIds: [shopPhone.id, shopOven.id],
    });
    await openPanel(item.id);
    choose("Space", "Home");
    await expectSaved(item, { spaceId: home.id, labelIds: [homePhone.id] });
    // Only the unmatched label "oven" stayed in Shop, not the remapped "phone"
    await screen.findByText('Moved "Call the baker" to Home. The label "oven" stayed in Shop.');
    await undo('Moved "Call the baker" to Home. The label "oven" stayed in Shop.');
    await expectSaved(item, { spaceId: shop.id, labelIds: [shopPhone.id, shopOven.id] });
  });

  it("keep those that an agent has added meanwhile", async () => {
    const add = async (name: string) =>
      (await api.createLabel({ spaceId: null, name, color: "#ef4444" })).label;
    const [big, heavy, old] = [await add("big"), await add("heavy"), await add("old")];
    const item = await addItem("Buy ovens", { labelIds: [old.id] });
    await openPanel(item.id);
    await server.asAgent("codex", "POST", "/api/commands/items.update", {
      id: item.id,
      labelIds: [old.id, heavy.id],
    });
    click("Choose labels");
    fireEvent.click(screen.getByRole("checkbox", { name: "big" }));
    fireEvent.click(button('Remove the label "old"'));
    await waitFor(async () =>
      expect((await saved(item)).labelIds.sort()).toEqual([big.id, heavy.id].sort()),
    );
    await waitFor(() => expect(names().sort()).toEqual(["big", "heavy"]));
  });
});

describe("the fields that a Space has added", () => {
  const open = async (type: FieldType, fields: Item["fields"] = {}, options: string[] = []) => {
    const space = await addSpace("Bakery");
    await api.setModule("custom_fields", { spaceId: space.id, enabled: true });
    await api.createFieldDefinition({ spaceId: space.id, label: "Oven", type, options });
    const item = await addItem("Buy ovens", { spaceId: space.id, fields });
    await openPanel(item.id);
    return item;
  };

  it("take texts, numbers and choices", async () => {
    let item = await open("text");
    fillIn("Oven", " Gas ");
    await expectSaved(item, { fields: { oven: "Gas" } });
    fillIn("Oven", "");
    await waitFor(async () => expect((await saved(item)).fields).toEqual({}));
    cleanup();

    item = await open("select", {}, ["Gas", "Electric"]);
    expect(choices("Oven")).toEqual(["—", ["—", "Gas", "Electric"]]);
    choose("Oven", "Electric");
    await expectSaved(item, { fields: { oven: "Electric" } });
    cleanup();

    item = await open("number", { oven: 2 });
    const number = screen.getByRole<HTMLInputElement>("textbox", { name: "Oven" });
    expect(number.inputMode).toBe("decimal");
    number.focus();
    fireEvent.change(number, { target: { value: "ca. 5" } });
    fireEvent.keyDown(number, { key: "Enter" });
    expect(screen.getByRole("alert").textContent).toBe("“ca. 5” isn't a number. It's still 2.");
    expect(document.activeElement).toBe(number);
    fireEvent.keyDown(number, { key: "Escape" });
    expect(number.value).toBe("2");
    number.focus();
    fireEvent.change(number, { target: { value: "2,5" } });
    fireEvent.keyDown(number, { key: "Enter" });
    await expectSaved(item, { fields: { oven: 2.5 } });
  });

  it("take days, ticks and stars", async () => {
    let item = await open("date");
    expect(dayIn("Oven")).toBe("—");
    typeDay("Oven", TOMORROW);
    await expectSaved(item, { fields: { oven: TOMORROW } });
    await waitFor(() => expect(dayIn("Oven")).toBe("Tomorrow"));
    cleanup();

    item = await open("checkbox");
    fireEvent.click(screen.getByRole("checkbox", { name: "Oven" }));
    await expectSaved(item, { fields: { oven: true } });
    cleanup();

    item = await open("rating", { oven: 1 });
    const stars = within(screen.getByRole("group", { name: "Oven" }));
    fireEvent.click(stars.getByRole("button", { name: "3 stars" }));
    await expectSaved(item, { fields: { oven: 3 } });
    await waitFor(() => expect(stars.getByRole("button", { pressed: true })).toBeTruthy());
    fireEvent.click(stars.getByRole("button", { name: "3 stars" }));
    await waitFor(async () => expect((await saved(item)).fields).toEqual({}));
  });

  it("take addresses as people type them, and open them", async () => {
    const item = await open("url");
    fillIn("Oven", "example.com/ovens");
    await expectSaved(item, { fields: { oven: "https://example.com/ovens" } });
    const link = await screen.findByRole("link", { name: "Open Oven" });
    expect(link.getAttribute("href")).toBe("https://example.com/ovens");
    fillIn("Oven", "javascript:alert(1)");
    await expectSaved(item, { fields: { oven: "javascript:alert(1)" } });
    await waitFor(() => expect(screen.queryByRole("link", { name: "Open Oven" })).toBeNull());
  });

  it("uses plain status kinds and hides empty custom fields behind + buttons on subtasks (#148)", async () => {
    const { space: catering, statuses: blankStatuses } = await api.createSpace({
      name: "Catering",
      template: "blank",
    });
    const [todo, doing, done] = blankStatuses;
    if (!todo || !doing || !done) throw new Error("Expected blank statuses");
    await api.updateStatus(catering.id, todo.id, { name: "Offer sent" });
    await api.updateStatus(catering.id, doing.id, { name: "Booked" });
    await api.updateStatus(catering.id, done.id, { name: "Paid" });
    const { status: asked } = await api.createStatus({
      spaceId: catering.id,
      name: "Asked",
      group: "backlog",
      isDefault: true,
    });
    const { status: cooked } = await api.createStatus({
      spaceId: catering.id,
      name: "Cooked",
      group: "in_progress",
    });
    await api.updateStatus(catering.id, asked.id, { position: 0 });
    await api.updateStatus(catering.id, todo.id, { position: 1 });
    await api.updateStatus(catering.id, doing.id, { position: 2 });
    await api.updateStatus(catering.id, cooked.id, { position: 3 });
    await api.updateStatus(catering.id, done.id, { position: 4 });

    await api.setModule("custom_fields", { spaceId: catering.id, enabled: true });
    await api.createFieldDefinition({ spaceId: catering.id, label: "Price", type: "number" });
    await api.createFieldDefinition({ spaceId: catering.id, label: "Guests", type: "number" });

    const event = await addItem("Museum gala", { spaceId: catering.id });
    const step = await addItem("Confirm the date", { spaceId: catering.id, parentId: event.id });

    // Top-level event shows custom stage names and shows custom fields directly
    await openPanel(event.id);
    expect(choices("Status")).toEqual([
      "Asked",
      ["Asked", "Offer sent", "Booked", "Cooked", "Paid"],
    ]);
    expect(screen.getByLabelText("Price")).toBeTruthy();
    expect(screen.getByLabelText("Guests")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add price" })).toBeNull();
    cleanup();

    // Subtask shows only plain kinds (no "Asked", "Offer sent", "Booked", "Cooked", "Paid")
    // and hides empty Price / Guests behind "+ Price" / "+ Guests" chips
    await openPanel(step.id);
    expect(choices("Status")).toEqual(["To do", ["To do", "In progress", "Done"]]);
    expect(screen.queryByLabelText("Price")).toBeNull();
    expect(screen.queryByLabelText("Guests")).toBeNull();

    const addGroup = within(screen.getByRole("group", { name: "Add to this item" }));
    expect(addGroup.getByRole("button", { name: "Add price" }).textContent).toBe("Price");
    expect(addGroup.getByRole("button", { name: "Add guests" }).textContent).toBe("Guests");

    // Changing status to Done says "Done" (not "Paid") in the toast and in Show history
    choose("Status", "Done");
    await screen.findByText('Moved "Confirm the date" to Done');
    await expectSaved(step, { statusId: done.id });
    click("Show history");
    const statusChange = await screen.findByText(/^Status:/);
    expect(statusChange.textContent).toBe("Status: To do → Done");
    expect(screen.queryByText(/Offer sent|Paid/)).toBeNull();

    // Clicking "+ Price" reveals and focuses Price while keeping Guests hidden behind "+ Guests"
    click("Add price");
    const priceInput = screen.getByRole<HTMLInputElement>("textbox", { name: "Price" });
    expect(document.activeElement).toBe(priceInput);
    expect(screen.queryByRole("button", { name: "Add price" })).toBeNull();
    expect(screen.getByRole("button", { name: "Add guests" })).toBeTruthy();

    fireEvent.change(priceInput, { target: { value: "450" } });
    fireEvent.keyDown(priceInput, { key: "Enter" });
    await expectSaved(step, { fields: { price: 450 } });

    // Reopening the subtask shows populated Price immediately, while empty Guests stays hidden
    cleanup();
    await openPanel(step.id);
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Price" }).value).toBe("450");
    expect(screen.queryByLabelText("Guests")).toBeNull();
    expect(screen.getByRole("button", { name: "Add guests" })).toBeTruthy();

    // Clearing Price keeps it visible while open, then hides it behind "+ Price" on reopen
    const reopenedPrice = screen.getByRole<HTMLInputElement>("textbox", { name: "Price" });
    reopenedPrice.focus();
    fireEvent.change(reopenedPrice, { target: { value: "" } });
    fireEvent.keyDown(reopenedPrice, { key: "Enter" });
    await waitFor(async () => expect((await saved(step)).fields).toEqual({}));
    expect(screen.getByLabelText("Price")).toBeTruthy();
    cleanup();

    await openPanel(step.id);
    expect(screen.queryByLabelText("Price")).toBeNull();
    expect(screen.getByRole("button", { name: "Add price" })).toBeTruthy();

    // Detaching into a standalone item reveals stage names and all custom fields immediately
    pickAction("Make an item of its own");
    await screen.findByText('"Confirm the date" is an item of its own now.');
    await waitFor(() => {
      expect(choices("Status")).toEqual([
        "Paid",
        ["Asked", "Offer sent", "Booked", "Cooked", "Paid"],
      ]);
      expect(screen.getByLabelText("Price")).toBeTruthy();
      expect(screen.getByLabelText("Guests")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Add price" })).toBeNull();
    });
  });
});
