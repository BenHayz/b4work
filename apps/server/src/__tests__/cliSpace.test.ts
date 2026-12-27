import type { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type SpaceCommandArgs, runSpaceCommand } from "../cli-space.ts";
import { openCliWorkspace } from "./cliWorkspace.ts";

const TODAY = "2026-12-22";
const REPO = "/srv/secret-client/website";

describe.each(["is running", "is not running"])("b4work space, while B4Work %s", (state) => {
  let workspace: Awaited<ReturnType<typeof openCliWorkspace>>;
  let core: B4WorkCore;
  let spaceId: string;

  beforeEach(async () => {
    workspace = await openCliWorkspace({ isRunning: state === "is running" });
    core = workspace.core;
    const { space } = core.createSpace({
      name: "Website",
      description: "Everything about the new site",
      template: "project",
      repoPath: REPO,
    });
    spaceId = space.id;
  });

  afterEach(() => workspace.close());

  const add = (title: string, input: Partial<Parameters<B4WorkCore["createItem"]>[0]> = {}) =>
    core.createItem({ spaceId, title, ...input });
  const asAgent = { actor: { type: "agent", id: "claude-code" } } as const;
  const run = (args: Partial<SpaceCommandArgs> = {}) =>
    workspace.run(runSpaceCommand, { space: "website", ...args });
  /** With "a1b2c3" for every ID, and without the thin spaces of some date formatters. */
  const print = async (args?: Partial<SpaceCommandArgs>) =>
    (await run(args)).out.replaceAll(/\[[0-9a-f]{6}\]/g, "[a1b2c3]").replaceAll(/[^\S\n]/g, " ");

  it("says what needs someone, what is next and what got done", async () => {
    const space = core.getSpace(spaceId);
    core.updateSpace(spaceId, {
      settings: { ...space?.settings, agentInstructions: "Work on a branch.\nRun the tests." },
    });
    const texts = add("Write the texts", {
      priority: "high",
      dueAt: "2026-12-20T23:59:59.000Z",
    });
    add("Check the spelling", { parentId: texts.id });
    core.updateItem(add("Find a writer", { parentId: texts.id }).id, {
      completedAt: core.nowIso(),
    });
    add("Translate them", { blockedByIds: [texts.id] });
    add("Pick a photo", { scheduledFor: TODAY, dueAt: "2026-12-23T23:59:59.000Z" });
    add("Choose a name", {
      priority: "urgent",
      waitingOn: "me",
      waitingNote: "Is .com fine?",
      agentRef: "claude-code",
    });
    add("Ask the printer", { waitingOn: "other" });
    add("Think about a shop", { waitingOn: "date", scheduledFor: "2027-03-01" });
    core.updateItem(add("Draw a logo").id, { completedAt: core.nowIso() }, asAgent);
    core.logManualFocusSession({ spaceId, label: "Sketches", actualMinutes: 75 });
    core.createCycle({
      spaceId,
      name: "Launch",
      startDate: "2026-12-21",
      endDate: "2027-01-03",
    });
    core.setModuleConfig("habits", { spaceId, enabled: true });
    core.createHabit({ spaceId, title: "Read feedback", targetPerWeek: 5 });
    core.createPage({ spaceId, title: "Plan", contentMd: "First the menu" });

    expect(await print()).toBe(
      [
        "Website, Tue, Dec 22",
        "Everything about the new site",
        "",
        "6 open items (with their subtasks): 1 overdue, 1 due in the next 7 days, 1 blocked, 1 waiting on someone else, 1 for later",
        "Todo 6 · Done 1",
        "",
        "Needs me",
        "  - [a1b2c3] Choose a name: urgent",
        "      ↳ Claude Code: Is .com fine?",
        "",
        "Up next",
        "  - [a1b2c3] Write the texts: high, was due Sun, Dec 20, unblocks 1, 1 of 2 subtasks done",
        "  - [a1b2c3] Pick a photo: due tomorrow, planned for today",
        "",
        "In the last 7 days",
        "  2 items done, 1 of them by agents",
        "  1h 15m of focus time",
        "",
        "Cycles",
        "  - Launch: Dec 21 – Jan 3, 12 days left, no items yet",
        "",
        "Habits",
        "  - [ ] [a1b2c3] Read feedback: 0 of 5 days this week, 1 day to spare",
        "",
        "Pages",
        "  - [a1b2c3] Plan",
        "",
        "Instructions for agents",
        "  Work on a branch. Run the tests.",
        "",
      ].join("\n"),
    );
  });

  it("says little about a new Space", async () => {
    core.createSpace({ name: "Garden", template: "project" });
    expect(await print({ space: "garden" })).toBe("Garden, Tue, Dec 22\n\nNo items yet\n");
    add("Plant the tulips");
    expect(await print()).toContain("\n1 open item\nTodo 1\n");
  });

  it("tells about approvals, unless agents are off", async () => {
    const { id } = add("Old draft", { waitingOn: "agent" });
    core.submitProposal(
      {
        commandId: "items.delete",
        payload: { id },
        title: "Delete the old draft",
        kind: "delete",
        spaceId,
      },
      () => null,
      asAgent,
    );
    expect(await print()).toContain("Needs me\n  - 1 approval to look at with: b4work approvals\n");
    expect(await print()).toContain("1 open item (with its subtasks): 1 with agents\n");
    core.setModuleConfig("agents", { globalMode: "disabled" });
    const withoutAgents = await print();
    expect(withoutAgents).toContain("1 open item\n");
    expect(withoutAgents).not.toMatch(/approval|agents/);
  });

  it("finds the Space by its name, its address or its ID, and tells programs everything", async () => {
    add("Write the texts");
    for (const space of ["Website", "website", spaceId]) {
      const { code, out } = await run({ space, json: true });
      expect(code).toBe(0);
      expect(JSON.parse(out)).toMatchObject({
        source: state === "is running" ? "http" : "sqlite",
        overview: { hasRepo: true, open: { total: 1 }, upNext: [{ title: "Write the texts" }] },
      });
      expect(out).not.toContain(REPO);
    }
    expect(await run({ space: "webshop" })).toEqual({
      code: 1,
      out: 'There is no Space called "webshop". Use Website.\n',
    });
  });
});
