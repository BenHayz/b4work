import { mondayOf, shiftDateKey } from "@b4work/contracts/date";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import HabitsView from "../modules/habits/HabitsView.tsx";
import SpaceHabitsView from "../modules/habits/SpaceHabitsView.tsx";
import { TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

const MONDAY = mondayOf(TODAY);

let server: RealServer;

beforeEach(async () => {
  server = await startServer();
});

afterEach(async () => {
  cleanup();
  await server.stop();
  vi.restoreAllMocks();
});

const addHabit = async (title: string, targetPerWeek = 7, spaceId: string | null = null) =>
  (await api.createHabit({ title, targetPerWeek, spaceId })).habit;
const checkOff = (habitId: string, dateKey: string, note?: string) =>
  api.logHabit({ habitId, dateKey, completed: true, note });

/** Shows the habits of all Spaces, or those of one. */
async function open(spaceId?: string, initial?: { habitId?: string; habitDate?: string }) {
  const bootstrap = await api.getBootstrap(TODAY);
  const moduleState = bootstrap.modules.find(({ manifest }) => manifest.id === "habits");
  const space = bootstrap.spaces.find((entry) => entry.space.id === spaceId);
  if (!moduleState) throw new Error("There are no habits here");
  const shown = showAt(
    "/habits",
    space ? (
      <SpaceHabitsView
        space={space}
        allSpaces={bootstrap.spaces}
        items={[]}
        subtaskCounts={{}}
        customFieldsEnabled={false}
        initialHabitId={initial?.habitId}
        initialHabitDate={initial?.habitDate}
        onOpenItem={() => {}}
      />
    ) : (
      <HabitsView
        bootstrap={bootstrap}
        moduleState={moduleState}
        selectedHabitId={initial?.habitId}
        selectedHabitDate={initial?.habitDate}
        onOpenItem={() => {}}
      />
    ),
  );
  await screen.findByRole("button", { name: "New habit" });
  await waitFor(() => expect(screen.queryByText("Loading...")).toBeNull());
  return shown;
}

const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const click = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole("button", { name }));
const pick = async (title: string, entry: string) => {
  await click(`Actions for "${title}"`);
  fireEvent.click(within(screen.getByRole("menu")).getByText(entry));
};
const isDone = (name: string) => button(name).getAttribute("aria-pressed") === "true";
const names = () =>
  screen
    .getAllByRole("button")
    .filter((element) => element.hasAttribute("aria-expanded") && !element.ariaLabel)
    .filter((element) => !element.hasAttribute("aria-haspopup"))
    .map((element) => element.textContent);
const dialog = () => within(screen.getByRole("dialog"));
const field = (label: string) => dialog().getByLabelText<HTMLInputElement>(label);
const fill = (label: string, value: string) =>
  fireEvent.change(field(label), { target: { value } });
const listed = async () =>
  (await api.listHabits({ dateKey: TODAY, includeArchived: true })).habits.map(
    ({ habit }) => habit,
  );

