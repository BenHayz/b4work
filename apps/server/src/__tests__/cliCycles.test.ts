import type { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CyclesCommandArgs, runCyclesCommand } from "../cli-cycles.ts";
import { openCliWorkspace } from "./cliWorkspace.ts";

describe.each(["is running", "is not running"])("b4work cycles, while B4Work %s", (state) => {
  let workspace: Awaited<ReturnType<typeof openCliWorkspace>>;
  let core: B4WorkCore;

  beforeEach(async () => {
    workspace = await openCliWorkspace({ isRunning: state === "is running" });
    core = workspace.core;
    const website = core.createSpace({ name: "Website", template: "project" }).space;
    const garden = core.createSpace({ name: "Garden", template: "project" }).space;
    const make = (name: string, startDate: string, endDate: string, spaceId = website.id) =>
      core.createCycle({ spaceId, name, startDate, endDate }).id;
    const add = (cycleId: string, title: string, completedAt?: string) => {
      const { id } = core.createItem({ spaceId: website.id, cycleId, title });
      if (completedAt) core.updateItem(id, { completedAt });
    };
    make("Sprint 10", "2026-11-23", "2026-12-06");
    const over = make("Sprint 11", "2026-12-07", "2026-12-20");
    add(over, "Buy a name", core.nowIso());
    add(over, "Write the text");
    add(make("Sprint 12", "2026-12-21", "2027-01-03"), "Choose photos");
    make("Spring", "2027-03-01", "2027-03-14", garden.id);
  });

  afterEach(() => workspace.close());

  const run = (args: Partial<CyclesCommandArgs> = {}) => workspace.run(runCyclesCommand, args);
  /** Some versions of the date formatter put thin spaces around the dash. */
  const print = async (args?: Partial<CyclesCommandArgs>) =>
    (await run(args)).out.replaceAll(/[^\S\n]/g, " ");

  it("shows how far each one is, and what needs someone first", async () => {
    expect(await print()).toBe(
      [
        "Cycles, Tue, Dec 22",
        "",
        "Time is up",
        "  - Sprint 11 (Website): Dec 7 – 20, 1 of 2 done, 1 still open",
        "",
        "Now",
        "  - Sprint 12 (Website): Dec 21 – Jan 3, 12 days left, 0 of 1 done",
        "",
        "Coming up",
        "  - Spring (Garden): Mar 1 – 14, 2027, starts in 69 days, no items yet",
        "",
      ].join("\n"),
    );
  });

  it("shows the finished ones when asked, and one Space on its own", async () => {
    expect(await print({ all: true })).toContain(
      "\nFinished\n  - Sprint 10 (Website): Nov 23 – Dec 6, no items\n",
    );
    const garden = await print({ spaceFlag: "Garden" });
    expect(garden).toContain("Spring");
    expect(garden).not.toContain("Sprint");
    core.createSpace({ name: "Family", template: "project" });
    expect(await print({ spaceFlag: "family" })).toBe("Cycles, Tue, Dec 22\n  (none)\n");
  });

  it("gives everything to programs", async () => {
    expect(JSON.parse((await run({ json: true })).out)).toMatchObject({
      source: state === "is running" ? "http" : "sqlite",
      cycles: [
        { name: "Sprint 11", status: "overdue", completedItems: 1, totalItems: 2 },
        { name: "Sprint 12", status: "active" },
        { name: "Spring", status: "upcoming" },
      ],
    });
  });

  it("says what is wrong", async () => {
    expect(await run({ spaceFlag: "work" })).toEqual({
      code: 1,
      out: 'There is no Space called "work". Use Website or Garden.\n',
    });
    core.setModuleConfig("cycles", { globalMode: "disabled" });
    expect((await run()).code).toBe(1);
  });
});
