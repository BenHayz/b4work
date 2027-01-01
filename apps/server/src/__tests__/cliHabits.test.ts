import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { shiftDateKey } from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type HabitsCommandArgs, runHabitsCommand } from "../cli-habits.ts";
import { openCliWorkspace } from "./cliWorkspace.ts";

const TODAY = "2026-12-22";

describe.each(["is running", "is not running"])("b4work habits, while B4Work %s", (state) => {
  let workspace: Awaited<ReturnType<typeof openCliWorkspace>>;
  let core: B4WorkCore;
  let walkId: string;

  beforeEach(async () => {
    workspace = await openCliWorkspace({ isRunning: state === "is running" });
    core = workspace.core;
    const { space } = core.createSpace({ name: "Health", template: "habits" });
    walkId = core.createHabit({ title: "Morning walk", targetPerWeek: 5, spaceId: space.id }).id;
    core.createHabit({ title: "Read 10 pages" });
  });

  afterEach(() => workspace.close());

  const run = (args: Partial<HabitsCommandArgs> = {}) =>
    workspace.run(runHabitsCommand, { dateKey: TODAY, ...args });
  const log = (habit: string, args: Partial<HabitsCommandArgs> = {}) =>
    run({ subcommand: "log", habit, ...args });

  it("shows how the week is going", async () => {
    core.logHabit({ habitId: walkId, dateKey: "2026-12-21", completed: true });
    core.logHabit({ habitId: walkId, dateKey: TODAY, completed: true, note: "Along the river" });
    const [, read] = core.listHabits();
    expect(await run()).toEqual({
      code: 0,
      out: [
        "Habits, Tue, Dec 22",
        `  - [x] [${walkId.slice(0, 6)}] Morning walk (Health): 2 of 5 days this week, 2 days to spare`,
        "      ↳ Along the river",
        `  - [ ] [${read?.habit.id.slice(0, 6)}] Read 10 pages (Personal): 0 of 6 days this week`,
        "",
      ].join("\n"),
    });
    expect((await run({ spaceFlag: "health" })).out).not.toContain("Read");
  });

  it("checks a habit off by a part of its name or its ID, and takes it back", async () => {
    expect(await log("walk", { note: " In the rain " })).toEqual({
      code: 0,
      out: 'Checked off "Morning walk" for Tue, Dec 22: In the rain\n',
    });
    expect((await log(walkId.slice(0, 6), { dateKey: "2026-12-21" })).out).toBe(
      'Checked off "Morning walk" for Mon, Dec 21\n',
    );
    expect(core.listHabits()[0]).toMatchObject({ completedThisWeek: 2, completedToday: true });

    expect((await log("MORNING WALK", { uncheck: true })).out).toBe(
      'Unchecked "Morning walk" for Tue, Dec 22: In the rain\n',
    );
    expect(core.listHabits()[0]).toMatchObject({ completedThisWeek: 1, completedToday: false });
    // It was the user, not an agent
    expect(core.listEvents({ limit: 1 })[0]).toMatchObject({ actorType: "user", actorId: "cli" });
  });

  it("gives everything to programs", async () => {
    const list = JSON.parse((await run({ json: true })).out);
    expect(list).toMatchObject({
      source: state === "is running" ? "http" : "sqlite",
      dateKey: TODAY,
      habits: [{ habit: { title: "Morning walk" }, completedThisWeek: 0 }, {}],
    });
    const logged = JSON.parse((await log("walk", { json: true })).out);
    expect(logged).toMatchObject({ habit: { id: walkId }, entry: { completed: true } });
  });

  it("says what is wrong", async () => {
    const eveningWalk = core.createHabit({ title: "Evening walk" });
    expect(await log("walk")).toEqual({
      code: 1,
      out: `Several habits fit "walk": "Morning walk" (Health, ${walkId.slice(0, 6)}), "Evening walk" (Personal, ${eveningWalk.id.slice(0, 6)}). Pass --space <name>, use the ID, or write more of the name.\n`,
    });
    expect((await log("run")).out).toBe(
      'There is no habit called "run". Use Morning walk, Read 10 pages, or Evening walk.\n',
    );
    expect((await run({ spaceFlag: "work" })).out).toBe(
      'There is no Space called "work". Use Health or Personal.\n',
    );
    expect((await run({ dateKey: "2026-02-31" })).out).toBe(
      '"2026-02-31" is not a date. Write it as in 2026-12-24.\n',
    );
    expect((await log("Read", { note: "a".repeat(301) })).out).toBe(
      "A note can have 300 characters at most.\n",
    );
    expect(core.listHabits().some((entry) => entry.completedToday)).toBe(false);
  });

  it("rejects empty or whitespace habit names even with a single habit, and disambiguates duplicate titles", async () => {
    // Remove the second habit so only "Morning walk" remains
    const readHabit = core.listHabits().find((entry) => entry.habit.title === "Read 10 pages");
    if (!readHabit) throw new Error("Expected Read 10 pages habit");
    core.deleteHabit(readHabit.habit.id);

    for (const empty of ["", "   "]) {
      expect(await log(empty)).toEqual({
        code: 1,
        out: "Give a habit name or ID.\n",
      });
    }
    expect(core.listHabits({ dateKey: TODAY })[0]?.completedToday).toBe(false);

    // Duplicate exact titles across Spaces and No Space include Space name + 6-char ID
    const { space: work } = core.createSpace({ name: "Work", template: "habits" });
    const noSpaceWalk = core.createHabit({ title: "Morning walk" });
    const workWalk = core.createHabit({ title: "Morning walk", spaceId: work.id });

    expect(await log("Morning walk")).toEqual({
      code: 1,
      out: `Several habits fit "Morning walk": "Morning walk" (Health, ${walkId.slice(0, 6)}), "Morning walk" (Personal, ${noSpaceWalk.id.slice(0, 6)}), "Morning walk" (Work, ${workWalk.id.slice(0, 6)}). Pass --space <name>, use the ID, or write more of the name.\n`,
    });

    // Disambiguate by --space and by 6-char ID
    expect(await log("Morning walk", { spaceFlag: "Work" })).toEqual({
      code: 0,
      out: 'Checked off "Morning walk" for Tue, Dec 22\n',
    });
    expect(await log(noSpaceWalk.id.slice(0, 6))).toEqual({
      code: 0,
      out: 'Checked off "Morning walk" for Tue, Dec 22\n',
    });
    const byId = new Map(core.listHabits({ dateKey: TODAY }).map((e) => [e.habit.id, e]));
    expect(byId.get(walkId)?.completedToday).toBe(false);
    expect(byId.get(workWalk.id)?.completedToday).toBe(true);
    expect(byId.get(noSpaceWalk.id)?.completedToday).toBe(true);
  });

  it("shows archived habits only when asked", async () => {
    core.updateHabit(walkId, { archivedAt: core.nowIso() });
    expect((await run()).out).not.toContain("Morning walk");
    expect((await run({ archived: true })).out).toContain("Morning walk (Health) [archived]: ");
    expect((await log("Morning walk")).code).toBe(1);
  });

  it("keeps weeks in a row after raising days per week (#39)", async () => {
    const swim = core.createHabit({ title: "Swim", targetPerWeek: 3 });
    for (let w = 8; w >= 1; w -= 1) {
      const mon = shiftDateKey("2026-12-21", -7 * w);
      for (const offset of [0, 2, 4]) {
        core.logHabit({ habitId: swim.id, dateKey: shiftDateKey(mon, offset), completed: true });
      }
    }
    core.logHabit({ habitId: swim.id, dateKey: "2026-12-21", completed: true });
    core.logHabit({ habitId: swim.id, dateKey: "2026-12-22", completed: true });

    core.updateHabit(swim.id, { targetPerWeek: 4 });
    const out = (await run({ dateKey: "2026-12-22" })).out;
    expect(out).toContain(
      "Swim (Personal): 2 of 4 days this week, 3 days to spare, 8 weeks in a row",
    );
  });

  it("logs and displays numeric habit amounts and break status (#97, #126)", async () => {
    const pushups = core.createHabit({
      title: "Push-ups",
      targetPerWeek: 5,
      dailyTarget: 30,
      unit: "push-ups",
    });
    expect(await log("push", { amount: 15, note: "Morning set" })).toEqual({
      code: 0,
      out: 'Logged 15 push-ups for "Push-ups" on Tue, Dec 22 (15 of 30 push-ups): Morning set\n',
    });
    expect(
      core.listHabits({ dateKey: TODAY }).find((h) => h.habit.id === pushups.id),
    ).toMatchObject({
      completedToday: false,
      valueToday: 15,
    });
    expect(await log("push", { amount: 30 })).toEqual({
      code: 0,
      out: 'Logged 30 push-ups for "Push-ups" on Tue, Dec 22 (done): Morning set\n',
    });
    expect((await run()).out).toContain("30 of 30 push-ups today");
    expect((await run()).out).toContain("30 push-ups this week");

    core.setHabitsBreak({
      habitIds: [pushups.id],
      action: "start",
      from: TODAY,
      to: "2026-12-27",
    });
    expect((await run()).out).toContain("On break until Sun, Dec 27");
  });
});