describe("the list of habits", () => {
  it("says how the week is going", async () => {
    const walk = await addHabit("Walk", 5);
    await checkOff(walk.id, MONDAY);
    await addHabit("Read", 7);
    await open();
    screen.getByText("1 of 5 days this week · 2 days to spare");
    screen.getByText("0 of 6 days this week");
    expect(names()).toEqual(["Walk", "Read"]);
  });

  it("checks off any of the last seven days, and takes it back", async () => {
    await addHabit("Walk", 5);
    await open();
    expect(isDone("Walk, today")).toBe(false);
    fireEvent.click(button("Walk, today"));
    await waitFor(() => expect(isDone("Walk, today")).toBe(true));
    await screen.findByText(/^1 of 4 days this week/);

    fireEvent.click(button("Walk, yesterday"));
    await screen.findByText(/^2 of 5 days this week/);
    fireEvent.click(button("Walk, Sun, Dec 20")); // Was last week
    await waitFor(() => expect(isDone("Walk, Sun, Dec 20")).toBe(true));
    screen.getByText(/^2 of 5 days this week/);

    fireEvent.click(button("Walk, today"));
    await screen.findByText(/^1 of 5 days this week/);
    expect(isDone("Walk, today")).toBe(false);
  });

  it("shows a day as done before the server has answered, and as it is if that failed", async () => {
    await addHabit("Walk", 5);
    await open();
    let answer = (_: Response) => {};
    server.answerInstead = (request) =>
      request.startsWith("POST ")
        ? new Promise<Response>((resolve) => {
            answer = resolve;
          })
        : undefined;
    fireEvent.click(button("Walk, today"));
    await waitFor(() => expect(isDone("Walk, today")).toBe(true));
    screen.getByText(/^0 of 4 days this week/);

    answer(Response.json({ error: "No space left", code: "INTERNAL" }, { status: 500 }));
    await waitFor(() => expect(isDone("Walk, today")).toBe(false));
  });

  it("counts what the last click said when someone clicks quickly", async () => {
    const walk = await addHabit("Walk", 5);
    await open();
    for (const expected of [true, false, true]) {
      fireEvent.click(button("Walk, today"));
      await waitFor(() => expect(isDone("Walk, today")).toBe(expected));
    }
    await screen.findByText(/^1 of 4 days this week/);
    const { days } = await api.getHabitHistory(walk.id, { dateKey: TODAY, days: 1 });
    expect(days).toEqual([{ dateKey: TODAY, completed: true }]);
  });

  it("names the Space of a habit, except on the page of that Space", async () => {
    const { space } = await api.createSpace({ name: "Garden", template: "habits" });
    await addHabit("Water the plants", 2, space.id);
    await addHabit("Walk", 5);
    await open();
    expect(screen.getByText("Garden").closest("p")?.textContent).toBe(
      "Garden·0 of 2 days this week · 4 days to spare",
    );
    expect(names()).toEqual(["Water the plants", "Walk"]);
    cleanup();

    await open(space.id);
    screen.getByText("0 of 2 days this week · 4 days to spare");
    expect(names()).toEqual(["Water the plants"]);
  });

  it("says so when it could not load, and tries again", async () => {
    await addHabit("Walk", 5);
    server.answerInstead = (request) =>
      request.startsWith("GET /api/habits") ? new Response("", { status: 500 }) : undefined;
    await open();
    await screen.findByText("Could not load your habits.");
    server.answerInstead = null;
    await click("Try again");
    await screen.findByText(/^0 of 4 days this week/);
  });
});

