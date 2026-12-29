import type { CreateItemInput, ModuleId } from "@b4work/contracts";
import type { ReviewedWeek } from "@b4work/contracts/weeklyReview";
import { useQuery } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { WeeklyReviewPage } from "../modules/review/WeeklyReviewPage.tsx";
import { TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

let server: RealServer;

beforeEach(async () => {
  server = await startServer();
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await server.stop();
  resetItemMutationStateForTests();
});

const addItem = async (title: string, input: Partial<CreateItemInput> = {}) =>
  (await api.createItem({ title, type: "task", ...input })).item;
const addDone = (title: string, dateKey: string, spaceId: string | null = null) =>
  server.onDay(dateKey, async () => {
    const { id } = await addItem(title, { spaceId });
    await api.updateItem(id, { completedAt: new Date(`${dateKey}T12:00:00`).toISOString() });
  });
const addSpace = async (name: string) =>
  (await api.createSpace({ name, template: "project" })).space.id;
const switchOff = (id: ModuleId) => api.setModule(id, { globalMode: "disabled" });

/** The review, with what the server has right now. */
function Screen(props: { firstWeek: ReviewedWeek; onOpenItem: (itemId: string) => void }) {
  const [week, setWeek] = useState(props.firstWeek);
  const { data } = useQuery({
    queryKey: queryKeys.bootstrap(TODAY),
    queryFn: () => api.getBootstrap(TODAY),
  });
  return (
    data && (
      <WeeklyReviewPage
        bootstrap={data}
        week={week}
        onChangeWeek={setWeek}
        onOpenItem={props.onOpenItem}
      />
    )
  );
}

async function open(week: ReviewedWeek = "this") {
  const onOpenItem = vi.fn();
  const shown = showAt("/review", <Screen firstWeek={week} onOpenItem={onOpenItem} />);
  await screen.findByRole("heading", { name: "Weekly review" });
  await waitFor(() => expect(screen.queryByText("Loading...")).toBeNull());
  return { ...shown, onOpenItem, sync: () => act(() => shown.client.invalidateQueries()) };
}

const parts = () => screen.getAllByRole("heading", { level: 2 }).map((h2) => h2.textContent);
const part = (name: string) => within(screen.getByRole("region", { name }));
const stuck = () =>
  screen
    .queryAllByRole("button", { name: /^Leave ".*" as it is$/ })
    .map((leave) => leave.getAttribute("aria-label")?.split('"')[1]);
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const notes = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Notes about the week" });

describe("the weekly review", () => {
  it("looks back first, then asks for decisions, then says what comes next", async () => {
    const work = await addSpace("Website");
    await addDone("Draw the logo", TODAY, work);
    const { id } = await addItem("Buy a name", { spaceId: work });
    await server.asAgent("codex", "POST", "/api/commands/agents.ask_human", {
      itemId: id,
      question: "Is .com fine?",
    });
    await addItem("An idea", { type: "intake" });
    await server.onDay("2026-12-10", () => addItem("Get the contract", { waitingOn: "other" }));
    await addItem("Pay the host", { dueAt: "2026-12-24T23:59:59.000Z" });
    await addItem("Next year", { dueAt: "2027-01-20T23:59:59.000Z" });
    const { habit } = await api.createHabit({ title: "Walk", targetPerWeek: 7 });
    await api.logHabit({ habitId: habit.id, dateKey: TODAY, completed: true });
    await api.createCycle({
      spaceId: work,
      name: "Launch",
      startDate: "2026-12-14",
      endDate: "2026-12-31",
    });

    const { onOpenItem } = await open();
    screen.getByText(
      (text) =>
        text.replaceAll(/\s/g, " ") ===
        "Dec 21 – 27: what got done, what needs a decision, and what comes next.",
    );
    expect(parts()).toEqual([
      "Done this week",
      "Needs me1",
      "Not sorted yet1",
      "No change for a week1",
      "Due in the next 7 days1",
      "Habits",
      "Cycles",
      "Notes",
    ]);
    part("Done this week").getByText("1 item done");
    part("Needs me").getByText("Is .com fine?");
    part("No change for a week").getByText("Nothing new since Dec 10");
    part("Due in the next 7 days").getByText("Pay the host");
    part("Cycles").getByText("Launch");
    // Everything is on the page, so an item opens next to it
    fireEvent.click(part("Done this week").getByRole("button", { name: "Draw the logo" }));
    expect(onOpenItem).toHaveBeenCalledTimes(1);
  });

  it("is about the week that somebody picks, including stepping back to older weeks (#99)", async () => {
    await addDone("Draw the logo", "2026-12-18");
    await addDone("Sketch wireframes", "2026-12-09");
    await open();
    part("Done this week").getByText("Nothing yet.");
    expect(button("Next week").disabled).toBe(true);

    fireEvent.click(screen.getByRole("radio", { name: "Last week" }));
    const lastWeek = await screen.findByRole("region", { name: "Done last week" });
    within(lastWeek).getByText("Draw the logo");
    expect(button("Next week").disabled).toBe(false);

    // Stepping back goes to the week of Dec 7 – 13
    click("Previous week");
    const olderWeek = await screen.findByRole("region", { name: "Done that week" });
    within(olderWeek).getByText("Sketch wireframes");

    // Stepping forward returns to Last week
    click("Next week");
    await screen.findByRole("region", { name: "Done last week" });
  });

  it("says so when there is nothing to decide", async () => {
    await open();
    expect(parts()).toEqual(["Done this week", "Open decisions", "Notes"]);
    screen.getByText("None. Nobody waits for you, everything has its place, and nothing is stuck.");
    cleanup();

    await switchOff("pages");
    await switchOff("metrics");
    await open();
    expect(parts()).toEqual(["Done this week", "Open decisions"]);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("takes a decision about what is stuck, also that it can stay as it is", async () => {
    const contract = { waitingOn: "other", waitingNote: "Sam has it" } as const;
    await server.onDay("2026-12-08", () => addItem("Get the contract", contract));
    await server.onDay("2026-12-09", () => addItem("Compare hosts", { waitingOn: "agent" }));
    await server.onDay("2026-12-10", () => addItem("Order paper", { waitingOn: "other" }));
    await open();
    part("No change for a week").getByText("Sam has it");
    expect(stuck()).toEqual(["Get the contract", "Compare hosts", "Order paper"]);

    click('Leave "Get the contract" as it is');
    await screen.findByText('Left "Get the contract" as it is');
    await waitFor(() => expect(stuck()).toEqual(["Compare hosts", "Order paper"]));
    click("Undo");
    await waitFor(() => expect(stuck()).toHaveLength(3));

    click('Leave "Get the contract" as it is');
    click('Move "Compare hosts" to today');
    click('Mark "Order paper" as complete');
    await waitFor(() => expect(stuck()).toEqual([]));
    await part("Done this week").findByText("Order paper");
    screen.getByRole("region", { name: "Open decisions" });
    const { items } = await api.listItems({ includeCompleted: false });
    expect(
      items.map(({ title, waitingOn, scheduledFor }) => [title, waitingOn, scheduledFor]).sort(),
    ).toEqual([
      ["Compare hosts", null, TODAY],
      ["Get the contract", "other", null],
    ]);
  });

  it("gives ideas a day or a Space", async () => {
    await addSpace("Website");
    for (const title of ["One", "Two"]) await addItem(title, { type: "intake" });
    await open();
    const ideas = part("Not sorted yet");
    fireEvent.click(ideas.getByRole("button", { name: 'Move "One" to Space' }));
    fireEvent.click(
      within(screen.getByRole("listbox", { name: 'Move "One" to Space' })).getByRole("option", {
        name: "Website",
      }),
    );
    await waitFor(() => expect(ideas.queryByText("One")).toBeNull());
    fireEvent.click(ideas.getByRole("button", { name: "Today" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Not sorted yet" })).toBeNull(),
    );
  });

  it("puts notes on the page of the week, and keeps them until then", async () => {
    await addDone("Draw the logo", "2026-12-18");
    await open("last");
    fireEvent.change(notes(), { target: { value: "A calm week." } });
    // Each week has its own
    fireEvent.click(screen.getByRole("radio", { name: "This week" }));
    await waitFor(() => expect(notes().value).toBe(""));
    button("Write the page");
    cleanup();

    const { history } = await open("last");
    expect(notes().value).toBe("A calm week.");
    server.answerInstead = (request) =>
      request.startsWith("POST /api/weekly-review/page")
        ? Response.json({ error: "Busy", code: "INTERNAL" }, { status: 500 })
        : undefined;
    click("Save and open the page");
    await waitFor(() => expect(button("Save and open the page").disabled).toBe(false));
    expect(notes().value).toBe("A calm week.");

    server.answerInstead = null;
    click("Save and open the page");
    await waitFor(() => expect(history.location.pathname).toBe("/pages"));
    const { review } = await api.getWeeklyReview({ date: TODAY, week: "last" });
    expect(history.location.href).toBe(`/pages?page=${review.page?.id}`);
    expect(review.page?.title).toBe("Weekly review · Dec 14 – 20, 2026");
    const { page } = await api.getPage(review.page?.id ?? "");
    expect(page.contentMd).toContain("- Draw the logo\n");
    expect(page.contentMd).toMatch(/## Notes\nA calm week\.\n$/);

    await waitFor(() => expect(notes().value).toBe(""));
    button("Open the page");
  });

  it("can be loaded again when that failed", async () => {
    server.answerInstead = (request) =>
      request.startsWith("GET /api/weekly-review")
        ? Response.json({ error: "Busy", code: "INTERNAL" }, { status: 500 })
        : undefined;
    await open();
    screen.getByText("Could not load your review.");
    server.answerInstead = null;
    click("Try again");
    await screen.findByRole("region", { name: "Done this week" });
  });

  it("shows a retryable error instead of stale previous week data when switching weeks fails", async () => {
    await addDone("Draw the logo", "2026-12-18");
    await open();
    part("Done this week").getByText("Nothing yet.");

    server.answerInstead = (request) =>
      request.startsWith("GET /api/weekly-review")
        ? Response.json({ error: "Busy", code: "INTERNAL" }, { status: 500 })
        : undefined;
    fireEvent.click(screen.getByRole("radio", { name: "Last week" }));
    await screen.findByText("Could not load your review.");
    expect(screen.queryByRole("region", { name: "Done this week" })).toBeNull();

    server.answerInstead = null;
    click("Try again");
    const lastWeek = await screen.findByRole("region", { name: "Done last week" });
    within(lastWeek).getByText("Draw the logo");
  });

  it("resurfaces up to 5 old Later items with calm actions and links to 90-day untouched Backlog/Todo items", async () => {
    const work = await addSpace("Website");
    // 6 old Later items (all 28+ days before TODAY = 2026-12-22)
    await server.onDay("2026-09-10", () =>
      addItem("Later 1", { spaceId: work, waitingOn: "date" }),
    );
    await server.onDay("2026-09-20", () => addItem("Later 2", { waitingOn: "date" }));
    await server.onDay("2026-10-01", () => addItem("Later 3", { waitingOn: "date" }));
    await server.onDay("2026-10-15", () => addItem("Later 4", { waitingOn: "date" }));
    await server.onDay("2026-11-01", () => addItem("Later 5", { waitingOn: "date" }));
    await server.onDay("2026-11-20", () => addItem("Later 6", { waitingOn: "date" }));
    // Too recent for Later review (<28 days)
    await server.onDay("2026-12-10", () => addItem("Later fresh", { waitingOn: "date" }));

    // 2 untouched Todo/Backlog items (90+ days before 2026-12-22)
    await server.onDay("2026-09-01", async () => {
      await addItem("Dusty task 1", { spaceId: work });
      await addItem("Dusty task 2", { spaceId: work });
    });

    await open();
    const laterSection = part("In Later for a while");
    expect(laterSection.getByText("5 of 6")).toBeTruthy();
    expect(laterSection.getByText("Showing 5 of 6")).toBeTruthy();
    expect(laterSection.getByText("In Later since Sep 10")).toBeTruthy();
    expect(laterSection.queryByText("Later 6")).toBeNull();
    expect(laterSection.queryByText("Later fresh")).toBeNull();

    // Snooze menu in Later review offers In a month and omits redundant Later
    fireEvent.click(laterSection.getByRole("button", { name: 'Snooze "Later 1"' }));
    expect(screen.queryByRole("menuitem", { name: /^Later/ })).toBeNull();
    expect(screen.getByRole("menuitem", { name: /^In a month/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: /^In a month/ }));
    await screen.findByText(/Scheduled "Later 1"/);
    await waitFor(() => expect(laterSection.queryByText("Later 1")).toBeNull());
    // With Later 1 scheduled, Later 6 steps into the top 5
    await laterSection.findByText("Later 6");

    // Leave it in Later snoozes for 4 weeks, and Undo brings it back
    fireEvent.click(laterSection.getByRole("button", { name: 'Leave "Later 2" in Later' }));
    const leftNotice = await screen.findByText('Left "Later 2" in Later');
    await waitFor(() => expect(laterSection.queryByText("Later 2")).toBeNull());
    fireEvent.click(
      within(leftNotice.parentElement as HTMLElement).getByRole("button", { name: "Undo" }),
    );
    await laterSection.findByText("Later 2");

    // Archive removes it cleanly with Undo
    fireEvent.click(laterSection.getByRole("button", { name: 'Archive "Later 3"' }));
    await screen.findByText('Archived "Later 3"');
    await waitFor(() => expect(laterSection.queryByText("Later 3")).toBeNull());

    // Quiet single line for 90-day untouched Backlog/Todo items links to builtin:untouched
    const untouchedLink = screen.getByRole("link", {
      name: "2 open items that nobody has touched for three months",
    });
    expect(untouchedLink.getAttribute("href")).toBe("/views?view=builtin%3Auntouched");
  });
});
