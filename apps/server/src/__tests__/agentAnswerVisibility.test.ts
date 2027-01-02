import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Actor } from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { parseWaitTimeoutMs, runWaitCommand } from "../cli-commands.ts";
import { helpText } from "../cli-help.ts";
import { connectToDaemon, openDataFile } from "../mcp/api.ts";
import { connectAgent } from "./agent.ts";

const HUMAN_TOKEN = "issue134-human-token-1234567890";
const AGENT_TOKEN = "issue134-agent-token-0987654321";
const USER: { actor: Actor } = { actor: { type: "user", id: "local" } };

function makeIo() {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: (t: string) => {
        out += t;
      },
      stderr: (t: string) => {
        err += t;
      },
    },
    stdout: () => out,
    stderr: () => err,
  };
}

const tempDirs: string[] = [];
function makeTempDir(prefix = "b4work-134-server-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("MCP briefing answeredByUser, read tracking, and approved security (#134)", () => {
  it("surfaces unread answers, change requests, and 24h approvals in b4work_get_briefing without marking read on briefing/list_items", async () => {
    let nowIso = "2026-12-27T09:00:00.000Z";
    const core = new B4WorkCore(":memory:", { clock: () => new Date(nowIso) });
    const openSpace = core.createSpace({ name: "Recipes", template: "project" }).space;
    const closedSpace = core.createSpace({ name: "Private", template: "project" }).space;
    core.setModuleConfig("agents", { spaceId: closedSpace.id, enabled: false });

    const agent = await connectAgent(await openDataFile(core), { name: "claude-code" });
    try {
      const season = core.createItem({ spaceId: openSpace.id, title: "Sort by season" });
      const print = core.createItem({ spaceId: openSpace.id, title: "Print a recipe" });
      const times = core.createItem({ spaceId: openSpace.id, title: "Show long times" });
      const search = core.createItem({ spaceId: openSpace.id, title: "Search by name" });
      const secret = core.createItem({ spaceId: closedSpace.id, title: "Secret note" });

      // Agent works, asks, and hands in
      await agent.use("start_work", { itemId: search.id, note: "On it" });
      const asked = await agent.use("ask_human", {
        itemId: season.id,
        question: "Which month starts summer?",
      });
      expect(asked.waitCommand).toBe(`b4work wait ${season.id.slice(0, 8)}`);
      expect(asked.tip).toContain(`b4work wait ${season.id.slice(0, 8)}`);

      const handedInPrint = await agent.use("finish_work", {
        itemId: print.id,
        summary: "Added print styles",
      });
      expect(handedInPrint.waitCommand).toBe(`b4work wait ${print.id.slice(0, 8)}`);
      expect(handedInPrint.tip).toContain(`b4work wait ${print.id.slice(0, 8)}`);

      await agent.use("finish_work", {
        itemId: times.id,
        summary: "Show hours and minutes",
      });

      // Completing directly (needsReview: false) does not suggest b4work wait
      const quickDone = core.createItem({ spaceId: openSpace.id, title: "Quick fix" });
      const quickRes = await agent.use("finish_work", {
        itemId: quickDone.id,
        summary: "Done",
        needsReview: false,
      });
      expect(quickRes).not.toHaveProperty("waitCommand");

      // User answers, asks for changes, and approves
      core.replyToItem({ itemId: season.id, body: "June", handback: "agent" }, USER);
      core.replyToItem({ itemId: print.id, body: "In landscape, please", handback: "agent" }, USER);
      core.replyToItem(
        { itemId: times.id, body: "Looks good", handback: "complete", kind: "approved" },
        USER,
      );
      // Closed space approval must never leak into briefing
      core.replyToItem(
        { itemId: secret.id, body: "Looks good", handback: "complete", kind: "approved" },
        USER,
      );

      // Briefing #1 shows all 3 open-space items in answeredByUser, and does NOT masquerade
      // "June" or "In landscape, please" as agent waitingNote in withAgents
      const briefing1 = await agent.use("get_briefing");
      expect(briefing1.answeredByUser).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            itemId: season.id.slice(0, 8),
            title: "Sort by season",
            space: "Recipes",
            kind: "answer",
            question: "Which month starts summer?",
            answer: "June",
          }),
          expect.objectContaining({
            itemId: print.id.slice(0, 8),
            title: "Print a recipe",
            space: "Recipes",
            kind: "changes",
            question: "Added print styles",
            answer: "In landscape, please",
          }),
          expect.objectContaining({
            itemId: times.id.slice(0, 8),
            title: "Show long times",
            space: "Recipes",
            kind: "approved",
            question: "Show hours and minutes",
            answer: "Looks good",
          }),
        ]),
      );
      expect(briefing1.answeredByUser).toHaveLength(3);

      const seasonInWithAgents = briefing1.withAgents.find(
        (i: { title: string }) => i.title === "Sort by season",
      );
      expect(seasonInWithAgents).toMatchObject({ waitingOn: "agent", unreadAnswer: true });
      expect(seasonInWithAgents).not.toHaveProperty("waitingNote");

      const searchInWithAgents = briefing1.withAgents.find(
        (i: { title: string }) => i.title === "Search by name",
      );
      expect(searchInWithAgents).toMatchObject({ waitingOn: "agent", waitingNote: "On it" });
      expect(searchInWithAgents).not.toHaveProperty("unreadAnswer");

      // b4work_get_space_context also sets unreadAnswer: true and strips raw user reply from
      // waitingNote on withAgents, without marking the answer as read
      const spaceCtx = await agent.use("get_space_context", { space: "Recipes" });
      const seasonInSpace = spaceCtx.withAgents.find(
        (i: { title: string }) => i.title === "Sort by season",
      );
      expect(seasonInSpace).toMatchObject({
        waitingOn: "agent",
        unreadAnswer: true,
        yours: true,
      });
      expect(seasonInSpace).not.toHaveProperty("waitingNote");

      const searchInSpace = spaceCtx.withAgents.find(
        (i: { title: string }) => i.title === "Search by name",
      );
      expect(searchInSpace).toMatchObject({
        waitingOn: "agent",
        waitingNote: "On it",
        yours: true,
      });
      expect(searchInSpace).not.toHaveProperty("unreadAnswer");

      // Calling list_items, get_space_context, and get_briefing again does NOT mark answers as read!
      await agent.use("list_items", { space: "Recipes" });
      const briefing2 = await agent.use("get_briefing");
      expect(briefing2.answeredByUser).toHaveLength(3);

      // Calling b4work_get_item on times reads the approved comment honestly AND marks it read
      const timesDetail = await agent.use("get_item", { itemId: times.id });
      expect(timesDetail.comments).toContainEqual(
        expect.objectContaining({ from: "user", kind: "approved", text: "Looks good" }),
      );
      const briefing3 = await agent.use("get_briefing");
      expect(briefing3.answeredByUser.map((e: { title: string }) => e.title)).not.toContain(
        "Show long times",
      );
      expect(briefing3.answeredByUser).toHaveLength(2);

      // Calling b4work_start_work on season marks it read AND clears stale "June" from waitingNote
      const startedSeason = await agent.use("start_work", { itemId: season.id });
      expect(startedSeason).not.toHaveProperty("waitingNote");
      expect(core.getItem(season.id)?.waitingNote).toBeNull();

      // Calling b4work_add_comment on print marks it read AND clears stale "In landscape, please"
      await agent.use("add_comment", { itemId: print.id, text: "Switching CSS to landscape." });
      expect(core.getItem(print.id)?.waitingNote).toBeNull();

      const briefing4 = await agent.use("get_briefing");
      expect(briefing4).not.toHaveProperty("answeredByUser");

      // Approved proposal also marks an unread answer read for the requesting agent
      const propItem = core.createItem({ spaceId: openSpace.id, title: "Proposed follow-up" });
      await agent.use("ask_human", { itemId: propItem.id, question: "Update priority?" });
      core.replyToItem({ itemId: propItem.id, body: "Yes, make it high", handback: "agent" }, USER);
      expect((await agent.use("get_briefing")).answeredByUser).toHaveLength(1);

      const proposed = await agent.use("propose_action", {
        action: "update_item",
        title: "Raise priority after answer",
        input: { itemIds: [propItem.id], priority: "high" },
      });
      const fullProposal = core
        .listProposals({ status: "pending" })
        .find((p) => p.id.startsWith(proposed.id));
      if (!fullProposal) throw new Error("Expected pending proposal");
      core.approveProposal(
        fullProposal.id,
        (p, execOpts) => core.updateItem(p.payload.id as string, { priority: "high" }, execOpts),
        USER,
      );
      expect(await agent.use("get_briefing")).not.toHaveProperty("answeredByUser");

      // Looks good expires automatically after 24 hours even without b4work_get_item
      const expiring = core.createItem({ spaceId: openSpace.id, title: "Old approval" });
      await agent.use("finish_work", { itemId: expiring.id, summary: "Done" });
      core.replyToItem(
        { itemId: expiring.id, body: "Looks good", handback: "complete", kind: "approved" },
        USER,
      );
      expect((await agent.use("get_briefing")).answeredByUser).toHaveLength(1);

      nowIso = "2026-12-28T09:00:05.000Z";
      expect(await agent.use("get_briefing")).not.toHaveProperty("answeredByUser");

      // b4work_update_item also marks an unread answer read, and answeredByUser still works with Today disabled
      const updItem = core.createItem({ spaceId: openSpace.id, title: "Update read check" });
      await agent.use("ask_human", { itemId: updItem.id, question: "Change priority?" });
      core.replyToItem({ itemId: updItem.id, body: "Set to low", handback: "agent" }, USER);
      core.setModuleConfig("today", { globalMode: "disabled" });
      const briefingWithoutToday = await agent.use("get_briefing");
      expect(briefingWithoutToday.answeredByUser).toHaveLength(1);
      expect(briefingWithoutToday.answeredByUser[0]).toMatchObject({
        title: "Update read check",
        kind: "answer",
        answer: "Set to low",
      });
      await agent.use("update_item", { itemIds: [updItem.id], priority: "low" });
      expect(await agent.use("get_briefing")).not.toHaveProperty("answeredByUser");
    } finally {
      await agent.close();
      core.close();
    }
  });

  it("blocks scoped agent tokens from posting kind='approved' via HTTP commands and proposals", async () => {
    const core = new B4WorkCore(":memory:");
    const app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
    try {
      const space = core.createSpace({ name: "Shop", template: "project" }).space;
      const item = core.createItem({ spaceId: space.id, title: "Verify invoice" });

      const directRes = await app.request("/api/commands/items.add_comment", {
        method: "POST",
        headers: {
          authorization: `Bearer ${AGENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ itemId: item.id, kind: "approved", body: "Looks good" }),
      });
      expect(directRes.status).toBe(403);

      const proposalRes = await app.request("/api/proposals", {
        method: "POST",
        headers: {
          authorization: `Bearer ${AGENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          commandId: "items.add_comment",
          title: "Approve self",
          payload: { itemId: item.id, kind: "approved", body: "Looks good" },
        }),
      });
      expect(proposalRes.status).toBe(422);
      expect(await proposalRes.json()).toMatchObject({
        code: "VALIDATION",
        error: expect.stringContaining('kind "approved"'),
      });
    } finally {
      core.close();
    }
  });
});

