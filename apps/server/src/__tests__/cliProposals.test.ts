import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProposalDiffSummary } from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runProposalsCommand } from "../cli-commands.ts";

const TOKEN = "cli-proposals-token";

describe("b4work proposals list", () => {
  let dir: string;
  let dbPath: string;
  let core: B4WorkCore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-cli-proposals-"));
    dbPath = join(dir, "state.sqlite");
    core = new B4WorkCore(dbPath);
  });

  afterEach(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Runs the listing against the file directly and through a daemon, and returns both outputs. */
  async function listBothWays(json = false): Promise<{ direct: string; viaDaemon: string }> {
    const run = async (target: Partial<Parameters<typeof runProposalsCommand>[0]>) => {
      let out = "";
      const append = (text: string) => {
        out += text;
      };
      const code = await runProposalsCommand({
        dbPath,
        subcommand: "list",
        json,
        io: { stdout: append, stderr: append },
        ...target,
      });
      expect(code, out).toBe(0);
      return out;
    };
    const server = serve({
      fetch: createApp(core, { authToken: TOKEN }).fetch,
      hostname: "127.0.0.1",
      port: 0,
    });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    try {
      return {
        direct: await run({ explicitDbFlag: true }),
        viaDaemon: await run({
          explicitHttpTarget: true,
          envUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          envToken: TOKEN,
        }),
      };
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  function propose(commandId: string, title: string, payload: Record<string, unknown>) {
    return core.createProposal({
      kind: "command",
      commandId,
      title,
      payload,
      requestedBy: "claude-code",
    });
  }

  it("says what each proposal would really touch, not just what the agent called it", async () => {
    const { space } = core.createSpace({ name: "Work", template: "project" });
    const today = core.todayDateKey();
    const renew = core.createItem({
      spaceId: space.id,
      title: "Renew certificates",
      priority: "low",
      scheduledFor: today,
    });
    core.createItem({ spaceId: space.id, parentId: renew.id, title: "Test on staging" });
    const gone = core.createItem({ title: "Old idea" });
    propose("items.bulk_delete", "Delete 1 stale item", { ids: [renew.id] });
    propose("items.update", "Tidy", { id: renew.id, priority: "high" });
    propose("items.delete", "Clean up", { id: gone.id });
    core.deleteItem(gone.id);

    const { direct, viaDaemon } = await listBothWays();
    for (const out of [direct, viaDaemon]) {
      expect(out).toMatch(
        /Delete 1 stale item .*\n {6}Deletes 1 item and 1 subtask:\n {8}- Renew certificates \(Work · .+ · scheduled today\)\n {8}- Test on staging \(Work · .+ · subtask of Renew certificates\)\n/,
      );
      expect(out).toContain('      Changes the item "Renew certificates" (Priority: low → high)\n');
      expect(out).toContain("      This item no longer exists, so approving will fail\n");
    }
  });

  it("includes the same detail in --json", async () => {
    const plants = core.createItem({ title: "Water the plants" });
    const proposal = propose("items.bulk_delete", "Tidy", { ids: [plants.id] });
    const { direct, viaDaemon } = await listBothWays(true);
    for (const out of [direct, viaDaemon]) {
      const { diffs } = JSON.parse(out) as { diffs: Record<string, ProposalDiffSummary> };
      expect(diffs[proposal.id]?.affected?.items.map((item) => item.title)).toEqual([
        "Water the plants",
      ]);
    }
  });

  it("cuts a very long list short and says so", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => core.createItem({ title: `Task ${i}` }).id);
    propose("items.bulk_delete", "Tidy", { ids });
    const { direct } = await listBothWays();
    expect(direct.match(/^ {8}- Task/gm)).toHaveLength(20);
    expect(direct).toContain("        …and 10 more (see --json)\n");
  });

  it("does not let a title rewrite the terminal", async () => {
    const item = core.createItem({ title: "Harmless\u001b[2K\rtitle" });
    propose("items.bulk_delete", "Tidy\u001b[1A", { ids: [item.id] });
    const { direct } = await listBothWays();
    expect(direct).not.toContain("\u001b");
    expect(direct).not.toContain("\r");
  });

  it("matches core plain-language summaries for bulk archive, finish, restore, moves, and links (#255)", async () => {
    const { space: workshop } = core.createSpace({ name: "Workshop", template: "project" });
    const { space: household } = core.createSpace({ name: "Household", template: "life_area" });
    const customer = core.createLabel({ spaceId: workshop.id, name: "customer" });
    const urgent = core.createLabel({ spaceId: workshop.id, name: "urgent parts" });

    const openIds = Array.from(
      { length: 3 },
      (_, i) => core.createItem({ spaceId: workshop.id, title: `Open ${i + 1}` }).id,
    );
    const archivedIds = Array.from({ length: 2 }, (_, i) => {
      const it = core.createItem({ spaceId: workshop.id, title: `Old ${i + 1}` });
      return core.updateItem(it.id, { archivedAt: "2026-12-20T10:00:00.000Z" }).id;
    });
    const bench = core.createItem({
      spaceId: workshop.id,
      title: "Repair the bench",
      labelIds: [customer.id, urgent.id],
    });
    core.createItem({ spaceId: workshop.id, parentId: bench.id, title: "Sand legs" });
    core.createItem({ spaceId: workshop.id, parentId: bench.id, title: "Oil top" });

    const now = "2026-12-26T10:00:00.000Z";
    propose("items.bulk_update", "Small corrections", {
      ids: openIds,
      patch: { archivedAt: now, priority: "high" },
    });
    propose("items.bulk_update", "Tidy labels", {
      ids: openIds,
      patch: { completedAt: now },
    });
    propose("items.bulk_update", "Bring two back", {
      ids: archivedIds,
      patch: { archivedAt: null },
    });
    propose("items.update", "Move bench", { id: bench.id, spaceId: household.id });
    propose("items.update", "Add spec", {
      id: bench.id,
      addLinks: [{ url: "https://example.com/bench-spec", title: "Bench spec" }],
    });

    const { direct, viaDaemon } = await listBothWays();
    for (const out of [direct, viaDaemon]) {
      expect(out).toContain("      Archives 3 items, 3 of them open (Priority: high):\n");
      expect(out).toContain("      Finishes 3 items, 3 of them open:\n");
      expect(out).toContain("      Brings 2 items back from the archive:\n");
      expect(out).toContain(
        '      Changes the item "Repair the bench" (Space: Workshop → Household)\n',
      );
      expect(out).toContain(
        "      Moves 2 subtasks too. The labels “customer” and “urgent parts” stay in Workshop:\n",
      );
      expect(out).toContain(
        '      Changes the item "Repair the bench" (Link: Bench spec (https://example.com/bench-spec))\n',
      );
      expect(out).not.toContain("Archived: Archived");
      expect(out).not.toContain("Archived: cleared");
      expect(out).not.toContain("Metadata:");
    }
  });

  it("shows multi-hunk text diff summaries and stale page warnings in CLI, and omits full textDiffs for agent HTTP callers (#252)", async () => {
    const { space } = core.createSpace({ name: "Workshop", template: "project" });
    const logA = core.createPage({
      spaceId: space.id,
      title: "Log A",
      contentMd: [
        "Phone of the shop: 0113 496 0099",
        "Door code: ask Robin",
        "",
        "## 2026-01-05 - Noa",
        "Brought timber.",
        "",
        "## 2026-01-06 - Robin",
        "Checked bench.",
        "",
        "## 2026-01-07 - Noa",
        "Oiled top.",
        "",
        "## 2026-01-08 - Robin",
        "Locked shed.",
      ].join("\n"),
    });
    const editedLog = [
      "Phone of the shop: 0113 496 0055",
      "Door code: ask Robin",
      "",
      "## 2026-01-05 - Noa",
      "Brought timber.",
      "",
      "## 2026-01-07 - Noa",
      "Oiled top.",
    ].join("\n");
    const van = core.createItem({
      spaceId: space.id,
      title: "Return the van",
      description: [
        "Due 6 pm at the north depot.",
        "- [ ] Sweep the back",
        "- [ ] Fill the tank",
        "- [ ] Leave the key at the office",
        "The deposit of 200 comes back only with the paper that is in the glove box.",
      ].join("\n"),
    });

    const pageProp = propose("pages.update", "Correct the phone number", {
      id: logA.id,
      contentMd: editedLog,
      mode: "replace",
      expectedVersion: logA.version,
    });
    const stalePage = core.createPage({
      spaceId: space.id,
      title: "Log B",
      contentMd: "Version one",
    });
    propose("pages.update", "Old edit", {
      id: stalePage.id,
      contentMd: "Agent draft",
      mode: "replace",
      expectedVersion: 1,
    });
    core.updatePage(stalePage.id, { contentMd: "Human updated it" });

    propose("items.update", "The van is due an hour later", {
      id: van.id,
      description: [
        "Due 7 pm at the north depot.",
        "- [ ] Sweep the back",
        "- [ ] Fill the tank",
      ].join("\n"),
    });

    const { direct, viaDaemon } = await listBothWays();
    for (const out of [direct, viaDaemon]) {
      expect(out).toContain(
        '      Changes the page "Log A" (Content: 3 places changed, 7 lines removed, 1 added)\n',
      );
      expect(out).toContain(
        '      Changes the item "Return the van" (Notes: 2 places changed, 3 lines removed, 1 added)\n',
      );
      expect(out).toContain(
        "      Log B has changed since the agent read it, so approving will fail\n",
      );
    }

    // Verify HTTP /api/proposals gives human callers textDiffs and omits textDiffs for agent callers
    const agentToken = "cli-proposals-agent-token";
    const app = createApp(core, { authToken: TOKEN, agentToken });
    const humanRes = await app.request("/api/proposals?status=pending", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(humanRes.status).toBe(200);
    const humanBody = (await humanRes.json()) as {
      diffs: Record<string, ProposalDiffSummary>;
    };
    expect(humanBody.diffs[pageProp.id]?.textDiffs?.[0]?.before).toBe(logA.contentMd);
    expect(humanBody.diffs[pageProp.id]?.textDiffs?.[0]?.after).toBe(editedLog);

    const agentRes = await app.request("/api/proposals?status=pending", {
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(agentRes.status).toBe(200);
    const agentBody = (await agentRes.json()) as {
      diffs: Record<string, ProposalDiffSummary>;
    };
    expect(agentBody.diffs[pageProp.id]?.textDiffs).toBeUndefined();
    expect(agentBody.diffs[pageProp.id]?.fields).toEqual([
      {
        field: "contentMd",
        label: "Content",
        before: null,
        after: "3 places changed, 7 lines removed, 1 added",
      },
    ]);
  });

  it("reports repeat-ended warnings in b4work approvals list and approve (direct SQLite + live daemon, text + --json) (#32)", async () => {
    const { space, statuses } = core.createSpace({ name: "Home", template: "project" });
    const done = statuses.find((s) => s.group === "done");
    const canceled = statuses.find((s) => s.group === "canceled");
    if (!done || !canceled) throw new Error("Missing statuses");
    const weekly = { frequency: "weekly" as const, interval: 1, from: "scheduled" as const };
    const now = "2026-12-26T10:00:00.000Z";

    const plants = core.createItem({
      spaceId: space.id,
      title: "Water the plants",
      scheduledFor: "2026-12-28",
      repeatRule: weekly,
    });
    const cat = core.createItem({
      spaceId: space.id,
      title: "Feed the cat",
      scheduledFor: "2026-12-28",
      repeatRule: weekly,
    });
    const alreadyDone = core.createItem({
      spaceId: space.id,
      title: "Pay electric bill",
      scheduledFor: "2026-12-28",
      repeatRule: weekly,
    });
    core.updateItem(alreadyDone.id, { statusId: done.id });

    const cancelProp = propose("items.update", "Cancel watering", {
      id: plants.id,
      statusId: canceled.id,
    });
    const archiveProp = propose("items.update", "Archive cat feeding", {
      id: cat.id,
      archivedAt: now,
    });
    const archiveDoneProp = propose("items.update", "Archive paid bill", {
      id: alreadyDone.id,
      archivedAt: now,
    });

    const { direct, viaDaemon } = await listBothWays();
    for (const out of [direct, viaDaemon]) {
      expect(out).toContain('      Cancels the item "Water the plants"');
      expect(out).toContain("      It won't repeat again\n");
      expect(out).toContain('      Archives the item "Feed the cat"\n');
      // Paid bill is already done, so its proposal block MUST NOT claim it won't repeat again
      const blocks = out.split(/\n {2}- \[/);
      const paidBlock = blocks.find((b) => b.includes("Archive paid bill"));
      expect(paidBlock).toBeDefined();
      expect(paidBlock).not.toContain("won't repeat again");
    }

    // Approve single cancel directly (SQLite) -> prints "It won't come back."
    let directOut = "";
    const appendDirect = (t: string) => {
      directOut += t;
    };
    expect(
      await runProposalsCommand({
        dbPath,
        explicitDbFlag: true,
        subcommand: "approve",
        idOrPrefix: cancelProp.id.slice(0, 8),
        io: { stdout: appendDirect, stderr: appendDirect },
      }),
    ).toBe(0);
    expect(directOut).toContain("It won't come back.");

    // Approve single archive via live daemon HTTP with --json -> includes endedRepeat: true
    const server = serve({
      fetch: createApp(core, { authToken: TOKEN }).fetch,
      hostname: "127.0.0.1",
      port: 0,
    });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      let httpJsonOut = "";
      const appendHttpJson = (t: string) => {
        httpJsonOut += t;
      };
      expect(
        await runProposalsCommand({
          dbPath,
          explicitHttpTarget: true,
          envUrl: url,
          envToken: TOKEN,
          subcommand: "approve",
          idOrPrefix: archiveProp.id.slice(0, 8),
          json: true,
          io: { stdout: appendHttpJson, stderr: appendHttpJson },
        }),
      ).toBe(0);
      expect(JSON.parse(httpJsonOut)).toMatchObject({ endedRepeat: true, endedRepeatCount: 1 });

      // Approving archive of already-done item does NOT print "won't come back"
      let doneOut = "";
      const appendDone = (t: string) => {
        doneOut += t;
      };
      expect(
        await runProposalsCommand({
          dbPath,
          explicitHttpTarget: true,
          envUrl: url,
          envToken: TOKEN,
          subcommand: "approve",
          idOrPrefix: archiveDoneProp.id.slice(0, 8),
          io: { stdout: appendDone, stderr: appendDone },
        }),
      ).toBe(0);
      expect(doneOut).not.toContain("won't come back");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
