import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import type { MutationOptions } from "../context.ts";
import { isRoutineDue } from "../routines.ts";

const AGENT: MutationOptions = { actor: { type: "agent", id: "claude-code" } };

let core: B4WorkCore;
let now: Date;

const at = (dateKey: string, time = "12:00") => new Date(`${dateKey}T${time}:00`);

beforeEach(() => {
  now = at("2026-12-24"); // A Thursday
  core = new B4WorkCore(":memory:", { clock: () => now });
});

afterEach(() => core.close());

/** Does something as if it had been another day. */
function on<Result>(dateKey: string, run: () => Result): Result {
  const today = now;
  now = at(dateKey);
  const result = run();
  now = today;
  return result;
}

const createSpace = (name: string) => core.createSpace({ name, template: "project" });

function finish(title: string, dateKey: string, spaceId: string | null = null, options = {}) {
  return on(dateKey, () => {
    const item = core.createItem({ title, spaceId }, options);
    return core.updateItem(item.id, { completedAt: now.toISOString() }, options);
  });
}

describe("the weekly review", () => {
  it("looks back on this week or the last one, and not only on the days so far", () => {
    finish("On the Sunday before", "2026-12-20");
    finish("On Monday", "2026-12-21");
    finish("Today", "2026-12-24");

    const thisWeek = core.getWeeklyReview();
    expect(thisWeek).toMatchObject({ from: "2026-12-21", to: "2026-12-27" });
    expect(thisWeek.done.doneItems.map(({ title }) => title)).toEqual(["Today", "On Monday"]);
    const lastWeek = core.getWeeklyReview({ week: "last" });
    expect(lastWeek).toMatchObject({ from: "2026-12-14", to: "2026-12-20" });
    expect(lastWeek.done.total.itemsDone).toBe(1);
  });

  it("has the numbers of the Metrics page, also when that is off", () => {
    finish("By an agent", "2026-12-16", createSpace("Work").space.id, AGENT);
    on("2026-12-18", () => core.logManualFocusSession({ actualMinutes: 75, label: "Focus" }));
    const metrics = core.getMetricsSummary({ days: 7, dateKey: "2026-12-20" });
    expect(metrics.total).toMatchObject({ itemsDone: 1, itemsDoneByAgents: 1, focusMinutes: 75 });
    core.setModuleConfig("metrics", { globalMode: "disabled" });
    expect(core.getWeeklyReview({ week: "last" }).done).toEqual(metrics);
  });

  it("has everything that needs a decision once, whatever the week is", () => {
    const { space } = createSpace("Work");
    core.createItem({ title: "An idea", type: "intake" });
    core.createItem({ title: "A task without a Space", type: "task" });
    core.createItem({
      title: "Pick a color",
      spaceId: space.id,
      waitingOn: "me",
      dueAt: "2026-12-26",
    });
    core.createItem({ title: "Pay the bill", spaceId: space.id, dueAt: "2026-12-30" });
    core.createItem({ title: "Day eight", spaceId: space.id, dueAt: "2026-12-31" });
    core.createItem({ title: "Late already", type: "task", dueAt: "2026-12-01" });
    core.createItem({ title: "Next month", type: "task", dueAt: "2027-01-20" });

    for (const week of ["this", "last"] as const) {
      const { needsMe, intake, stuck, dueSoon } = core.getWeeklyReview({ week });
      expect(needsMe.map(({ title }) => title)).toEqual(["Pick a color"]);
      expect(intake).toMatchObject({ items: [{ title: "An idea" }], total: 1 });
      expect(stuck).toEqual({ items: [], total: 0 });
      expect(dueSoon.map(({ title }) => title)).toEqual(["Late already", "Pay the bill"]);
    }
    core.setModuleConfig("intake", { globalMode: "disabled" });
    expect(core.getWeeklyReview().intake).toEqual({ items: [], total: 0 });
    core.setModuleConfig("today", { globalMode: "disabled" });
    expect(() => core.getWeeklyReview()).toThrow(/Today/);
  });

  describe("finds what is stuck", () => {
    const stuck = () => core.getWeeklyReview().stuck.items.map(({ item }) => item.title);

    it("when someone started or handed over an item, and then nothing happened for a week", () => {
      const { space, statuses } = createSpace("Work");
      const started = statuses.find(({ group }) => group === "in_progress")?.id;
      on("2026-12-17", () => {
        core.createItem({ title: "Started", spaceId: space.id, statusId: started });
        core.createItem({ title: "Not started", spaceId: space.id });
        core.createItem({ title: "In Later", spaceId: space.id, waitingOn: "date" });
        core.createItem({ title: "For me", spaceId: space.id, waitingOn: "me" });
      });
      on("2026-12-10", () => core.createItem({ title: "With Sam", waitingOn: "other" }));
      on("2026-12-12", () => core.createItem({ title: "With an agent", waitingOn: "agent" }));
      on("2026-12-18", () => core.createItem({ title: "Six days ago", waitingOn: "other" }));

      expect(stuck()).toEqual(["With Sam", "With an agent", "Started"]);
      expect(core.getWeeklyReview().stuck.items[0]?.lastChange).toBe(
        at("2026-12-10").toISOString(),
      );
    });

    it("unless someone wrote or worked on it, or a subtask moved on", () => {
      const waiting = { waitingOn: "other" } as const;
      const [commented, focused, parent, planned, left] = on("2026-12-10", () => [
        core.createItem({ title: "With a new comment", ...waiting }),
        core.createItem({ title: "With focus time", ...waiting }),
        core.createItem({ title: "With a subtask", ...waiting }),
        core.createItem({ title: "Planned for later", scheduledFor: "2026-12-30", ...waiting }),
        core.createItem({ title: "Left as it is", ...waiting }),
      ]);
      const subtask = on("2026-12-10", () =>
        core.createItem({ title: "The subtask", parentId: parent?.id }),
      );
      if (!commented || !focused || !planned || !left) throw new Error("Expected five items");
      expect(stuck()).toHaveLength(4);

      core.createItemComment({ itemId: commented.id, body: "Any news?", kind: "note" });
      core.logManualFocusSession({ itemId: focused.id, actualMinutes: 10 });
      core.updateItem(subtask.id, { completedAt: now.toISOString() });
      expect(stuck()).toEqual(["Left as it is"]);
      core.updateItem(left.id, { meta: { leftAsItIsOn: "2026-12-24" } });
      expect(stuck()).toEqual([]);

      now = at("2026-12-30");
      expect(stuck()).toEqual(["Planned for later"]);
      now = at("2026-12-31");
      expect(stuck()).toHaveLength(5);
    });

    it("also after a decision about it was undone, but not when that was redone", () => {
      const { id } = on("2026-12-10", () => core.createItem({ title: "Post", waitingOn: "other" }));
      const batchId = "a-decision";
      core.updateItem(id, { scheduledFor: "2026-12-24", waitingOn: null }, { batchId });
      core.updateItem(id, { waitingOn: "other" }, { batchId });
      expect(stuck()).toEqual([]);
      core.undoBatch(batchId);
      expect(core.getWeeklyReview().stuck.items).toMatchObject([
        { item: { title: "Post", scheduledFor: null }, lastChange: at("2026-12-10").toISOString() },
      ]);
      core.redoBatch(batchId);
      expect(stuck()).toEqual([]);
    });

    it("and how much there is when that is a lot", () => {
      on("2026-12-10", () => {
        for (let i = 0; i < 60; i += 1) core.createItem({ title: `${i}`, waitingOn: "other" });
      });
      expect(stuck()).toHaveLength(50);
      expect(core.getWeeklyReview().stuck.total).toBe(60);
    });

    it("and says nothing about agents where they are off", () => {
      const { space, statuses } = createSpace("Work");
      const started = statuses.find(({ group }) => group === "in_progress")?.id;
      const waitingOn = "agent";
      on("2026-12-10", () => {
        core.createItem({ title: "Handed over", spaceId: space.id, waitingOn });
        core.createItem({ title: "Also started", spaceId: space.id, statusId: started, waitingOn });
      });
      expect(stuck()).toHaveLength(2);
      core.setModuleConfig("agents", { globalMode: "disabled" });
      expect(core.getWeeklyReview().stuck.items).toMatchObject([
        { item: { title: "Also started", waitingOn: null } },
      ]);
    });

    it("hides and redacts No-Space agent items in stuck when Agents is set to per_space", () => {
      const { space } = createSpace("Work");
      on("2026-12-10", () => {
        core.createItem({ title: "Work agent task", spaceId: space.id, waitingOn: "agent" });
        core.createItem({ title: "No-Space stuck agent task", spaceId: null, waitingOn: "agent" });
        core.createItem({
          title: "No-Space silent agent task",
          spaceId: null,
          waitingOn: "agent",
          meta: { agentStartedAt: at("2026-12-20").toISOString() },
        });
      });

      expect(stuck().sort()).toEqual([
        "No-Space silent agent task",
        "No-Space stuck agent task",
        "Work agent task",
      ]);

      core.setModuleConfig("agents", { globalMode: "per_space" });
      core.setModuleConfig("agents", { spaceId: space.id, enabled: true });

      expect(stuck()).toEqual(["Work agent task"]);
    });
  });

  describe("resurfaces old Later items and counts untouched Backlog/Todo items", () => {
    const laterTitles = () => core.getWeeklyReview().later.items.map(({ item }) => item.title);

    it("surfaces up to 5 oldest unscheduled Later items put off 28+ days ago with honest total", () => {
      const { space } = createSpace("Work");
      on("2026-10-01", () => {
        core.createItem({ title: "Oldest", spaceId: space.id, waitingOn: "date" });
      });
      on("2026-10-10", () => {
        core.createItem({ title: "Second", spaceId: space.id, waitingOn: "date" });
      });
      on("2026-10-20", () => {
        core.createItem({ title: "Third", waitingOn: "date" });
      });
      on("2026-11-01", () => {
        core.createItem({ title: "Fourth", waitingOn: "date" });
      });
      on("2026-11-15", () => {
        core.createItem({ title: "Fifth", waitingOn: "date" });
      });
      on("2026-11-26", () => {
        // Exactly 28 days before 2026-12-24
        core.createItem({ title: "Sixth (28d)", waitingOn: "date" });
      });
      on("2026-11-27", () => {
        // 27 days before 2026-12-24: too fresh
        core.createItem({ title: "Fresh (27d)", waitingOn: "date" });
      });
      on("2026-09-01", () => {
        // Scheduled items are not unscheduled Later items
        core.createItem({
          title: "Scheduled Later",
          waitingOn: "date",
          scheduledFor: "2027-02-01",
        });
        const done = core.createItem({ title: "Done Later", waitingOn: "date" });
        core.updateItem(done.id, { completedAt: at("2026-09-02").toISOString() });
        const archived = core.createItem({ title: "Archived Later", waitingOn: "date" });
        core.updateItem(archived.id, { archivedAt: at("2026-09-02").toISOString() });
      });

      const review = core.getWeeklyReview();
      expect(laterTitles()).toEqual(["Oldest", "Second", "Third", "Fourth", "Fifth"]);
      expect(review.later.total).toBe(6);
      expect(review.later.items[0]?.since).toBe(at("2026-10-01").toISOString());
    });

    it("snoozes a Later item for another 4 weeks when left in Later, and restores on Undo", () => {
      const old = on("2026-10-01", () =>
        core.createItem({ title: "Rebuild shed", waitingOn: "date" }),
      );
      const newer = on("2026-11-01", () =>
        core.createItem({ title: "Sort attic", waitingOn: "date" }),
      );
      expect(laterTitles()).toEqual(["Rebuild shed", "Sort attic"]);

      const batchId = "leave-later";
      core.updateItem(
        old.id,
        { meta: { ...old.meta, laterReviewedOn: "2026-12-24" } },
        { batchId },
      );
      expect(laterTitles()).toEqual(["Sort attic"]);

      // Undoing brings it right back
      core.undoBatch(batchId);
      expect(laterTitles()).toEqual(["Rebuild shed", "Sort attic"]);

      // Re-apply and advance the clock: still hidden at 27 days, back at 28 days
      core.redoBatch(batchId);
      now = at("2027-01-20"); // 27 days after 2026-12-24
      expect(laterTitles()).toEqual(["Sort attic"]);

      now = at("2027-01-21"); // 28 days after 2026-12-24
      // Sort attic (never reviewed, effective 2026-11-01) comes ahead of Rebuild shed (reviewed 2026-12-24)
      expect(laterTitles()).toEqual(["Sort attic", "Rebuild shed"]);
      // Preserves the original put-off date for display
      expect(core.getWeeklyReview().later.items.find(({ item }) => item.id === old.id)?.since).toBe(
        at("2026-10-01").toISOString(),
      );

      // Moving out of Later and back to Later resets both waitingSince and laterReviewedOn
      core.updateItem(newer.id, { scheduledFor: "2027-01-21", waitingOn: null });
      core.updateItem(newer.id, { scheduledFor: null, waitingOn: "date" });
      expect(laterTitles()).toEqual(["Rebuild shed"]);
      expect(core.getItem(newer.id)?.meta.laterReviewedOn).toBeUndefined();
    });

    it("accounts for all six items after 90 days and matches the Untouched for a long time view", () => {
      const { space, statuses } = createSpace("Work");
      const backlog = statuses.find(({ group }) => group === "backlog")?.id;
      const todo = statuses.find(({ group }) => group === "todo")?.id;
      const inProgress = statuses.find(({ group }) => group === "in_progress")?.id;

      // Exact scenario from issue #94 on Day 0 (2026-12-24)
      const later1 = core.createItem({ title: "Later 1", spaceId: space.id, waitingOn: "date" });
      const later2 = core.createItem({ title: "Later 2", waitingOn: "date" });
      const later3 = core.createItem({ title: "Later 3", spaceId: space.id, waitingOn: "date" });
      const backlogItem = core.createItem({
        title: "Old backlog",
        spaceId: space.id,
        statusId: backlog,
      });
      const todoItem = core.createItem({ title: "Old todo", spaceId: space.id, statusId: todo });
      core.createItem({ title: "Old in progress", spaceId: space.id, statusId: inProgress });

      // 89 days later (2027-03-23): untouched backlog count is still 0
      now = at("2027-03-23");
      expect(core.getWeeklyReview().untouchedBacklogCount).toBe(0);
      expect(core.runSmartView("builtin:untouched").items).toEqual([]);

      // 90 days later (2027-03-24): all 6 items are surfaced cleanly
      now = at("2027-03-24");
      const review = core.getWeeklyReview();
      expect(review.stuck.items.map(({ item }) => item.title)).toEqual(["Old in progress"]);
      expect(review.later.total).toBe(3);
      expect(review.later.items.map(({ item }) => item.id).sort()).toEqual(
        [later1.id, later2.id, later3.id].sort(),
      );
      expect(review.untouchedBacklogCount).toBe(2);

      // The built-in view matches the exact same 2 items
      const view = core.runSmartView("builtin:untouched");
      expect(view.total).toBe(2);
      expect(view.items.map(({ id }) => id).sort()).toEqual([backlogItem.id, todoItem.id].sort());

      // Bootstrap counts match as well
      const boot = core.getBootstrap();
      expect(boot.counts.laterStale).toBe(3);
      expect(boot.counts.untouchedBacklog).toBe(2);

      // Touching one drops it from both the review count and the view
      core.updateItem(todoItem.id, { priority: "low" });
      expect(core.getWeeklyReview().untouchedBacklogCount).toBe(1);
      expect(core.runSmartView("builtin:untouched").items.map(({ title }) => title)).toEqual([
        "Old backlog",
      ]);
    });
  });
});

