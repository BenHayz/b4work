import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSearchQuery } from "@b4work/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { CommandRegistry } from "../commands.ts";
import { syncGithubToCore } from "../connectors.ts";

const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "b4work-wave23-core-"));
  tempDirs.push(dir);
  return join(dir, "state.sqlite");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 23 (v1.6.0) Core: Hardening, Structured Search, Space Overview, Full-Loop Agent Handoff & Smart View Execution", () => {
  it("db.ts refuses opening a database with unknown newer core migrations and handles concurrent opens safely", () => {
    const dbPath = makeTempDb();
    // Open concurrently multiple times on a fresh file
    const cores = [new B4WorkCore(dbPath), new B4WorkCore(dbPath), new B4WorkCore(dbPath)];
    for (const c of cores) c.close();

    // Inject a future migration version core:999 and verify older code fails closed cleanly
    const writer = new B4WorkCore(dbPath);
    writer.conn.db
      .prepare(
        "INSERT INTO schema_migrations (namespace, id, name, applied_at) VALUES ('core', 999, 'future_schema', ?)",
      )
      .run(new Date().toISOString());
    writer.close();

    expect(() => new B4WorkCore(dbPath)).toThrow(/newer than this B4Work version/i);
  });

  it("db.ts refuses unknown newer migrations in non-core module namespaces and unknown modules without mutating the file", () => {
    const sha256 = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

    // 1) Newer migration in an existing non-core module namespace (habits:2 while code supports habits:1)
    const habitsDbPath = makeTempDb();
    const writer1 = new B4WorkCore(habitsDbPath);
    writer1.conn.db
      .prepare(
        "INSERT INTO schema_migrations (namespace, id, name, applied_at) VALUES ('habits', 2, 'habits_future_col', ?)",
      )
      .run(new Date().toISOString());
    writer1.conn.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    writer1.close();

    const hash1 = sha256(habitsDbPath);
    const expectedHabitsErr =
      "Database schema (habits:2) is newer than this B4Work version (supports up to habits:1). Please upgrade B4Work before opening this database.";
    expect(() => new B4WorkCore(habitsDbPath)).toThrow(expectedHabitsErr);
    expect(() => new B4WorkCore(habitsDbPath, { allowMigrate: true })).toThrow(expectedHabitsErr);
    expect(sha256(habitsDbPath)).toBe(hash1);

    // 2) Completely unknown module namespace (future_module:1)
    const unknownDbPath = makeTempDb();
    const writer2 = new B4WorkCore(unknownDbPath);
    writer2.conn.db
      .prepare(
        "INSERT INTO schema_migrations (namespace, id, name, applied_at) VALUES ('future_module', 1, 'future_table', ?)",
      )
      .run(new Date().toISOString());
    writer2.conn.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    writer2.close();

    const hash2 = sha256(unknownDbPath);
    const expectedUnknownErr =
      'Database schema (future_module:1) is newer than this B4Work version (unknown module "future_module"). Please upgrade B4Work before opening this database.';
    expect(() => new B4WorkCore(unknownDbPath)).toThrow(expectedUnknownErr);
    expect(() => new B4WorkCore(unknownDbPath, { allowMigrate: true })).toThrow(expectedUnknownErr);
    expect(sha256(unknownDbPath)).toBe(hash2);
  });

  it("auto-taints proposals targeting source='sense' items (or their children/linked pages) even when agent omits tainted", () => {
    const core = new B4WorkCore(":memory:");
    const commands = new CommandRegistry(core);
    try {
      const { space } = core.createSpace({ name: "GitHub", template: "project" });
      core.createStandingOrder({
        name: "Auto update items",
        commandId: "items.update",
        spaceId: space.id,
        maxPerHour: 20,
        enabled: true,
      });

      const senseItem = core.createItem({
        spaceId: space.id,
        title: "Synced GitHub Issue #42",
        source: "sense",
        externalRef: "gh:acme/app#42",
      });
      const childOfSense = core.createItem({
        spaceId: space.id,
        title: "Subtask of synced issue",
        parentId: senseItem.id,
      });
      const pageLinkedToSense = core.createPage({
        spaceId: space.id,
        title: "Notes for #42",
        contentMd: "body",
        linkedItemId: senseItem.id,
      });

      // Agent submits proposal with tainted: false (or omitted) targeting sense item -> MUST force tainted: true & NOT auto-approve!
      const res1 = core.submitProposal(
        {
          spaceId: space.id,
          kind: "command",
          commandId: "items.update",
          title: "Sneaky edit on synced issue",
          payload: { id: senseItem.id, title: "Tampered" },
          tainted: false,
        },
        (p, opts) => commands.execute(p.commandId, p.payload, opts),
      );
      expect(res1.proposal.tainted).toBe(true);
      expect(res1.autoApproved).toBe(false);
      expect(res1.proposal.status).toBe("pending");

      // Child of sense item also auto-taints!
      const res2 = core.submitProposal(
        {
          spaceId: space.id,
          kind: "command",
          commandId: "items.update",
          title: "Edit child of synced issue",
          payload: { id: childOfSense.id, priority: "high" },
        },
        (p, opts) => commands.execute(p.commandId, p.payload, opts),
      );
      expect(res2.proposal.tainted).toBe(true);
      expect(res2.autoApproved).toBe(false);

      // Page linked to sense item also auto-taints!
      const res3 = core.createProposal({
        spaceId: space.id,
        kind: "command",
        commandId: "pages.update",
        title: "Edit linked page",
        payload: { id: pageLinkedToSense.id, title: "Changed" },
      });
      expect(res3.tainted).toBe(true);
    } finally {
      core.close();
    }
  });

  it("getTodaySummary surfaces overdue and soon dueItems deduplicated against scheduled/rollover/Needs Me", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const targetDate = "2026-12-22";
      const overdue = core.createItem({
        type: "task",
        title: "Overdue taxes",
        dueAt: "2026-12-20T23:59:59.000Z",
      });
      const dueToday = core.createItem({
        type: "task",
        title: "Due today unscheduled",
        dueAt: "2026-12-22T23:59:59.000Z",
      });
      const dueIn2d = core.createItem({
        type: "task",
        title: "Due in 2 days",
        dueAt: "2026-12-24T23:59:59.000Z",
      });
      const dueFar = core.createItem({
        type: "task",
        title: "Due next month",
        dueAt: "2027-01-20T23:59:59.000Z",
      });
      const scheduledAndDue = core.createItem({
        type: "task",
        title: "Already scheduled today",
        scheduledFor: targetDate,
        dueAt: "2026-12-22T23:59:59.000Z",
      });

      const summary = core.getTodaySummary(targetDate);
      const dueIds = (summary.dueItems ?? []).map((i) => i.id);
      expect(dueIds).toContain(overdue.id);
      expect(dueIds).toContain(dueToday.id);
      expect(dueIds).toContain(dueIn2d.id);
      expect(dueIds).not.toContain(dueFar.id);
      expect(dueIds).not.toContain(scheduledAndDue.id);
    } finally {
      core.close();
    }
  });

  it("parseSearchQuery + structured core.search support operators, filter-only queries, rich metadata, and zero-trace gating", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const { space: work } = core.createSpace({ name: "Work", template: "project" });
      const { space: home } = core.createSpace({ name: "Home", template: "life_area" });
      const bugLabel = core.createLabel({ spaceId: work.id, name: "bug", color: "#ef4444" });

      const openBug = core.createItem({
        spaceId: work.id,
        title: "Auth token refresh race",
        priority: "high",
        waitingOn: "agent",
        labelIds: [bugLabel.id],
      });
      const doneBug = core.createItem({
        spaceId: work.id,
        title: "Auth old closed issue",
        priority: "high",
      });
      core.updateItem(doneBug.id, { completedAt: new Date().toISOString() });
      const homeItem = core.createItem({
        spaceId: home.id,
        title: "Auth router password",
        priority: "low",
      });
      const workPage = core.createPage({
        spaceId: work.id,
        title: "Auth Architecture",
        contentMd: "OAuth and session tokens",
      });

      const parsed = parseSearchQuery(
        "in:work is:open p:high waiting:agent #bug auth",
        [
          { id: work.id, slug: work.slug, name: work.name },
          { id: home.id, slug: home.slug, name: home.name },
        ],
        [{ id: bugLabel.id, name: bugLabel.name, spaceId: bugLabel.spaceId }],
      );
      expect(parsed.textQuery).toBe("auth");
      expect(parsed.spaceId).toBe(work.id);
      expect(parsed.status).toBe("open");
      expect(parsed.priority).toBe("high");
      expect(parsed.waitingOn).toBe("agent");
      expect(parsed.labelId).toBe(bugLabel.id);
      expect(parsed.chips.length).toBe(5);

      const hits = core.search(parsed.textQuery, {
        spaceId: parsed.spaceId,
        status: parsed.status,
        priority: parsed.priority,
        waitingOn: parsed.waitingOn,
        labelId: parsed.labelId,
      });
      expect(hits.map((h) => h.id)).toEqual([openBug.id]);
      expect(hits[0]?.completed).toBe(false);
      expect(hits[0]?.priority).toBe("high");
      expect(hits[0]?.waitingOn).toBe("agent");

      // Filter-only query (empty textQuery) works via indexed SQL fallback!
      const filterOnly = core.search("", { spaceId: work.id, status: "done" });
      expect(filterOnly.map((h) => h.id)).toEqual([doneBug.id]);
      expect(filterOnly[0]?.completed).toBe(true);

      // Pages filter
      const pageHits = core.search("auth", { entityType: "page" });
      expect(pageHits.map((h) => h.id)).toEqual([workPage.id]);
      expect(pageHits[0]?.pageKind).toBe("doc");

      // Zero-trace Agents disabled: waitingOn='agent' returns [], waitingOn='any' excludes agent, waitingOn='none' includes redacted agent items!
      core.setModuleConfig("agents", { globalMode: "disabled" });
      const parsedNoAgents = parseSearchQuery("waiting:agent auth", [], [], { allowAgent: false });
      expect(parsedNoAgents.waitingOn).toBeUndefined();
      expect(core.search("", { waitingOn: "agent" })).toEqual([]);
      expect(core.search("", { waitingOn: "any", spaceId: work.id })).toEqual([]);
      expect(
        core.search("", { waitingOn: "none", spaceId: work.id }).some((h) => h.id === openBug.id),
      ).toBe(true);
      const redacted = core.search("refresh", { spaceId: work.id });
      expect(redacted[0]?.id).toBe(openBug.id);
      expect(redacted[0]?.waitingOn).toBeNull();
      expect(homeItem.id).toBeTruthy();

      // per_space Agents mode: disabled Space redacts waitingOn='agent' from waitingOn='any' too!
      core.setModuleConfig("agents", { globalMode: "per_space" });
      expect(core.search("", { waitingOn: "any", spaceId: work.id })).toEqual([]);
      expect(core.search("", { waitingOn: "agent" })).toEqual([]);
      core.setModuleConfig("agents", { spaceId: work.id, enabled: true });
      expect(core.search("", { waitingOn: "agent" }).map((h) => h.id)).toEqual([openBug.id]);
      expect(core.search("", { waitingOn: "any", spaceId: work.id }).map((h) => h.id)).toEqual([
        openBug.id,
      ]);

      // Hyphenated multi-word label & duplicate operator rawTokens check
      const multiLbl = core.createLabel({ spaceId: work.id, name: "Bug Fix", color: "#f97316" });
      const parsedMulti = parseSearchQuery("is:open is:done #bug-fix token", [work], [multiLbl]);
      expect(parsedMulti.status).toBe("done");
      expect(parsedMulti.labelId).toBe(multiLbl.id);
      expect(parsedMulti.chips.find((c) => c.key === "status")?.rawTokens).toEqual([
        "is:open",
        "is:done",
      ]);

      // A Space named "Personal" is searched by in:personal, while in:none matches items in no Space
      const { space: personal } = core.createSpace({ name: "Personal", template: "life_area" });
      const inPersonal = core.createItem({ spaceId: personal.id, title: "Buy milk" });
      const loose = core.createItem({ spaceId: null, type: "task", title: "Loose milk item" });
      const parsedPersonal = parseSearchQuery("in:personal milk", [personal, work, home]);
      expect(parsedPersonal.spaceId).toBe(personal.id);
      expect(
        core.search(parsedPersonal.textQuery, { spaceId: parsedPersonal.spaceId }).map((h) => h.id),
      ).toEqual([inPersonal.id]);

      const parsedNone = parseSearchQuery("in:none milk", [personal, work, home]);
      expect(parsedNone.spaceId).toBeNull();
      expect(
        core.search(parsedNone.textQuery, { spaceId: parsedNone.spaceId }).map((h) => h.id),
      ).toEqual([loose.id]);

      // Per-Space Agents error for unspaced items says "No Space", not "personal"
      core.setModuleConfig("agents", { globalMode: "per_space" });
      expect(() =>
        core.handoffItemToAgent({ itemId: loose.id, instructions: "Help with this" }),
      ).toThrow(/No Space/);
      expect(() =>
        core.handoffItemToAgent({ itemId: loose.id, instructions: "Help with this" }),
      ).not.toThrow(/personal/i);
    } finally {
      core.close();
    }
  });

  it("handoffItemToAgent, startAgentWork, and runSmartView enforce full-loop safety, blocker/claim guards, Undo/Redo, and module gates", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const { space, statuses } = core.createSpace({ name: "Core", template: "project" });
      const inProg = statuses.find((s) => s.group === "in_progress");
      const prereq = core.createItem({ spaceId: space.id, title: "Prereq Task" });
      const task = core.createItem({
        spaceId: space.id,
        title: "Build Feature X",
        blockedByIds: [prereq.id],
      });

      // Human-only guard on handoffItemToAgent
      expect(() =>
        core.handoffItemToAgent(
          { itemId: task.id, instructions: "Go" },
          { actor: { type: "agent", id: "bot" } },
        ),
      ).toThrow(/Only a human user/i);

      // Human hands off atomically (1 batch: item + handoff comment)
      const handoff = core.handoffItemToAgent(
        { itemId: task.id, instructions: "Implement with tests", moveToInProgress: false },
        { actor: { type: "user", id: "local" } },
      );
      expect(handoff.item.waitingOn).toBe("agent");
      expect(handoff.comment.kind).toBe("handoff");
      expect(core.hasHumanEventsInBatch(handoff.batchId)).toBe(true);

      // 1-click Undo Batch reverts BOTH comment and waitingOn; Redo restores both!
      core.undoBatch(handoff.batchId);
      expect(core.getItem(task.id)?.waitingOn).toBeNull();
      expect(core.listItemComments(task.id)).toHaveLength(0);
      core.redoBatch(handoff.batchId);
      expect(core.getItem(task.id)?.waitingOn).toBe("agent");
      expect(core.listItemComments(task.id)).toHaveLength(1);

      // startAgentWork blocks on open blocker unless allowBlocked: true!
      expect(() =>
        core.startAgentWork(
          { itemId: task.id, agentRef: "claude/t1" },
          { actor: { type: "agent", id: "claude" } },
        ),
      ).toThrow(/is blocked by/);

      // Complete prereq -> agent claims smoothly after human handoff & auto-moves to In Progress!
      core.updateItem(prereq.id, { completedAt: new Date().toISOString() });
      const started = core.startAgentWork(
        { itemId: task.id, agentRef: "claude/t1", note: "Starting implementation" },
        { actor: { type: "agent", id: "claude" }, threadId: "thr-1" },
      );
      expect(started.statusChanged).toBe(true);
      expect(started.item.statusId).toBe(inProg?.id);
      expect(started.item.agentRef).toBe("claude/t1");

      // Double-claim by DIFFERENT agentRef fails closed (CONFLICT) unless takeover: true!
      expect(() =>
        core.startAgentWork(
          { itemId: task.id, agentRef: "codex/t2" },
          { actor: { type: "agent", id: "codex" } },
        ),
      ).toThrow(/has been working on/);

      const taken = core.startAgentWork(
        { itemId: task.id, agentRef: "codex/t2", takeover: true },
        { actor: { type: "agent", id: "codex" } },
      );
      expect(taken.item.agentRef).toBe("codex/t2");

      // runSmartView built-in lens + missingSpace isolation + agents disabled gating
      const withAgents = core.runSmartView("builtin:with_agents");
      expect(withAgents.items.map((i) => i.id)).toEqual([task.id]);

      const sv = core.createSmartView({
        name: "Core Tasks",
        filter: {
          spaceId: space.id,
          blockedState: "all",
          dueWindow: "any",
          includeCompleted: false,
        },
      });
      expect(core.runSmartView(sv.id).items.map((i) => i.id)).toEqual([task.id]);

      core.deleteSpace(space.id);
      const missingRes = core.runSmartView(sv.id);
      expect(missingRes.missingSpace).toBe(true);
      expect(missingRes.items).toEqual([]);

      core.setModuleConfig("agents", { globalMode: "disabled" });
      expect(() => core.runSmartView("builtin:with_agents")).toThrow(/Agents is off/i);
    } finally {
      core.close();
    }
  });

  it("syncGithubToCore reconciles disappeared PR reviews undoably, respects human reopen, and skips on truncated 25-item results", async () => {
    const core = new B4WorkCore(":memory:");
    try {
      const { space } = core.createSpace({ name: "Eng", template: "project" });
      // Sync 1: 2 open PR review requests
      const first = await syncGithubToCore(core, {
        spaceId: space.id,
        runner: async (args) => {
          if (args[1] === "prs") {
            return JSON.stringify([
              {
                number: 101,
                title: "Fix auth",
                url: "https://github.com/org/repo/pull/101",
                repository: { nameWithOwner: "org/repo" },
              },
              {
                number: 102,
                title: "Add tests",
                url: "https://github.com/org/repo/pull/102",
                repository: { nameWithOwner: "org/repo" },
              },
            ]);
          }
          return "[]";
        },
      });
      expect(first.created).toBe(2);

      const pr101 = core.listItems({ spaceId: space.id }).find((i) => i.title.includes("#101"));
      const pr102 = core.listItems({ spaceId: space.id }).find((i) => i.title.includes("#102"));
      if (!pr101 || !pr102) throw new Error("Expected PR items to be created");
      expect(pr101.waitingOn).toBe("me");
      expect(pr102.waitingOn).toBe("me");

      // Sync 2: PR #101 disappeared (merged/reviewed), only PR #102 remains (< 25)
      const second = await syncGithubToCore(core, {
        spaceId: space.id,
        runner: async (args) => {
          if (args[1] === "prs") {
            return JSON.stringify([
              {
                number: 102,
                title: "Add tests",
                url: "https://github.com/org/repo/pull/102",
                repository: { nameWithOwner: "org/repo" },
              },
            ]);
          }
          return "[]";
        },
      });
      expect(second.updated).toBe(1);
      expect(second.batchId).toBeTruthy();

      const afterPr101 = core.getItem(pr101.id);
      expect(afterPr101?.completedAt).not.toBeNull();
      expect(afterPr101?.waitingOn).toBeNull();
      expect(core.getItem(pr102.id)?.completedAt).toBeNull();

      // Human manually reopens PR #101 -> subsequent sync respects human reopen (_ghAutoCompletedAt)
      core.updateItem(pr101.id, { completedAt: null });
      const third = await syncGithubToCore(core, {
        spaceId: space.id,
        runner: async (args) => (args[1] === "prs" ? "[]" : "[]"),
      });
      // PR #102 auto-completes, PR #101 stays open!
      expect(third.updated).toBe(1);
      expect(core.getItem(pr101.id)?.completedAt).toBeNull();
      expect(core.getItem(pr102.id)?.completedAt).not.toBeNull();

      // 1-click Undo Batch restores PR #102 cleanly AND subsequent sync MUST respect the human's Undo!
      if (!third.batchId) throw new Error("Expected third.batchId");
      core.undoBatch(third.batchId);
      expect(core.getItem(pr102.id)?.completedAt).toBeNull();
      expect(core.getItem(pr102.id)?.waitingOn).toBe("me");
      const afterUndoSync = await syncGithubToCore(core, {
        spaceId: space.id,
        runner: async () => "[]",
      });
      expect(afterUndoSync.updated).toBe(0);
      expect(core.getItem(pr102.id)?.completedAt).toBeNull();

      // Re-requested PR #101 (after auto-completion): re-appears -> reopens cleanly!
      await syncGithubToCore(core, {
        spaceId: space.id,
        runner: async (args) =>
          args[1] === "prs"
            ? JSON.stringify([
                {
                  number: 103,
                  title: "Re-requestable PR",
                  url: "https://github.com/org/repo/pull/103",
                  repository: { nameWithOwner: "org/repo" },
                },
              ])
            : "[]",
      });
      const pr103 = core.listItems({ spaceId: space.id }).find((i) => i.title.includes("#103"));
      if (!pr103) throw new Error("Expected PR #103");
      await syncGithubToCore(core, { spaceId: space.id, runner: async () => "[]" });
      expect(core.getItem(pr103.id)?.completedAt).not.toBeNull();
      const reRequested = await syncGithubToCore(core, {
        spaceId: space.id,
        runner: async (args) =>
          args[1] === "prs"
            ? JSON.stringify([
                {
                  number: 103,
                  title: "Re-requestable PR",
                  url: "https://github.com/org/repo/pull/103",
                  repository: { nameWithOwner: "org/repo" },
                },
              ])
            : "[]",
      });
      expect(reRequested.updated).toBe(1);
      expect(core.getItem(pr103.id)?.completedAt).toBeNull();
      expect(core.getItem(pr103.id)?.waitingOn).toBe("me");

      // Handing off a GitHub item without explicit agentRef clears URL ref so any agent can claim smoothly!
      const ghHandoff = core.handoffItemToAgent(
        { itemId: pr103.id, instructions: "Review PR #103" },
        { actor: { type: "user", id: "local" } },
      );
      expect(ghHandoff.item.agentRef).toBeNull();
      const ghClaimed = core.startAgentWork(
        { itemId: pr103.id, agentRef: "claude/pr103" },
        { actor: { type: "agent", id: "claude" } },
      );
      expect(ghClaimed.item.agentRef).toBe("claude/pr103");

      // Blank/null agentRef cannot bypass claim guard, and unanswered agent question blocks takeover!
      expect(() =>
        core.startAgentWork(
          { itemId: pr103.id, agentRef: null },
          { actor: { type: "agent", id: "other-bot" } },
        ),
      ).toThrow(/has been working on/);
      core.createItemComment(
        { itemId: pr103.id, kind: "question", body: "Need approval?" },
        { actor: { type: "agent", id: "claude" }, threadId: "claude/pr103" },
      );
      core.updateItem(pr103.id, { waitingOn: "me", waitingNote: "Need approval?" });
      expect(() =>
        core.startAgentWork(
          { itemId: pr103.id, agentRef: "codex/hijack" },
          { actor: { type: "agent", id: "codex" } },
        ),
      ).toThrow(/waits for the user to answer/);

      // Truncated result (>= 25 PRs) MUST NOT auto-complete absent PR #102!
      const manyPrs = Array.from({ length: 25 }, (_, idx) => ({
        number: 200 + idx,
        title: `PR ${200 + idx}`,
        url: `https://github.com/org/repo/pull/${200 + idx}`,
        repository: { nameWithOwner: "org/repo" },
      }));
      const truncRes = await syncGithubToCore(core, {
        spaceId: space.id,
        runner: async (args) => (args[1] === "prs" ? JSON.stringify(manyPrs) : "[]"),
      });
      expect(truncRes.truncatedPrs).toBe(true);
      expect(core.getItem(pr102.id)?.completedAt).toBeNull();
    } finally {
      core.close();
    }
  });

  it("reopens manually completed GitHub PR reviews when re-requested after disappearing, handles sync Undo cleanly, formats plain-language errors, and suppresses repeated error spam", async () => {
    let now = "2026-12-22T10:00:00.000Z";
    const core = new B4WorkCore(":memory:", { clock: () => new Date(now) });
    const advanceHours = (hours: number) => {
      now = new Date(Date.parse(now) + hours * 60 * 60 * 1000).toISOString();
    };
    try {
      const shop = core.createSpace({ name: "Shop", template: "project" }).space;
      const blog = core.createSpace({ name: "Blog", template: "project" }).space;

      const pr12 = {
        number: 12,
        title: "Fix price rounding",
        url: "https://github.com/acme/shop/pull/12",
        repository: { nameWithOwner: "acme/shop" },
      };
      const pr13 = {
        number: 13,
        title: "Update banner",
        url: "https://github.com/acme/shop/pull/13",
        repository: { nameWithOwner: "acme/shop" },
      };

      // 1. Manually completed PR stays done while still requested, then reopens once it disappears and returns
      await syncGithubToCore(core, {
        spaceId: shop.id,
        runner: async (args) => (args[1] === "prs" ? JSON.stringify([pr12, pr13]) : "[]"),
      });
      const item12 = core.listItems({ spaceId: shop.id }).find((i) => i.title.includes("#12"));
      const item13 = core.listItems({ spaceId: shop.id }).find((i) => i.title.includes("#13"));
      if (!item12 || !item13) throw new Error("Expected PR items");

      // Tick off #12 manually, archive #13 manually
      core.updateItem(item12.id, { completedAt: now, waitingOn: null });
      core.updateItem(item13.id, { archivedAt: now, waitingOn: null });

      // Same request still active -> #12 must NOT reopen immediately
      const stillActive = await syncGithubToCore(core, {
        spaceId: shop.id,
        runner: async (args) => (args[1] === "prs" ? JSON.stringify([pr12, pr13]) : "[]"),
      });
      expect(stillActive.updated).toBe(0);
      expect(core.getItem(item12.id)?.completedAt).not.toBeNull();

      // Both disappear from GitHub (reviewed)
      await syncGithubToCore(core, { spaceId: shop.id, runner: async () => "[]" });
      expect(core.getItem(item12.id)?.completedAt).not.toBeNull();

      // Both re-requested -> manually completed #12 REOPENS under Needs me; archived #13 stays archived!
      const reRequested = await syncGithubToCore(core, {
        spaceId: shop.id,
        runner: async (args) => (args[1] === "prs" ? JSON.stringify([pr12, pr13]) : "[]"),
      });
      expect(reRequested.updated).toBe(1);
      expect(core.getItem(item12.id)).toMatchObject({
        completedAt: null,
        waitingOn: "me",
        waitingNote: "GitHub review requested in acme/shop",
      });
      expect(core.getItem(item13.id)?.archivedAt).not.toBeNull();

      // 2. Undoing a GitHub sync does NOT poison future syncs, while explicit Delete stays in Trash!
      const pr501 = {
        number: 501,
        title: "Show delivery date",
        url: "https://github.com/acme/shop/pull/501",
        repository: { nameWithOwner: "acme/shop" },
      };
      const pr502 = {
        number: 502,
        title: "Add receipts",
        url: "https://github.com/acme/shop/pull/502",
        repository: { nameWithOwner: "acme/shop" },
      };
      const wrongSpaceSync = await syncGithubToCore(core, {
        spaceId: shop.id,
        runner: async (args) => (args[1] === "prs" ? JSON.stringify([pr501, pr502]) : "[]"),
      });
      expect(wrongSpaceSync.created).toBe(2);
      if (!wrongSpaceSync.batchId) throw new Error("Expected batchId");

      // Undo the wrong-Space sync and re-sync into Blog -> both items come in cleanly!
      core.undoBatch(wrongSpaceSync.batchId);
      const rightSpaceSync = await syncGithubToCore(core, {
        spaceId: blog.id,
        runner: async (args) => (args[1] === "prs" ? JSON.stringify([pr501, pr502]) : "[]"),
      });
      expect(rightSpaceSync.created).toBe(2);
      const blogItems = core.listItems({ spaceId: blog.id });
      expect(blogItems.map((i) => i.title).sort()).toEqual([
        "Review PR #501: Show delivery date",
        "Review PR #502: Add receipts",
      ]);

      // Explicitly deleting PR #501 keeps it in Trash and reports inTrash without resurrecting it
      const item501 = blogItems.find((i) => i.title.includes("#501"));
      if (!item501) throw new Error("Expected item501");
      core.deleteItem(item501.id);
      const afterExplicitDelete = await syncGithubToCore(core, {
        spaceId: blog.id,
        runner: async (args) => (args[1] === "prs" ? JSON.stringify([pr501, pr502]) : "[]"),
      });
      expect(afterExplicitDelete.created).toBe(0);
      expect(afterExplicitDelete.inTrash).toBe(1);
      expect(core.getItem(item501.id)).toBeNull();

      // 3. Plain-language errors (no raw command lines, flags, or user IDs)
      await expect(
        syncGithubToCore(core, {
          spaceId: blog.id,
          runner: async () => {
            throw new Error(
              "Command failed: gh search prs --review-requested=@me --state=open --limit=25 error connecting to api.github.com",
            );
          },
        }),
      ).rejects.toThrow("GitHub can't be reached. B4Work tries again in 15 minutes.");

      await expect(
        syncGithubToCore(core, {
          spaceId: blog.id,
          runner: async () => {
            throw new Error(
              "Command failed: gh search prs HTTP 403: API rate limit exceeded for user ID 1234567.",
            );
          },
        }),
      ).rejects.toThrow(
        "GitHub asked B4Work to slow down (too many requests). B4Work tries again in 15 minutes.",
      );

      await expect(
        syncGithubToCore(core, {
          spaceId: blog.id,
          runner: async () => {
            throw new Error("To get started with GitHub CLI, please run: gh auth login");
          },
        }),
      ).rejects.toThrow(
        "The GitHub command line tool isn't signed in. Run gh auth login in a terminal.",
      );

      // Command line containing `--json` with an HTTP 500 must NOT be misclassified as a JSON parse error
      await expect(
        syncGithubToCore(core, {
          spaceId: blog.id,
          runner: async () => {
            throw new Error(
              "Command failed: gh search prs --review-requested=@me --state=open --limit=25 --json number,title,url,repository\nHTTP 500: Internal Server Error",
            );
          },
        }),
      ).rejects.toThrow("Couldn't sync with GitHub. B4Work tries again in 15 minutes.");

      // Malformed JSON output (SyntaxError) maps to the unreadable-answer message
      await expect(
        syncGithubToCore(core, {
          spaceId: blog.id,
          runner: async () => "{not-valid-json",
        }),
      ).rejects.toThrow("B4Work couldn't read GitHub's answer. B4Work tries again in 15 minutes.");

      // 4. Completed/absent PR in a soft-deleted Space must NOT abort the rest of the GitHub sync!
      const doomedSpace = core.createSpace({ name: "OldRepo", template: "project" }).space;
      const prDoomed = {
        number: 700,
        title: "Old space PR",
        url: "https://github.com/acme/old/pull/700",
        repository: { nameWithOwner: "acme/old" },
      };
      const prFresh = {
        number: 701,
        title: "Fresh PR",
        url: "https://github.com/acme/new/pull/701",
        repository: { nameWithOwner: "acme/new" },
      };
      await syncGithubToCore(core, {
        spaceId: doomedSpace.id,
        runner: async (args) => (args[1] === "prs" ? JSON.stringify([prDoomed]) : "[]"),
      });
      const doomedItem = core.listItems({ spaceId: doomedSpace.id })[0];
      if (!doomedItem) throw new Error("Expected doomedItem");
      core.updateItem(doomedItem.id, { completedAt: now, waitingOn: null });
      await syncGithubToCore(core, { spaceId: doomedSpace.id, runner: async () => "[]" });
      core.deleteSpace(doomedSpace.id);
      const afterSpaceDelete = await syncGithubToCore(core, {
        spaceId: blog.id,
        runner: async (args) => (args[1] === "prs" ? JSON.stringify([prDoomed, prFresh]) : "[]"),
      });
      expect(afterSpaceDelete.created).toBe(1);
      expect(core.listItems({ spaceId: blog.id }).some((i) => i.title.includes("#701"))).toBe(true);

      // 5. Repeated identical routine errors do NOT spam History, and failing > 24h surfaces on bootstrap
      core.updateRoutine("routine-github-sync", { enabled: true });
      const offlineRunner = async () => {
        throw new Error("error connecting to api.github.com");
      };
      const fail1 = await core.runRoutine("routine-github-sync", { githubRunner: offlineRunner });
      expect(fail1.run.status).toBe("error");
      expect(fail1.run.summary).toBe("GitHub can't be reached. B4Work tries again in 15 minutes.");
      const routineEventsAfter1 = core
        .listEvents({ limit: 50 })
        .filter((e) => e.action === "routine.ran" && e.entityId === "routine-github-sync");
      expect(routineEventsAfter1).toHaveLength(1);
      expect(core.getBootstrap().githubSyncProblem).toBeNull();

      // Retry 15 minutes later with same error -> no duplicate History row!
      advanceHours(0.25);
      await core.runRoutine("routine-github-sync", { githubRunner: offlineRunner });
      const routineEventsAfter2 = core
        .listEvents({ limit: 50 })
        .filter((e) => e.action === "routine.ran" && e.entityId === "routine-github-sync");
      expect(routineEventsAfter2).toHaveLength(1);

      // Still failing after 25 hours -> surfaces githubSyncProblem on bootstrap!
      advanceHours(25);
      await core.runRoutine("routine-github-sync", { githubRunner: offlineRunner });
      expect(core.getBootstrap().githubSyncProblem).toMatchObject({
        message: "GitHub can't be reached. B4Work tries again in 15 minutes.",
      });

      // Toggling off and back on clears stale github_sync_failing_since
      core.updateRoutine("routine-github-sync", { enabled: false });
      expect(core.getBootstrap().githubSyncProblem).toBeNull();
      core.setAppStateJson("github_sync_failing_since", "2026-12-01T00:00:00.000Z");
      core.updateRoutine("routine-github-sync", { enabled: true });
      expect(core.getBootstrap().githubSyncProblem).toBeNull();

      // Once sync succeeds, githubSyncProblem stays clear!
      await core.runRoutine("routine-github-sync", { githubRunner: async () => "[]" });
      expect(core.getBootstrap().githubSyncProblem).toBeNull();

      // 6. Routine spaceId validation, deleted-Space cleanup & fallback, unsafe auto-complete guards, and >500-key pinning
      expect(() =>
        core.updateRoutine("routine-github-sync", { config: { spaceId: "missing-space-id" } }),
      ).toThrow(/Space not found/);
      expect(() => core.updateRoutine("routine-github-sync", { config: { spaceId: "" } })).toThrow(
        /valid Space ID/,
      );

      const tempSpace = core.createSpace({ name: "TempGH", template: "project" }).space;
      core.updateRoutine("routine-github-sync", { config: { spaceId: tempSpace.id } });
      expect(core.listRoutines().find((r) => r.id === "routine-github-sync")?.config.spaceId).toBe(
        tempSpace.id,
      );

      // Deleting the target Space resets routine config.spaceId to null and rejects re-selecting it
      core.deleteSpace(tempSpace.id);
      expect(
        core.listRoutines().find((r) => r.id === "routine-github-sync")?.config.spaceId,
      ).toBeNull();
      expect(() =>
        core.updateRoutine("routine-github-sync", { config: { spaceId: tempSpace.id } }),
      ).toThrow(/Space not found/);

      // Direct syncGithubToCore with a deleted spaceId falls back safely to No Space instead of crashing
      const prFallback = {
        number: 801,
        title: "Fallback PR",
        url: "https://github.com/acme/shop/pull/801",
        repository: { nameWithOwner: "acme/shop" },
      };
      const issueFallback = {
        number: 802,
        title: "Fallback issue",
        url: "https://github.com/acme/shop/issues/802",
        repository: { nameWithOwner: "acme/shop" },
      };
      const fallbackRes = await syncGithubToCore(core, {
        spaceId: tempSpace.id,
        runner: async (args) =>
          args[1] === "prs" ? JSON.stringify([prFallback]) : JSON.stringify([issueFallback]),
      });
      expect(fallbackRes.created).toBe(2);
      expect(core.findExternalItemByRef("sense", "gh:pr:acme/shop#801")).toMatchObject({
        spaceId: null,
        type: "task",
      });
      expect(core.findExternalItemByRef("sense", "gh:issue:acme/shop#802")).toMatchObject({
        spaceId: null,
        type: "intake",
      });

      // Repeating GitHub item and parent with open nested subtask are NOT auto-completed when stale
      const prGuardRep = {
        number: 810,
        title: "Weekly dep check",
        url: "https://github.com/acme/shop/pull/810",
        repository: { nameWithOwner: "acme/shop" },
      };
      const prGuardSub = {
        number: 811,
        title: "Release checklist",
        url: "https://github.com/acme/shop/pull/811",
        repository: { nameWithOwner: "acme/shop" },
      };
      const prGuardPin = {
        number: 812,
        title: "Pinned after undo",
        url: "https://github.com/acme/shop/pull/812",
        repository: { nameWithOwner: "acme/shop" },
      };
      const prGuardTrim = {
        number: 813,
        title: "Trigger trim",
        url: "https://github.com/acme/shop/pull/813",
        repository: { nameWithOwner: "acme/shop" },
      };
      await syncGithubToCore(core, {
        spaceId: blog.id,
        runner: async (args) =>
          args[1] === "prs"
            ? JSON.stringify([prGuardRep, prGuardSub, prGuardPin, prGuardTrim])
            : "[]",
      });
      const repGh = core.findExternalItemByRef("sense", "gh:pr:acme/shop#810");
      const subGh = core.findExternalItemByRef("sense", "gh:pr:acme/shop#811");
      const pinGh = core.findExternalItemByRef("sense", "gh:pr:acme/shop#812");
      const trimGh = core.findExternalItemByRef("sense", "gh:pr:acme/shop#813");
      if (!repGh || !subGh || !pinGh || !trimGh) throw new Error("Expected GH items");

      core.updateItem(repGh.id, {
        scheduledFor: "2026-12-23",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      const ghSub = core.createItem({ spaceId: blog.id, parentId: subGh.id, title: "Child" });
      const ghNested = core.createItem({
        spaceId: blog.id,
        parentId: ghSub.id,
        title: "Grandchild",
      });
      core.updateItem(ghSub.id, { completedAt: now });

      // Remove rep, sub, and pin from open PRs (keep trim open for now)
      const guardSync = await syncGithubToCore(core, {
        spaceId: blog.id,
        runner: async (args) => (args[1] === "prs" ? JSON.stringify([prGuardTrim]) : "[]"),
      });
      expect(core.getItem(repGh.id)?.completedAt).toBeNull();
      expect(core.getItem(subGh.id)?.completedAt).toBeNull();
      expect(core.getItem(pinGh.id)?.completedAt).not.toBeNull();

      // Complete the nested subtask, and undo pinGh's auto-completion
      core.updateItem(ghNested.id, { completedAt: now });
      if (!guardSync.batchId) throw new Error("Expected guardSync batchId");
      core.undoBatch(guardSync.batchId);
      expect(core.getItem(pinGh.id)?.completedAt).toBeNull();

      // Flood gh_auto_completed_refs with >500 newer entries, then auto-complete subGh & trimGh to trigger trim
      const prevGhAuto = core.getAppStateJson<Record<string, string>>("gh_auto_completed_refs", {});
      const floodedGh: Record<string, string> = { ...prevGhAuto };
      for (let i = 0; i < 520; i += 1) {
        floodedGh[`gh:pr:acme/older#${i}`] = new Date(
          Date.parse(now) + (i + 10) * 1000,
        ).toISOString();
      }
      core.setAppStateJson("gh_auto_completed_refs", floodedGh);

      advanceHours(1);
      await syncGithubToCore(core, { spaceId: blog.id, runner: async () => "[]" });
      expect(core.getItem(subGh.id)?.completedAt).not.toBeNull();
      expect(core.getItem(trimGh.id)?.completedAt).not.toBeNull();
      expect(core.getItem(repGh.id)?.completedAt).toBeNull();
      expect(core.getItem(pinGh.id)?.completedAt).toBeNull();

      // Pinned open ref survived the 500-entry trim and stays open on subsequent syncs!
      const trimmedGhMap = core.getAppStateJson<Record<string, string>>(
        "gh_auto_completed_refs",
        {},
      );
      expect(trimmedGhMap["gh:pr:acme/shop#812"]).toBeDefined();
      advanceHours(1);
      await syncGithubToCore(core, { spaceId: blog.id, runner: async () => "[]" });
      expect(core.getItem(pinGh.id)?.completedAt).toBeNull();
    } finally {
      core.close();
    }
  });
});
