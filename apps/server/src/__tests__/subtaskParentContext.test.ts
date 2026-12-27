import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runInboxCommand, runSearchCommand, runTodayCommand } from "../cli-commands.ts";
import { runSpaceCommand } from "../cli-space.ts";
import type { CliIo } from "../cliApi.ts";
import { openDataFile } from "../mcp/api.ts";
import { type Agent, connectAgent } from "./agent.ts";

const TODAY = "2026-12-22";
const OVERDUE = "2026-12-20";
const due = (dateKey: string) => `${dateKey}T23:59:59.000Z`;
const shortIdOf = (item: { id: string }) => item.id.slice(0, 8);

function captureIo(): { io: CliIo; out: () => string; err: () => string } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (chunk) => stdout.push(chunk),
      stderr: (chunk) => stderr.push(chunk),
    },
    out: () => stdout.join(""),
    err: () => stderr.join(""),
  };
}

describe("Subtask parent context in MCP and CLI (#146)", () => {
  let dir: string;
  let dbPath: string;
  let core: B4WorkCore;
  let agent: Agent;
  let cateringId: string;
  let callsLabelId: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "b4work-subtask-context-"));
    dbPath = join(dir, "b4work.sqlite");
    core = new B4WorkCore(dbPath, { clock: () => new Date(`${TODAY}T10:00:00`) });
    const { space } = core.createSpace({ name: "Catering", template: "project" });
    cateringId = space.id;
    callsLabelId = core.createLabel({ spaceId: cateringId, name: "calls", color: "#3b82f6" }).id;
    agent = await connectAgent(await openDataFile(core));
  });

  afterEach(async () => {
    await agent.close();
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function seedTwinSubtasks() {
    const museum = core.createItem({ spaceId: cateringId, title: "Museum event" });
    const tennis = core.createItem({ spaceId: cateringId, title: "Tennis club event" });

    const museumHelpers = core.createItem({
      spaceId: cateringId,
      parentId: museum.id,
      title: "Book helpers",
      labelIds: [callsLabelId],
      scheduledFor: TODAY,
      dueAt: due(OVERDUE),
    });
    const tennisHelpers = core.createItem({
      spaceId: cateringId,
      parentId: tennis.id,
      title: "Book helpers",
      labelIds: [callsLabelId],
      scheduledFor: TODAY,
      dueAt: due(OVERDUE),
    });
    const museumConfirm = core.createItem({
      spaceId: cateringId,
      parentId: museum.id,
      title: "Confirm the date",
      waitingOn: "me",
      waitingNote: "Which hall?",
    });
    const tennisConfirm = core.createItem({
      spaceId: cateringId,
      parentId: tennis.id,
      title: "Confirm the date",
      waitingOn: "me",
      waitingNote: "Indoor or outdoor?",
    });
    const museumOffer = core.createItem({
      spaceId: cateringId,
      parentId: museum.id,
      title: "Send offer",
    });
    const tennisOffer = core.createItem({
      spaceId: cateringId,
      parentId: tennis.id,
      title: "Send offer",
    });
    core.updateItem(museumOffer.id, { completedAt: core.nowIso() });
    core.updateItem(tennisOffer.id, { completedAt: core.nowIso() });

    const museumLater = core.createItem({
      spaceId: cateringId,
      parentId: museum.id,
      title: "Archive receipts",
      waitingOn: "date",
    });
    const museumAgent = core.createItem({
      spaceId: cateringId,
      parentId: museum.id,
      title: "Draft menu",
      waitingOn: "agent",
    });

    return {
      museum,
      tennis,
      museumHelpers,
      tennisHelpers,
      museumConfirm,
      tennisConfirm,
      museumOffer,
      tennisOffer,
      museumLater,
      museumAgent,
    };
  }

  it("includes partOf next to parentId in b4work_list_items, b4work_get_briefing, b4work_get_space_context, b4work_search, and b4work_get_item", async () => {
    const { museum, tennis, museumHelpers, tennisHelpers } = seedTwinSubtasks();

    // 1. b4work_list_items
    const listed = await agent.use("list_items", { space: "Catering", label: ["calls"] });
    expect(listed.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "Book helpers",
          parentId: shortIdOf(museum),
          partOf: "Museum event",
        }),
        expect.objectContaining({
          title: "Book helpers",
          parentId: shortIdOf(tennis),
          partOf: "Tennis club event",
        }),
      ]),
    );

    // 2. b4work_get_briefing (including weeklyReview.doneItems)
    const briefing = await agent.use("get_briefing", { week: "this" });
    expect(briefing.today).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "Book helpers",
          parentId: shortIdOf(museum),
          partOf: "Museum event",
        }),
        expect.objectContaining({
          title: "Book helpers",
          parentId: shortIdOf(tennis),
          partOf: "Tennis club event",
        }),
      ]),
    );
    expect(briefing.waitingForUser).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "Confirm the date",
          parentId: shortIdOf(museum),
          partOf: "Museum event",
        }),
        expect.objectContaining({
          title: "Confirm the date",
          parentId: shortIdOf(tennis),
          partOf: "Tennis club event",
        }),
      ]),
    );
    expect(briefing.weeklyReview.doneItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: "Send offer", partOf: "Museum event" }),
        expect.objectContaining({ title: "Send offer", partOf: "Tennis club event" }),
      ]),
    );

    // 3. b4work_search
    const searchRes = await agent.use("search", { query: "helpers" });
    expect(searchRes.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "item",
          title: "Book helpers",
          parentId: shortIdOf(museum),
          partOf: "Museum event",
          space: "Catering",
        }),
        expect.objectContaining({
          kind: "item",
          title: "Book helpers",
          parentId: shortIdOf(tennis),
          partOf: "Tennis club event",
          space: "Catering",
        }),
      ]),
    );

    // 4. b4work_get_space_context counts subtasks in overdue/withAgents and includes partOf
    const spaceCtx = await agent.use("get_space_context", { space: "Catering" });
    expect(spaceCtx.counts).toMatchObject({
      overdue: 2,
      withAgents: 1,
      waitingForUser: 2,
    });
    expect(spaceCtx.withAgents).toContainEqual(
      expect.objectContaining({
        title: "Draft menu",
        parentId: shortIdOf(museum),
        partOf: "Museum event",
      }),
    );

    // 5. b4work_get_item shows parent on the subtask and partOf on blockedBy subtasks
    const downstream = core.createItem({
      spaceId: cateringId,
      title: "Final walk-through",
      blockedByIds: [museumHelpers.id, tennisHelpers.id],
    });
    const detail = await agent.use("get_item", { itemId: shortIdOf(downstream) });
    expect(detail.blockedBy).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "Book helpers",
          parentId: shortIdOf(museum),
          partOf: "Museum event",
        }),
        expect.objectContaining({
          title: "Book helpers",
          parentId: shortIdOf(tennis),
          partOf: "Tennis club event",
        }),
      ]),
    );
    const subDetail = await agent.use("get_item", { itemId: shortIdOf(museumHelpers) });
    expect(subDetail.parent).toEqual({ id: shortIdOf(museum), title: "Museum event" });
    expect(subDetail).not.toHaveProperty("partOf");
  });

  it("prints parent names in b4work today, b4work search, b4work inbox --later, and b4work space", async () => {
    seedTwinSubtasks();

    // b4work today
    const todayBuf = captureIo();
    expect(
      await runTodayCommand({
        dbPath,
        explicitDbFlag: true,
        directSqliteOnly: true,
        dateKey: TODAY,
        io: todayBuf.io,
      }),
    ).toBe(0);
    const todayOut = todayBuf.out();
    expect(todayOut).toContain("Book helpers · Museum event (Catering)");
    expect(todayOut).toContain("Book helpers · Tennis club event (Catering)");
    expect(todayOut).toContain("Confirm the date · Museum event (Catering)");
    expect(todayOut).toContain("Confirm the date · Tennis club event (Catering)");
    expect(todayOut).toContain("Draft menu · Museum event (Catering)");

    // b4work search
    const searchBuf = captureIo();
    expect(
      await runSearchCommand({
        dbPath,
        explicitDbFlag: true,
        directSqliteOnly: true,
        query: "helpers",
        io: searchBuf.io,
      }),
    ).toBe(0);
    const searchOut = searchBuf.out();
    expect(searchOut).toContain("Book helpers · Museum event (Catering)");
    expect(searchOut).toContain("Book helpers · Tennis club event (Catering)");

    // b4work inbox --later
    const laterBuf = captureIo();
    expect(
      await runInboxCommand({
        dbPath,
        explicitDbFlag: true,
        directSqliteOnly: true,
        later: true,
        io: laterBuf.io,
      }),
    ).toBe(0);
    expect(laterBuf.out()).toContain("Archive receipts · Museum event (Catering)");

    // b4work space catering
    const spaceBuf = captureIo();
    expect(
      await runSpaceCommand({
        dbPath,
        explicitDbFlag: true,
        directSqliteOnly: true,
        space: "catering",
        io: spaceBuf.io,
      }),
    ).toBe(0);
    const spaceOut = spaceBuf.out();
    expect(spaceOut).toContain(
      "2 open items (with their subtasks): 2 overdue, 1 with agents, 1 for later",
    );
    expect(spaceOut).toContain("Confirm the date · Museum event");
    expect(spaceOut).toContain("Confirm the date · Tennis club event");
  });
});