describe("CLI `b4work wait <ID>` (#134)", () => {
  it("parses --timeout durations, rejects invalid values, and documents wait in CLI help", () => {
    expect(parseWaitTimeoutMs(undefined)).toBe(3_600_000);
    expect(parseWaitTimeoutMs("0")).toBe(0);
    expect(parseWaitTimeoutMs("45")).toBe(45_000);
    expect(parseWaitTimeoutMs("500ms")).toBe(500);
    expect(parseWaitTimeoutMs("30s")).toBe(30_000);
    expect(parseWaitTimeoutMs("5m")).toBe(300_000);
    expect(parseWaitTimeoutMs("2h")).toBe(7_200_000);
    expect(parseWaitTimeoutMs("-5")).toBeNull();
    expect(parseWaitTimeoutMs("abc")).toBeNull();
    expect(parseWaitTimeoutMs("")).toBeNull();
    expect(helpText("wait")).toContain("--timeout");
    expect(helpText("wait")).toContain("0 answered or approved");
    expect(helpText()).toContain("wait");
  });

  it("handles answered, changes, approved, timeout, and stopped exit codes over live HTTP daemon (including agent token & Space isolation)", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    const space = core.createSpace({ name: "Recipes", template: "project" }).space;
    const closedSpace = core.createSpace({ name: "Personal", template: "project" }).space;
    core.setModuleConfig("agents", { spaceId: closedSpace.id, enabled: false });
    const statuses = core.listStatuses(space.id);
    const canceledStatus = statuses.find((s) => s.group === "canceled");

    const app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once("listening", () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    writeFileSync(join(dir, "daemon.token"), HUMAN_TOKEN);

    const connBase = {
      dbPath,
      host: "127.0.0.1",
      port: String(port),
      explicitHttpTarget: true,
      envUrl: baseUrl,
      envToken: HUMAN_TOKEN,
      pollIntervalMs: 20,
    };

    try {
      // 1. Exits 0 immediately if already answered (using short prefix & --json)
      const already = core.createItem({ spaceId: space.id, title: "Sort by season" });
      core.askHuman(
        { itemId: already.id, question: "Which month?" },
        { actor: { type: "agent", id: "claude-code" } },
      );
      core.replyToItem({ itemId: already.id, body: "June", handback: "agent" }, USER);
      const io1 = makeIo();
      const code1 = await runWaitCommand({
        ...connBase,
        idOrPrefix: already.id.slice(0, 8),
        json: true,
        io: io1.io,
      });
      expect(code1).toBe(0);
      expect(JSON.parse(io1.stdout())).toMatchObject({
        status: "answered",
        kind: "answer",
        question: "Which month?",
        answer: "June",
        waitingOn: "agent",
      });

      // 2. Waits live and exits 0 when an answer arrives
      const liveQ = core.createItem({ spaceId: space.id, title: "Pick theme" });
      core.askHuman(
        { itemId: liveQ.id, question: "Light or dark?" },
        { actor: { type: "agent", id: "claude-code" } },
      );
      const io2 = makeIo();
      const wait2 = runWaitCommand({
        ...connBase,
        idOrPrefix: liveQ.id.slice(0, 8),
        timeout: "5s",
        io: io2.io,
      });
      setTimeout(() => {
        core.replyToItem({ itemId: liveQ.id, body: "Dark", handback: "agent" }, USER);
      }, 40);
      expect(await wait2).toBe(0);
      expect(io2.stdout()).toContain("Answered:");
      expect(io2.stdout()).toContain("Question: Light or dark?");
      expect(io2.stdout()).toContain("Answer: Dark");

      // 3. Waits live and exits 0 when Looks good approval arrives
      const liveOk = core.createItem({ spaceId: space.id, title: "Show long times" });
      core.finishAgentWork(
        { itemId: liveOk.id, summary: "Formatted durations" },
        { actor: { type: "agent", id: "claude-code" } },
      );
      const io3 = makeIo();
      const wait3 = runWaitCommand({
        ...connBase,
        idOrPrefix: liveOk.id,
        timeout: "5s",
        json: true,
        io: io3.io,
      });
      setTimeout(() => {
        core.replyToItem(
          { itemId: liveOk.id, body: "Looks good", handback: "complete", kind: "approved" },
          USER,
        );
      }, 40);
      expect(await wait3).toBe(0);
      expect(JSON.parse(io3.stdout())).toMatchObject({
        status: "answered",
        kind: "approved",
        question: "Formatted durations",
        answer: "Looks good",
        completed: true,
      });

      // 4. Exits 2 on timeout
      const slow = core.createItem({ spaceId: space.id, title: "Wait forever" });
      core.askHuman(
        { itemId: slow.id, question: "Ready?" },
        { actor: { type: "agent", id: "claude-code" } },
      );
      const io4 = makeIo();
      const code4 = await runWaitCommand({
        ...connBase,
        idOrPrefix: slow.id,
        timeout: "60ms",
        json: true,
        io: io4.io,
      });
      expect(code4).toBe(2);
      expect(JSON.parse(io4.stdout())).toMatchObject({ status: "timeout", itemId: slow.id });

      // 5. Exits 3 when taken back by user
      const taken = core.createItem({ spaceId: space.id, title: "Take back test" });
      core.askHuman(
        { itemId: taken.id, question: "Proceed?" },
        { actor: { type: "agent", id: "claude-code" } },
      );
      const io5 = makeIo();
      const wait5 = runWaitCommand({
        ...connBase,
        idOrPrefix: taken.id,
        timeout: "5s",
        json: true,
        io: io5.io,
      });
      setTimeout(() => {
        core.updateItem(taken.id, { waitingOn: null }, USER);
      }, 40);
      expect(await wait5).toBe(3);
      expect(JSON.parse(io5.stdout())).toMatchObject({
        status: "stopped",
        reason: "taken_back",
      });

      // 5b. Exits 3 (NOT 0 with stale prior answer) when deferred to Later or waiting on someone else
      const deferredAfterReply = core.createItem({
        spaceId: space.id,
        title: "Deferred after prior reply",
      });
      core.askHuman(
        { itemId: deferredAfterReply.id, question: "First question?" },
        { actor: { type: "agent", id: "claude-code" } },
      );
      core.replyToItem(
        { itemId: deferredAfterReply.id, body: "Old answer", handback: "clear" },
        USER,
      );
      core.updateItem(deferredAfterReply.id, { waitingOn: "date" }, USER);
      expect(core.getLatestUserAnswerForItem(deferredAfterReply.id)).not.toBeNull();
      const ioDeferred = makeIo();
      expect(
        await runWaitCommand({
          ...connBase,
          idOrPrefix: deferredAfterReply.id,
          json: true,
          io: ioDeferred.io,
        }),
      ).toBe(3);
      expect(JSON.parse(ioDeferred.stdout())).toMatchObject({
        status: "stopped",
        reason: "deferred",
      });

      const waitingOtherAfterReply = core.createItem({
        spaceId: space.id,
        title: "Waiting on someone else after prior reply",
      });
      core.askHuman(
        { itemId: waitingOtherAfterReply.id, question: "First question?" },
        { actor: { type: "agent", id: "claude-code" } },
      );
      core.replyToItem(
        { itemId: waitingOtherAfterReply.id, body: "Old answer", handback: "clear" },
        USER,
      );
      core.updateItem(
        waitingOtherAfterReply.id,
        { waitingOn: "other", waitingNote: "Sam from legal" },
        USER,
      );
      expect(core.getLatestUserAnswerForItem(waitingOtherAfterReply.id)).not.toBeNull();
      const ioOther = makeIo();
      expect(
        await runWaitCommand({
          ...connBase,
          idOrPrefix: waitingOtherAfterReply.id,
          json: true,
          io: ioOther.io,
        }),
      ).toBe(3);
      expect(JSON.parse(ioOther.stdout())).toMatchObject({
        status: "stopped",
        reason: "waiting_on_other",
      });

      // 6. Exits 3 when archived, canceled, completed without approval, or deleted
      const archived = core.createItem({ spaceId: space.id, title: "Archive test" });
      core.askHuman(
        { itemId: archived.id, question: "Keep?" },
        { actor: { type: "agent", id: "claude-code" } },
      );
      core.updateItem(archived.id, { archivedAt: core.nowIso() }, USER);
      const ioArch = makeIo();
      expect(
        await runWaitCommand({ ...connBase, idOrPrefix: archived.id, json: true, io: ioArch.io }),
      ).toBe(3);
      expect(JSON.parse(ioArch.stdout()).reason).toBe("archived");

      const canceled = core.createItem({ spaceId: space.id, title: "Cancel test" });
      core.askHuman(
        { itemId: canceled.id, question: "Do it?" },
        { actor: { type: "agent", id: "claude-code" } },
      );
      if (!canceledStatus) throw new Error("Expected canceled status");
      core.updateItem(canceled.id, { statusId: canceledStatus.id }, USER);
      const ioCancel = makeIo();
      expect(
        await runWaitCommand({ ...connBase, idOrPrefix: canceled.id, json: true, io: ioCancel.io }),
      ).toBe(3);
      expect(JSON.parse(ioCancel.stdout()).reason).toBe("canceled");

      const closedNoOk = core.createItem({ spaceId: space.id, title: "Manual close" });
      core.askHuman(
        { itemId: closedNoOk.id, question: "Still needed?" },
        { actor: { type: "agent", id: "claude-code" } },
      );
      core.updateItem(closedNoOk.id, { completedAt: core.nowIso() }, USER);
      const ioClosed = makeIo();
      expect(
        await runWaitCommand({
          ...connBase,
          idOrPrefix: closedNoOk.id,
          json: true,
          io: ioClosed.io,
        }),
      ).toBe(3);
      expect(JSON.parse(ioClosed.stdout()).reason).toBe("completed");

      const deletedItem = core.createItem({ spaceId: space.id, title: "Delete mid-wait" });
      core.askHuman(
        { itemId: deletedItem.id, question: "Delete me?" },
        { actor: { type: "agent", id: "claude-code" } },
      );
      const ioDel = makeIo();
      const waitDel = runWaitCommand({
        ...connBase,
        idOrPrefix: deletedItem.id,
        timeout: "5s",
        json: true,
        io: ioDel.io,
      });
      setTimeout(() => {
        core.deleteItem(deletedItem.id, USER);
      }, 40);
      expect(await waitDel).toBe(3);
      expect(JSON.parse(ioDel.stdout()).reason).toBe("deleted");

      // 7. Scoped agent.token works on an enabled Space and refuses a disabled Space
      const agentWaitIo = makeIo();
      expect(
        await runWaitCommand({
          ...connBase,
          envToken: AGENT_TOKEN,
          idOrPrefix: already.id.slice(0, 8),
          json: true,
          io: agentWaitIo.io,
        }),
      ).toBe(0);

      const hidden = core.createItem({
        spaceId: closedSpace.id,
        title: "Hidden question",
        waitingOn: "me",
        waitingNote: "Secret?",
      });
      const deniedIo = makeIo();
      expect(
        await runWaitCommand({
          ...connBase,
          envToken: AGENT_TOKEN,
          idOrPrefix: hidden.id,
          timeout: "100ms",
          io: deniedIo.io,
        }),
      ).toBe(1);

      // 8. Also works over real MCP daemon client (connectToDaemon)
      const daemonAgent = await connectAgent(connectToDaemon(baseUrl, AGENT_TOKEN), {
        name: "codex",
      });
      try {
        const daemonBrief = await daemonAgent.use("get_briefing");
        expect(daemonBrief.answeredByUser.map((e: { itemId: string }) => e.itemId)).toContain(
          liveOk.id.slice(0, 8),
        );
      } finally {
        await daemonAgent.close();
      }
    } finally {
      server.close();
      core.close();
    }
  });

  it("polls direct SQLite cleanly and sees an answer written by another connection", async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.sqlite");
    const writer = new B4WorkCore(dbPath);
    try {
      const space = writer.createSpace({ name: "Recipes", template: "project" }).space;
      const item = writer.createItem({ spaceId: space.id, title: "Export PDF" });
      writer.finishAgentWork(
        { itemId: item.id, summary: "Built PDF export" },
        { actor: { type: "agent", id: "claude-code" } },
      );

      const io = makeIo();
      const waiting = runWaitCommand({
        dbPath,
        explicitDbFlag: true,
        directSqliteOnly: true,
        idOrPrefix: item.id.slice(0, 8),
        timeout: "5s",
        pollIntervalMs: 25,
        json: true,
        io: io.io,
      });
      setTimeout(() => {
        writer.replyToItem({ itemId: item.id, body: "Use A4 margins", handback: "agent" }, USER);
      }, 50);

      expect(await waiting).toBe(0);
      expect(JSON.parse(io.stdout())).toMatchObject({
        source: "sqlite",
        status: "answered",
        kind: "changes",
        question: "Built PDF export",
        answer: "Use A4 margins",
      });
    } finally {
      writer.close();
    }
  });
});