describe("a new habit", () => {
  it("can start from an idea", async () => {
    await open();
    screen.getByText(/^No habits yet/);
    fireEvent.click(button("Stretch"));
    expect(field("Name").value).toBe("Stretch");
    expect(field("How often?").value).toBe("3");
    fireEvent.click(dialog().getByRole("button", { name: "Add habit" }));
    await screen.findByText("0 of 3 days this week · 3 days to spare");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(/^No habits yet/)).toBeNull();
  });

  it("has a name, how often it is meant, a Space and a color of its own", async () => {
    const { space } = await api.createSpace({ name: "Garden", template: "habits" });
    await api.createSpace({ name: "Bakery", template: "project" }); // Has no habits
    const walk = await addHabit("Walk", 5);
    await api.updateHabit(walk.id, { color: "#6366f1" });
    await open();
    await click("New habit");
    const add = dialog().getByRole<HTMLButtonElement>("button", { name: "Add habit" });
    expect(add.disabled).toBe(true); // Not without a name
    const spaces = [...field("Space").querySelectorAll("option")];
    expect(spaces.map((option) => option.textContent)).toEqual(["Garden", "Personal"]);
    expect(field("Green").checked).toBe(true); // Blue is taken

    fill("Name", "  Water the plants ");
    fill("How often?", "2");
    fill("Space", space.id);
    fireEvent.click(field("Red"));
    fireEvent.click(add);
    await screen.findByText(/^0 of 2 days this week/);
    expect((await listed()).at(-1)).toMatchObject({
      title: "Water the plants",
      targetPerWeek: 2,
      spaceId: space.id,
      color: "#ef4444",
    });
  });

  it("belongs to the Space whose page someone is on", async () => {
    const { space } = await api.createSpace({ name: "Garden", template: "habits" });
    await open(space.id);
    fireEvent.click(button("Read 10 pages"));
    expect(field("Space").value).toBe(space.id);
    fireEvent.click(dialog().getByRole("button", { name: "Add habit" }));
    await screen.findByText("0 of 6 days this week");
    expect((await listed()).map(({ spaceId }) => spaceId)).toEqual([space.id]);
  });

  it("says in the dialog why it could not be added, and keeps what was typed", async () => {
    await open();
    await click("New habit");
    fill("Name", "Walk");
    server.answerInstead = (request) =>
      request === "POST /api/habits"
        ? Response.json({ error: "No space left on this computer", code: "X" }, { status: 500 })
        : undefined;
    fireEvent.click(dialog().getByRole("button", { name: "Add habit" }));
    expect((await screen.findByRole("alert")).textContent).toBe("No space left on this computer");
    expect(field("Name").value).toBe("Walk");

    server.answerInstead = null;
    fireEvent.click(dialog().getByRole("button", { name: "Add habit" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await screen.findByText("0 of 6 days this week");
  });
});

describe("a habit", () => {
  it("can be changed", async () => {
    const walk = await addHabit("Walk", 5);
    await checkOff(walk.id, TODAY);
    await open();
    await pick("Walk", "Edit...");
    expect(field("Name").value).toBe("Walk");
    expect(field("How often?").value).toBe("5");
    fill("Name", "Walk to work");
    fill("How often?", "1");
    fireEvent.click(dialog().getByRole("button", { name: "Save" }));
    await screen.findByText("1 of 1 day this week");
    await screen.findByText('Changed "Walk to work" to 1 day a week');
    expect(names()).toEqual(["Walk to work"]);
  });

  it("preserves past streaks when raising days per week and offers Undo on edit (#39)", async () => {
    const swim = await addHabit("Swim", 3);
    for (let w = 8; w >= 1; w -= 1) {
      const mon = shiftDateKey(MONDAY, -7 * w);
      for (const offset of [0, 2, 4]) {
        await checkOff(swim.id, shiftDateKey(mon, offset));
      }
    }
    await checkOff(swim.id, MONDAY);
    await checkOff(swim.id, TODAY);

    await open();
    screen.getByText("2 of 3 days this week · 4 days to spare · 8 weeks in a row");

    await pick("Swim", "Edit...");
    fill("How often?", "4");
    fireEvent.click(dialog().getByRole("button", { name: "Save" }));

    await screen.findByText('Changed "Swim" to 4 days a week');
    await screen.findByText("2 of 4 days this week · 3 days to spare · 8 weeks in a row");

    // Clicking Undo in the toast restores the 3/wk goal and clears targetHistory cleanly
    await click("Undo");
    await screen.findByText("2 of 3 days this week · 4 days to spare · 8 weeks in a row");
    expect((await listed())[0]).toMatchObject({ targetPerWeek: 3, targetHistory: [] });

    // Editing non-goal fields shows "Saved changes to ..." with working Undo
    await pick("Swim", "Edit...");
    fill("Name", "Morning swim");
    fireEvent.click(dialog().getByRole("button", { name: "Save" }));
    await screen.findByText('Saved changes to "Morning swim"');
    expect(names()).toEqual(["Morning swim"]);
    await click("Undo");
    await waitFor(() => expect(names()).toEqual(["Swim"]));

    // Saving without changing anything closes quietly with no toast
    await pick("Swim", "Edit...");
    fireEvent.click(dialog().getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText('Saved changes to "Swim"')).toBeNull();
  });

  it("shows its last half year and what was noted, and changes any of those days", async () => {
    const walk = await addHabit("Walk", 5);
    const longAgo = shiftDateKey(MONDAY, -21);
    await checkOff(walk.id, longAgo, "Around the lake");
    await checkOff(walk.id, MONDAY);
    await open();
    await click("Walk");
    expect(button("Walk").getAttribute("aria-expanded")).toBe("true");
    await screen.findByText("Done on 2 days");
    const days = screen.getByRole("group", { name: "Day" });
    expect(within(days).getAllByRole("radio")).toHaveLength(25 * 7 + 2); // Until today, a Tuesday
    screen.getByRole("group", { name: "Today" });

    // By the note, and by the square
    fireEvent.click(button(/Around the lake$/));
    const note = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Note" });
    screen.getByRole("group", { name: "Mon, Nov 30" });
    expect(note().value).toBe("Around the lake");
    fireEvent.click(within(days).getByRole("radio", { name: "Tue, Dec 1" }));
    screen.getByRole("group", { name: "Tue, Dec 1" });
    expect(note().value).toBe("");

    fireEvent.click(screen.getByRole("checkbox", { name: "Done" }));
    await screen.findByText("Done on 3 days");
    within(days).getByRole("radio", { name: "Tue, Dec 1, done" });
    fireEvent.change(note(), { target: { value: " In the rain " } });
    fireEvent.keyDown(note(), { key: "Enter" });
    await screen.findByRole("button", { name: /^Tue, Dec 1 ?In the rain$/ });
    const { days: saved } = await api.getHabitHistory(walk.id, { dateKey: "2026-12-01", days: 2 });
    expect(saved).toEqual([
      { dateKey: longAgo, completed: true, note: "Around the lake" },
      { dateKey: "2026-12-01", completed: true, note: "In the rain" },
    ]);

    await click("Walk");
    expect(screen.queryByRole("group", { name: "Day" })).toBeNull();
  });

  it("keeps the note of a day that is no longer done", async () => {
    const walk = await addHabit("Walk", 5);
    await checkOff(walk.id, TODAY, "Too long");
    await open();
    fireEvent.click(button("Walk, today. Note: Too long"));
    await screen.findByText(/^0 of 4 days this week/);
    expect(isDone("Walk, today. Note: Too long")).toBe(false);
  });

  it("goes to the archive and comes back", async () => {
    await addHabit("Walk", 5);
    await addHabit("Read");
    await open();
    await pick("Walk", "Archive");
    await screen.findByText("Archived “Walk”");
    screen.getByText("Archived (1)");
    expect(names()).toEqual(["Read"]);

    await click('Restore "Walk"');
    await waitFor(() => expect(names()).toEqual(["Walk", "Read"]));
    expect(screen.queryByText("Archived (1)")).toBeNull();
  });

  it("can be deleted, and that can be undone", async () => {
    const walk = await addHabit("Walk", 5);
    await checkOff(walk.id, TODAY);
    await open();
    await pick("Walk", "Delete");
    await screen.findByText("Deleted “Walk”");
    await screen.findByText(/^No habits yet/);
    expect(await listed()).toEqual([]);

    await click("Undo");
    await screen.findByText(/^1 of 4 days this week/);
  });

  it("follows what someone else changes", async () => {
    const walk = await addHabit("Walk", 5);
    const { client } = await open();
    await api.logHabit({ habitId: walk.id, dateKey: TODAY, completed: true });
    await act(() => client.invalidateQueries()); // What the live connection does
    await waitFor(() => expect(isDone("Walk, today")).toBe(true));
  });

  it("takes and ends breaks (single and all habits) and reorders habits with Undo (#97)", async () => {
    await addHabit("Walk", 5);
    await addHabit("Read", 7);
    await open();

    // Move Read up via row menu and undo it
    expect(names()).toEqual(["Walk", "Read"]);
    await pick("Read", "Move up");
    await waitFor(() => expect(names()).toEqual(["Read", "Walk"]));
    await screen.findByText("Moved “Read”");
    await click("Undo");
    await waitFor(() => expect(names()).toEqual(["Walk", "Read"]));

    // Take a break on Walk until Sun, Dec 27
    await pick("Walk", "Take a break...");
    const breakDialog = within(
      await screen.findByRole("dialog", { name: "Take a break from “Walk”" }),
    );
    fireEvent.change(breakDialog.getByLabelText("Break until"), {
      target: { value: "2026-12-27" },
    });
    fireEvent.click(breakDialog.getByRole("button", { name: "Take a break" }));
    await screen.findByText(/On break until Sun, Dec 27/);

    // End the break from the menu
    await pick("Walk", "End break");
    await waitFor(() => expect(screen.queryByText(/On break until/)).toBeNull());

    // Pause all habits at once from the page header
    await click("Take a break");
    const allBreakDialog = within(await screen.findByRole("dialog", { name: "Take a break" }));
    fireEvent.click(allBreakDialog.getByRole("button", { name: "Take a break" }));
    await screen.findByText("Paused 2 habits");
    expect(screen.getAllByText(/^On break/)).toHaveLength(2);
    await click("End break");
    await screen.findByText("Ended break for all habits");
  });

  it("changes, bounds, and shortens an active break with Undo, and skips the toast on a no-op save", async () => {
    await addHabit("Walk", 5);
    await open();

    // Start an open-ended break on Walk
    await pick("Walk", "Take a break...");
    let breakDialog = within(
      await screen.findByRole("dialog", { name: "Take a break from “Walk”" }),
    );
    fireEvent.click(breakDialog.getByRole("button", { name: "Take a break" }));
    await screen.findByText("Paused “Walk”");
    await screen.findByText(/^On break$/);

    // Use "Change break..." to bound the open-ended break to Wed, Dec 30
    await pick("Walk", "Change break...");
    breakDialog = within(await screen.findByRole("dialog", { name: "Take a break from “Walk”" }));
    fireEvent.change(breakDialog.getByLabelText("Break until"), {
      target: { value: "2026-12-30" },
    });
    fireEvent.click(breakDialog.getByRole("button", { name: "Take a break" }));
    await screen.findByText("Paused “Walk” until Wed, Dec 30");
    await screen.findByText(/^On break until Wed, Dec 30$/);

    // Undo restores the open-ended break cleanly
    await click("Undo");
    await screen.findByText(/^On break$/);

    // Set until Wed, Dec 30 again, then shorten to Fri, Dec 25 and verify Undo restores Dec 30
    await pick("Walk", "Change break...");
    breakDialog = within(await screen.findByRole("dialog", { name: "Take a break from “Walk”" }));
    fireEvent.change(breakDialog.getByLabelText("Break until"), {
      target: { value: "2026-12-30" },
    });
    fireEvent.click(breakDialog.getByRole("button", { name: "Take a break" }));
    await screen.findByText(/^On break until Wed, Dec 30$/);

    await pick("Walk", "Change break...");
    breakDialog = within(await screen.findByRole("dialog", { name: "Take a break from “Walk”" }));
    fireEvent.change(breakDialog.getByLabelText("Break until"), {
      target: { value: "2026-12-25" },
    });
    fireEvent.click(breakDialog.getByRole("button", { name: "Take a break" }));
    await screen.findByText("Paused “Walk” until Fri, Dec 25");
    await screen.findByText(/^On break until Fri, Dec 25/);

    await click("Undo");
    await screen.findByText(/^On break until Wed, Dec 30$/);

    // Saving "Change break..." without changing the end date closes quietly with no Undo toast
    await pick("Walk", "Change break...");
    breakDialog = within(await screen.findByRole("dialog", { name: "Take a break from “Walk”" }));
    fireEvent.click(breakDialog.getByRole("button", { name: "Take a break" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText(/Paused “Walk”/)).toBeNull();
  });

  it("supports numeric goals, framed un-ticked note squares, Show all older notes, and opening at a specific date (#126)", async () => {
    const { habit: pushups } = await api.createHabit({
      title: "Push-ups",
      targetPerWeek: 5,
      dailyTarget: 30,
      unit: "push-ups",
    });
    // An old note older than 26 weeks (> 182 days before Dec 22)
    await api.logHabit({
      habitId: pushups.id,
      dateKey: "2026-01-12",
      completed: true,
      value: 30,
      note: "First winter workout",
    });
    // Recent notes: 5 more so "Show all" appears, plus an un-ticked partial day with a note
    for (const [dateKey, note] of [
      ["2026-12-14", "Note 1"],
      ["2026-12-15", "Note 2"],
      ["2026-12-16", "Note 3"],
      ["2026-12-17", "Note 4"],
      ["2026-12-18", "Note 5"],
    ] as const) {
      await api.logHabit({ habitId: pushups.id, dateKey, completed: true, value: 30, note });
    }
    await api.logHabit({
      habitId: pushups.id,
      dateKey: MONDAY,
      completed: false,
      value: 15,
      note: "Halfway there",
    });

    // Open directly at the old note's date (just like clicking a ⌘K search result!)
    await open(undefined, { habitId: pushups.id, habitDate: "2026-01-12" });
    await screen.findByRole("group", { name: "Mon, Jan 12" });
    await waitFor(() =>
      expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Note" }).value).toBe(
        "First winter workout",
      ),
    );

    // Partial un-ticked square on Monday has both data-partial and data-has-note attributes
    const days = screen.getByRole("group", { name: "Day" });
    const monSquare = within(days).getByRole("radio", { name: /Mon, Dec 21/ });
    expect(monSquare.getAttribute("data-partial")).toBe("true");
    expect(monSquare.getAttribute("data-has-note")).toBe("true");

    // "Show all" loads every note ever written, including the January one
    await click("Show all (7)");
    await screen.findByRole("button", { name: /First winter workout/ });
  });

  it("rejects sub-cent daily amounts below 0.01 in HabitDialog and accepts 0.01 cleanly", async () => {
    await open();
    await click("New habit");
    const add = dialog().getByRole<HTMLButtonElement>("button", { name: "Add habit" });

    fill("Name", "Vitamins");
    fill("Daily amount (optional)", "0.004");
    expect(add.disabled).toBe(true);
    expect(dialog().getByRole("alert").textContent).toContain("at least 0.01");

    fill("Daily amount (optional)", "0.009");
    expect(add.disabled).toBe(true);
    expect(dialog().getByRole("alert").textContent).toContain("at least 0.01");

    fill("Daily amount (optional)", "0.01");
    fill("Unit (optional)", "ml");
    expect(add.disabled).toBe(false);
    expect(dialog().queryByRole("alert")).toBeNull();

    fireEvent.click(add);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((await listed()).find((h) => h.title === "Vitamins")).toMatchObject({
      dailyTarget: 0.01,
      unit: "ml",
    });
  });
});