describe("the page of a week", () => {
  const write = (notes?: string, week: "this" | "last" = "this") =>
    core.writeWeeklyPage({ week, notes });

  it("says what got done where, and by which agent", () => {
    const work = createSpace("Work").space.id;
    finish("Write *all* the tests", "2026-12-21", work);
    finish("Fix the menu", "2026-12-22", work, AGENT);
    finish("1. Buy milk", "2026-12-23");
    core.logManualFocusSession({ spaceId: work, actualMinutes: 75 });
    const walk = core.createHabit({ title: "Walk", targetPerWeek: 5 });
    core.logHabit({ habitId: walk.id, dateKey: "2026-12-23", completed: true });
    const cycle = core.createCycle({
      spaceId: work,
      name: "Launch",
      startDate: "2026-12-14",
      endDate: "2026-12-23",
    });
    core.createItem({ title: "In the cycle", spaceId: work, cycleId: cycle.id });

    const { page, outcome } = write("A good week.");
    expect(outcome).toBe("created");
    const personalId = core.listSpaces().find((s) => s.slug === "personal")?.id;
    expect(page).toMatchObject({ title: "Weekly review · Dec 21 – 27, 2026", spaceId: personalId });
    expect(page.contentMd.split("\n")).toEqual([
      "<!-- b4work:weekly-summary:start 2026-12-21 -->",
      "3 items done, 1 of them by agents · 1h 15m of focus time",
      "",
      "## Done",
      "### Work",
      "- Fix the menu (Claude Code)",
      "- Write \\*all\\* the tests",
      "",
      "### Personal",
      "- 1\\. Buy milk",
      "",
      "## Habits",
      "- **Walk:** 1 of 4 days",
      "",
      "## Cycles",
      "- **Work · Launch:** 0 of 1 done",
      "<!-- b4work:weekly-summary:end -->",
      "",
      "## Notes",
      "A good week.",
      "",
    ]);
    expect(core.getWeeklyReview().page).toEqual({ id: page.id, title: page.title });
    expect(core.getWeeklyReview({ week: "last" }).page).toBeNull();
  });

  it("follows what gets done, and leaves everything else to people", () => {
    finish("Call the bank", "2026-12-21");
    const { page } = write();
    expect(page.contentMd).toContain("## Done\n### Personal\n- Call the bank\n");
    expect(page.contentMd).toContain("## Notes\n- What went well?\n");
    expect(write()).toMatchObject({ outcome: "unchanged", page: { id: page.id, version: 1 } });

    // The first notes take the place of the questions, and the next ones come after them
    expect(write("It costs $& now.").page.contentMd).toMatch(/## Notes\nIt costs \$& now\.\n$/);
    core.updatePage(page.id, { title: "Before Christmas" });
    finish("Wrap the $1 gifts", "2026-12-24");
    const { page: later, outcome } = write("One more thing.");
    expect(outcome).toBe("updated");
    expect(later).toMatchObject({ id: page.id, title: "Before Christmas" });
    expect(later.contentMd).toContain("- Wrap the $1 gifts\n- Call the bank\n");
    expect(later.contentMd).toMatch(/## Notes\nIt costs \$& now\.\n\nOne more thing\.\n$/);

    // Whoever takes out the part of B4Work doesn't get it back
    core.updatePage(page.id, {
      contentMd: "Just this.",
      title: "Weekly review · Dec 21 – 27, 2026",
    });
    expect(write("And this.").page).toMatchObject({
      id: page.id,
      contentMd: "Just this.\n\nAnd this.\n",
    });
  });

  it("needs Pages for more than some Spaces", () => {
    core.setModuleConfig("pages", { globalMode: "per_space" });
    expect(() => write("Hello")).toThrow(/Pages/);
    expect(core.getWeeklyReview().page).toBeNull();
  });
});

describe("the routine that writes the page every week", () => {
  const routine = () => {
    const found = core.listRoutines().find(({ kind }) => kind === "weekly_review_page");
    if (!found) throw new Error("Expected the routine");
    return found;
  };

  /** What the server does every few minutes. Says what came of it, if it was time. */
  const tick = async (dateKey: string, time = "12:00") => {
    now = at(dateKey, time);
    if (!isRoutineDue(routine(), now)) return null;
    return (await core.runRoutine(routine().id, { manual: false })).run.summary;
  };

  it("is off until someone wants it", async () => {
    expect(await tick("2026-12-24")).toBeNull();
    expect(await tick("2026-12-28")).toBeNull();
    expect(core.listPages({ kind: "doc" })).toEqual([]);
  });

  it("writes about the week before on the first day the computer is on", async () => {
    for (const day of ["2026-12-16", "2026-12-23", "2027-01-02"]) finish(`Done on ${day}`, day);
    core.updateRoutine(routine().id, { enabled: true });
    // The first page is about the week in which someone wanted one
    expect(await tick("2026-12-24")).toBeNull();
    expect(await tick("2026-12-27", "23:59")).toBeNull();
    // Asleep on Monday and Tuesday
    expect(await tick("2026-12-30", "08:00")).toBe('Wrote "Weekly review · Dec 21 – 27, 2026"');
    expect(await tick("2026-12-30", "20:00")).toBeNull();
    expect(await tick("2027-01-04", "00:05")).toBe(
      'Wrote "Weekly review · Dec 28, 2026 – Jan 3, 2027"',
    );
    const pages = core.listPages({ kind: "doc" }).map(({ contentMd }) => contentMd);
    expect(pages.map((text) => text.match(/Done on [\d-]+/g))).toEqual([
      ["Done on 2027-01-02"],
      ["Done on 2026-12-23"],
    ]);
  });

  it("brings the page up to date that someone has written already", async () => {
    finish("On Friday", "2026-12-18");
    now = at("2026-12-18");
    core.writeWeeklyPage({ notes: "Early this time." });
    finish("On Sunday", "2026-12-20");
    on("2026-12-15", () => core.updateRoutine(routine().id, { enabled: true }));
    expect(await tick("2026-12-21")).toBe('Updated "Weekly review · Dec 14 – 20, 2026"');
    const [page, ...others] = core.listPages({ kind: "doc" });
    expect(others).toEqual([]);
    expect(page?.contentMd).toContain("- On Sunday\n- On Friday\n");
    expect(page?.contentMd).toContain("Early this time.");
    expect((await core.runRoutine(routine().id, { manual: true })).run.summary).toBe(
      'Nothing new for "Weekly review · Dec 14 – 20, 2026"',
    );
  });

  it("tries again when something went wrong", async () => {
    finish("Something", "2026-12-24");
    core.updateRoutine(routine().id, { enabled: true });
    vi.spyOn(core, "writeLastWeeksPage").mockImplementationOnce(() => {
      throw new Error("The disk is full");
    });
    expect(await tick("2026-12-28", "08:00")).toBe("The disk is full");
    expect(await tick("2026-12-28", "08:05")).toBeNull();
    expect(await tick("2026-12-28", "08:15")).toBe('Wrote "Weekly review · Dec 21 – 27, 2026"');
    expect(await tick("2026-12-28", "09:00")).toBeNull();
  });

  it("writes no page about a week off, and none without Pages", async () => {
    core.updateRoutine(routine().id, { enabled: true });
    expect(await tick("2026-12-28")).toBe("Skipped, because nothing got done last week");
    finish("Something", "2026-12-28");
    core.setModuleConfig("pages", { globalMode: "per_space" });
    expect(await tick("2027-01-04")).toBe("Skipped, because Pages is only on in some Spaces");
    core.setModuleConfig("pages", { globalMode: "disabled" });
    expect(await tick("2027-01-11")).toBe("Skipped, because Pages is off");
    expect(core.listPages({ kind: "doc" })).toEqual([]);
  });
});