it("b4work habits is a command of its own", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b4work-cli-habits-"));
  const dbPath = join(dir, "state.sqlite");
  const core = new B4WorkCore(dbPath);
  try {
    core.createHabit({ title: "Morning walk", targetPerWeek: 5 });
    const pushups = core.createHabit({
      title: "Push-ups",
      targetPerWeek: 5,
      dailyTarget: 30,
      unit: "push-ups",
    });
    core.logHabit({
      habitId: pushups.id,
      dateKey: "2026-10-05",
      completed: true,
      value: 30,
      note: "Garden deck workout",
    });
    const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
    const clockSetup = fileURLToPath(new URL("../../../../tests/setup/clock.mts", import.meta.url));
    const run = async (...args: string[]) =>
      (
        await promisify(execFile)(process.execPath, [
          "--import",
          clockSetup,
          cli,
          "habits",
          ...args,
          "--db",
          dbPath,
        ])
      ).stdout;
    expect(await run("log", "walk", "--date", TODAY, "--note", "Along the river")).toBe(
      'Checked off "Morning walk" for Tue, Dec 22: Along the river\n',
    );
    expect(await run("--date", TODAY)).toContain("Morning walk (Personal): 1 of 4 days this week");
    expect(await run("log", "push-ups", "--date", TODAY, "--amount", "25")).toContain(
      'Logged 25 push-ups for "Push-ups" on Tue, Dec 22 (25 of 30 push-ups)',
    );
    const searchOut = (
      await promisify(execFile)(process.execPath, [
        "--import",
        clockSetup,
        cli,
        "search",
        "deck",
        "--type",
        "habit",
        "--db",
        dbPath,
      ])
    ).stdout;
    expect(searchOut).toContain("Push-ups");
    expect(searchOut).toContain("Mon, Oct 5: Garden deck workout");

    // Empty / whitespace habit names in CLI are rejected even when only one habit exists
    const singleDir = mkdtempSync(join(tmpdir(), "b4work-cli-single-habit-"));
    const singleDbPath = join(singleDir, "state.sqlite");
    const singleCore = new B4WorkCore(singleDbPath);
    try {
      singleCore.createHabit({ title: "Stretch", targetPerWeek: 5 });
      for (const blank of ["", "   "]) {
        const res = await promisify(execFile)(process.execPath, [
          cli,
          "habits",
          "log",
          blank,
          "--date",
          TODAY,
          "--db",
          singleDbPath,
        ]).then(
          ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
          (err: { code?: number; stdout?: string; stderr?: string }) => ({
            code: Number(err.code ?? 1),
            stdout: err.stdout ?? "",
            stderr: err.stderr ?? "",
          }),
        );
        expect(res.code).toBe(1);
        expect(res.stderr).toContain("Usage: b4work habits log <name or ID>");
      }
      expect(singleCore.listHabits({ dateKey: TODAY })[0]?.completedToday).toBe(false);
    } finally {
      singleCore.close();
      rmSync(singleDir, { recursive: true, force: true });
    }
  } finally {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("b4work habits doesn't make a new data file where there is none", async () => {
  let out = "";
  const dbPath = join(tmpdir(), "b4work-there-is-none", "state.sqlite");
  const code = await runHabitsCommand({
    dbPath,
    explicitDbFlag: true,
    io: {
      stdout: () => {},
      stderr: (text) => {
        out += text;
      },
    },
  });
  expect({ code, out }).toEqual({ code: 1, out: `There is no data file at ${dbPath}\n` });
});
