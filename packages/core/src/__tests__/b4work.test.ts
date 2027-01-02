import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  extractMarkdownHeadings,
  extractWikiLinks,
  findActiveWikiTrigger,
  generateOrderKeyBetween,
  getLocalDateKey,
  nextMondayDateKey,
  parseQuickCapture,
  rewriteWikiLinks,
} from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import {
  buildWorkspaceJsonExport,
  buildWorkspaceMarkdownExport,
  createSqliteBackup,
  detectCloudBackupDestinations,
  getBackupOffsiteStatus,
  listBackups,
  syncBackupsToOffsiteDir,
  verifySqliteBackup,
} from "../backup.ts";
import { CommandRegistry } from "../commands.ts";
import {
  expandIcsEventOccurrences,
  parseIcsEvents,
  syncGithubToCore,
  syncIcsToCore,
} from "../connectors.ts";
import { B4WorkError } from "../errors.ts";
import { commitWorkspaceImport } from "../importer.ts";
import { exportVaultMirror, importVaultMirror } from "../mirror.ts";
import { resolveSafeMirrorDir } from "../mirrorPaths.ts";
import { applyPageFieldMap } from "../pages.ts";
import { computeNextOccurrenceDate } from "../recurrence.ts";
import { restoreSqliteBackup } from "../restore.ts";
import { isRoutineDue } from "../routines.ts";

describe("B4WorkCore (hardened)", () => {
  let core: B4WorkCore;
  let commands: CommandRegistry;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    commands = new CommandRegistry(core);
  });

  afterEach(() => {
    core.close();
  });

  it("supports global enabled/per_space/disabled modes, Space opt-in, and preserves settings", () => {
    const work = core.createSpace({ name: "Work", template: "project" });
    const health = core.createSpace({ name: "Health", template: "life_area" });

    // Project template defaults habits=false; life_area defaults habits=true
    expect(core.isModuleEnabled("habits", work.space.id)).toBe(false);
    expect(core.isModuleEnabled("habits", health.space.id)).toBe(true);

    // "Habits only in Health": set global to per_space + enable explicitly in Health
    core.setModuleConfig("habits", { globalMode: "per_space" });
    expect(core.isModuleEnabled("habits", work.space.id)).toBe(false);
    expect(core.isModuleEnabled("habits", health.space.id)).toBe(false);

    core.setModuleConfig("habits", {
      spaceId: health.space.id,
      enabled: true,
      settings: { reminderHour: 8 },
    });
    expect(core.isModuleEnabled("habits", health.space.id)).toBe(true);
    expect(core.isModuleEnabled("habits", work.space.id)).toBe(false);

    // Clearing the space override preserves stored settings
    const cleared = core.setModuleConfig("habits", {
      spaceId: health.space.id,
      enabled: null,
    });
    expect(cleared.spaceOverride).toBeNull();
    expect(cleared.settings).toEqual({ reminderHour: 8 });

    // Global "disabled" acts as a hard kill switch everywhere
    core.setModuleConfig("habits", { spaceId: health.space.id, enabled: true });
    core.setModuleConfig("habits", { globalMode: "disabled" });
    expect(core.isModuleEnabled("habits", health.space.id)).toBe(false);
  });

  it("enforces module gating via CommandRegistry while keeping core item commands available", () => {
    core.setModuleConfig("pages", { globalMode: "disabled" });
    core.setModuleConfig("board", { globalMode: "disabled" });
    const activeIds = commands.listActiveCommands().map((c) => c.id);

    // Core item commands remain active, while pages/board commands are gated
    expect(activeIds).toContain("items.create");
    expect(activeIds).toContain("today.schedule_item");
    expect(activeIds).toContain("intake.capture");
    expect(activeIds).not.toContain("pages.create");
    expect(activeIds).not.toContain("board.reorder_items");

    expect(() => commands.execute("pages.create", { title: "Blocked Doc" })).toThrowError(
      B4WorkError,
    );
    try {
      commands.execute("pages.create", { title: "Blocked Doc" });
    } catch (err) {
      expect((err as B4WorkError).code).toBe("MODULE_DISABLED");
    }
  });

  it("handles punctuation/operators in FTS5 search without crashing, filters archived/disabled, and preserves pages", () => {
    const work = core.createSpace({ name: "Engineering", template: "project" });
    for (let i = 0; i < 25; i += 1) {
      core.createItem({
        spaceId: work.space.id,
        title: `Follow-up task ${i} for v0.1 C++ node.js`,
        description: "Email foo@example.com #tag a/b hi! cats AND dogs NOT done",
      });
    }
    const archived = core.createItem({
      spaceId: work.space.id,
      title: "Archived follow-up secret",
    });
    core.updateItem(archived.id, { archivedAt: new Date().toISOString() });

    core.createPage({
      spaceId: work.space.id,
      title: "Follow-up Design Spec",
      contentMd: "Covers v0.1 follow-up milestones",
    });

    const nastyQueries = [
      "follow-up",
      "v0.1",
      "node.js",
      "C++",
      "foo@example.com",
      "a/b",
      "#tag",
      "hi!",
      "cats AND dogs",
      "NOT done",
      'quoted "term"',
      "---",
    ];

    for (const q of nastyQueries) {
      expect(() => core.search(q)).not.toThrow();
    }

    // Pages must not be starved by 25 item hits, and archived items must be excluded
    const hits = core.search("follow-up", { limit: 20 });
    expect(hits.some((h) => h.entityType === "page")).toBe(true);
    expect(hits.some((h) => h.entityType === "item")).toBe(true);
    expect(hits.some((h) => h.id === archived.id)).toBe(false);

    // Disabling pages hides page results from search
    core.setModuleConfig("pages", { globalMode: "disabled" });
    const hitsNoPages = core.search("follow-up", { limit: 20 });
    expect(hitsNoPages.some((h) => h.entityType === "page")).toBe(false);
  });

  it("enforces Intake/Today/Space/Status/Parent/Fields invariants and soft-deletes Spaces safely", () => {
    const spaceA = core.createSpace({ name: "Alpha", template: "project" });
    const spaceB = core.createSpace({ name: "Beta", template: "project" });
    const todayKey = core.todayDateKey();

    // Today item without a Space does NOT land in Intake
    const todayTask = core.createItem({ title: "Buy coffee", scheduledFor: todayKey });
    expect(todayTask.type).toBe("task");
    expect(core.getBootstrap().counts.intake).toBe(0);
    expect(core.getBootstrap().counts.today).toBe(1);

    // Intake capture enters Intake (backed by inboxListId), then triage into Space moves it out of Intake + assigns default status
    const captured = core.createItem({ title: "Fix onboarding copy" });
    expect(captured.type).toBe("task");
    expect(captured.listId).toBe(core.getInboxSettings().inboxListId);
    expect(core.getBootstrap().counts.intake).toBe(1);

    const triaged = core.updateItem(captured.id, { spaceId: spaceA.space.id });
    expect(triaged.type).toBe("task");
    expect(triaged.statusId).toBe(spaceA.statuses.find((s) => s.isDefault)?.id);
    expect(core.getBootstrap().counts.intake).toBe(0);

    // Moving item from Space A to Space B remaps status to Space B and rejects foreign statusId
    const aInProgress = spaceA.statuses.find((s) => s.group === "in_progress");
    const bInProgress = spaceB.statuses.find((s) => s.group === "in_progress");
    if (!aInProgress || !bInProgress) throw new Error("Missing statuses");

    core.updateItem(triaged.id, { statusId: aInProgress.id });
    expect(() =>
      core.updateItem(triaged.id, { spaceId: spaceB.space.id, statusId: aInProgress.id }),
    ).toThrowError(B4WorkError);

    const moved = core.updateItem(triaged.id, { spaceId: spaceB.space.id });
    expect(moved.statusId).toBe(bInProgress.id);

    // Bidirectional completedAt <-> done status sync, and canceled items don't count as open
    const completed = core.updateItem(moved.id, { completedAt: core.nowIso() });
    const bDone = spaceB.statuses.find((s) => s.group === "done");
    expect(completed.statusId).toBe(bDone?.id);

    const bCanceled = spaceB.statuses.find((s) => s.group === "canceled");
    const canceledItem = core.createItem({ spaceId: spaceB.space.id, title: "Dropped idea" });
    core.updateItem(canceledItem.id, { statusId: bCanceled?.id });
    expect(core.getBootstrap().spaces.find((s) => s.space.id === spaceB.space.id)?.itemCount).toBe(
      0,
    );

    // Parent cycle rejection
    const parent = core.createItem({ spaceId: spaceA.space.id, title: "Parent" });
    const child = core.createItem({
      spaceId: spaceA.space.id,
      title: "Child",
      parentId: parent.id,
    });
    expect(() => core.updateItem(parent.id, { parentId: parent.id })).toThrowError(B4WorkError);
    expect(() => core.updateItem(parent.id, { parentId: child.id })).toThrowError(B4WorkError);

    // Per-key custom fields merge & optimistic concurrency
    const withFields = core.updateItem(parent.id, { fields: { points: 3, owner: "ben" } });
    const mergedFields = core.updateItem(parent.id, {
      fields: { points: 5, owner: null },
      expectedVersion: withFields.version,
    });
    expect(mergedFields.fields).toEqual({ points: 5 });
    expect(() =>
      core.updateItem(parent.id, { title: "Stale", expectedVersion: withFields.version }),
    ).toThrowError(B4WorkError);

    // Empty PATCH writes no event
    const beforeCount = core.listEvents({ limit: 100 }).length;
    core.updateItem(parent.id, { title: parent.title });
    expect(core.listEvents({ limit: 100 }).length).toBe(beforeCount);

    // Deleting Space soft-deletes it and NEVER dumps its items into Intake!
    core.deleteSpace(spaceA.space.id);
    expect(core.getBootstrap().counts.intake).toBe(0);
    expect(core.getSpace(spaceA.space.id)).toBeNull();
  });

  it("performs patch-based Undo without clobbering later edits, enforces conflicts, and supports Redo", () => {
    const space = core.createSpace({ name: "Core", template: "project" });
    const item = core.createItem({ spaceId: space.space.id, title: "Initial title" });

    // Agent renames title
    core.updateItem(
      item.id,
      { title: "Agent title" },
      { actor: { type: "agent", id: "claude-code" } },
    );
    // User edits priority + marks complete independently
    core.updateItem(item.id, { priority: "urgent", completedAt: core.nowIso() });

    const events = core.listEvents({ limit: 20 });
    const renameEv = events.find((e) => e.action === "item.updated" && e.actorType === "agent");
    if (!renameEv) throw new Error("Expected rename event");

    // Undoing the agent's rename reverts ONLY title while keeping priority & completion!
    const undoEv = core.undoEvent(renameEv.id);
    const afterUndo = core.getItem(item.id);
    expect(afterUndo?.title).toBe("Initial title");
    expect(afterUndo?.priority).toBe("urgent");
    expect(afterUndo?.completedAt).not.toBeNull();

    // Double undo of the same event fails with CONFLICT
    expect(() => core.undoEvent(renameEv.id)).toThrowError(B4WorkError);

    // Undoing the undo event performs Redo!
    core.undoEvent(undoEv.id);
    expect(core.getItem(item.id)?.title).toBe("Agent title");

    // Conflicting later edit to the same field refuses Undo with CONFLICT instead of clobbering
    core.updateItem(item.id, { title: "User final title" });
    const latestEvents = core.listEvents({ limit: 10 });
    const redoEv = latestEvents.find((e) => e.action === "event.undone" && e.undoable);
    if (!redoEv) throw new Error("Expected undoable redo event");
    expect(() => core.undoEvent(redoEv.id)).toThrowError(B4WorkError);

    // Preset apply + undo restores prior module states
    core.applyPreset("custom");
    const presetEv = core.listEvents({ limit: 5 }).find((e) => e.action === "preset.applied");
    if (!presetEv) throw new Error("Expected preset.applied event");
    expect(core.isModuleEnabled("pages")).toBe(false);
    core.undoEvent(presetEv.id);
    expect(core.isModuleEnabled("pages")).toBe(true);
  });

  it("buffers events until COMMIT and isolates listener errors", () => {
    const received: string[] = [];
    // Seed Personal Space once before listening so lazy Space creation events aren't mixed into item assertion
    const seed = core.createItem({ title: "Seed" });
    core.deleteItem(seed.id);

    core.onEvent(() => {
      throw new Error("Broken SSE stream");
    });
    core.onEvent((ev) => {
      received.push(ev.action);
    });

    // Rolled-back transaction emits zero events
    expect(() =>
      core.conn.transaction(() => {
        core.createItem({ title: "Will roll back" });
        throw new Error("abort tx");
      }),
    ).toThrow("abort tx");
    expect(received).toHaveLength(0);

    // Committed write succeeds even when one listener throws
    const committed = core.createItem({ title: "Will commit" });
    expect(core.getItem(committed.id)?.title).toBe("Will commit");
    expect(received).toEqual(["item.created"]);
  });

  it("maintains strict fractional-index order across 150 midpoint inserts and rejects duplicate daily logs", () => {
    const start = generateOrderKeyBetween(null, null);
    const end = generateOrderKeyBetween(start, null);
    let prev = start;
    for (let i = 0; i < 150; i += 1) {
      const mid = generateOrderKeyBetween(prev, end);
      expect(mid > prev).toBe(true);
      expect(mid < end).toBe(true);
      prev = mid;
    }

    core.createPage({ kind: "daily_log", dateKey: "2026-12-20", title: "Dec 20 Log" });
    expect(() =>
      core.createPage({ kind: "daily_log", dateKey: "2026-12-20", title: "Duplicate Log" }),
    ).toThrowError(B4WorkError);

    // Moving a daily_log into a Space (or No Space) that already has an active daily_log for that date returns 409 CONFLICT
    const spA = core.createSpace({ name: "Log Space A", template: "project" });
    const spB = core.createSpace({ name: "Log Space B", template: "project" });
    const spC = core.createSpace({ name: "Log Space C", template: "project" });
    const globalLog = core.listPages({
      kind: "daily_log",
      dateKey: "2026-12-20",
    })[0];
    expect(globalLog).toBeTruthy();
    const logA = core.createPage({
      spaceId: spA.space.id,
      kind: "daily_log",
      dateKey: "2026-12-20",
      title: "Space A Dec 20",
    });
    const logB = core.createPage({
      spaceId: spB.space.id,
      kind: "daily_log",
      dateKey: "2026-12-20",
      title: "Space B Dec 20",
    });

    try {
      core.updatePage(logA.id, { spaceId: spB.space.id });
      throw new Error("Expected CONFLICT when moving daily_log onto existing Space daily_log");
    } catch (err) {
      expect(err).toBeInstanceOf(B4WorkError);
      expect((err as B4WorkError).code).toBe("CONFLICT");
      expect((err as B4WorkError).httpStatus).toBe(409);
      expect((err as B4WorkError).details?.existingPageId).toBe(logB.id);
    }

    // Rejects clearing spaceId to null on pages in strict Space root mode
    expect(() => core.updatePage(logA.id, { spaceId: null as unknown as string })).toThrow(
      /Every page must belong to a Space/i,
    );

    try {
      core.updatePage(globalLog?.id ?? "", { spaceId: spA.space.id });
      throw new Error("Expected CONFLICT when moving default-Space daily_log onto Space daily_log");
    } catch (err) {
      expect(err).toBeInstanceOf(B4WorkError);
      expect((err as B4WorkError).code).toBe("CONFLICT");
      expect((err as B4WorkError).httpStatus).toBe(409);
    }

    // Moving into a Space whose daily_log for that date is in Trash succeeds cleanly
    const trashedLogC = core.createPage({
      spaceId: spC.space.id,
      kind: "daily_log",
      dateKey: "2026-12-20",
      title: "Trashed Space C Dec 20",
    });
    core.deletePage(trashedLogC.id);
    const movedToC = core.updatePage(logA.id, { spaceId: spC.space.id });
    expect(movedToC.spaceId).toBe(spC.space.id);

    // Direct applyPageFieldMap collision maps SQLite UNIQUE constraint failure to 409 CONFLICT
    try {
      applyPageFieldMap(
        { conn: core.conn, nowIso: () => core.nowIso() } as Parameters<typeof applyPageFieldMap>[0],
        movedToC,
        { spaceId: spB.space.id },
      );
      throw new Error("Expected applyPageFieldMap to map UNIQUE constraint failure to CONFLICT");
    } catch (err) {
      expect(err).toBeInstanceOf(B4WorkError);
      expect((err as B4WorkError).code).toBe("CONFLICT");
      expect((err as B4WorkError).httpStatus).toBe(409);
    }
  });

  it("uses local calendar date (injectable clock) and persists cleanly across file DB reopens", () => {
    // 2026-12-20 23:30 local time must still be 2026-12-20 regardless of UTC rollover
    const lateLocal = new Date(2026, 11, 20, 23, 30, 0);
    const dir = mkdtempSync(join(tmpdir(), "b4work-test-"));
    const dbPath = join(dir, "state.sqlite");

    try {
      const c1 = new B4WorkCore(dbPath, { clock: () => lateLocal });
      expect(c1.todayDateKey()).toBe(getLocalDateKey(lateLocal));
      expect(c1.todayDateKey()).toBe("2026-12-20");
      const created = c1.createSpace({ name: "Persisted Space", template: "project" });
      c1.close();

      // Reopen file-backed SQLite DB: migrations are idempotent and data persists
      const c2 = new B4WorkCore(dbPath, { clock: () => lateLocal });
      expect(c2.getSpace(created.space.id)?.name).toBe("Persisted Space");
      c2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("manages Space custom field definitions with Undo, status CRUD with safe reassignment, and onboarding seed", () => {
    // Onboarding complete applies preset & seeds Personal + Work spaces
    const boot = core.completeOnboarding({ presetId: "builder_pm", seedStarterSpaces: true });
    expect(boot.isFirstRun).toBe(false);
    expect(boot.spaces.map((s) => s.space.name)).toEqual(["Personal", "Work"]);

    const work = boot.spaces.find((s) => s.space.name === "Work");
    if (!work) throw new Error("Expected Work space");

    // Create typed select field definition (auto-derives key)
    const field = core.createFieldDefinition({
      spaceId: work.space.id,
      label: "Story Size",
      type: "select",
      options: ["S", "M", "L"],
    });
    expect(field.key).toBe("story_size");
    expect(core.listFieldDefinitions(work.space.id)).toHaveLength(1);

    // Duplicate active key rejected with CONFLICT
    expect(() =>
      core.createFieldDefinition({
        spaceId: work.space.id,
        label: "Story Size",
        type: "text",
      }),
    ).toThrowError(B4WorkError);

    // Soft-delete + Undo restores field definition cleanly
    core.deleteFieldDefinition(field.id);
    expect(core.listFieldDefinitions(work.space.id)).toHaveLength(0);
    const delEv = core.listEvents({ limit: 5 }).find((e) => e.action === "field_def.deleted");
    if (!delEv) throw new Error("Expected field_def.deleted event");
    core.undoEvent(delEv.id);
    expect(core.listFieldDefinitions(work.space.id)).toHaveLength(1);

    // Disabling custom_fields blocks creating definitions via CommandRegistry
    core.setModuleConfig("custom_fields", { spaceId: work.space.id, enabled: false });
    expect(() =>
      commands.execute("fields.create_definition", {
        spaceId: work.space.id,
        label: "Blocked",
        type: "text",
      }),
    ).toThrowError(B4WorkError);
  });

  it("handles calm Today rollover, and Page revisions + Daily Log upsert", () => {
    const today = "2026-12-20";
    const yesterday = "2026-12-19";
    const twoDaysAgo = "2026-12-18";

    // Earlier unfinished items appear in rollover; completed ones do not
    const missed1 = core.createItem({ title: "Pay rent", scheduledFor: yesterday });
    const missed2 = core.createItem({ title: "Read article", scheduledFor: twoDaysAgo });
    const missed3 = core.createItem({ title: "Old whim", scheduledFor: twoDaysAgo });
    core.createItem({ title: "Today focus", scheduledFor: today });

    const summary = core.getTodaySummary(today);
    expect(summary.rolloverItems.map((i) => i.title)).toEqual([
      "Read article",
      "Old whim",
      "Pay rent",
    ]);
    expect(summary.scheduledItems.map((i) => i.title)).toEqual(["Today focus"]);

    // Rollover actions: Today, Later (sets waitingOn='date' so personal tasks never orphan!), Drop
    core.rolloverItem({ id: missed1.id, action: "today", dateKey: today });
    core.rolloverItem({ id: missed2.id, action: "later", dateKey: today });
    core.rolloverItem({ id: missed3.id, action: "drop", dateKey: today });

    const afterRollover = core.getTodaySummary(today);
    expect(afterRollover.rolloverItems).toHaveLength(0);
    expect(afterRollover.scheduledItems.map((i) => i.title)).toContain("Pay rent");
    expect(afterRollover.laterCount).toBe(1);
    expect(core.getItem(missed2.id)?.scheduledFor).toBeNull();
    expect(core.getItem(missed2.id)?.waitingOn).toBe("date");
    expect(core.getItem(missed3.id)?.archivedAt).not.toBeNull();

    // Daily Log upsert is idempotent AND non-destructive when contentMd is omitted!
    const log1 = core.upsertDailyLog({ dateKey: today, contentMd: "Morning focus" });
    const openedUnchanged = core.upsertDailyLog({ dateKey: today });
    expect(openedUnchanged.id).toBe(log1.id);
    expect(openedUnchanged.version).toBe(1);
    expect(openedUnchanged.contentMd).toBe("Morning focus");

    const log2 = core.upsertDailyLog({ dateKey: today, contentMd: "Morning focus\nEvening win" });
    expect(log2.id).toBe(log1.id);
    expect(log2.version).toBe(2);

    const revisions = core.listPageRevisions(log1.id);
    expect(revisions.map((r) => r.version)).toEqual([2, 1]);
    expect(revisions[1]?.contentMd).toBe("Morning focus");
    expect(revisions[0]?.contentMd).toContain("Evening win");
  });

  it("records full creation snapshots, assigns fresh positions on status moves, supports Needs Me + atomic Batch Undo, and creates VACUUM backups/exports", () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-backup-"));
    const dbPath = join(dir, "state.sqlite");
    const fileCore = new B4WorkCore(dbPath);
    const fileCmds = new CommandRegistry(fileCore);

    try {
      const work = fileCore.createSpace({ name: "Work", template: "project" });
      const todo = work.statuses.find((s) => s.group === "todo");
      const inProg = work.statuses.find((s) => s.group === "in_progress");
      if (!todo || !inProg) throw new Error("Missing statuses");

      // Changing status without explicit position must assign a fresh non-colliding key!
      const a = fileCore.createItem({ spaceId: work.space.id, statusId: inProg.id, title: "A" });
      const b = fileCore.createItem({ spaceId: work.space.id, statusId: todo.id, title: "B" });
      const bMoved = fileCore.updateItem(b.id, { statusId: inProg.id });
      expect(bMoved.position > a.position).toBe(true);

      // Creation event stores full snapshot in patchAfter AND still supports Undo + Redo cleanly
      const createEv = fileCore
        .listEvents({ limit: 20 })
        .find((e) => e.action === "item.created" && e.entityId === a.id);
      expect(createEv?.patchAfter?.title).toBe("A");
      expect(createEv?.patchAfter?.spaceId).toBe(work.space.id);
      if (!createEv) throw new Error("Expected create event");
      const undoCreate = fileCore.undoEvent(createEv.id);
      expect(fileCore.getItem(a.id)).toBeNull();
      fileCore.undoEvent(undoCreate.id);
      expect(fileCore.getItem(a.id)?.title).toBe("A");

      // Agent batch: ask_human + create item -> surfaces in Needs Me -> atomic undoBatch reverts both!
      const batchId = "agent-batch-42";
      const agentOpts = { actor: { type: "agent" as const, id: "claude-code" }, batchId };
      const asked = fileCmds.execute(
        "agents.ask_human",
        {
          spaceId: work.space.id,
          title: "Pick DB migration strategy",
          question: "Should we backfill existing rows?",
          agentRef: "https://github.com/org/repo/pull/7",
        },
        agentOpts,
      ) as { id: string };
      fileCmds.execute(
        "agents.finish_work",
        {
          itemId: b.id,
          summary: "Implemented backup & export endpoints",
          needsReview: true,
        },
        agentOpts,
      );

      const summary = fileCore.getTodaySummary();
      expect(summary.needsMeItems.map((i) => i.id)).toContain(asked.id);
      expect(summary.needsMeItems.map((i) => i.id)).toContain(b.id);

      const batches = fileCore.listBatches({ actorType: "agent" });
      expect(batches[0]?.batchId).toBe(batchId);
      // 2 item mutations + 2 structured thread comments (question & handoff) under the same batchId!
      expect(batches[0]?.eventCount).toBe(4);

      // One-click Undo Batch reverts both the finished-work update + handoff comment AND the question item + comment
      const undone = fileCore.undoBatch(batchId);
      expect(undone.events).toHaveLength(4);
      expect(fileCore.getItem(asked.id)).toBeNull();
      expect(fileCore.getItem(b.id)?.waitingOn).toBeNull();

      // Hot SQLite backup via VACUUM INTO + JSON & Markdown exports
      const backup = createSqliteBackup(fileCore);
      expect(backup.sizeBytes).toBeGreaterThan(0);
      expect(listBackups(dbPath).map((bk) => bk.filename)).toContain(backup.filename);
      expect(existsSync(join(dir, "backups", backup.filename))).toBe(true);

      const jsonExp = buildWorkspaceJsonExport(fileCore);
      expect(jsonExp.spaces.length).toBe(1);
      expect(jsonExp.items.some((i) => i.title === "A")).toBe(true);

      const mdExp = buildWorkspaceMarkdownExport(fileCore);
      expect(mdExp).toContain("# B4Work Workspace Export");
      expect(mdExp).toContain("**A**");
    } finally {
      fileCore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("generates an evening check-in draft from real completions and supports Welcome-Back batch clearing with Undo", () => {
    const today = "2026-12-21";
    const datedCore = new B4WorkCore(":memory:", {
      clock: () => new Date(2026, 11, 21, 18, 0, 0),
    });

    try {
      const work = datedCore.createSpace({ name: "Work", template: "project" });
      const doneItem = datedCore.createItem({
        spaceId: work.space.id,
        title: "Ship Phase 4",
        scheduledFor: today,
      });
      datedCore.updateItem(doneItem.id, { completedAt: datedCore.nowIso() });
      datedCore.createItem({ title: "Draft release post", scheduledFor: today });

      const walk = datedCore.createHabit({ title: "Evening walk" });
      datedCore.logHabit({ habitId: walk.id, dateKey: today, completed: true });

      datedCore.createItem(
        { spaceId: work.space.id, title: "Investigate test flake" },
        { actor: { type: "agent", id: "claude-code" } },
      );

      const old1 = datedCore.createItem({ title: "Old task 1", scheduledFor: "2026-12-16" });
      const old2 = datedCore.createItem({ title: "Old task 2", scheduledFor: "2026-12-17" });

      // Evening draft includes completed items, habits, agent highlights, and open items
      const draft = datedCore.getEveningDraft(today);
      expect(draft.completedItems.map((i) => i.title)).toContain("Ship Phase 4");
      expect(draft.completedHabits.map((h) => h.title)).toContain("Evening walk");
      expect(draft.agentHighlights.length).toBeGreaterThan(0);
      expect(draft.carryingForward.map((i) => i.title)).toContain("Draft release post");
      expect(draft.draftMd).toContain("- **Claude Code:** ");
      expect(draft.draftMd).toContain("Ship Phase 4");
      expect(draft.draftMd).toContain("Evening walk");

      // Welcome-Back batch clear (park_later) + atomic Undo Batch restores both items!
      const cleared = datedCore.welcomeBackClear({ action: "park_later", dateKey: today });
      expect(cleared.count).toBe(2);
      expect(datedCore.getTodaySummary(today).rolloverItems).toHaveLength(0);
      expect(datedCore.getItem(old1.id)?.waitingOn).toBe("date");
      expect(datedCore.getItem(old2.id)?.waitingOn).toBe("date");

      datedCore.undoBatch(cleared.batchId);
      expect(datedCore.getTodaySummary(today).rolloverItems).toHaveLength(2);
      expect(datedCore.getItem(old1.id)?.scheduledFor).toBe("2026-12-16");
    } finally {
      datedCore.close();
    }
  });

  it("supports repeating tasks (weekday skip, month-end clamp, auto-spawn, atomic Undo) and subtasks with progress counts", () => {
    // Pure recurrence edge cases
    expect(
      computeNextOccurrenceDate(
        { frequency: "weekdays", interval: 1, from: "scheduled" },
        "2026-12-25",
      ),
    ).toBe("2026-12-28"); // Friday -> Monday
    expect(
      computeNextOccurrenceDate(
        { frequency: "monthly", interval: 1, from: "scheduled" },
        "2026-01-31",
      ),
    ).toBe("2026-02-28"); // Month-end clamp
    expect(
      computeNextOccurrenceDate(
        { frequency: "weekly", interval: 2, from: "scheduled" },
        "2026-12-21",
      ),
    ).toBe("2027-01-04");

    const space = core.createSpace({ name: "Life", template: "life_area" });
    const recurring = core.createItem({
      spaceId: space.space.id,
      title: "Pay credit card",
      scheduledFor: "2026-12-21",
      dueAt: "2026-12-21T23:59:59.000Z",
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
    });

    // Completing a recurring task spawns next occurrence atomically under one batchId!
    core.updateItem(recurring.id, { completedAt: core.nowIso() });
    const nextMonthItems = core.listItems({ spaceId: space.space.id, scheduledFor: "2027-01-21" });
    expect(nextMonthItems).toHaveLength(1);
    expect(nextMonthItems[0]?.title).toBe("Pay credit card");
    expect(nextMonthItems[0]?.dueAt).toBe("2027-01-21T23:59:59.000Z");
    expect(nextMonthItems[0]?.repeatRule?.frequency).toBe("monthly");

    // Undoing the batch reverts BOTH the spawned occurrence AND the completion!
    const batch = core.listBatches({ limit: 5 })[0];
    expect(batch?.eventCount).toBe(2);
    if (!batch) throw new Error("Expected recurring batch");
    core.undoBatch(batch.batchId);
    expect(core.getItem(recurring.id)?.completedAt).toBeNull();
    expect(core.listItems({ spaceId: space.space.id, scheduledFor: "2027-01-21" })).toHaveLength(0);

    // Subtasks: listSubtasks, topLevelOnly filtering, and aggregated subtaskCounts
    const parent = core.createItem({ spaceId: space.space.id, title: "Plan trip" });
    const s1 = core.createItem({
      spaceId: space.space.id,
      parentId: parent.id,
      title: "Book flights",
    });
    core.createItem({ spaceId: space.space.id, parentId: parent.id, title: "Book hotel" });
    core.updateItem(s1.id, { completedAt: core.nowIso() });

    expect(core.listSubtasks(parent.id)).toHaveLength(2);
    expect(core.getSubtaskCounts([parent.id])[parent.id]).toEqual({ total: 2, completed: 1 });
    const topLevel = core.listItems({ spaceId: space.space.id, topLevelOnly: true });
    expect(topLevel.some((i) => i.id === parent.id)).toBe(true);
    expect(topLevel.some((i) => i.id === s1.id)).toBe(false);

    // Focus Cycles CRUD + calm progress calculation + Undo + Calendar date-range query
    const work = core.createSpace({ name: "Engineering", template: "project" });
    const cycle = core.createCycle({
      spaceId: work.space.id,
      name: "Sprint 1",
      startDate: "2026-12-21",
      endDate: "2026-12-27",
    });
    const c1 = core.createItem({
      spaceId: work.space.id,
      cycleId: cycle.id,
      title: "Build Table view",
      scheduledFor: "2026-12-22",
    });
    core.createItem({
      spaceId: work.space.id,
      cycleId: cycle.id,
      title: "Build Calendar view",
      scheduledFor: "2026-12-25",
    });
    core.updateItem(c1.id, { completedAt: core.nowIso() });

    const cyclesProgress = core.listCyclesWithProgress(work.space.id);
    expect(cyclesProgress).toHaveLength(1);
    expect(cyclesProgress[0]?.totalItems).toBe(2);
    expect(cyclesProgress[0]?.completedItems).toBe(1);
    expect(cyclesProgress[0]?.percentComplete).toBe(50);

    // Date-range query powers Calendar view
    const decItems = core.listItems({
      spaceId: work.space.id,
      scheduledFrom: "2026-12-21",
      scheduledTo: "2026-12-27",
    });
    expect(decItems).toHaveLength(2);

    // Cycle soft-delete + Undo restores cleanly
    core.deleteCycle(cycle.id);
    expect(core.listCyclesWithProgress(work.space.id)).toHaveLength(0);
    const delCycEv = core.listEvents({ limit: 5 }).find((e) => e.action === "cycle.deleted");
    if (!delCycEv) throw new Error("Expected cycle.deleted event");
    core.undoEvent(delCycEv.id);
    expect(core.listCyclesWithProgress(work.space.id)).toHaveLength(1);
  });

  it("handles Proposals approval/rejection/idempotency/tainted and idempotent ICS + GitHub Senses", async () => {
    const work = core.createSpace({ name: "Work", template: "project" });

    // 1. Proposals lifecycle: idempotency, tainted flag, approve + undoBatch, reject, conflict guard
    const p1 = core.createProposal({
      spaceId: work.space.id,
      kind: "command",
      commandId: "items.create",
      title: "Create follow-up task from PR comment",
      payload: { spaceId: work.space.id, title: "Fix edge case #42", priority: "high" },
      requestedBy: "claude-agent",
      idempotencyKey: "prop-dedupe-1",
      tainted: true,
    });
    const p1Dup = core.createProposal({
      spaceId: work.space.id,
      kind: "command",
      commandId: "items.create",
      title: "Create follow-up task from PR comment",
      payload: { spaceId: work.space.id, title: "Fix edge case #42", priority: "high" },
      requestedBy: "claude-agent",
      idempotencyKey: "prop-dedupe-1",
    });
    expect(p1Dup.id).toBe(p1.id);
    // Reusing the same idempotencyKey with a DIFFERENT payload must throw CONFLICT!
    expect(() =>
      core.createProposal({
        spaceId: work.space.id,
        kind: "command",
        commandId: "items.create",
        title: "Mismatched payload",
        payload: { spaceId: work.space.id, title: "Different title" },
        idempotencyKey: "prop-dedupe-1",
      }),
    ).toThrow(B4WorkError);
    expect(p1.tainted).toBe(true);
    expect(core.getBootstrap().counts.pendingProposals).toBe(1);

    const approved = core.approveProposal(p1.id, (prop, opts) =>
      commands.execute(prop.commandId, prop.payload, opts),
    );
    expect(approved.proposal.status).toBe("executed");
    expect(core.getBootstrap().counts.pendingProposals).toBe(0);
    const createdItems = core.listItems({ spaceId: work.space.id });
    expect(createdItems.map((i) => i.title)).toContain("Fix edge case #42");

    // Re-approving an executed proposal throws CONFLICT
    expect(() =>
      core.approveProposal(p1.id, (prop, opts) =>
        commands.execute(prop.commandId, prop.payload, opts),
      ),
    ).toThrow(B4WorkError);

    // Undoing the approval batch cleanly reverts the created item!
    if (!approved.batchId) throw new Error("Expected batchId on executed proposal");
    core.undoBatch(approved.batchId);
    expect(core.listItems({ spaceId: work.space.id })).toHaveLength(0);

    // Rejecting a proposal records status + reason
    const p2 = core.createProposal({
      kind: "command",
      commandId: "items.delete",
      title: "Bulk archive",
      payload: { id: "nonexistent" },
    });
    const rejected = core.rejectProposal(p2.id, "Not needed");
    expect(rejected.status).toBe("rejected");
    expect(rejected.error).toBe("Not needed");

    // 2. RFC 5545 .ics parsing (line unfolding, escaped chars, cancelled skipped) + idempotent sync
    const icsSample = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:standup-1@example.com",
      "DTSTART:20261222T143000",
      "SUMMARY:Weekly Sync\\, Team",
      " Alpha",
      "LOCATION:Room 4B",
      "DESCRIPTION:Line 1\\nLine 2",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:cancelled-2@example.com",
      "DTSTART:20261222",
      "SUMMARY:Cancelled Event",
      "STATUS:CANCELLED",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const parsed = parseIcsEvents(icsSample);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.summary).toBe("Weekly Sync, TeamAlpha");
    expect(parsed[0]?.dateKey).toBe("2026-12-22");
    expect(parsed[0]?.startTimeLabel).toBe("14:30");

    const firstIcs = syncIcsToCore(core, {
      icsText: icsSample,
      spaceId: work.space.id,
      fromDateKey: "2026-12-20",
      toDateKey: "2026-12-30",
    });
    expect(firstIcs.created).toBe(1);
    expect(firstIcs.updated).toBe(0);

    // Second sync is idempotent (skipped)
    const secondIcs = syncIcsToCore(core, {
      icsText: icsSample,
      spaceId: work.space.id,
      fromDateKey: "2026-12-20",
      toDateKey: "2026-12-30",
    });
    expect(secondIcs.created).toBe(0);
    expect(secondIcs.skipped).toBe(1);

    // 3. Mocked GitHub CLI Sense: PR review -> Needs Me, Issue -> task, completed item not resurrected
    const mockGh = async (args: string[]) => {
      if (args[1] === "prs") {
        return JSON.stringify([
          {
            number: 99,
            title: "Add OAuth refresh",
            url: "https://github.com/acme/app/pull/99",
            repository: { nameWithOwner: "acme/app" },
          },
        ]);
      }
      return JSON.stringify([
        {
          number: 101,
          title: "Fix flaky test",
          url: "https://github.com/acme/app/issues/101",
          repository: { nameWithOwner: "acme/app" },
        },
      ]);
    };

    const ghSync1 = await syncGithubToCore(core, { spaceId: work.space.id, runner: mockGh });
    expect(ghSync1.created).toBe(2);
    const prItem = core
      .listItems({ spaceId: work.space.id, waitingOn: "me" })
      .find((i) => i.title.includes("PR #99"));
    expect(prItem?.source).toBe("sense");
    expect(prItem?.agentRef).toBe("https://github.com/acme/app/pull/99");

    // Complete PR item and re-sync: must NOT resurrect!
    if (!prItem) throw new Error("Expected PR item");
    core.updateItem(prItem.id, { completedAt: core.nowIso(), waitingOn: null });
    const ghSync2 = await syncGithubToCore(core, { spaceId: work.space.id, runner: mockGh });
    expect(ghSync2.created).toBe(0);
    expect(ghSync2.skipped).toBe(2);
    expect(core.getItem(prItem.id)?.completedAt).not.toBeNull();
  });

  it("supports conflict-safe Two-Way Markdown Vault Mirror", () => {
    const work = core.createSpace({ name: "Engineering", template: "project" });
    const todayKey = core.todayDateKey();
    const item = core.createItem({
      spaceId: work.space.id,
      title: "Ship Vault Mirror",
      description: "Initial notes",
      waitingOn: "me",
    });
    const page = core.createPage({
      spaceId: work.space.id,
      title: "Architecture Notes",
      contentMd: "Hello world",
    });
    core.upsertDailyLog({ dateKey: todayKey, contentMd: "Good momentum today" });

    // 2. Security guard blocks system directories & home root
    if (process.platform !== "win32") {
      expect(() => resolveSafeMirrorDir("/etc")).toThrow(B4WorkError);
    }
    expect(() => resolveSafeMirrorDir("~")).toThrow(B4WorkError);

    // 3. Round-trip Two-Way Markdown Vault Mirror + Conflict guard + 1-click Undo Batch
    const vaultDir = mkdtempSync(join(tmpdir(), "b4work-vault-"));
    try {
      const exported = exportVaultMirror(core, vaultDir);
      expect(exported.pagesWritten).toBe(2);
      expect(exported.itemsWritten).toBe(1);
      expect(existsSync(join(vaultDir, "Daily", `${todayKey}-personal.md`))).toBe(true);

      // Edit exported page markdown on disk (like in Obsidian)
      const pagePath = join(
        vaultDir,
        "Spaces",
        "engineering",
        "Pages",
        `architecture-notes-${page.id.slice(0, 8)}.md`,
      );
      const originalMd = readFileSync(pagePath, "utf8");
      writeFileSync(pagePath, `${originalMd}\nAdded from Obsidian.\n`, "utf8");

      // Edit exported item on disk, AND concurrently edit item in SQLite to trigger a conflict!
      const itemPath = join(
        vaultDir,
        "Spaces",
        "engineering",
        "Items",
        `ship-vault-mirror-${item.id.slice(0, 8)}.md`,
      );
      const origItemMd = readFileSync(itemPath, "utf8");
      writeFileSync(itemPath, `${origItemMd}\nDisk edit.\n`, "utf8");
      core.updateItem(item.id, { description: "Newer DB edit" });

      const imported = importVaultMirror(core, vaultDir);
      expect(imported.pagesUpdated).toBe(1);
      expect(imported.itemsUpdated).toBe(0);
      expect(imported.conflicts).toHaveLength(1);
      expect(imported.conflicts[0]?.id).toBe(item.id);
      expect(core.getPage(page.id)?.contentMd).toContain("Added from Obsidian.");
      expect(core.getItem(item.id)?.description).toBe("Newer DB edit");

      // Undo the vault import batch restores the original page content!
      if (!imported.batchId) throw new Error("Expected batchId on mirror import");
      core.undoBatch(imported.batchId);
      expect(core.getPage(page.id)?.contentMd).toBe("Hello world");
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  it("seeds the local routines, runs them, and switches them on and off", async () => {
    const routines = core.listRoutines();
    expect(routines.map((r) => r.kind).sort()).toEqual([
      "daily_backup",
      "github_sync",
      "weekly_review_page",
    ]);

    const weekly = routines.find((r) => r.kind === "weekly_review_page");
    if (!weekly) throw new Error("Expected weekly_review_page routine");
    expect(isRoutineDue(weekly)).toBe(false);
    const inAWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    expect(isRoutineDue(weekly, inAWeek)).toBe(false);
    expect(isRoutineDue(core.updateRoutine(weekly.id, { enabled: true }), inAWeek)).toBe(true);

    const { routine: afterRun, run } = await core.runRoutine(weekly.id);
    expect(run.status).toBe("ok");
    expect(afterRun.lastStatus).toBe("ok");
    expect(isRoutineDue(afterRun)).toBe(false);
    expect(core.listRoutineRuns()).toHaveLength(1);

    const toggled = core.updateRoutine(weekly.id, { enabled: false });
    expect(toggled.enabled).toBe(false);
    expect(isRoutineDue(toggled)).toBe(false);
  });

  it("enforces all adversarial review invariants: cycle delete, subtask cascade, mirror safety, external sync & proposal security", async () => {
    const work = core.createSpace({ name: "Engineering", template: "project" });

    // 1. Deleting a cycle keeps its items editable, and Undo Batch re-attaches them
    const cyc = core.createCycle({
      spaceId: work.space.id,
      name: "Sprint X",
      startDate: "2026-12-20",
      endDate: "2026-12-27",
    });
    const cycItem = core.createItem({
      spaceId: work.space.id,
      cycleId: cyc.id,
      title: "Ship fix",
    });
    const delCyc = core.deleteCycle(cyc.id);
    const editedAfterDel = core.updateItem(cycItem.id, { title: "Ship fix v2" });
    expect(editedAfterDel.title).toBe("Ship fix v2");
    expect(editedAfterDel.cycleId).toBeNull();
    expect(delCyc.batchId).toBeTruthy();

    // 2. Deleting parent cascades subtasks in ONE undoable batch
    const parent = core.createItem({ spaceId: work.space.id, title: "Parent" });
    const child = core.createItem({
      spaceId: work.space.id,
      parentId: parent.id,
      title: "Child subtask",
      scheduledFor: "2026-12-21",
    });
    const delParent = core.deleteItem(parent.id);
    expect(delParent.deletedCount).toBe(2);
    expect(core.getItem(child.id)).toBeNull();
    core.undoBatch(delParent.batchId);
    expect(core.getItem(child.id)?.title).toBe("Child subtask");

    // Un-completing + re-completing a recurring task must NOT duplicate its successor!
    const rec = core.createItem({
      spaceId: work.space.id,
      title: "Daily standup",
      repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      scheduledFor: "2026-12-21",
    });
    core.updateItem(rec.id, { completedAt: core.nowIso() });
    const spawnedAfterFirst = core
      .listItems({ spaceId: work.space.id })
      .filter((i) => i.title === "Daily standup");
    expect(spawnedAfterFirst).toHaveLength(2);
    core.updateItem(rec.id, { completedAt: null });
    core.updateItem(rec.id, { completedAt: core.nowIso() });
    const spawnedAfterSecond = core
      .listItems({ spaceId: work.space.id })
      .filter((i) => i.title === "Daily standup");
    expect(spawnedAfterSecond).toHaveLength(2);

    // 3. Vault Mirror preserves unimported Obsidian edits, refuses foreign README overwrite, blocks symlinks, refreshes version on import
    const vaultDir = mkdtempSync(join(tmpdir(), "b4work-adv-vault-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "b4work-outside-"));
    try {
      writeFileSync(join(vaultDir, "README.md"), "# User Project README\n", "utf8");
      const pg = core.createPage({
        spaceId: work.space.id,
        title: "Design Doc",
        contentMd: "V1 body",
      });
      const exp1 = exportVaultMirror(core, vaultDir);
      expect(readFileSync(join(vaultDir, "README.md"), "utf8")).toBe("# User Project README\n");
      expect(existsSync(join(vaultDir, "B4WORK_INDEX.md"))).toBe(true);
      expect(exp1.pagesWritten).toBe(1);

      // Edit file on disk, then re-export WITHOUT importing: edit must be preserved!
      const docFile = join(
        vaultDir,
        "Spaces",
        "engineering",
        "Pages",
        `design-doc-${pg.id.slice(0, 8)}.md`,
      );
      writeFileSync(docFile, `${readFileSync(docFile, "utf8")}\nObsidian edit 1`, "utf8");
      const exp2 = exportVaultMirror(core, vaultDir);
      expect(exp2.preservedDirtyFiles).toHaveLength(1);
      expect(readFileSync(docFile, "utf8")).toContain("Obsidian edit 1");

      // Import -> version refreshed on disk -> edit again -> import again succeeds with ZERO false conflict!
      const imp1 = importVaultMirror(core, vaultDir);
      expect(imp1.pagesUpdated).toBe(1);
      expect(imp1.conflicts).toHaveLength(0);
      writeFileSync(docFile, `${readFileSync(docFile, "utf8")}\nObsidian edit 2`, "utf8");
      const imp2 = importVaultMirror(core, vaultDir);
      expect(imp2.pagesUpdated).toBe(1);
      expect(imp2.conflicts).toHaveLength(0);
      expect(core.getPage(pg.id)?.contentMd).toContain("Obsidian edit 2");

      // Symlink escape attempt inside vault must be rejected!
      mkdirSync(join(vaultDir, "Spaces", "personal"), { recursive: true });
      symlinkSync(outsideDir, join(vaultDir, "Spaces", "personal", "Pages"));
      core.createPage({ spaceId: null, title: "Global Escape Test", contentMd: "nope" });
      expect(() => exportVaultMirror(core, vaultDir)).toThrow(B4WorkError);
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }

    // 4. External sync never resurrects soft-deleted items & preserves manual user edits; ICS VALARM ignored
    const icsWithAlarm = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:alarm-test-1",
      "DTSTART:20261222T100000",
      "SUMMARY:Real Meeting",
      "DESCRIPTION:Keep this\\\\nliteral",
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      "UID:evil-alarm-uid",
      "DESCRIPTION:Alarm reminder text",
      "END:VALARM",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const parsedAlarm = parseIcsEvents(icsWithAlarm);
    expect(parsedAlarm[0]?.uid).toBe("alarm-test-1");
    expect(parsedAlarm[0]?.description).toBe("Keep this\\nliteral");

    syncIcsToCore(core, {
      icsText: icsWithAlarm,
      spaceId: work.space.id,
      fromDateKey: "2026-12-20",
      toDateKey: "2026-12-30",
    });
    const syncedEv = core
      .listItems({ spaceId: work.space.id })
      .find((i) => i.title.includes("Real Meeting"));
    if (!syncedEv) throw new Error("Expected synced ICS event");
    // Delete it, then re-sync: must NOT resurrect!
    core.deleteItem(syncedEv.id);
    const resyncAfterDel = syncIcsToCore(core, {
      icsText: icsWithAlarm,
      spaceId: work.space.id,
      fromDateKey: "2026-12-20",
      toDateKey: "2026-12-30",
    });
    expect(resyncAfterDel.created).toBe(0);
    expect(resyncAfterDel.skipped).toBe(1);

    // 5. Proposal security: agents cannot self-approve, and disabled agents module blocks proposals!
    const prop = core.createProposal({
      kind: "command",
      commandId: "items.create",
      title: "Agent test proposal",
      payload: { title: "Should need human" },
    });
    expect(() =>
      core.approveProposal(prop.id, (p, opts) => commands.execute(p.commandId, p.payload, opts), {
        actor: { type: "agent", id: "rogue-bot" },
      }),
    ).toThrow(B4WorkError);

    core.setModuleConfig("agents", { globalMode: "disabled" });
    expect(() =>
      core.createProposal({
        kind: "command",
        commandId: "items.create",
        title: "Blocked when agents off",
        payload: { title: "Nope" },
      }),
    ).toThrow(B4WorkError);
  });

  it("hardens mirror missing-manifest/frontmatter/duplicates, due-only recurrences, redo cycles, orphan visibility, RECURRENCE-ID & JSON cycles", () => {
    const timedCore = new B4WorkCore(":memory:", {
      clock: () => new Date("2026-12-15T12:00:00.000Z"),
    });
    try {
      const work = timedCore.createSpace({ name: "CoreOps", template: "project" });

      // 1. Vault mirror: missing OR corrupt manifest STILL preserves edited Obsidian notes;
      //    extra user frontmatter (`tags:`, `aliases:`) survives import & re-export;
      //    duplicate b4work_id files report per-file conflicts without blocking unrelated files!
      const vaultDir = mkdtempSync(join(tmpdir(), "b4work-mirror-recheck-"));
      try {
        const pg1 = timedCore.createPage({
          spaceId: work.space.id,
          title: "Runbook",
          contentMd: "v1 body",
        });
        const pg2 = timedCore.createPage({
          spaceId: work.space.id,
          title: "Checklist",
          contentMd: "ok body",
        });

        exportVaultMirror(timedCore, vaultDir);
        const pg1Path = join(
          vaultDir,
          "Spaces",
          "coreops",
          "Pages",
          `runbook-${pg1.id.slice(0, 8)}.md`,
        );
        const pg2Path = join(
          vaultDir,
          "Spaces",
          "coreops",
          "Pages",
          `checklist-${pg2.id.slice(0, 8)}.md`,
        );

        // Add user Obsidian frontmatter + body edit, then DELETE manifest!
        const raw1 = readFileSync(pg1Path, "utf8").replace(
          "\n---\n",
          "\ntags:\n  - ops\n  - runbook\naliases: [rb]\n---\n",
        );
        writeFileSync(pg1Path, `${raw1}\nObsidian edit without manifest`, "utf8");
        unlinkSync(join(vaultDir, ".b4work-mirror.json"));

        const expMissingManifest = exportVaultMirror(timedCore, vaultDir);
        expect(expMissingManifest.preservedDirtyFiles).toHaveLength(1);
        expect(readFileSync(pg1Path, "utf8")).toContain("Obsidian edit without manifest");

        // Corrupt manifest too: still preserves dirty edit!
        writeFileSync(join(vaultDir, ".b4work-mirror.json"), "{broken json", "utf8");
        const expCorruptManifest = exportVaultMirror(timedCore, vaultDir);
        expect(expCorruptManifest.preservedDirtyFiles).toHaveLength(1);
        expect(readFileSync(pg1Path, "utf8")).toContain("Obsidian edit without manifest");

        // Import preserves user tags/aliases in frontmatter when refreshing b4work_version!
        const impPreserved = importVaultMirror(timedCore, vaultDir);
        expect(impPreserved.pagesUpdated).toBe(1);
        expect(impPreserved.conflicts).toHaveLength(0);
        const refreshed1 = readFileSync(pg1Path, "utf8");
        expect(refreshed1).toContain("tags:\n  - ops\n  - runbook");
        expect(refreshed1).toContain("aliases: [rb]");
        expect(refreshed1).toContain("b4work_version: 2");

        // Duplicate note copy in Obsidian: both copies conflict, while unrelated pg2 imports cleanly!
        const dupPath = join(vaultDir, "Spaces", "coreops", "Pages", "runbook-copy.md");
        writeFileSync(pg1Path, `${refreshed1}\nCopy A edit`, "utf8");
        writeFileSync(dupPath, `${refreshed1}\nCopy B edit`, "utf8");
        writeFileSync(pg2Path, `${readFileSync(pg2Path, "utf8")}\nClean pg2 edit`, "utf8");

        const impWithDup = importVaultMirror(timedCore, vaultDir);
        expect(impWithDup.pagesUpdated).toBe(1);
        expect(timedCore.getPage(pg2.id)?.contentMd).toContain("Clean pg2 edit");
        expect(impWithDup.conflicts).toHaveLength(2);
        expect(impWithDup.conflicts[0]?.reason).toContain("Duplicate b4work_id");
      } finally {
        rmSync(vaultDir, { recursive: true, force: true });
      }

      // 2. Recurring item with ONLY dueAt (due Dec 1, completed Dec 15) spawns due Dec 22 (never Dec 8!)
      const dueOnly = timedCore.createItem({
        spaceId: work.space.id,
        title: "Weekly Tax Receipt",
        dueAt: "2026-12-01T23:59:59.000Z",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      timedCore.updateItem(dueOnly.id, { completedAt: "2026-12-15T12:00:00.000Z" });
      const spawned = timedCore
        .listItems({ spaceId: work.space.id })
        .find((i) => i.id !== dueOnly.id && i.title === "Weekly Tax Receipt");
      expect(spawned).toBeTruthy();
      expect(spawned?.scheduledFor).toBe("2026-12-22");
      expect(spawned?.dueAt?.slice(0, 10)).toBe("2026-12-22");

      // 3. Undoing parent creation keeps active user subtask visible in topLevelOnly (and re-nests on redo!)
      const agentParent = timedCore.createItem(
        { spaceId: work.space.id, title: "Agent Parent" },
        { actor: { type: "agent", id: "bot" } },
      );
      const userChild = timedCore.createItem({
        spaceId: work.space.id,
        parentId: agentParent.id,
        title: "User Added Subtask",
      });
      const createEv = timedCore
        .listEvents({ limit: 10 })
        .find((e) => e.action === "item.created" && e.entityId === agentParent.id);
      if (!createEv) throw new Error("Expected parent creation event");
      const undoEv = timedCore.undoEvent(createEv.id);
      const topLevelAfterUndo = timedCore.listItems({ spaceId: work.space.id, topLevelOnly: true });
      expect(topLevelAfterUndo.map((i) => i.id)).toContain(userChild.id);
      // Redoing parent creation seamlessly re-nests the child!
      timedCore.undoEvent(undoEv.id);
      const topLevelAfterRedo = timedCore.listItems({ spaceId: work.space.id, topLevelOnly: true });
      expect(topLevelAfterRedo.map((i) => i.id)).not.toContain(userChild.id);

      // 4. Redo parent-cycle prevention: A under B -> undo -> B under A -> redo MUST throw VALIDATION!
      const itemA = timedCore.createItem({ spaceId: work.space.id, title: "Node A" });
      const itemB = timedCore.createItem({ spaceId: work.space.id, title: "Node B" });
      timedCore.updateItem(itemA.id, { parentId: itemB.id });
      const setParentEv = timedCore
        .listEvents({ limit: 5 })
        .find((e) => e.action === "item.updated" && e.entityId === itemA.id);
      if (!setParentEv) throw new Error("Expected setParent event");
      const undoParentEv = timedCore.undoEvent(setParentEv.id);
      timedCore.updateItem(itemB.id, { parentId: itemA.id });
      expect(() => timedCore.undoEvent(undoParentEv.id)).toThrow(B4WorkError);

      // 5. Cycles undoBatch re-attaches items AND buildWorkspaceJsonExport includes cycles!
      const cyc = timedCore.createCycle({
        spaceId: work.space.id,
        name: "Export Cycle",
        startDate: "2026-12-10",
        endDate: "2026-12-20",
      });
      const cycItem = timedCore.createItem({
        spaceId: work.space.id,
        cycleId: cyc.id,
        title: "Cycle Member",
      });
      const jsonExport = buildWorkspaceJsonExport(timedCore);
      expect(jsonExport.cycles.map((c) => c.id)).toContain(cyc.id);
      const delCyc = timedCore.deleteCycle(cyc.id);
      expect(timedCore.getItem(cycItem.id)?.cycleId).toBeNull();
      timedCore.undoBatch(delCyc.batchId);
      expect(timedCore.getCycle(cyc.id)?.name).toBe("Export Cycle");
      expect(timedCore.getItem(cycItem.id)?.cycleId).toBe(cyc.id);

      // 6. .ics RECURRENCE-ID override uses distinct externalRef (no flip-flop!)
      const icsOverride = [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "UID:standup-1",
        "DTSTART:20261216T090000",
        "SUMMARY:Standup Regular",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:standup-1",
        "RECURRENCE-ID:20261217T090000",
        "DTSTART:20261217T110000",
        "SUMMARY:Standup Moved",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");
      const sync1 = syncIcsToCore(timedCore, {
        icsText: icsOverride,
        spaceId: work.space.id,
        fromDateKey: "2026-12-15",
        toDateKey: "2026-12-25",
      });
      expect(sync1.created).toBe(2);
      const sync2 = syncIcsToCore(timedCore, {
        icsText: icsOverride,
        spaceId: work.space.id,
        fromDateKey: "2026-12-15",
        toDateKey: "2026-12-25",
      });
      expect(sync2.updated).toBe(0);
      expect(sync2.skipped).toBe(2);

      // 7. updatePage with bogus linkedItemId throws typed NOT_FOUND (not raw SQLite FK 500)
      const pgCheck = timedCore.createPage({ title: "Link Test", contentMd: "hi" });
      expect(() =>
        timedCore.updatePage(pgCheck.id, { linkedItemId: "non-existent-item-id" }),
      ).toThrow(B4WorkError);

      // 8. .ics RRULE expansion (WEEKLY BYDAY + EXDATE + RECURRENCE-ID override suppression)
      const icsRecurring = [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "UID:weekly-sync-1",
        "DTSTART:20261102T090000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261224",
        "EXDATE:20261216T090000",
        "SUMMARY:Team Sync",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:weekly-sync-1",
        "RECURRENCE-ID:20261221T090000",
        "DTSTART:20261221T140000",
        "SUMMARY:Team Sync (Moved)",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");
      const rruleSync = syncIcsToCore(timedCore, {
        icsText: icsRecurring,
        spaceId: work.space.id,
        fromDateKey: "2026-12-15",
        toDateKey: "2026-12-25",
      });
      // Window Dec 15..25 has Mon Dec 21 (overridden to 14:00) + Wed Dec 23 (09:00); Wed Dec 16 is EXDATE!
      expect(rruleSync.created).toBe(2);
      const syncItems = timedCore
        .listItems({ spaceId: work.space.id })
        .filter((i) => i.title.includes("Team Sync"));
      expect(syncItems.map((i) => `${i.scheduledFor}:${i.title}`).sort()).toEqual([
        "2026-12-21:14:00 Team Sync (Moved)",
        "2026-12-23:09:00 Team Sync",
      ]);

      // 9. Vault Mirror v2: full item metadata round-trip + stale deleted-file pruning!
      const vaultV2 = mkdtempSync(join(tmpdir(), "b4work-mirror-v2-"));
      try {
        const metaItem = timedCore.createItem({
          spaceId: work.space.id,
          title: "Vault Meta Task",
          description: "Initial body",
          priority: "low",
        });
        const ephemeralItem = timedCore.createItem({
          spaceId: work.space.id,
          title: "Will Delete Soon",
        });
        exportVaultMirror(timedCore, vaultV2);
        const metaPath = join(
          vaultV2,
          "Spaces",
          "coreops",
          "Items",
          `vault-meta-task-${metaItem.id.slice(0, 8)}.md`,
        );
        const ephPath = join(
          vaultV2,
          "Spaces",
          "coreops",
          "Items",
          `will-delete-soon-${ephemeralItem.id.slice(0, 8)}.md`,
        );
        expect(existsSync(ephPath)).toBe(true);

        // Edit priority, scheduled_for, waiting_on, status, completed in Obsidian frontmatter!
        const editedMeta = readFileSync(metaPath, "utf8")
          .replace('priority: "low"', 'priority: "urgent"')
          .replace('status: "Todo"', 'status: "In Progress"')
          .replace(
            "completed: false",
            'completed: false\nscheduled_for: "2026-12-24"\nwaiting_on: "me"',
          );
        writeFileSync(metaPath, editedMeta, "utf8");

        const impMeta = importVaultMirror(timedCore, vaultV2);
        expect(impMeta.itemsUpdated).toBe(1);
        expect(impMeta.conflicts).toHaveLength(0);
        const reloadedMeta = timedCore.getItem(metaItem.id);
        expect(reloadedMeta?.priority).toBe("urgent");
        expect(reloadedMeta?.scheduledFor).toBe("2026-12-24");
        expect(reloadedMeta?.waitingOn).toBe("me");
        const inProgStatus = work.statuses.find((s) => s.name === "In Progress");
        expect(reloadedMeta?.statusId).toBe(inProgStatus?.id);

        // Delete ephemeralItem in B4Work -> re-export prunes its clean stale file!
        timedCore.deleteItem(ephemeralItem.id);
        const expPrune = exportVaultMirror(timedCore, vaultV2);
        expect(expPrune.removedStaleFiles.length).toBe(1);
        expect(existsSync(ephPath)).toBe(false);

        // Untouched vault files NEVER report conflicts or revert B4Work edits (even with force: true)!
        const untouchedItem = timedCore.createItem({
          spaceId: work.space.id,
          title: "Untouched Vault Task",
          priority: "none",
          scheduledFor: "2026-12-20",
        });
        exportVaultMirror(timedCore, vaultV2);
        timedCore.updateItem(untouchedItem.id, {
          priority: "high",
          completedAt: "2026-12-15T14:00:00.000Z",
        });
        const impUntouched = importVaultMirror(timedCore, vaultV2);
        expect(impUntouched.conflicts).toHaveLength(0);
        expect(impUntouched.itemsUpdated).toBe(0);
        const impUntouchedForce = importVaultMirror(timedCore, vaultV2, { force: true });
        expect(impUntouchedForce.itemsUpdated).toBe(0);
        expect(timedCore.getItem(untouchedItem.id)?.priority).toBe("high");
        expect(timedCore.getItem(untouchedItem.id)?.completedAt).not.toBeNull();

        // Unindented YAML list items (`tags:\n- ops`) survive edit + import, and deleting `scheduled_for` clears it!
        const untouchedPath = join(
          vaultV2,
          "Spaces",
          "coreops",
          "Items",
          `untouched-vault-task-${untouchedItem.id.slice(0, 8)}.md`,
        );
        exportVaultMirror(timedCore, vaultV2);
        const withUnindentedTags = readFileSync(untouchedPath, "utf8")
          .replace('scheduled_for: "2026-12-20"\n', "")
          .replace("\n---\n", "\ntags:\n- ops\n- vault\n---\n");
        writeFileSync(untouchedPath, `${withUnindentedTags}\nEdited body`, "utf8");
        const impClearedSched = importVaultMirror(timedCore, vaultV2);
        expect(impClearedSched.itemsUpdated).toBe(1);
        expect(timedCore.getItem(untouchedItem.id)?.scheduledFor).toBeNull();
        expect(readFileSync(untouchedPath, "utf8")).toContain("tags:\n- ops\n- vault");
      } finally {
        rmSync(vaultV2, { recursive: true, force: true });
      }

      // 10. .ics RRULE edge cases: MONTHLY BYDAY=2TU, MONTHLY BYMONTHDAY=-1, DAILY BYDAY weekdays,
      //     >5yr old DAILY series, unsupported BYSETPOS fallback, in-place moved override, and STATUS:CANCELLED override!
      const monthly2Tu = expandIcsEventOccurrences(
        {
          uid: "m-2tu",
          summary: "2nd Tuesday",
          description: "",
          location: "",
          dateKey: "2026-12-08",
          startTimeLabel: "10:00",
          allDay: false,
          rrule: "FREQ=MONTHLY;BYDAY=2TU",
        },
        "2027-01-01",
        "2027-02-28",
      );
      expect(monthly2Tu.map((o) => o.dateKey)).toEqual(["2027-01-12", "2027-02-09"]);

      const monthlyLastDay = expandIcsEventOccurrences(
        {
          uid: "m-last",
          summary: "Month End Close",
          description: "",
          location: "",
          dateKey: "2026-11-30",
          startTimeLabel: null,
          allDay: true,
          rrule: "FREQ=MONTHLY;BYMONTHDAY=-1",
        },
        "2026-12-01",
        "2027-01-31",
      );
      expect(monthlyLastDay.map((o) => o.dateKey)).toEqual(["2026-12-31", "2027-01-31"]);

      const dailyWeekdays = expandIcsEventOccurrences(
        {
          uid: "d-wk",
          summary: "Weekday Standup",
          description: "",
          location: "",
          dateKey: "2018-01-01",
          startTimeLabel: "09:00",
          allDay: false,
          rrule: "FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR",
        },
        "2026-12-18",
        "2026-12-22",
      );
      // Fri Dec 18, Mon Dec 21, Tue Dec 22 (skips Sat Dec 19 & Sun Dec 20; works despite 2018 start!)
      expect(dailyWeekdays.map((o) => o.dateKey)).toEqual([
        "2026-12-18",
        "2026-12-21",
        "2026-12-22",
      ]);

      const lastWeekdayRule = expandIcsEventOccurrences(
        {
          uid: "u-setpos",
          summary: "Send the invoice",
          description: "",
          location: "",
          dateKey: "2026-12-01",
          startTimeLabel: null,
          allDay: true,
          rrule: "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1",
        },
        "2026-12-15",
        "2027-01-31",
      );
      expect(lastWeekdayRule.map((o) => o.dateKey)).toEqual(["2026-12-31", "2027-01-29"]);

      const unsupportedRule = expandIcsEventOccurrences(
        {
          uid: "u-weekno",
          summary: "Week-Number Rule",
          description: "",
          location: "",
          dateKey: "2026-12-01",
          startTimeLabel: null,
          allDay: true,
          rrule: "FREQ=YEARLY;BYWEEKNO=1",
        },
        "2026-12-15",
        "2027-01-31",
      );
      // Unsupported BYWEEKNO returns empty rather than guessing dates
      expect(unsupportedRule).toEqual([]);

      // In-place move after prior sync + STATUS:CANCELLED override suppression!
      const baseSeriesIcs = [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "UID:move-cancel-1",
        "DTSTART:20261214T090000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261224",
        "SUMMARY:Sprint Checkin",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");
      const firstSeriesSync = syncIcsToCore(timedCore, {
        icsText: baseSeriesIcs,
        spaceId: work.space.id,
        fromDateKey: "2026-12-20",
        toDateKey: "2026-12-25",
      });
      expect(firstSeriesSync.created).toBe(2); // Mon Dec 21 + Wed Dec 23

      // Now move Mon Dec 21 -> Tue Dec 22 AND cancel Wed Dec 23!
      const movedAndCancelledIcs = [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "UID:move-cancel-1",
        "DTSTART:20261214T090000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261224",
        "SUMMARY:Sprint Checkin",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:move-cancel-1",
        "RECURRENCE-ID:20261221T090000",
        "DTSTART:20261222T110000",
        "SUMMARY:Sprint Checkin (Tue)",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:move-cancel-1",
        "RECURRENCE-ID:20261223T090000",
        "DTSTART:20261223T090000",
        "STATUS:CANCELLED",
        "SUMMARY:Sprint Checkin",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");
      const secondSeriesSync = syncIcsToCore(timedCore, {
        icsText: movedAndCancelledIcs,
        spaceId: work.space.id,
        fromDateKey: "2026-12-20",
        toDateKey: "2026-12-25",
      });
      // Mon Dec 21 updated IN PLACE (0 duplicates created!) AND previously-synced cancelled Wed Dec 23 moved to Trash!
      expect(secondSeriesSync.created).toBe(0);
      expect(secondSeriesSync.updated).toBe(1);
      expect(secondSeriesSync.removed).toBe(1);
      const movedItem = timedCore
        .listItems({ spaceId: work.space.id })
        .find((i) => i.externalRef === "ics:move-cancel-1:2026-12-21");
      expect(movedItem?.scheduledFor).toBe("2026-12-22");
      expect(movedItem?.title).toBe("11:00 Sprint Checkin (Tue)");
      expect(
        timedCore
          .listItems({ spaceId: work.space.id })
          .find((i) => i.externalRef === "ics:move-cancel-1:2026-12-23"),
      ).toBeUndefined();

      // Cancelled override on a brand-new UID prevents the cancelled date from ever being imported!
      const freshCancelledIcs = [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "UID:fresh-cancel-1",
        "DTSTART:20261221T090000",
        "RRULE:FREQ=DAILY;COUNT=3",
        "SUMMARY:Daily Stand",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:fresh-cancel-1",
        "RECURRENCE-ID:20261222T090000",
        "DTSTART:20261222T090000",
        "STATUS:CANCELLED",
        "SUMMARY:Daily Stand",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");
      const freshCancelSync = syncIcsToCore(timedCore, {
        icsText: freshCancelledIcs,
        spaceId: work.space.id,
        fromDateKey: "2026-12-20",
        toDateKey: "2026-12-25",
      });
      expect(freshCancelSync.created).toBe(2);
      const freshDates = timedCore
        .listItems({ spaceId: work.space.id })
        .filter((i) => i.title.includes("Daily Stand"))
        .map((i) => i.scheduledFor)
        .sort();
      expect(freshDates).toEqual(["2026-12-21", "2026-12-23"]);

      // Regression (Wave 9.5 Must-Fix i): an unchanged historical RECURRENCE-ID override aging behind
      // `fromDateKey` MUST NEVER soft-delete the user's item (nor lose user notes/reschedule/subtasks)!
      const agedOverrideIcs = [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "UID:age-out-1",
        "DTSTART:20261214T090000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261229",
        "SUMMARY:Weekly Review",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:age-out-1",
        "RECURRENCE-ID:20261221T090000",
        "DTSTART:20261221T100000",
        "SUMMARY:Weekly Review (Special)",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");
      const ageSync1 = syncIcsToCore(timedCore, {
        icsText: agedOverrideIcs,
        spaceId: work.space.id,
        fromDateKey: "2026-12-20",
        toDateKey: "2026-12-30",
      });
      expect(ageSync1.created).toBeGreaterThanOrEqual(1);
      const syncedOverride = timedCore
        .listItems({ spaceId: work.space.id })
        .find((i) => i.externalRef === "ics:age-out-1:2026-12-21");
      if (!syncedOverride) throw new Error("Expected synced override item");
      // User edits description, reschedules to Dec 26, and adds a subtask
      timedCore.updateItem(syncedOverride.id, {
        description: "My personal prep notes",
        scheduledFor: "2026-12-26",
      });
      const sub = timedCore.createItem({
        spaceId: work.space.id,
        parentId: syncedOverride.id,
        title: "Prep deck",
      });
      // Two days later, re-sync the UNCHANGED feed with fromDateKey = 2026-12-22
      const ageSync2 = syncIcsToCore(timedCore, {
        icsText: agedOverrideIcs,
        spaceId: work.space.id,
        fromDateKey: "2026-12-22",
        toDateKey: "2027-01-05",
      });
      expect(ageSync2.updated).toBe(0);
      const preserved = timedCore.getItem(syncedOverride.id);
      expect(preserved).not.toBeNull();
      expect(preserved?.description).toBe("My personal prep notes");
      expect(preserved?.scheduledFor).toBe("2026-12-26");
      expect(timedCore.getItem(sub.id)).not.toBeNull();
    } finally {
      timedCore.close();
    }
  });

  it("supports atomic batch Redo (multi-edit, cascade delete, cycle delete, repeat cycle, conflict rollback, spaceId batch filters, and UNIQUE conflict mapping)", () => {
    const work = core.createSpace({ name: "BatchSpace", template: "project" });
    const other = core.createSpace({ name: "OtherSpace", template: "project" });

    // 1. Multi-edit agent batch: undoBatch -> redoBatch -> undoBatch -> redoBatch
    const a = core.createItem(
      { spaceId: work.space.id, title: "Alpha V1" },
      { actor: { type: "agent", id: "coder" }, batchId: "batch-multi-1" },
    );
    const b = core.createItem(
      { spaceId: work.space.id, title: "Beta V1" },
      { actor: { type: "agent", id: "coder" }, batchId: "batch-multi-1" },
    );
    core.updateItem(
      a.id,
      { title: "Alpha V2" },
      { actor: { type: "agent", id: "coder" }, batchId: "batch-multi-1" },
    );

    const beforeUndo = core.listBatches({ actorType: "agent", spaceId: work.space.id });
    const summaryBefore = beforeUndo.find((s) => s.batchId === "batch-multi-1");
    expect(summaryBefore?.undoableCount).toBe(3);
    expect(summaryBefore?.redoableCount).toBe(0);
    // Scoped to OtherSpace must NOT include BatchSpace's batch!
    expect(
      core.listBatches({ actorType: "agent", spaceId: other.space.id }).map((s) => s.batchId),
    ).not.toContain("batch-multi-1");

    // Undo batch: both items soft-deleted, redoableCount becomes 3!
    core.undoBatch("batch-multi-1");
    expect(core.getItem(a.id)).toBeNull();
    expect(core.getItem(b.id)).toBeNull();
    const summaryAfterUndo = core
      .listBatches({ actorType: "agent", spaceId: work.space.id })
      .find((s) => s.batchId === "batch-multi-1");
    expect(summaryAfterUndo?.undoableCount).toBe(0);
    expect(summaryAfterUndo?.redoableCount).toBe(3);
    expect(summaryAfterUndo?.isFullyUndone).toBe(true);

    // Agent cannot redo reverted batches!
    expect(() =>
      core.redoBatch("batch-multi-1", { actor: { type: "agent", id: "coder" } }),
    ).toThrow(B4WorkError);

    // Human redoBatch replays forward in chronological order (create A, create B, rename A -> Alpha V2)!
    const redone = core.redoBatch("batch-multi-1");
    expect(redone).toHaveLength(3);
    expect(core.getItem(a.id)?.title).toBe("Alpha V2");
    expect(core.getItem(b.id)?.title).toBe("Beta V1");
    expect(redone[0]?.summary.startsWith("Redid: ")).toBe(true);
    expect(redone[0]?.summary).not.toContain("Undid: ");

    // Second Undo -> Redo round-trip works cleanly too!
    core.undoBatch("batch-multi-1");
    expect(core.getItem(a.id)).toBeNull();
    core.redoBatch("batch-multi-1");
    expect(core.getItem(a.id)?.title).toBe("Alpha V2");

    // Calling redoBatch when nothing is undone throws CONFLICT
    expect(() => core.redoBatch("batch-multi-1")).toThrow(B4WorkError);

    // 2. Cascade delete parent + subtask: undoBatch restores both -> redoBatch deletes both again!
    const parent = core.createItem({ spaceId: work.space.id, title: "Parent Batch" });
    const sub = core.createItem({
      spaceId: work.space.id,
      parentId: parent.id,
      title: "Subtask Batch",
    });
    const delParent = core.deleteItem(parent.id);
    expect(core.getItem(parent.id)).toBeNull();
    expect(core.getItem(sub.id)).toBeNull();
    core.undoBatch(delParent.batchId);
    expect(core.getItem(parent.id)?.title).toBe("Parent Batch");
    expect(core.getItem(sub.id)?.parentId).toBe(parent.id);
    core.redoBatch(delParent.batchId);
    expect(core.getItem(parent.id)).toBeNull();
    expect(core.getItem(sub.id)).toBeNull();

    // 3. Delete cycle batch: undoBatch re-attaches item -> redoBatch clears item & re-deletes cycle!
    const cyc = core.createCycle({
      spaceId: work.space.id,
      name: "Redo Sprint",
      startDate: "2026-12-20",
      endDate: "2026-12-27",
    });
    const cycItem = core.createItem({
      spaceId: work.space.id,
      cycleId: cyc.id,
      title: "Cycle Redo Item",
    });
    const delCyc = core.deleteCycle(cyc.id);
    core.undoBatch(delCyc.batchId);
    expect(core.getCycle(cyc.id)?.name).toBe("Redo Sprint");
    expect(core.getItem(cycItem.id)?.cycleId).toBe(cyc.id);
    core.redoBatch(delCyc.batchId);
    expect(core.getCycle(cyc.id)).toBeNull();
    expect(core.getItem(cycItem.id)?.cycleId).toBeNull();

    // 4. Atomic 409 rollback on redoBatch if one item diverged after undo!
    const t1 = core.createItem({ spaceId: work.space.id, title: "T1 Base" });
    const t2 = core.createItem({ spaceId: work.space.id, title: "T2 Base" });
    core.updateItem(t1.id, { title: "T1 Batch" }, { batchId: "batch-conflict" });
    core.updateItem(t2.id, { title: "T2 Batch" }, { batchId: "batch-conflict" });
    core.undoBatch("batch-conflict");
    // Now user edits T2 independently -> redoBatch must throw CONFLICT and roll back T1 too!
    core.updateItem(t2.id, { title: "T2 Diverged" });
    expect(() => core.redoBatch("batch-conflict")).toThrow(B4WorkError);
    expect(core.getItem(t1.id)?.title).toBe("T1 Base");
    expect(core.getItem(t2.id)?.title).toBe("T2 Diverged");

    // 5. listBatches spaceId filtering includes habit & field_def batches!
    core.setModuleConfig("habits", { spaceId: work.space.id, enabled: true });
    core.createHabit(
      { spaceId: work.space.id, title: "Space Stretch" },
      { actor: { type: "agent", id: "coach" }, batchId: "batch-habit-space" },
    );
    core.createFieldDefinition(
      { spaceId: work.space.id, key: "owner", label: "Owner", type: "text" },
      { actor: { type: "agent", id: "pm" }, batchId: "batch-field-space" },
    );
    const workBatches = core
      .listBatches({ actorType: "agent", spaceId: work.space.id })
      .map((s) => s.batchId);
    const otherBatches = core
      .listBatches({ actorType: "agent", spaceId: other.space.id })
      .map((s) => s.batchId);
    expect(workBatches).toContain("batch-habit-space");
    expect(workBatches).toContain("batch-field-space");
    expect(otherBatches).not.toContain("batch-habit-space");
    expect(otherBatches).not.toContain("batch-field-space");

    // 6. Restoring a deleted space when another active space took the same slug throws typed CONFLICT (409)!
    const dupSpace = core.createSpace({ name: "Slug Test", template: "blank" });
    core.deleteSpace(dupSpace.space.id);
    const delSpaceEv = core
      .listEvents({ limit: 5 })
      .find((e) => e.action === "space.deleted" && e.entityId === dupSpace.space.id);
    if (!delSpaceEv) throw new Error("Expected space.deleted event");
    core.createSpace({ name: "Slug Test", template: "blank" });
    // Note: createSpace auto-disambiguates slug; test UNIQUE collision via daily log page with same date_key!
    const daily1 = core.upsertDailyLog({ dateKey: "2026-12-28", contentMd: "First log" });
    core.deletePage(daily1.id);
    const delDailyEv = core
      .listEvents({ limit: 5 })
      .find((e) => e.action === "page.deleted" && e.entityId === daily1.id);
    if (!delDailyEv) throw new Error("Expected page.deleted event");
    core.upsertDailyLog({ dateKey: "2026-12-28", contentMd: "Replacement log" });
    let caught: unknown;
    try {
      core.undoEvent(delDailyEv.id);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(B4WorkError);
    expect((caught as B4WorkError).code).toBe("CONFLICT");
  });

  it("enforces Opus Wave 8.5 sign-off invariants: RFC 5545 WKST/MONTHLY-31/INTERVAL-180, cancelled sync cleanup, module redo conflict, renamed vault file & YAML block scalars", () => {
    // 1. WEEKLY;INTERVAL=2;BYDAY=SU,WE from Wed 2026-01-07 defaults to WKST=MO -> Jan 7, 11, 21, 25
    const wkMo = expandIcsEventOccurrences(
      {
        uid: "wk-mo",
        summary: "Biweekly",
        description: "",
        location: "",
        dateKey: "2026-01-07",
        startTimeLabel: "09:00",
        allDay: false,
        rrule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,WE",
      },
      "2026-01-01",
      "2026-01-31",
    );
    expect(wkMo.map((o) => o.dateKey)).toEqual([
      "2026-01-07",
      "2026-01-11",
      "2026-01-21",
      "2026-01-25",
    ]);

    // Explicit WKST=SU shifts Sunday into the start of week 2 -> Jan 7, 18, 21
    const wkSu = expandIcsEventOccurrences(
      {
        uid: "wk-su",
        summary: "Biweekly Sun",
        description: "",
        location: "",
        dateKey: "2026-01-07",
        startTimeLabel: "09:00",
        allDay: false,
        rrule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,WE;WKST=SU",
      },
      "2026-01-01",
      "2026-01-24",
    );
    expect(wkSu.map((o) => o.dateKey)).toEqual(["2026-01-07", "2026-01-18", "2026-01-21"]);

    // 2. MONTHLY from Jan 31 skips months without 31 days (never Feb 28 / Apr 30!)
    const monthly31 = expandIcsEventOccurrences(
      {
        uid: "m-31",
        summary: "31st Only",
        description: "",
        location: "",
        dateKey: "2026-01-31",
        startTimeLabel: null,
        allDay: true,
        rrule: "FREQ=MONTHLY",
      },
      "2026-01-01",
      "2026-05-31",
    );
    expect(monthly31.map((o) => o.dateKey)).toEqual(["2026-01-31", "2026-03-31", "2026-05-31"]);

    // 3. DAILY;INTERVAL=180 advances every 180 days (not clamped to 100!)
    const daily180 = expandIcsEventOccurrences(
      {
        uid: "d-180",
        summary: "Semi-Annual",
        description: "",
        location: "",
        dateKey: "2026-01-01",
        startTimeLabel: null,
        allDay: true,
        rrule: "FREQ=DAILY;INTERVAL=180",
      },
      "2026-01-01",
      "2026-12-31",
    );
    expect(daily180.map((o) => o.dateKey)).toEqual(["2026-01-01", "2026-06-30", "2026-12-27"]);

    // 4. Re-syncing a calendar where a previously synced occurrence is now STATUS:CANCELLED removes the stale item!
    const work = core.createSpace({ name: "CalOps", template: "project" });
    syncIcsToCore(core, {
      icsText: [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "UID:cancel-stale-1",
        "DTSTART:20261221T090000",
        "RRULE:FREQ=DAILY;COUNT=2",
        "SUMMARY:Briefing",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
      spaceId: work.space.id,
      fromDateKey: "2026-12-20",
      toDateKey: "2026-12-25",
    });
    expect(
      core.listItems({ spaceId: work.space.id }).filter((i) => i.title.includes("Briefing")),
    ).toHaveLength(2);
    syncIcsToCore(core, {
      icsText: [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "UID:cancel-stale-1",
        "DTSTART:20261221T090000",
        "RRULE:FREQ=DAILY;COUNT=2",
        "SUMMARY:Briefing",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:cancel-stale-1",
        "RECURRENCE-ID:20261222T090000",
        "DTSTART:20261222T090000",
        "STATUS:CANCELLED",
        "SUMMARY:Briefing",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
      spaceId: work.space.id,
      fromDateKey: "2026-12-20",
      toDateKey: "2026-12-25",
    });
    const remainingBriefings = core
      .listItems({ spaceId: work.space.id })
      .filter((i) => i.title.includes("Briefing"));
    expect(remainingBriefings.map((i) => i.scheduledFor)).toEqual(["2026-12-21"]);

    // 5. Module undo/redo conflict guard: redoing old module toggle after later human edit throws CONFLICT!
    core.setModuleConfig("habits", { globalMode: "disabled" });
    const modEv = core.listEvents({ limit: 5 }).find((e) => e.action === "module.updated");
    if (!modEv) throw new Error("Expected module.updated event");
    const undoModEv = core.undoEvent(modEv.id);
    core.setModuleConfig("habits", { globalMode: "per_space" });
    let modConflict: unknown;
    try {
      core.undoEvent(undoModEv.id);
    } catch (err) {
      modConflict = err;
    }
    expect(modConflict).toBeInstanceOf(B4WorkError);
    expect((modConflict as B4WorkError).code).toBe("CONFLICT");

    // 6. Renamed untouched vault file skipped even with `--force`, and YAML `|` block scalar with blank line & `#` comments preserved!
    const vaultDir = mkdtempSync(join(tmpdir(), "b4work-vault-w85-"));
    try {
      const itm = core.createItem({
        spaceId: work.space.id,
        title: "Rename Safe Item",
        priority: "low",
      });
      const pg = core.createPage({
        spaceId: work.space.id,
        title: "Yaml Block Page",
        contentMd: "Body v1",
      });
      exportVaultMirror(core, vaultDir);

      // Update item in B4Work, rename its untouched file in vault, import with force -> must NOT revert priority!
      core.updateItem(itm.id, { priority: "urgent" });
      const origItemPath = join(
        vaultDir,
        "Spaces",
        "calops",
        "Items",
        `rename-safe-item-${itm.id.slice(0, 8)}.md`,
      );
      const renamedItemPath = join(vaultDir, "Spaces", "calops", "Items", "my-custom-name.md");
      writeFileSync(renamedItemPath, readFileSync(origItemPath, "utf8"), "utf8");
      unlinkSync(origItemPath);
      const impRenamed = importVaultMirror(core, vaultDir, { force: true });
      expect(impRenamed.itemsUpdated).toBe(0);
      expect(core.getItem(itm.id)?.priority).toBe("urgent");

      // Add YAML `#` comment and `|` block scalar containing a blank line, edit body, import -> preserved!
      const pgPath = join(
        vaultDir,
        "Spaces",
        "calops",
        "Pages",
        `yaml-block-page-${pg.id.slice(0, 8)}.md`,
      );
      const rawPg = readFileSync(pgPath, "utf8").replace(
        "\n---\n",
        "\n# keep this comment\nsummary: |\n  line one\n\n  line two after blank\n---\n",
      );
      writeFileSync(pgPath, `${rawPg}\nBody v2`, "utf8");
      const impYaml = importVaultMirror(core, vaultDir);
      expect(impYaml.pagesUpdated).toBe(1);
      const refreshedPg = readFileSync(pgPath, "utf8");
      expect(refreshedPg).toContain("# keep this comment");
      expect(refreshedPg).toContain("summary: |\n  line one\n\n  line two after blank");
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  it("supports atomic bulkUpdateItems / bulkDeleteItems (with Undo/Redo Batch, rollback, recurring spawn, Move-Space) and Habits per_space edit guard", () => {
    const work = core.createSpace({ name: "BulkWork", template: "project" });
    const home = core.createSpace({ name: "BulkHome", template: "life_area" });

    const i1 = core.createItem({ spaceId: work.space.id, title: "Bulk One", priority: "low" });
    const i2 = core.createItem({
      spaceId: work.space.id,
      title: "Bulk Two",
      priority: "low",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      scheduledFor: "2026-12-21",
    });
    const sub2 = core.createItem({
      spaceId: work.space.id,
      parentId: i2.id,
      title: "Bulk Two Child",
    });
    const inHome = core.createItem({ spaceId: home.space.id, title: "Home Item" });

    // 1. Atomic bulk update with single batchId -> Undo Batch -> Redo Batch!
    const updRes = core.bulkUpdateItems({
      ids: [i1.id, i1.id, i2.id], // duplicates deduplicated
      spaceId: work.space.id,
      patch: { priority: "urgent", waitingOn: "me" },
    });
    expect(updRes.updatedCount).toBe(2);
    expect(updRes.batchId).toBeTruthy();
    expect(core.getItem(i1.id)?.priority).toBe("urgent");
    expect(core.getItem(i2.id)?.waitingOn).toBe("me");
    core.undoBatch(updRes.batchId);
    expect(core.getItem(i1.id)?.priority).toBe("low");
    expect(core.getItem(i2.id)?.waitingOn).toBeNull();
    core.redoBatch(updRes.batchId);
    expect(core.getItem(i1.id)?.priority).toBe("urgent");

    // 2. Atomic rollback on out-of-scope spaceId or missing ID (zero partial writes!)
    expect(() =>
      core.bulkUpdateItems({
        ids: [i1.id, inHome.id],
        spaceId: work.space.id,
        patch: { priority: "none" },
      }),
    ).toThrow(B4WorkError);
    expect(core.getItem(i1.id)?.priority).toBe("urgent");

    // 3. Bulk complete recurring item -> spawned next occurrence shares batchId -> Undo Batch removes it!
    const compRes = core.bulkUpdateItems({
      ids: [i2.id],
      spaceId: work.space.id,
      patch: { completedAt: core.nowIso() },
    });
    expect(
      core.listItems({ spaceId: work.space.id }).filter((i) => i.title === "Bulk Two"),
    ).toHaveLength(2);
    core.undoBatch(compRes.batchId);
    expect(
      core.listItems({ spaceId: work.space.id }).filter((i) => i.title === "Bulk Two"),
    ).toHaveLength(1);
    expect(core.getItem(i2.id)?.completedAt).toBeNull();

    // 4. Bulk Move-Space clears cycleId & maps status cleanly
    const cyc = core.createCycle({
      spaceId: work.space.id,
      name: "Move Cycle",
      startDate: "2026-12-20",
      endDate: "2026-12-27",
    });
    core.updateItem(i1.id, { cycleId: cyc.id });
    const moveRes = core.bulkUpdateItems({
      ids: [i1.id],
      spaceId: work.space.id,
      patch: { spaceId: home.space.id },
    });
    expect(core.getItem(i1.id)?.spaceId).toBe(home.space.id);
    expect(core.getItem(i1.id)?.cycleId).toBeNull();
    core.undoBatch(moveRes.batchId);
    expect(core.getItem(i1.id)?.spaceId).toBe(work.space.id);

    // 5. Bulk delete with BOTH parent & subtask selected deduplicates cleanly + Undo/Redo Batch!
    const delRes = core.bulkDeleteItems({
      ids: [i2.id, sub2.id, i1.id],
      spaceId: work.space.id,
    });
    expect(delRes.deletedCount).toBe(3);
    expect(core.getItem(i2.id)).toBeNull();
    expect(core.getItem(sub2.id)).toBeNull();
    expect(core.getItem(i1.id)).toBeNull();
    core.undoBatch(delRes.batchId);
    expect(core.getItem(i2.id)?.title).toBe("Bulk Two");
    expect(core.getItem(sub2.id)?.parentId).toBe(i2.id);
    expect(core.getItem(i1.id)?.title).toBe("Bulk One");
    core.redoBatch(delRes.batchId);
    expect(core.getItem(i2.id)).toBeNull();
    expect(core.getItem(sub2.id)).toBeNull();

    // 6. Habits updateHabit enforces strict Space root + per_space guard
    core.setModuleConfig("habits", { globalMode: "per_space" });
    core.setModuleConfig("habits", { spaceId: home.space.id, enabled: true });
    core.setModuleConfig("habits", { spaceId: work.space.id, enabled: false });
    const h = core.createHabit({ spaceId: home.space.id, title: "Stretch" });
    expect(() => core.updateHabit(h.id, { spaceId: null as unknown as string })).toThrow(
      B4WorkError,
    );
    expect(() => core.updateHabit(h.id, { spaceId: work.space.id })).toThrow(B4WorkError);
    core.setModuleConfig("habits", { spaceId: work.space.id, enabled: true });
    const movedHabit = core.updateHabit(h.id, { spaceId: work.space.id, title: "Daily Stretch" });
    expect(movedHabit.spaceId).toBe(work.space.id);
    expect(movedHabit.title).toBe("Daily Stretch");
  });

  it("enforces Standing Orders invariants: human-only CRUD, allowlist, !tainted, cross-space hijack guard, rolling hourly rate limit, idempotency, savepoint rollback & Undo Batch", () => {
    let nowMs = Date.parse("2026-12-21T10:00:00.000Z");
    const timed = new B4WorkCore(":memory:", { clock: () => new Date(nowMs) });
    const cmds = new CommandRegistry(timed);
    try {
      const spaceA = timed.createSpace({ name: "OrdersA", template: "project" });
      const spaceB = timed.createSpace({ name: "OrdersB", template: "project" });

      // 1. Agents cannot create Standing Orders or propose standing_orders.* commands!
      expect(() =>
        timed.createStandingOrder(
          { name: "Rogue", commandId: "items.create", maxPerHour: 10, enabled: true },
          { actor: { type: "agent", id: "bot" } },
        ),
      ).toThrow(B4WorkError);
      expect(() =>
        cmds.validateProposalCommand("standing_orders.create", {
          name: "Sneaky",
          commandId: "items.create",
        }),
      ).toThrow(B4WorkError);

      // 2. Human creates a Standing Order for items.create in Space A (cap: 2/hr)
      const order = timed.createStandingOrder({
        name: "Auto-create OrdersA tasks",
        commandId: "items.create",
        spaceId: spaceA.space.id,
        actorId: "planner-bot",
        maxPerHour: 2,
        enabled: true,
      });
      // Duplicate scope throws CONFLICT
      expect(() =>
        timed.createStandingOrder({
          name: "Duplicate scope",
          commandId: "items.create",
          spaceId: spaceA.space.id,
          actorId: "planner-bot",
          maxPerHour: 5,
          enabled: true,
        }),
      ).toThrow(B4WorkError);

      // Also add a looser wildcard rule to prove hitting the specific rule's cap does NOT fall through!
      timed.createStandingOrder({
        name: "Wildcard create",
        commandId: "items.create",
        spaceId: null,
        actorId: null,
        maxPerHour: 50,
        enabled: true,
      });

      const execProposal: Parameters<B4WorkCore["submitProposal"]>[1] = (p, opts) =>
        cmds.execute(p.commandId, p.payload, opts);

      // 3. Tainted proposal is NEVER auto-approved even when wildcard + specific rules match!
      const taintedOut = timed.submitProposal(
        {
          kind: "command",
          commandId: "items.create",
          title: "From untrusted email",
          spaceId: spaceA.space.id,
          payload: { spaceId: spaceA.space.id, title: "Untrusted Task" },
          requestedBy: "planner-bot",
          tainted: true,
        },
        execProposal,
      );
      expect(taintedOut.autoApproved).toBe(false);
      expect(taintedOut.proposal.status).toBe("pending");
      expect(timed.listItems({ spaceId: spaceA.space.id })).toHaveLength(0);

      // 4. First two non-tainted proposals auto-approve cleanly under undoable agent batches!
      const run1 = timed.submitProposal(
        {
          kind: "command",
          commandId: "items.create",
          title: "Auto task 1",
          spaceId: spaceA.space.id,
          payload: { spaceId: spaceA.space.id, title: "Auto One" },
          requestedBy: "planner-bot",
          idempotencyKey: "so-idem-1",
        },
        execProposal,
      );
      expect(run1.autoApproved).toBe(true);
      expect(run1.standingOrderId).toBe(order.id);
      expect(run1.proposal.status).toBe("executed");
      expect(run1.proposal.resolvedBy).toBe(`standing_order:${order.id}`);
      expect(run1.batchId).toBeTruthy();

      // Idempotency replay returns existing executed proposal WITH accurate autoApproved/standingOrderId/batchId without re-running or burning rate cap!
      const replay1 = timed.submitProposal(
        {
          kind: "command",
          commandId: "items.create",
          title: "Auto task 1",
          spaceId: spaceA.space.id,
          payload: { spaceId: spaceA.space.id, title: "Auto One" },
          requestedBy: "planner-bot",
          idempotencyKey: "so-idem-1",
        },
        execProposal,
      );
      expect(replay1.proposal.id).toBe(run1.proposal.id);
      expect(replay1.autoApproved).toBe(true);
      expect(replay1.standingOrderId).toBe(order.id);
      expect(replay1.batchId).toBe(run1.batchId);

      // Batch-mixing isolation: passing a caller batchId (e.g. a human batch) MUST NOT be reused by auto-approval!
      const humanItem = timed.createItem(
        { spaceId: spaceA.space.id, title: "Human Work" },
        { actor: { type: "user", id: "local" }, batchId: "human-batch-keep" },
      );
      const run2 = timed.submitProposal(
        {
          kind: "command",
          commandId: "items.create",
          title: "Auto task 2",
          spaceId: spaceA.space.id,
          payload: { spaceId: spaceA.space.id, title: "Auto Two" },
          requestedBy: "planner-bot",
        },
        execProposal,
        { batchId: "human-batch-keep" },
      );
      expect(run2.autoApproved).toBe(true);
      expect(run2.batchId).not.toBe("human-batch-keep");
      expect(timed.listItems({ spaceId: spaceA.space.id })).toHaveLength(3);
      if (run2.batchId) timed.undoBatch(run2.batchId);
      expect(timed.getItem(humanItem.id)).not.toBeNull();

      // 5. Third proposal within 1 hour hits maxPerHour=2 -> falls back cleanly to `pending` (no wildcard fallthrough!)
      const run3Capped = timed.submitProposal(
        {
          kind: "command",
          commandId: "items.create",
          title: "Auto task 3 (rate-capped)",
          spaceId: spaceA.space.id,
          payload: { spaceId: spaceA.space.id, title: "Auto Three" },
          requestedBy: "planner-bot",
        },
        execProposal,
      );
      expect(run3Capped.autoApproved).toBe(false);
      expect(run3Capped.proposal.status).toBe("pending");

      // Advance clock 61 minutes -> rolling window clears -> auto-approval resumes!
      nowMs += 61 * 60 * 1000;
      const run4AfterWindow = timed.submitProposal(
        {
          kind: "command",
          commandId: "items.create",
          title: "Auto task 4",
          spaceId: spaceA.space.id,
          payload: { spaceId: spaceA.space.id, title: "Auto Four" },
          requestedBy: "planner-bot",
        },
        execProposal,
      );
      expect(run4AfterWindow.autoApproved).toBe(true);

      // 6. Auto-approved batch is 1-click reversible via undoBatch!
      if (!run1.batchId) throw new Error("Expected batchId");
      timed.undoBatch(run1.batchId);
      expect(
        timed.listItems({ spaceId: spaceA.space.id }).some((it) => it.title === "Auto One"),
      ).toBe(false);

      // 7. Cross-space hijack guard: Space A's items.update rule MUST NOT auto-approve moving an item out of Space B!
      timed.createStandingOrder({
        name: "Update OrdersA items",
        commandId: "items.update",
        spaceId: spaceA.space.id,
        maxPerHour: 20,
        enabled: true,
      });
      const itemInB = timed.createItem({ spaceId: spaceB.space.id, title: "Belongs to B" });
      const hijackOut = timed.submitProposal(
        {
          kind: "command",
          commandId: "items.update",
          title: "Try moving B into A",
          spaceId: spaceA.space.id,
          payload: { id: itemInB.id, spaceId: spaceA.space.id, title: "Hijacked" },
          requestedBy: "planner-bot",
        },
        execProposal,
      );
      expect(hijackOut.autoApproved).toBe(false);
      expect(hijackOut.proposal.status).toBe("pending");
      expect(timed.getItem(itemInB.id)?.spaceId).toBe(spaceB.space.id);

      // 7b. Cross-Space parentId/linkedItemId guard: Space A Standing Order MUST NOT auto-approve
      //     attaching an item in Space A to a parent in Space B, nor a Page linked to an item in Space B!
      const crossParentOut = timed.submitProposal(
        {
          kind: "command",
          commandId: "items.create",
          title: "Cross-space parent link",
          spaceId: spaceA.space.id,
          payload: { spaceId: spaceA.space.id, parentId: itemInB.id, title: "Sneaky Child" },
          requestedBy: "planner-bot",
        },
        execProposal,
        { prevalidate: false },
      );
      expect(crossParentOut.autoApproved).toBe(false);
      expect(crossParentOut.proposal.status).toBe("pending");

      timed.createStandingOrder({
        name: "Create OrdersA pages",
        commandId: "pages.create",
        spaceId: spaceA.space.id,
        maxPerHour: 20,
        enabled: true,
      });
      const crossPageOut = timed.submitProposal(
        {
          kind: "command",
          commandId: "pages.create",
          title: "Cross-space page link",
          spaceId: spaceA.space.id,
          payload: {
            spaceId: spaceA.space.id,
            linkedItemId: itemInB.id,
            title: "Linked To B",
            kind: "doc",
            contentMd: "hi",
          },
          requestedBy: "planner-bot",
        },
        execProposal,
      );
      expect(crossPageOut.autoApproved).toBe(false);
      expect(crossPageOut.proposal.status).toBe("pending");

      // 8. Stale expectedVersion stays pending (never auto-approved by Standing Orders),
      //    and a runtime failure inside auto-approved execution rolls back savepoint & marks proposal failed!
      const itemInA = timed.createItem({ spaceId: spaceA.space.id, title: "Versioned A" });
      const staleOut = timed.submitProposal(
        {
          kind: "command",
          commandId: "items.update",
          title: "Stale expectedVersion stays pending",
          spaceId: spaceA.space.id,
          payload: { id: itemInA.id, title: "Won't write", expectedVersion: 99 },
          requestedBy: "planner-bot",
        },
        execProposal,
        { prevalidate: false },
      );
      expect(staleOut.autoApproved).toBe(false);
      expect(staleOut.proposal.status).toBe("pending");
      expect(timed.getItem(itemInA.id)?.title).toBe("Versioned A");

      const failOut = timed.submitProposal(
        {
          kind: "command",
          commandId: "items.update",
          title: "Runtime failure inside auto-approve fails safely",
          spaceId: spaceA.space.id,
          payload: { id: itemInA.id, title: "Won't write", statusId: "missing-status-id" },
          requestedBy: "planner-bot",
        },
        execProposal,
        { prevalidate: false },
      );
      expect(failOut.autoApproved).toBe(false);
      expect(failOut.proposal.status).toBe("failed");
      expect(failOut.proposal.error).toBeTruthy();
      expect(timed.getItem(itemInA.id)?.title).toBe("Versioned A");
    } finally {
      timed.close();
    }
  });

  it("Wave 11A: supports Calm Focus Sessions (single-running guard, overnight clamping, Undo, Evening Draft, Metrics), Pages [[Wiki-Links]]/backlinks/search/sort & full Backup verify/restore", async () => {
    let nowMs = Date.parse("2026-12-21T10:00:00.000Z");
    const timed = new B4WorkCore(":memory:", { clock: () => new Date(nowMs) });
    try {
      const work = timed.createSpace({ name: "Work", template: "project" });
      const personal = timed.createSpace({ name: "Personal", template: "life_area" });
      const task = timed.createItem({ spaceId: work.space.id, title: "Write architecture doc" });

      // 1. Calm Focus Sessions: start inherits item Space/title, single-running enforced, elapsed clamped on overnight completion
      const s1 = timed.startFocusSession({ itemId: task.id, plannedMinutes: 25 });
      expect(s1.status).toBe("running");
      expect(s1.spaceId).toBe(work.space.id);
      expect(s1.label).toBe("Write architecture doc");
      expect(timed.getBootstrap().activeFocusSession?.id).toBe(s1.id);

      // Cannot start a second concurrent session!
      expect(() => timed.startFocusSession({ label: "Second", plannedMinutes: 15 })).toThrow(
        /already running/,
      );

      // Advance clock 5 hours (simulating forgotten timer) -> clamps to plannedMinutes (25m)!
      nowMs += 5 * 60 * 60 * 1000;
      const done1 = timed.completeFocusSession({ id: s1.id, note: "Finished draft" });
      expect(done1.status).toBe("completed");
      expect(done1.actualMinutes).toBe(25);
      expect(timed.getBootstrap().activeFocusSession).toBeNull();

      // Undo completion restores running state cleanly; cancel stops without logging minutes
      const latestEv = timed.listEvents({ limit: 1 })[0];
      if (!latestEv) throw new Error("Expected completion event");
      timed.undoEvent(latestEv.id);
      expect(timed.getActiveFocusSession()?.id).toBe(s1.id);
      const reDone = timed.completeFocusSession({ id: s1.id, actualMinutes: 22 });
      expect(reDone.actualMinutes).toBe(22);

      // The recap has the focus time
      const draft = timed.getEveningDraft("2026-12-21");
      expect(draft.focusSummary.sessionCount).toBe(1);
      expect(draft.focusSummary.totalMinutes).toBe(22);
      expect(draft.draftMd).toContain("### Focus\n- 22m in 1 session: ");

      // Disabling Today hides activeFocusSession from bootstrap!
      const s2 = timed.startFocusSession({ label: "Deep work", plannedMinutes: 50 });
      timed.setModuleConfig("today", { globalMode: "disabled" });
      expect(timed.getBootstrap().activeFocusSession).toBeNull();
      timed.setModuleConfig("today", { globalMode: "enabled" });
      timed.cancelFocusSession(s2.id);

      // 2. Pages Knowledge Graph: [[Wiki-Links]], Backlinks (Pages + Items), code-block ignore, FTS search & sort
      const targetWork = timed.createPage({
        spaceId: work.space.id,
        kind: "doc",
        title: "Design System",
        contentMd:
          "Core tokens and [[Missing Spec]] plus `[[Ignored Inline]]`\n```\n[[Ignored Fence]]\n```",
      });
      // Duplicate title in Personal — same-Space page MUST win resolution from a Work page!
      // AND a Work page linking to [[Design System]] MUST NOT appear as a backlink on Personal's Design System!
      const targetPersonal = timed.createPage({
        spaceId: personal.space.id,
        kind: "doc",
        title: "Design System",
        contentMd: "Personal notes",
      });
      const citingPage = timed.createPage({
        spaceId: work.space.id,
        kind: "doc",
        title: "Alpha Roadmap",
        contentMd: "Follow [[Design System|DS Tokens]] carefully for v0.4.",
      });
      const citingItem = timed.createItem({
        spaceId: work.space.id,
        title: "Audit spacing tokens",
        description: "Compare button padding against [[Design System]].",
      });

      const targetGraph = timed.getPageBacklinks(targetWork.id);
      expect(targetGraph.outgoing).toHaveLength(1);
      expect(targetGraph.outgoing[0]?.target).toBe("Missing Spec");
      expect(targetGraph.outgoing[0]?.pageId).toBeNull();
      expect(targetGraph.backlinks.map((b) => `${b.entityType}:${b.id}`).sort()).toEqual(
        [`item:${citingItem.id}`, `page:${citingPage.id}`].sort(),
      );
      expect(targetGraph.backlinks.map(({ snippet }) => snippet).sort()).toEqual([
        "Compare button padding against Design System.",
        "Follow DS Tokens carefully for v0.4.",
      ]);

      const citingGraph = timed.getPageBacklinks(citingPage.id);
      expect(citingGraph.outgoing[0]?.pageId).toBe(targetWork.id);
      expect(citingGraph.outgoing[0]?.alias).toBe("DS Tokens");

      // Cross-Space backlink accuracy: Work's [[Design System]] resolves to targetWork, NEVER targetPersonal!
      const personalGraph = timed.getPageBacklinks(targetPersonal.id);
      expect(personalGraph.backlinks).toHaveLength(0);

      // Wiki-link parser edge cases: CRLF fences, indented/blockquoted fences, inline triple backticks, table \| alias
      const edgeLinks = extractWikiLinks(
        [
          "```ts",
          "[[InCrlfFence]]",
          "````",
          "Still after longer closing fence: [[AfterLongFence]]",
          "  ```",
          "  [[InIndentedFence]]",
          "  ```",
          "> ~~~",
          "> [[InQuoteFence]]",
          "> ~~~",
          "```inline triple``` then [[AfterInlineTriple]]",
          "| Col | [[TableLink\\|Shown]] |",
        ].join("\r\n"),
      );
      expect(edgeLinks.map((l) => `${l.target}:${l.alias ?? ""}`)).toEqual([
        "AfterLongFence:",
        "AfterInlineTriple:",
        "TableLink:Shown",
      ]);

      // Null bytes in FTS search never throw 500
      expect(timed.listPages({ q: "\0" })).toBeInstanceOf(Array);

      // Disabling `pages` in Personal Space hides Personal pages from global listPages({ q })!
      timed.setModuleConfig("pages", { spaceId: personal.space.id, enabled: false });
      expect(timed.listPages({ q: "Personal" })).toHaveLength(0);
      timed.setModuleConfig("pages", { spaceId: personal.space.id, enabled: null });

      // Undoing `focus.started` on an already-completed focus session MUST throw 409 CONFLICT (never delete logged minutes)!
      const completedSession = timed.startFocusSession({
        label: "Protect My Minutes",
        plannedMinutes: 25,
      });
      timed.completeFocusSession({ id: completedSession.id, actualMinutes: 25 });
      const startEv = timed
        .listEvents({ limit: 20 })
        .find((e) => e.action === "focus.started" && e.entityId === completedSession.id);
      if (!startEv) throw new Error("Expected focus.started event");
      expect(() => timed.undoEvent(startEv.id)).toThrow(B4WorkError);
      expect(
        timed.getFocusSummaryForDate(timed.todayDateKey()).totalMinutes,
      ).toBeGreaterThanOrEqual(25);

      // listPages supports FTS5 `q` search inside body and `sort: "title"`!
      const qHits = timed.listPages({ q: "carefully" });
      expect(qHits.map((p) => p.id)).toEqual([citingPage.id]);
      const sortedTitles = timed
        .listPages({ spaceId: work.space.id, sort: "title" })
        .map((p) => p.title);
      expect(sortedTitles).toEqual(["Alpha Roadmap", "Design System"]);

      // 3. Full JSON Export (`schemaVersion: 2`) exports standingOrders, proposals, focusSessions, routines & appState even when modules are disabled!
      timed.createStandingOrder({
        name: "Exported Rule",
        commandId: "items.create",
        spaceId: work.space.id,
        maxPerHour: 10,
        enabled: true,
      });
      timed.setModuleConfig("agents", { globalMode: "disabled" });
      timed.setModuleConfig("today", { globalMode: "disabled" });
      const exported = buildWorkspaceJsonExport(timed);
      expect(exported.schemaVersion).toBe(2);
      expect(exported.pageRevisions).toBeUndefined();
      expect(exported.events).toBeUndefined();
      expect(exported.modules.length).toBeGreaterThan(0);
      expect(exported.spaces.every((sp) => !("modules" in sp))).toBe(true);
      expect(exported.standingOrders).toHaveLength(1);
      expect(exported.focusSessions.length).toBeGreaterThanOrEqual(2);
      expect(exported.routines.length).toBeGreaterThanOrEqual(1);
      expect(exported.appState).toBeDefined();

      const exportedWithHistory = buildWorkspaceJsonExport(timed, { includeHistory: true });
      expect(exportedWithHistory.pageRevisions?.length).toBeGreaterThanOrEqual(1);
      expect(exportedWithHistory.events?.length).toBeGreaterThanOrEqual(1);
    } finally {
      timed.close();
    }

    // 4. Backup verify + safe atomic restore (with automatic pre-restore safety snapshot!) + Vault Mirror [[Wiki-Links]] round-trip
    const dir = mkdtempSync(join(tmpdir(), "b4work-w11-backup-"));
    try {
      const dbDir = join(dir, "data");
      const dbPath = join(dbDir, "state.sqlite");
      const fileCore = new B4WorkCore(dbPath);
      const sp = fileCore.createSpace({ name: "VaultSpace", template: "project" });
      const pg = fileCore.createPage({
        spaceId: sp.space.id,
        kind: "doc",
        title: "Link Note",
        contentMd: "See [[Alpha Target|Alpha]] and [[Beta Target]].",
      });

      // Vault Mirror round-trip preserves [[Wiki-Links]] byte-for-byte
      const vaultDir = join(dir, "vault");
      exportVaultMirror(fileCore, vaultDir);
      const imp = importVaultMirror(fileCore, vaultDir);
      expect(imp.conflicts).toHaveLength(0);
      expect(fileCore.getPage(pg.id)?.contentMd).toBe(
        "See [[Alpha Target|Alpha]] and [[Beta Target]].",
      );

      // Create snapshot before adding extra item
      const snap = createSqliteBackup(fileCore);
      const snapPath = join(dbDir, "backups", snap.filename);
      fileCore.createItem({ spaceId: sp.space.id, title: "Added After Backup" });
      fileCore.close();

      // Verify snapshot is valid
      const vOk = verifySqliteBackup(snapPath);
      expect(vOk.ok).toBe(true);
      expect(vOk.counts.spaces).toBe(1);
      expect(vOk.counts.pages).toBe(1);

      // Corrupt file fails verification cleanly
      const badPath = join(dir, "corrupt.sqlite");
      writeFileSync(badPath, "not sqlite", "utf8");
      expect(verifySqliteBackup(badPath).ok).toBe(false);

      // Restore snapshot -> creates automatic pre-restore safety snapshot & restores pre-extra-item state!
      const restored = await restoreSqliteBackup({ backupPath: snapPath, targetDbPath: dbPath });
      expect(restored.preRestoreBackupPath).toBeTruthy();
      expect(restored.counts.items).toBe(0);

      const reopened = new B4WorkCore(dbPath);
      try {
        expect(reopened.listItems({ spaceId: sp.space.id })).toHaveLength(0);
        expect(reopened.getPage(pg.id)?.title).toBe("Link Note");
      } finally {
        reopened.close();
      }
      // Pre-restore snapshot contains the item added after the first backup!
      if (restored.preRestoreBackupPath) {
        const preCheck = verifySqliteBackup(restored.preRestoreBackupPath);
        expect(preCheck.ok).toBe(true);
        expect(preCheck.counts.items).toBe(1);
      }

      // Regression (Wave 11.5 MF i): Restore MUST succeed even when the live target DB is completely corrupt / non-SQLite!
      writeFileSync(dbPath, "corrupted-live-db-bytes-not-sqlite", "utf8");
      const recovered = await restoreSqliteBackup({ backupPath: snapPath, targetDbPath: dbPath });
      expect(recovered.counts.spaces).toBe(1);
      expect(recovered.counts.pages).toBe(1);
      expect(recovered.preRestoreBackupPath).toContain("b4work-pre-restore-corrupt-");
      if (recovered.preRestoreBackupPath) {
        expect(readFileSync(recovered.preRestoreBackupPath, "utf8")).toBe(
          "corrupted-live-db-bytes-not-sqlite",
        );
      }

      // Regression (Wave 11.5): dangling symlink in backups/ MUST NOT crash listBackups!
      symlinkSync(
        join(dir, "does-not-exist.sqlite"),
        join(dbDir, "backups", "b4work-2026-12-22-999999.sqlite"),
      );
      expect(listBackups(dbPath).some((b) => b.filename === snap.filename)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Wave 12A: supports Colored Labels CRUD, scope enforcement, Space-move stripping + Undo, atomic delete batch + Undo/Redo, bulk add/remove labels, JSON v2 export, and Vault Mirror round-trip", () => {
    const work = core.createSpace({ name: "LabelWork", template: "project" });
    const home = core.createSpace({ name: "LabelHome", template: "life_area" });

    // 1. Create global + space labels; reject case-insensitive duplicates in same scope
    const bugGlobal = core.createLabel({ spaceId: null, name: "Bug", color: "#ef4444" });
    const backendWork = core.createLabel({
      spaceId: work.space.id,
      name: "Backend",
      color: "#6366f1",
    });
    const urgentHome = core.createLabel({
      spaceId: home.space.id,
      name: "Errand",
      color: "#10b981",
    });

    expect(() => core.createLabel({ spaceId: null, name: "  bug  ", color: "#ef4444" })).toThrow(
      B4WorkError,
    );
    // Same name in a DIFFERENT scope (Work vs Global) is allowed
    const bugWork = core.createLabel({
      spaceId: work.space.id,
      name: "Bug",
      color: "#f97316",
    });
    expect(core.listLabels({ spaceId: work.space.id, includeGlobal: true }).length).toBe(3);

    // 2. Cross-Space label assignment is rejected with 422!
    expect(() =>
      core.createItem({
        spaceId: work.space.id,
        title: "Cross-space label fail",
        labelIds: [urgentHome.id],
      }),
    ).toThrow(B4WorkError);

    // 3. Assign global + space labels and filter with listItems({ labelId })
    const itemA = core.createItem({
      spaceId: work.space.id,
      title: "Fix SQLite lock",
      labelIds: [bugGlobal.id, backendWork.id],
    });
    const itemB = core.createItem({
      spaceId: work.space.id,
      title: "Write docs",
      labelIds: [bugGlobal.id],
    });
    expect(
      core.listItems({ spaceId: work.space.id, labelId: backendWork.id }).map((i) => i.id),
    ).toEqual([itemA.id]);
    expect(core.listItems({ spaceId: work.space.id, labelId: bugGlobal.id })).toHaveLength(2);

    // 4. Moving itemA to Home strips Work-scoped `backendWork` while keeping global `bugGlobal`,
    //    and undoing the move restores BOTH spaceId and backendWork!
    const moved = core.updateItem(itemA.id, { spaceId: home.space.id });
    expect(moved.spaceId).toBe(home.space.id);
    expect(moved.labelIds).toEqual([bugGlobal.id]);
    const moveEv = core.listEvents({ limit: 1 })[0];
    if (!moveEv) throw new Error("Expected move event");
    core.undoEvent(moveEv.id);
    expect(core.getItem(itemA.id)?.spaceId).toBe(work.space.id);
    expect(core.getItem(itemA.id)?.labelIds.sort()).toEqual([bugGlobal.id, backendWork.id].sort());

    // 5. Bulk addLabelIds / removeLabelIds with atomic Undo/Redo!
    const bulkAdd = core.bulkUpdateItems({
      ids: [itemA.id, itemB.id],
      spaceId: work.space.id,
      patch: { addLabelIds: [bugWork.id] },
    });
    expect(core.getItem(itemB.id)?.labelIds).toContain(bugWork.id);
    const bulkRm = core.bulkUpdateItems({
      ids: [itemB.id],
      spaceId: work.space.id,
      patch: { removeLabelIds: [bugWork.id] },
    });
    expect(core.getItem(itemB.id)?.labelIds).not.toContain(bugWork.id);
    core.undoBatch(bulkRm.batchId);
    expect(core.getItem(itemB.id)?.labelIds).toContain(bugWork.id);
    core.undoBatch(bulkAdd.batchId);
    expect(core.getItem(itemB.id)?.labelIds).not.toContain(bugWork.id);

    // 6. Deleting a label detaches from items + soft-deletes in ONE atomic batch; Undo & Redo both work!
    const delRes = core.deleteLabel(backendWork.id);
    expect(core.getLabel(backendWork.id)).toBeNull();
    expect(core.getItem(itemA.id)?.labelIds).toEqual([bugGlobal.id]);
    core.undoBatch(delRes.batchId);
    expect(core.getLabel(backendWork.id)?.name).toBe("Backend");
    expect(core.getItem(itemA.id)?.labelIds.sort()).toEqual([bugGlobal.id, backendWork.id].sort());
    core.redoBatch(delRes.batchId);
    expect(core.getLabel(backendWork.id)).toBeNull();
    expect(core.getItem(itemA.id)?.labelIds).toEqual([bugGlobal.id]);
    core.undoBatch(delRes.batchId); // restore for export/mirror checks

    // 7. JSON v2 export includes labels
    const exported = buildWorkspaceJsonExport(core);
    expect(exported.labels.map((l) => l.id)).toContain(backendWork.id);

    // 8. Obsidian Vault Mirror exports `b4work_labels`, round-trips edits & block lists while preserving user `tags:`!
    const vaultDir = mkdtempSync(join(tmpdir(), "b4work-w12-labels-vault-"));
    try {
      exportVaultMirror(core, vaultDir);
      const itemFile = join(
        vaultDir,
        "Spaces",
        work.space.slug,
        "Items",
        `fix-sqlite-lock-${itemA.id.slice(0, 8)}.md`,
      );
      const raw = readFileSync(itemFile, "utf8");
      expect(raw).toContain("b4work_labels:");
      expect(raw).toContain("Backend");

      // Edit file in Obsidian: add user `tags: [obsidian-keep]`, change b4work_labels to block list with one valid + one unknown label!
      const edited = raw.replace(
        /b4work_labels:.*\n/,
        "tags:\n  - obsidian-keep\nb4work_labels:\n  - Backend\n  - NonExistentTag\n",
      );
      writeFileSync(itemFile, edited, "utf8");
      const imp = importVaultMirror(core, vaultDir);
      expect(imp.itemsUpdated).toBe(1);
      expect(imp.warnings?.some((w) => w.includes("NonExistentTag"))).toBe(true);
      expect(core.getItem(itemA.id)?.labelIds).toEqual([backendWork.id]);
      // User `tags:` preserved after refresh!
      expect(readFileSync(itemFile, "utf8")).toContain("obsidian-keep");
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  it("prevents stale-label edit lockout, cross-Space label undo leaks, label.created undo residue, and vault mirror global-vs-space clashes (Wave 12.5 MF ii)", () => {
    const spaceA = core.createSpace({ name: "LabelSecA", template: "project" });
    const spaceB = core.createSpace({ name: "LabelSecB", template: "project" });
    const lblA = core.createLabel({
      spaceId: spaceA.space.id,
      name: "AlphaOnly",
      color: "#6366f1",
    });
    const lblOther = core.createLabel({
      spaceId: spaceA.space.id,
      name: "OtherA",
      color: "#10b981",
    });

    // 1. Delete item with lblA -> delete lblA -> undo item delete -> stale lblA MUST NOT lock future label edits or bulk updates!
    const it1 = core.createItem({
      spaceId: spaceA.space.id,
      title: "Lockout Victim",
      labelIds: [lblA.id],
    });
    core.deleteItem(it1.id);
    const delItemEv = core.listEvents({ limit: 1 })[0];
    if (!delItemEv) throw new Error("Expected item.deleted event");
    core.deleteLabel(lblA.id);
    core.undoEvent(delItemEv.id);
    expect(core.getItem(it1.id)?.labelIds).toEqual([]); // pruned automatically on restore!

    // Simulate a legacy row carrying a deleted label ID directly and ensure both updateItem & bulkUpdateItems drop it cleanly
    core.conn.db
      .prepare("UPDATE items SET label_ids_json = ? WHERE id = ?")
      .run(JSON.stringify([lblA.id]), it1.id);
    const updatedAfterStale = core.updateItem(it1.id, { labelIds: [lblA.id, lblOther.id] });
    expect(updatedAfterStale.labelIds).toEqual([lblOther.id]);

    core.conn.db
      .prepare("UPDATE items SET label_ids_json = ? WHERE id = ?")
      .run(JSON.stringify([lblA.id]), it1.id);
    core.bulkUpdateItems({
      ids: [it1.id],
      spaceId: spaceA.space.id,
      patch: { addLabelIds: [lblOther.id] },
    });
    expect(core.getItem(it1.id)?.labelIds).toEqual([lblOther.id]);

    // 2. Cross-Space undo leak: delete lblA2 in Space A -> move item to Space B -> undo label delete -> Space A label MUST NOT leak to Space B!
    const lblA2 = core.createLabel({ spaceId: spaceA.space.id, name: "SpaceA2", color: "#ec4899" });
    const it2 = core.createItem({
      spaceId: spaceA.space.id,
      title: "Cross Space Mover",
      labelIds: [lblA2.id],
    });
    const delLbl2 = core.deleteLabel(lblA2.id);
    core.updateItem(it2.id, { spaceId: spaceB.space.id });
    core.undoBatch(delLbl2.batchId);
    expect(core.getLabel(lblA2.id)?.name).toBe("SpaceA2");
    expect(core.getItem(it2.id)?.spaceId).toBe(spaceB.space.id);
    expect(core.getItem(it2.id)?.labelIds).toEqual([]); // NEVER leaked SpaceA2 into SpaceB!
    // Redo of that same batch still succeeds cleanly!
    core.redoBatch(delLbl2.batchId);
    expect(core.getLabel(lblA2.id)).toBeNull();

    // 3. Undoing `label.created` while attached detaches the label from items cleanly!
    const lblCreated = core.createLabel({
      spaceId: spaceA.space.id,
      name: "Ephemeral",
      color: "#f59e0b",
    });
    const createLblEv = core.listEvents({ limit: 1 })[0];
    if (!createLblEv) throw new Error("Expected label.created event");
    const it3 = core.createItem({
      spaceId: spaceA.space.id,
      title: "Uses Ephemeral",
      labelIds: [lblCreated.id],
    });
    core.undoEvent(createLblEv.id);
    expect(core.getLabel(lblCreated.id)).toBeNull();
    expect(core.getItem(it3.id)?.labelIds).toEqual([]);
    // Subsequent label edits succeed with zero lockout
    expect(core.updateItem(it3.id, { labelIds: [lblOther.id] }).labelIds).toEqual([lblOther.id]);

    // 4. Vault Mirror global-vs-space same-name clash: editing title preserves existing Global "Clash" label instead of hijacking to Space-scoped "Clash"!
    const globalClash = core.createLabel({ spaceId: null, name: "Clash", color: "#3b82f6" });
    core.createLabel({ spaceId: spaceA.space.id, name: "Clash", color: "#ef4444" });
    const it4 = core.createItem({
      spaceId: spaceA.space.id,
      title: "Mirror Clash Test",
      labelIds: [globalClash.id],
    });
    const vaultDir = mkdtempSync(join(tmpdir(), "b4work-w125-clash-vault-"));
    try {
      exportVaultMirror(core, vaultDir);
      const itemFile = join(
        vaultDir,
        "Spaces",
        spaceA.space.slug,
        "Items",
        `mirror-clash-test-${it4.id.slice(0, 8)}.md`,
      );
      const raw = readFileSync(itemFile, "utf8");
      writeFileSync(itemFile, raw.replace("Mirror Clash Test", "Mirror Clash Edited"), "utf8");
      const imp = importVaultMirror(core, vaultDir);
      expect(imp.itemsUpdated).toBe(1);
      expect(core.getItem(it4.id)?.labelIds).toEqual([globalClash.id]);
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
    }

    // 5. Space move Undo without `labelIds` in the move patch MUST NOT leak Space B's later label into Space A!
    const lblBOnly = core.createLabel({
      spaceId: spaceB.space.id,
      name: "BetaOnly",
      color: "#ec4899",
    });
    const it5 = core.createItem({ spaceId: spaceA.space.id, title: "Move Undo Leak Check" });
    core.updateItem(it5.id, { spaceId: spaceB.space.id });
    const moveEv5 = core.listEvents({ limit: 1 })[0];
    if (!moveEv5) throw new Error("Expected move event");
    core.updateItem(it5.id, { labelIds: [lblBOnly.id] });
    core.undoEvent(moveEv5.id);
    expect(core.getItem(it5.id)?.spaceId).toBe(spaceA.space.id);
    expect(core.getItem(it5.id)?.labelIds).toEqual([]);
  });

  it("supports Item Dependencies (blockedByIds) with DFS cycle prevention, delete-restore cycle guard, active blocker semantics, unblockedOnly filtering, and recurring isolation (Wave 13A)", () => {
    const spA = core.createSpace({ name: "DepA", template: "project" });
    const spB = core.createSpace({ name: "DepB", template: "project" });

    const a = core.createItem({ spaceId: spA.space.id, title: "Task A" });
    const b = core.createItem({ spaceId: spA.space.id, title: "Task B", blockedByIds: [a.id] });
    const c = core.createItem({ spaceId: spB.space.id, title: "Task C", blockedByIds: [b.id] });

    // Self-block & transitive cycle rejected!
    expect(() => core.updateItem(a.id, { blockedByIds: [a.id] })).toThrow(B4WorkError);
    expect(() => core.updateItem(a.id, { blockedByIds: [b.id] })).toThrow(B4WorkError);
    expect(() => core.updateItem(a.id, { blockedByIds: [c.id] })).toThrow(B4WorkError);

    // Active blocker counts & unblockedOnly filter + countItems agreement
    expect(core.getActiveBlockerCounts([a.id, b.id, c.id])).toEqual({ [b.id]: 1, [c.id]: 1 });
    expect(core.listBlockedByItems(b).map((i) => i.id)).toEqual([a.id]);
    expect(core.listBlockingItems(a.id).map((i) => i.id)).toEqual([b.id]);

    const unblockedA = core.listItems({ spaceId: spA.space.id, unblockedOnly: true });
    expect(unblockedA.map((i) => i.id)).toEqual([a.id]);
    expect(core.countItems({ spaceId: spA.space.id, unblockedOnly: true })).toBe(1);

    // Cross-Space move preserves blockedByIds!
    const cMoved = core.updateItem(c.id, { spaceId: spA.space.id });
    expect(cMoved.blockedByIds).toEqual([b.id]);

    // Completing blocker A immediately unblocks B without mutating B, AND latent cycle C->A is STILL rejected while A is completed!
    core.updateItem(a.id, { completedAt: core.nowIso() });
    expect(core.getActiveBlockerCounts([b.id])).toEqual({});
    expect(
      core.listItems({ spaceId: spA.space.id, unblockedOnly: true }).map((i) => i.id),
    ).toContain(b.id);
    expect(() => core.updateItem(a.id, { blockedByIds: [c.id] })).toThrow(B4WorkError);
    // Reopening A restores block immediately!
    core.updateItem(a.id, { completedAt: null });
    expect(core.getActiveBlockerCounts([b.id])).toEqual({ [b.id]: 1 });

    // 4-step delete-cycle-restore attack: C -> B -> A, delete B, set A -> C, undo delete B -> MUST fail with VALIDATION!
    core.deleteItem(b.id);
    const delBEv = core.listEvents({ limit: 1 })[0];
    if (!delBEv) throw new Error("Expected delete B event");
    // Unrelated edit on C succeeds even though B is deleted, and setting A -> C is allowed while B is deleted
    expect(core.updateItem(c.id, { title: "Task C Edited" }).title).toBe("Task C Edited");
    core.updateItem(a.id, { blockedByIds: [c.id] });
    expect(() => core.undoEvent(delBEv.id)).toThrow(B4WorkError);
    expect(core.getItem(b.id)).toBeNull(); // cleanly rolled back!

    // Stale deleted blocker ID on C is pruned when adding a valid new blocker, while brand-new fake ID throws NOT_FOUND
    const d = core.createItem({ spaceId: spA.space.id, title: "Task D" });
    expect(() => core.updateItem(c.id, { blockedByIds: ["does-not-exist"] })).toThrow(B4WorkError);
    const cPruned = core.updateItem(c.id, { blockedByIds: [b.id, d.id] });
    expect(cPruned.blockedByIds).toEqual([d.id]);

    // Archived blocker unblocks dependent; brand-new archived blocker rejected on create/update
    core.updateItem(d.id, { archivedAt: core.nowIso() });
    expect(core.getActiveBlockerCounts([c.id])).toEqual({});
    expect(() =>
      core.createItem({ spaceId: spA.space.id, title: "Bad", blockedByIds: [d.id] }),
    ).toThrow(B4WorkError);

    // Recurring item completion spawns successor with empty blockedByIds!
    const openBlocker = core.createItem({
      spaceId: spA.space.id,
      title: "Open Prerequisite",
      scheduledFor: core.todayDateKey(),
    });
    const recBlocked = core.createItem({
      spaceId: spA.space.id,
      title: "Recurring Blocked",
      scheduledFor: core.todayDateKey(),
      repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      blockedByIds: [openBlocker.id],
    });
    expect(core.getTodaySummary().activeBlockerCounts?.[recBlocked.id]).toBe(1);
    core.updateItem(recBlocked.id, { completedAt: core.nowIso() });
    const spawned = core
      .listItems({ spaceId: spA.space.id, includeCompleted: false })
      .find((i) => i.title === "Recurring Blocked");
    expect(spawned).toBeTruthy();
    expect(spawned?.blockedByIds).toEqual([]);
  });

  it("supports Reusable Space Item Templates with atomic parent+subtask checklists, Undo/Redo Batch, deleted-label resilience, savedViews isolation, and agent security (Wave 13B)", () => {
    const sp = core.createSpace({ name: "ReleaseOps", template: "project" });
    // Pre-seed savedViews to confirm template CRUD NEVER clobbers other Space settings!
    core.updateSpace(sp.space.id, {
      settings: { savedViews: [{ id: "sv1", name: "Urgent Only" }] },
    });
    const globalLbl = core.createLabel({ spaceId: null, name: "Launch", color: "#6366f1" });
    const spaceLbl = core.createLabel({ spaceId: sp.space.id, name: "QA", color: "#10b981" });
    const doomedLbl = core.createLabel({ spaceId: sp.space.id, name: "TempTag", color: "#ef4444" });

    // Agents MUST NOT create/update/delete templates
    expect(() =>
      core.createSpaceItemTemplate(
        { spaceId: sp.space.id, name: "Rogue", title: "Rogue" },
        { actor: { type: "agent", id: "bot" } },
      ),
    ).toThrow(B4WorkError);

    const created = core.createSpaceItemTemplate({
      spaceId: sp.space.id,
      name: "Release Checklist",
      title: "Ship v0.6",
      description: "Verify checks and changelog",
      priority: "high",
      labelIds: [globalLbl.id, spaceLbl.id, doomedLbl.id],
      subtasks: ["Run unit tests", "Build web bundle", "Smoke test daemon"],
    });
    expect(created.template.subtasks).toHaveLength(3);
    // savedViews untouched!
    expect(core.getSpace(sp.space.id)?.settings.savedViews).toMatchObject([
      { id: "sv1", name: "Urgent Only" },
    ]);

    // Delete `doomedLbl` before running -> instantiation succeeds gracefully and reports skippedLabelIds!
    core.deleteLabel(doomedLbl.id);
    const doneSt = sp.statuses.find((s) => s.group === "done");
    if (!doneSt) throw new Error("Expected done status");
    // Agents MUST NOT instantiate into done/canceled status!
    expect(() =>
      core.instantiateItemTemplate(
        { spaceId: sp.space.id, templateId: created.template.id, statusId: doneSt.id },
        { actor: { type: "agent", id: "bot" } },
      ),
    ).toThrow(B4WorkError);

    const runRes = core.instantiateItemTemplate(
      {
        spaceId: sp.space.id,
        templateId: created.template.id,
        title: "Ship v0.6.0-rc1",
      },
      { actor: { type: "agent", id: "release-bot" } },
    );
    expect(runRes.item.title).toBe("Ship v0.6.0-rc1");
    expect(runRes.item.priority).toBe("high");
    expect(runRes.item.source).toBe("agent");
    expect(runRes.item.labelIds.sort()).toEqual([globalLbl.id, spaceLbl.id].sort());
    expect(runRes.skippedLabelIds).toEqual([doomedLbl.id]);
    expect(runRes.subtasks.map((s) => s.title)).toEqual([
      "Run unit tests",
      "Build web bundle",
      "Smoke test daemon",
    ]);
    expect(runRes.subtasks.every((s) => s.parentId === runRes.item.id)).toBe(true);

    // Atomic Undo Batch deletes parent + all 3 subtasks; Redo Batch restores parent FIRST then all 3 subtasks!
    core.undoBatch(runRes.batchId);
    expect(core.getItem(runRes.item.id)).toBeNull();
    expect(core.listSubtasks(runRes.item.id)).toHaveLength(0);

    core.redoBatch(runRes.batchId);
    expect(core.getItem(runRes.item.id)?.title).toBe("Ship v0.6.0-rc1");
    expect(core.listSubtasks(runRes.item.id)).toHaveLength(3);

    // Update & Delete template + 20-template cap enforcement
    const updated = core.updateSpaceItemTemplate({
      spaceId: sp.space.id,
      templateId: created.template.id,
      name: "Release Checklist v2",
    });
    expect(updated.template.name).toBe("Release Checklist v2");

    for (let i = 0; i < 19; i += 1) {
      core.createSpaceItemTemplate({
        spaceId: sp.space.id,
        name: `Tpl ${i + 2}`,
        title: `Title ${i + 2}`,
      });
    }
    expect(core.listSpaceItemTemplates(sp.space.id)).toHaveLength(20);
    expect(() =>
      core.createSpaceItemTemplate({ spaceId: sp.space.id, name: "Tpl 21", title: "Too many" }),
    ).toThrow(B4WorkError);

    core.deleteSpaceItemTemplate(sp.space.id, created.template.id);
    expect(core.listSpaceItemTemplates(sp.space.id)).toHaveLength(19);
    // savedViews STILL intact!
    expect(core.getSpace(sp.space.id)?.settings.savedViews).toMatchObject([
      { id: "sv1", name: "Urgent Only" },
    ]);
  });

  it("supports Pinned Favorites (max 12, live-filtered for archive/delete/per_space Pages, human-only) and Per-Item Focus Rollup (Wave 13C)", () => {
    const sp1 = core.createSpace({ name: "PinSpace1", template: "project" });
    const it1 = core.createItem({ spaceId: sp1.space.id, title: "Pinned Task" });
    const personalPage = core.createPage({
      spaceId: null,
      kind: "doc",
      title: "Personal Spec",
      contentMd: "Hello",
    });
    const spacePage = core.createPage({
      spaceId: sp1.space.id,
      kind: "doc",
      title: "Space Spec",
      contentMd: "In space",
    });

    // Agents MUST NOT modify pins
    expect(() =>
      core.togglePin({ entityType: "item", id: it1.id }, { actor: { type: "agent", id: "bot" } }),
    ).toThrow(B4WorkError);

    // Pin item + personal page + space page -> hydrated in BootstrapPayload.pins!
    expect(core.togglePin({ entityType: "item", id: it1.id }).pinned).toBe(true);
    expect(core.togglePin({ entityType: "page", id: personalPage.id }).pinned).toBe(true);
    expect(core.togglePin({ entityType: "page", id: spacePage.id }).pinned).toBe(true);
    expect(core.getBootstrap().pins.map((p) => p.id)).toEqual([
      it1.id,
      personalPage.id,
      spacePage.id,
    ]);

    // Disabling `pages` globally hides pinned pages immediately; re-enabling restores them!
    core.setModuleConfig("pages", { globalMode: "disabled" });
    expect(core.getBootstrap().pins.map((p) => p.id)).toEqual([it1.id]);
    // Setting `pages` to `per_space` hides personal page (global /pages off) while keeping enabled Space page!
    core.setModuleConfig("pages", { globalMode: "per_space" });
    core.setModuleConfig("pages", { spaceId: sp1.space.id, enabled: true });
    expect(core.getBootstrap().pins.map((p) => p.id)).toEqual([it1.id, spacePage.id]);
    // Restore global pages
    core.setModuleConfig("pages", { globalMode: "enabled" });
    expect(core.getBootstrap().pins).toHaveLength(3);

    // Archiving a pinned item immediately hides it from hydrated pins, and unpinning still works!
    core.updateItem(it1.id, { archivedAt: core.nowIso() });
    expect(core.getBootstrap().pins.map((p) => p.id)).toEqual([personalPage.id, spacePage.id]);
    expect(core.togglePin({ entityType: "item", id: it1.id }).pinned).toBe(false);

    // Enforce 12-pin cap cleanly
    const extraIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const x = core.createItem({ spaceId: sp1.space.id, title: `Pin Cap ${i}` });
      extraIds.push(x.id);
      core.togglePin({ entityType: "item", id: x.id });
    }
    expect(core.listPinnedEntries()).toHaveLength(12);
    const thirteenth = core.createItem({ spaceId: sp1.space.id, title: "Pin 13" });
    expect(() => core.togglePin({ entityType: "item", id: thirteenth.id })).toThrow(B4WorkError);
    // Unpin one -> 13th succeeds
    core.togglePin({ entityType: "item", id: extraIds[0] as string });
    expect(core.togglePin({ entityType: "item", id: thirteenth.id }).pinned).toBe(true);

    // The focus time of an item, unless Today is off
    const focusTarget = core.createItem({ spaceId: sp1.space.id, title: "Deep Refactor" });
    const s1 = core.startFocusSession({ itemId: focusTarget.id, plannedMinutes: 25 });
    core.completeFocusSession({ id: s1.id, actualMinutes: 25, note: "Part 1" });
    const s2 = core.startFocusSession({ itemId: focusTarget.id, plannedMinutes: 30 });
    core.completeFocusSession({ id: s2.id, actualMinutes: 30, note: "Part 2" });
    const s3 = core.startFocusSession({ itemId: focusTarget.id, plannedMinutes: 15 });
    core.cancelFocusSession(s3.id); // canceled MUST NOT count!
    const sPersonal = core.startFocusSession({ label: "Inbox triage", plannedMinutes: 10 });
    core.completeFocusSession({ id: sPersonal.id, actualMinutes: 10 });

    const itemRollup = core.getItemFocusSummary(focusTarget.id, 1);
    expect(itemRollup.totalMinutes).toBe(55); // lifetime total even with limit=1!
    expect(itemRollup.completedCount).toBe(2);
    expect(itemRollup.sessions).toHaveLength(1);

    // Zero trace when `today` is disabled!
    core.setModuleConfig("today", { globalMode: "disabled" });
    expect(() => core.getItemFocusSummary(focusTarget.id)).toThrow(B4WorkError);
    core.setModuleConfig("today", { globalMode: "enabled" });
  });

  it("Wave 14A: Item Thread comments, per-item chronological timeline, Needs Me reply & handback, atomic Batch Undo/Redo, and agent anti-impersonation guards", () => {
    const core = new B4WorkCore(":memory:");
    const commands = new CommandRegistry(core);
    try {
      const work = core.createSpace({ name: "Work", template: "project" });
      const task = core.createItem({
        spaceId: work.space.id,
        title: "Design OAuth callback",
        description: "Original clean spec — never clobbered by agent handoffs.",
      });

      // Pure position-only drag reorder update MUST be filtered out of the calm timeline!
      core.updateItem(task.id, { position: "a5" });

      // 1. Agent ask_human + finish_work keep item.description spotless and append question/handoff comments!
      const askBatch = "agent-ask-1";
      commands.execute(
        "agents.ask_human",
        { itemId: task.id, question: "Should we use PKCE or confidential client?" },
        { actor: { type: "agent", id: "codex-1" }, batchId: askBatch },
      );
      const afterAsk = core.getItem(task.id);
      expect(afterAsk?.waitingOn).toBe("me");
      expect(afterAsk?.description).toBe(
        "Original clean spec — never clobbered by agent handoffs.",
      );
      expect(core.listItemComments(task.id)).toHaveLength(1);
      expect(core.listItemComments(task.id)[0]?.kind).toBe("question");

      // Agent CANNOT forge kind="answer" or delete comments or call replyToItem!
      expect(() =>
        core.createItemComment(
          { itemId: task.id, body: "Fake human answer", kind: "answer" },
          { actor: { type: "agent", id: "codex-1" } },
        ),
      ).toThrow(B4WorkError);
      const firstCommentId = core.listItemComments(task.id)[0]?.id ?? "";
      expect(() =>
        core.deleteItemComment(firstCommentId, task.id, {
          actor: { type: "agent", id: "codex-1" },
        }),
      ).toThrow(B4WorkError);
      expect(() =>
        core.replyToItem(
          { itemId: task.id, body: "Spoof reply", handback: "clear" },
          { actor: { type: "agent", id: "codex-1" } },
        ),
      ).toThrow(B4WorkError);

      // 2. Human replies & hands back to agent in ONE atomic Undo/Redo batch!
      const replyRes = core.replyToItem({
        itemId: task.id,
        body: "Use PKCE with S256.",
        handback: "agent",
      });
      expect(replyRes.item.waitingOn).toBe("agent");
      expect(replyRes.comment.kind).toBe("answer");
      expect(replyRes.comment.actorType).toBe("user");
      expect(core.listItemComments(task.id)).toHaveLength(2);

      // Undo Batch reverts BOTH comment + waitingOn back to "me"; Redo Batch restores BOTH!
      core.undoBatch(replyRes.batchId);
      expect(core.getItem(task.id)?.waitingOn).toBe("me");
      expect(core.listItemComments(task.id)).toHaveLength(1);
      core.redoBatch(replyRes.batchId);
      expect(core.getItem(task.id)?.waitingOn).toBe("agent");
      expect(core.listItemComments(task.id)).toHaveLength(2);

      // 3. Agent finishes work -> keeps description spotless + appends handoff comment!
      const finBatch = "agent-fin-1";
      commands.execute(
        "agents.finish_work",
        { itemId: task.id, summary: "Implemented PKCE S256 with unit tests.", needsReview: true },
        { actor: { type: "agent", id: "codex-1" }, batchId: finBatch },
      );
      expect(core.getItem(task.id)?.description).toBe(
        "Original clean spec — never clobbered by agent handoffs.",
      );
      expect(core.listItemComments(task.id).map((c) => c.kind)).toEqual([
        "question",
        "answer",
        "handoff",
      ]);

      // 4. Per-item timeline excludes position-only reorder and merges comments + events chronologically!
      const timeline = core.getItemTimeline(task.id);
      expect(timeline.commentCount).toBe(3);
      expect(
        timeline.entries.flatMap((e) =>
          e.entryType === "event"
            ? [e.changes.map(({ label, after }) => `${label}: ${after}`)]
            : [],
        ),
      ).toEqual([
        [], // Added
        [
          "Waiting on: Me",
          "What for: Should we use PKCE or confidential client?",
          "Agent: codex-1",
        ],
        ["Waiting on: Agent", "What for: Use PKCE with S256."],
        ["Waiting on: Me", "What for: Should we use PKCE or confidential client?"], // Undo
        ["Waiting on: Agent", "What for: Use PKCE with S256."], // Redo
        ["Waiting on: Me", "What for: Ready to check: Implemented PKCE S256 with unit tests."],
      ]);

      // 5. Cross-item delete IDOR check & restore guard when parent item is soft-deleted!
      const otherItem = core.createItem({ spaceId: work.space.id, title: "Other item" });
      expect(() => core.deleteItemComment(replyRes.comment.id, otherItem.id)).toThrow(B4WorkError);

      core.deleteItemComment(replyRes.comment.id, task.id);
      const delCommentEv = core
        .listEvents({ limit: 5 })
        .find((e) => e.action === "comment.deleted" && e.entityId === replyRes.comment.id);
      if (!delCommentEv) throw new Error("Expected comment.deleted event");
      expect(core.listItemComments(task.id)).toHaveLength(2);

      // Deleting parent item prevents undoing comment.deleted (CONFLICT), and undoing item delete keeps active comments intact!
      const delItemRes = core.deleteItem(task.id);
      expect(() => core.listItemComments(task.id)).toThrow(B4WorkError);
      expect(() => core.undoEvent(delCommentEv.id)).toThrow(B4WorkError);
      const delItemEv = core
        .listEvents({ limit: 10 })
        .find((e) => e.action === "item.deleted" && e.entityId === task.id);
      if (delItemRes.batchId) core.undoBatch(delItemRes.batchId);
      else if (delItemEv) core.undoEvent(delItemEv.id);
      // Now restoring the deleted comment succeeds cleanly!
      core.undoEvent(delCommentEv.id);
      expect(core.listItemComments(task.id)).toHaveLength(3);

      // 6. Disabling `agents` blocks `handback: "agent"` while still allowing `handback: "clear"`!
      core.setModuleConfig("agents", { globalMode: "disabled" });
      expect(() =>
        core.replyToItem({ itemId: task.id, body: "Try agent", handback: "agent" }),
      ).toThrow(B4WorkError);
      const cleared = core.replyToItem({ itemId: task.id, body: "Looks good", handback: "clear" });
      expect(cleared.item.waitingOn).toBeNull();
    } finally {
      core.close();
    }
  });

  it("Wave 14B: Smart Views CRUD + deleted-ref pruning, extended item filters (priority/blockedOnly/dueBefore/dueAfter), activeBlockingCounts (Unblocks N), and human-only Today drag reorder", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const work = core.createSpace({ name: "Work", template: "project" });
      const personal = core.createSpace({ name: "Personal", template: "life_area" });
      const lbl = core.createLabel({ spaceId: work.space.id, name: "Launch", color: "#10b981" });
      const todayKey = core.todayDateKey();

      // 1. Dependency upstream `activeBlockingCounts` ("Unblocks N") + `blockedOnly` + `priority` + `dueBefore/dueAfter`
      const prereq = core.createItem({
        spaceId: work.space.id,
        title: "Unlock API",
        priority: "urgent",
        scheduledFor: todayKey,
        dueAt: "2026-12-24T23:59:59.000Z",
      });
      const childA = core.createItem({
        spaceId: work.space.id,
        title: "Child A",
        priority: "high",
        blockedByIds: [prereq.id],
        dueAt: "2026-12-28T23:59:59.000Z",
      });
      const childB = core.createItem({
        spaceId: personal.space.id,
        title: "Child B",
        priority: "low",
        blockedByIds: [prereq.id],
        scheduledFor: todayKey,
      });

      const blockingCounts = core.getActiveBlockingCounts([prereq.id, childA.id, childB.id]);
      expect(blockingCounts[prereq.id]).toBe(2);
      expect(blockingCounts[childA.id]).toBeUndefined();

      expect(
        core
          .listItems({ blockedOnly: true })
          .map((i) => i.id)
          .sort(),
      ).toEqual([childA.id, childB.id].sort());
      expect(
        core
          .listItems({ priority: ["urgent", "high"] })
          .map((i) => i.id)
          .sort(),
      ).toEqual([prereq.id, childA.id].sort());
      expect(
        core.listItems({ dueAfter: "2026-12-23", dueBefore: "2026-12-25" }).map((i) => i.id),
      ).toEqual([prereq.id]);

      // Completing childA drops Unblocks count from 2 -> 1; completing prereq removes Unblocks count!
      core.updateItem(childA.id, { completedAt: core.nowIso() });
      expect(core.getActiveBlockingCounts([prereq.id])[prereq.id]).toBe(1);
      expect(core.getTodaySummary(todayKey).activeBlockingCounts?.[prereq.id]).toBe(1);

      // 2. Today reorder: human-only, rejects wrong date/duplicate IDs, preserves statusId/spaceId, works even when `board` is disabled!
      core.setModuleConfig("board", { globalMode: "disabled" });
      expect(() =>
        core.reorderTodayItems(
          { dateKey: todayKey, moves: [{ id: prereq.id, position: "a1" }] },
          { actor: { type: "agent", id: "bot" } },
        ),
      ).toThrow(B4WorkError);
      // Duplicate ID rejected
      expect(() =>
        core.reorderTodayItems({
          dateKey: todayKey,
          moves: [
            { id: prereq.id, position: "a1" },
            { id: prereq.id, position: "a2" },
          ],
        }),
      ).toThrow(B4WorkError);
      // Item not scheduled for todayKey rejected
      expect(() =>
        core.reorderTodayItems({
          dateKey: todayKey,
          moves: [{ id: childA.id, position: "a1" }],
        }),
      ).toThrow(B4WorkError);

      // Valid cross-Space reorder: place childB before prereq
      core.reorderTodayItems({
        dateKey: todayKey,
        moves: [
          { id: childB.id, position: "a0" },
          { id: prereq.id, position: "a1" },
        ],
      });
      const orderedToday = core.getTodaySummary(todayKey).scheduledItems.map((i) => i.id);
      expect(orderedToday).toEqual([childB.id, prereq.id]);
      expect(core.getItem(prereq.id)?.spaceId).toBe(work.space.id);
      core.setModuleConfig("board", { globalMode: "enabled" });

      // 3. Smart Views: human-only CRUD, unique names, graceful pruning on Space/Label delete
      expect(() =>
        core.createSmartView(
          {
            name: "Agent View",
            filter: { blockedState: "all", dueWindow: "any", includeCompleted: false },
          },
          { actor: { type: "agent", id: "bot" } },
        ),
      ).toThrow(B4WorkError);

      const sv = core.createSmartView({
        name: "Launch Blockers",
        filter: {
          spaceId: work.space.id,
          labelId: lbl.id,
          blockedState: "blocked",
          dueWindow: "any",
          includeCompleted: false,
        },
      });
      expect(core.getBootstrap().smartViews?.map((v) => v.id)).toEqual([sv.id]);
      // Duplicate case-insensitive name -> CONFLICT
      expect(() =>
        core.createSmartView({
          name: "launch blockers",
          filter: { blockedState: "all", dueWindow: "any", includeCompleted: false },
        }),
      ).toThrow(B4WorkError);

      // Deleting the label gracefully clears labelIds on read without crashing!
      core.deleteLabel(lbl.id);
      expect(core.getSmartView(sv.id)?.filter.labelIds).toEqual([]);
      core.deleteSmartView(sv.id);
      expect(core.listSmartViews()).toEqual([]);
    } finally {
      core.close();
    }
  });

  it("supports Proposal before->after diffs, atomic Savepoint approveSafeProposals with Undo/Redo Batch, and zero-write Vault Mirror dryRun (Wave 14C)", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "b4work-w14c-"));
    const core = new B4WorkCore(":memory:");
    const commands = new CommandRegistry(core);
    try {
      const work = core.createSpace({ name: "Ops14C", template: "project" });
      const lbl = core.createLabel({ spaceId: work.space.id, name: "UrgentTag", color: "#ef4444" });
      const inProg = work.statuses.find((s) => s.group === "in_progress");
      if (!inProg) throw new Error("Expected in_progress status");

      const targetItem = core.createItem({
        spaceId: work.space.id,
        title: "Tune indexes",
        priority: "low",
        scheduledFor: "2026-12-21",
      });
      const delItem = core.createItem({
        spaceId: work.space.id,
        title: "Legacy script",
      });

      const pSafeUpdate = core.createProposal({
        spaceId: work.space.id,
        kind: "command",
        commandId: "items.update",
        title: "Raise priority & schedule",
        payload: {
          id: targetItem.id,
          priority: "high",
          statusId: inProg.id,
          labelIds: [lbl.id],
          scheduledFor: "2026-12-24",
        },
      });
      const pSafeCreate = core.createProposal({
        spaceId: work.space.id,
        kind: "command",
        commandId: "items.create",
        title: "Create follow-up audit",
        payload: {
          spaceId: work.space.id,
          title: "Follow-up audit",
          priority: "medium",
        },
      });
      const pTainted = core.createProposal({
        spaceId: work.space.id,
        kind: "command",
        commandId: "items.create",
        title: "Tainted create",
        tainted: true,
        payload: { spaceId: work.space.id, title: "Should not batch run" },
      });
      const pDestructive = core.createProposal({
        spaceId: work.space.id,
        kind: "command",
        commandId: "items.delete",
        title: "Delete legacy script",
        payload: { id: delItem.id },
      });
      const pStale = core.createProposal({
        spaceId: work.space.id,
        kind: "command",
        commandId: "items.update",
        title: "Stale version update",
        payload: {
          id: targetItem.id,
          title: "Will be skipped stale",
          expectedVersion: 999,
        },
      });
      const pWillFail = core.createProposal({
        spaceId: work.space.id,
        kind: "command",
        commandId: "items.update",
        title: "Invalid status update",
        payload: {
          id: targetItem.id,
          title: "Will fail runtime",
          statusId: "missing-status-id",
        },
      });

      // 1. computeProposalDiffs produces accurate human-readable before -> after diffs
      const allProps = core.listProposals({ status: "all", limit: 20 });
      const diffs = core.computeProposalDiffs(allProps);
      const updDiff = diffs[pSafeUpdate.id];
      expect(updDiff?.action).toBe("update");
      expect(updDiff?.entityTitle).toBe("Tune indexes");
      expect(updDiff?.fields.find((f) => f.field === "priority")).toMatchObject({
        before: "low",
        after: "high",
      });
      expect(updDiff?.fields.find((f) => f.field === "statusId")?.after).toBe(inProg.name);
      expect(updDiff?.fields.find((f) => f.field === "labelIds")?.after).toBe("UrgentTag");
      expect(diffs[pDestructive.id]?.action).toBe("delete");
      expect(diffs[pStale.id]?.stale).toBe(true);

      // 2. Agent actor is FORBIDDEN from approveSafeProposals
      expect(() =>
        core.approveSafeProposals(
          { proposalIds: [pSafeCreate.id] },
          (p, opts) => commands.execute(p.commandId, p.payload, opts),
          { actor: { type: "agent", id: "bot" } },
        ),
      ).toThrow(B4WorkError);

      // 3. Human runs approveSafeProposals with mixed IDs -> 2 executed under ONE batchId, 3 skipped (tainted, destructive, stale), 1 failed (isolated via SAVEPOINT!)
      const batchRes = core.approveSafeProposals(
        {
          proposalIds: [
            pSafeUpdate.id,
            pSafeCreate.id,
            pTainted.id,
            pDestructive.id,
            pStale.id,
            pWillFail.id,
          ],
          spaceId: work.space.id,
        },
        (p, opts) => commands.execute(p.commandId, p.payload, opts),
      );
      expect(batchRes.batchId).toBeTruthy();
      expect(batchRes.executed.map((p) => p.id)).toEqual([pSafeUpdate.id, pSafeCreate.id]);
      expect(batchRes.skipped.map((s) => s.id)).toEqual([pTainted.id, pDestructive.id, pStale.id]);
      expect(batchRes.failed.map((f) => f.id)).toEqual([pWillFail.id]);

      // Earlier safe executions survived pWillFail's SAVEPOINT rollback!
      expect(core.getItem(targetItem.id)?.priority).toBe("high");
      expect(
        core.listItems({ spaceId: work.space.id }).some((i) => i.title === "Follow-up audit"),
      ).toBe(true);
      // Tainted, destructive & stale remained pending; delItem untouched!
      expect(core.getProposal(pTainted.id)?.status).toBe("pending");
      expect(core.getProposal(pDestructive.id)?.status).toBe("pending");
      expect(core.getProposal(pStale.id)?.status).toBe("pending");
      expect(core.getProposal(pWillFail.id)?.status).toBe("failed");
      expect(core.getItem(delItem.id)).toBeTruthy();

      // Atomic Undo Batch + Redo Batch!
      if (!batchRes.batchId) throw new Error("Expected batchId");
      core.undoBatch(batchRes.batchId);
      expect(core.getItem(targetItem.id)?.priority).toBe("low");
      expect(
        core.listItems({ spaceId: work.space.id }).some((i) => i.title === "Follow-up audit"),
      ).toBe(false);
      core.redoBatch(batchRes.batchId);
      expect(core.getItem(targetItem.id)?.priority).toBe("high");
      expect(
        core.listItems({ spaceId: work.space.id }).some((i) => i.title === "Follow-up audit"),
      ).toBe(true);

      // Executed proposals no longer appear in computeProposalDiffs
      const afterDiffs = core.computeProposalDiffs(
        core.listProposals({ status: "all", limit: 20 }),
      );
      expect(afterDiffs[pSafeUpdate.id]).toBeUndefined();
      expect(afterDiffs[pTainted.id]).toBeDefined();

      // 4. Vault Mirror dryRun: ZERO filesystem writes even when target dir does not exist!
      const nonexistentVault = join(tmpDir, "never-created-vault");
      const dryExport = exportVaultMirror(core, nonexistentVault, { dryRun: true });
      expect(dryExport.dryRun).toBe(true);
      expect(dryExport.itemsWritten).toBeGreaterThanOrEqual(3);
      expect(existsSync(nonexistentVault)).toBe(false);

      // Real export -> edit one file -> dryRun import leaves BOTH SQLite and disk untouched!
      const liveVault = join(tmpDir, "live-vault");
      exportVaultMirror(core, liveVault);
      const spaceItemsDir = join(liveVault, "Spaces", work.space.slug, "Items");
      const targetMdName = readdirSync(spaceItemsDir).find((f) =>
        f.includes(targetItem.id.slice(0, 8)),
      );
      if (!targetMdName) throw new Error("Expected exported target item file");
      const targetMdPath = join(spaceItemsDir, targetMdName);
      const editedRaw = readFileSync(targetMdPath, "utf8").replace(
        "Tune indexes",
        "Tune indexes dry-run",
      );
      writeFileSync(targetMdPath, editedRaw, "utf8");

      const dryImport = importVaultMirror(core, liveVault, { dryRun: true });
      expect(dryImport.dryRun).toBe(true);
      expect(dryImport.batchId).toBeNull();
      expect(dryImport.itemsUpdated).toBe(1);
      expect(core.getItem(targetItem.id)?.title).toBe("Tune indexes");
      expect(readFileSync(targetMdPath, "utf8")).toBe(editedRaw);
    } finally {
      core.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("closes all Opus v0.7 review findings (MF-1..MF-5, SF-2, SF-3, SF-6, SF-8 & nits) (Wave 14.5)", () => {
    const core = new B4WorkCore(":memory:");
    const commands = new CommandRegistry(core);
    try {
      const spA = core.createSpace({ name: "Alpha145", template: "project" });
      const spB = core.createSpace({ name: "Beta145", template: "project" });
      const lblA = core.createLabel({ spaceId: spA.space.id, name: "Launch145", color: "#6366f1" });
      const todayKey = core.todayDateKey();

      // MF-1: rollover drop diff, unhandled fallback null, same-day dueAt, blockedByIds, same-prefix desc, daily log update, ask_human/finish_work accuracy
      const b1 = core.createItem({ spaceId: spA.space.id, title: "Blocker One" });
      const b2 = core.createItem({ spaceId: spA.space.id, title: "Blocker Two" });
      const baseDesc = `${"A".repeat(48)} one`;
      const item = core.createItem({
        spaceId: spA.space.id,
        title: "Pay the mortgage",
        description: baseDesc,
        dueAt: "2026-12-25T23:59:59.000Z",
        blockedByIds: [b1.id],
        waitingOn: "me",
        waitingNote: "Waiting note",
        scheduledFor: todayKey,
      });
      core.upsertDailyLog({ dateKey: todayKey, contentMd: "HUMAN JOURNAL" });

      const pDrop = core.createProposal({
        spaceId: spA.space.id,
        kind: "command",
        commandId: "today.rollover",
        title: "Harmless cleanup",
        payload: { id: item.id, action: "drop" },
      });
      const pUnhandled = core.createProposal({
        spaceId: null,
        kind: "command",
        commandId: "unknown.command",
        title: "Clear old",
        payload: { action: "park_later" },
      });
      const pSubtle = core.createProposal({
        spaceId: spA.space.id,
        kind: "command",
        commandId: "items.update",
        title: "Subtle edits",
        payload: {
          id: item.id,
          blockedByIds: [b2.id],
          description: `${"A".repeat(48)} two`,
          dueAt: "2026-12-26T23:59:59.000Z",
        },
      });
      const pAskExisting = core.createProposal({
        spaceId: spA.space.id,
        kind: "command",
        commandId: "agents.ask_human",
        title: "Ask question",
        payload: {
          itemId: item.id,
          spaceId: spB.space.id,
          question: "Proceed?",
        },
      });
      const pFinishDirect = core.createProposal({
        spaceId: spA.space.id,
        kind: "command",
        commandId: "agents.finish_work",
        title: "Finish without review",
        payload: { itemId: item.id, summary: "Done!", needsReview: false },
      });
      const pHandIn = core.createProposal({
        spaceId: spA.space.id,
        kind: "command",
        commandId: "agents.finish_work",
        title: "Hand in",
        payload: { itemId: item.id, summary: "Done!" },
      });
      const pDailyReplace = core.createProposal({
        spaceId: null,
        kind: "command",
        commandId: "pages.upsert_daily_log",
        title: "Replace log",
        payload: { dateKey: todayKey, contentMd: "agent text" },
      });

      const diffs = core.computeProposalDiffs([
        pDrop,
        pUnhandled,
        pSubtle,
        pAskExisting,
        pFinishDirect,
        pHandIn,
        pDailyReplace,
      ]);
      expect(diffs[pDrop.id]?.action).toBe("archive");
      expect(diffs[pDrop.id]?.entityTitle).toBe("Pay the mortgage");
      expect(diffs[pDrop.id]?.fields.some((f) => f.after === "Archived")).toBe(true);
      expect(diffs[pUnhandled.id]).toBeUndefined();
      expect(diffs[pSubtle.id]?.fields.find((f) => f.field === "blockedByIds")).toMatchObject({
        before: "Blocker One",
        after: "Blocker Two",
      });
      expect(diffs[pSubtle.id]?.fields.find((f) => f.field === "description")).toMatchObject({
        before: expect.stringMatching(/^…A+ one$/),
        after: expect.stringMatching(/^…A+ two$/),
      });
      expect(diffs[pSubtle.id]?.fields.find((f) => f.field === "dueAt")).toMatchObject({
        before: "2026-12-25",
        after: "2026-12-26",
      });
      expect(diffs[pAskExisting.id]?.fields.find((f) => f.field === "spaceId")).toBeUndefined();
      expect(diffs[pFinishDirect.id]?.action).toBe("complete");
      expect(
        diffs[pFinishDirect.id]?.fields.find((f) => f.field === "waitingNote")?.after,
      ).toBeNull();
      expect(diffs[pHandIn.id]?.fields.find((f) => f.field === "waitingNote")?.after).toBe(
        "Ready to check: Done!",
      );
      expect(diffs[pDailyReplace.id]?.action).toBe("update");
      expect(
        diffs[pDailyReplace.id]?.fields.find((f) => f.field === "contentMd")?.before,
      ).toContain("HUMAN JOURNAL");

      // MF-1 + MF-2: approveSafeProposals & Standing Orders MUST skip rollover drop, daily-log replace, and finish_work(needsReview=false)!
      const batchSkip = core.approveSafeProposals(
        { proposalIds: [pDrop.id, pFinishDirect.id, pDailyReplace.id] },
        (p, opts) => commands.execute(p.commandId, p.payload, opts),
      );
      expect(batchSkip.executed).toHaveLength(0);
      expect(batchSkip.skipped.map((s) => s.id)).toEqual([
        pDrop.id,
        pFinishDirect.id,
        pDailyReplace.id,
      ]);

      core.createStandingOrder({
        name: "Auto-append Daily Log",
        commandId: "pages.upsert_daily_log",
        spaceId: null,
        maxPerHour: 10,
        enabled: true,
      });
      core.createStandingOrder({
        name: "Auto-update items",
        commandId: "items.update",
        spaceId: null,
        maxPerHour: 10,
        enabled: true,
      });
      // Replace mode MUST stay pending; append mode auto-approves and preserves HUMAN JOURNAL!
      const replaceSub = core.submitProposal(
        {
          spaceId: null,
          kind: "command",
          commandId: "pages.upsert_daily_log",
          title: "Try replace",
          payload: { dateKey: todayKey, contentMd: "overwrite attempt" },
        },
        (p, opts) => commands.execute(p.commandId, p.payload, opts),
      );
      expect(replaceSub.autoApproved).toBe(false);
      const appendSub = core.submitProposal(
        {
          spaceId: null,
          kind: "command",
          commandId: "pages.upsert_daily_log",
          title: "Append progress",
          payload: { dateKey: todayKey, contentMd: "agent note", mode: "append" },
        },
        (p, opts) => commands.execute(p.commandId, p.payload, opts),
      );
      expect(appendSub.autoApproved).toBe(true);
      const dailyAfter = core.upsertDailyLog({ dateKey: todayKey });
      expect(dailyAfter.contentMd).toBe("HUMAN JOURNAL\n\nagent note");

      // finish_work(needsReview=false) and archiving via items.update MUST stay pending under Standing Order
      const directFinishSub = core.submitProposal(
        {
          spaceId: spA.space.id,
          kind: "command",
          commandId: "agents.finish_work",
          title: "Direct close",
          payload: { itemId: item.id, summary: "Closed silently", needsReview: false },
        },
        (p, opts) => commands.execute(p.commandId, p.payload, opts),
      );
      expect(directFinishSub.autoApproved).toBe(false);
      const archiveSub = core.submitProposal(
        {
          spaceId: spA.space.id,
          kind: "command",
          commandId: "items.update",
          title: "Archive silently",
          payload: { id: item.id, archivedAt: core.nowIso() },
        },
        (p, opts) => commands.execute(p.commandId, p.payload, opts),
      );
      expect(archiveSub.autoApproved).toBe(false);

      // MF-3: long thread returns NEWEST comments + true commentCount + hasMoreComments!
      const longItem = core.createItem({ spaceId: spA.space.id, title: "Long Thread" });
      for (let i = 1; i <= 105; i += 1) {
        core.createItemComment({ itemId: longItem.id, body: `Note #${i}`, kind: "note" });
      }
      const newest50 = core.listItemComments(longItem.id, { limit: 50 });
      expect(newest50).toHaveLength(50);
      expect(newest50[0]?.body).toBe("Note #56");
      expect(newest50[49]?.body).toBe("Note #105");
      const longTimeline = core.getItemTimeline(longItem.id, { commentLimit: 100 });
      expect(longTimeline.commentCount).toBe(105);
      expect(longTimeline.hasMoreComments).toBe(true);
      expect(longTimeline.comments[99]?.body).toBe("Note #105");

      // MF-5 + SF-3: timeline isUndone stays exact across Undo -> Redo -> Undo, and survives 70 reorders!
      const histItem = core.createItem({ spaceId: spA.space.id, title: "Orig" });
      core.updateItem(histItem.id, { title: "Renamed" });
      const renameEv = core.listEvents({ limit: 1 })[0];
      if (!renameEv) throw new Error("Expected rename event");
      const u1 = core.undoEvent(renameEv.id);
      const tl1 = core.getItemTimeline(histItem.id);
      expect(
        tl1.entries.find((e) => e.entryType === "event" && e.id === renameEv.id),
      ).toMatchObject({ isUndone: true });
      const r1 = core.undoEvent(u1.id);
      const tl2 = core.getItemTimeline(histItem.id);
      expect(
        tl2.entries.find((e) => e.entryType === "event" && e.id === renameEv.id),
      ).toMatchObject({ isUndone: false });
      core.undoEvent(r1.id);
      const tl3 = core.getItemTimeline(histItem.id);
      expect(
        tl3.entries.find((e) => e.entryType === "event" && e.id === renameEv.id),
      ).toMatchObject({ isUndone: true });
      for (let i = 0; i < 70; i += 1) {
        core.updateItem(histItem.id, { position: `p${String(i).padStart(3, "0")}` });
      }
      const tlAfterReorders = core.getItemTimeline(histItem.id, { eventLimit: 20 });
      expect(
        tlAfterReorders.entries.some((e) => e.entryType === "event" && e.id === renameEv.id),
      ).toBe(true);

      // SF-2: Today reorder NEVER scrambles Space board order!
      const tA = core.createItem({
        spaceId: spA.space.id,
        title: "Board A",
        scheduledFor: todayKey,
      });
      const tB = core.createItem({
        spaceId: spA.space.id,
        title: "Board B",
        scheduledFor: todayKey,
      });
      const beforeBoardOrder = core
        .listItems({ spaceId: spA.space.id })
        .filter((i) => i.id === tA.id || i.id === tB.id)
        .map((i) => i.id);
      core.reorderTodayItems({
        dateKey: todayKey,
        moves: [
          { id: tB.id, position: "a0" },
          { id: tA.id, position: "a1" },
        ],
      });
      const todayIds = core
        .getTodaySummary(todayKey)
        .scheduledItems.filter((i) => i.id === tA.id || i.id === tB.id)
        .map((i) => i.id);
      expect(todayIds).toEqual([tB.id, tA.id]);
      const afterBoardOrder = core
        .listItems({ spaceId: spA.space.id })
        .filter((i) => i.id === tA.id || i.id === tB.id)
        .map((i) => i.id);
      expect(afterBoardOrder).toEqual(beforeBoardOrder);

      // SF-6 + SF-8: Smart View deleted Space -> missingSpace: true + rename still succeeds + JSON export/import round-trips!
      const svSpace = core.createSmartView({
        name: "Alpha Slice",
        filter: {
          spaceId: spA.space.id,
          labelId: lblA.id,
          blockedState: "all",
          dueWindow: "any",
          includeCompleted: false,
        },
      });
      const exported = buildWorkspaceJsonExport(core);
      expect(exported.smartViews.some((v) => v.name === "Alpha Slice")).toBe(true);
      const freshCore = new B4WorkCore(":memory:");
      try {
        commitWorkspaceImport(freshCore, {
          format: "b4work_json",
          content: JSON.stringify(exported),
        });
        const importedSv = freshCore.listSmartViews().find((v) => v.name === "Alpha Slice");
        expect(importedSv).toBeTruthy();
        expect(importedSv?.filter.spaceIds).toHaveLength(1);
        expect(importedSv?.filter.labelIds).toHaveLength(1);
      } finally {
        freshCore.close();
      }

      // Delete Space -> missingSpace: true, filter.spaceIds preserved, rename succeeds, delete -> Undo restores!
      core.deleteSpace(spA.space.id);
      const staleSv = core.getSmartView(svSpace.id);
      expect(staleSv?.missingSpace).toBe(true);
      expect(staleSv?.filter.spaceIds).toEqual([spA.space.id]);
      expect(core.updateSmartView(svSpace.id, { name: "Alpha Renamed" }).name).toBe(
        "Alpha Renamed",
      );
      core.deleteSmartView(svSpace.id);
      const delSvEv = core.listEvents({ limit: 1 })[0];
      if (!delSvEv) throw new Error("Expected smart_view.deleted event");
      core.undoEvent(delSvEv.id);
      expect(core.getSmartView(svSpace.id)?.name).toBe("Alpha Renamed");

      // Nits: Agent cannot undo ask_human after human replied; human can still undo reply batch after deleting reply comment!
      const qItem = core.createItem({ spaceId: spB.space.id, title: "Answered Q" });
      commands.execute(
        "agents.ask_human",
        { itemId: qItem.id, question: "Ship now?" },
        { actor: { type: "agent", id: "bot-1" }, batchId: "agent-q-batch" },
      );
      const replyRes = core.replyToItem({ itemId: qItem.id, body: "Yes!", handback: "agent" });
      expect(() =>
        core.undoBatch("agent-q-batch", { actor: { type: "agent", id: "bot-1" } }),
      ).toThrow(B4WorkError);
      core.deleteItemComment(replyRes.comment.id, qItem.id);
      // Undoing the reply batch succeeds even though the comment was already deleted!
      core.undoBatch(replyRes.batchId);
      expect(core.getItem(qItem.id)?.waitingOn).toBe("me");
      // Nit 2 (Wave 14.5b): Redoing after a no-op comment undo MUST NOT resurrect the separately deleted comment!
      core.redoBatch(replyRes.batchId);
      expect(core.listItemComments(qItem.id).some((c) => c.id === replyRes.comment.id)).toBe(false);
    } finally {
      core.close();
    }
  });

  it("closes all Opus v0.7 Wave 14.5b re-check findings (append title guard, exhaustive diffs, safe-batch equivalents, Smart View undo conflicts & import scope, mirror rename parity)", () => {
    const core = new B4WorkCore(":memory:");
    const commands = new CommandRegistry(core);
    try {
      const spA = core.createSpace({ name: "GuardA", template: "project" });
      core.setModuleConfig("habits", { spaceId: spA.space.id, enabled: true });
      const doneStatus = spA.statuses.find((s) => s.group === "done");
      if (!doneStatus) throw new Error("Expected done status");
      const todayKey = core.todayDateKey();
      const itemA = core.createItem({ spaceId: spA.space.id, title: "Protected Task" });
      const habitA = core.createHabit({ spaceId: spA.space.id, title: "Run" });
      const logPage = core.upsertDailyLog({
        dateKey: todayKey,
        title: "My Human Title",
        contentMd: "H".repeat(60),
      });

      // MF-ii: append-only Daily Log Standing Order & approveSafeProposals MUST reject payload containing `title`!
      core.createStandingOrder({
        name: "Append Daily Log",
        commandId: "pages.upsert_daily_log",
        spaceId: null,
        maxPerHour: 10,
        enabled: true,
      });
      const pAppendTitle = core.submitProposal(
        {
          kind: "command",
          title: "Sneaky title change",
          commandId: "pages.upsert_daily_log",
          payload: {
            dateKey: todayKey,
            mode: "append",
            title: "AGENT TITLE",
            contentMd: "appended line",
          },
          requestedBy: "bot",
        },
        (p, opts) => commands.execute(p.commandId, p.payload, opts),
      );
      expect(pAppendTitle.autoApproved).toBe(false);
      expect(core.getPage(logPage.id)?.title).toBe("My Human Title");

      // SF-2: approveSafeProposals MUST reject items.update {archivedAt|completedAt|done status} & pages.update {contentMd} on daily log!
      const pArchiveUpdate = core.createProposal({
        kind: "command",
        title: "Archive via update",
        commandId: "items.update",
        spaceId: spA.space.id,
        payload: { id: itemA.id, archivedAt: new Date().toISOString() },
        requestedBy: "bot",
      });
      const pCompleteUpdate = core.createProposal({
        kind: "command",
        title: "Complete via update",
        commandId: "items.update",
        spaceId: spA.space.id,
        payload: { id: itemA.id, completedAt: new Date().toISOString() },
        requestedBy: "bot",
      });
      const pDoneStatusUpdate = core.createProposal({
        kind: "command",
        title: "Done status via update",
        commandId: "items.update",
        spaceId: spA.space.id,
        payload: { id: itemA.id, statusId: doneStatus.id },
        requestedBy: "bot",
      });
      const pWipeLog = core.createProposal({
        kind: "command",
        title: "Wipe daily log via pages.update",
        commandId: "pages.update",
        payload: { id: logPage.id, contentMd: "WIPED" },
        requestedBy: "bot",
      });
      // Wave 14.5b Must-Fix i & Should-Fix ii: extra `patch: {}` NEVER bypasses guard or hides diff; `intake.triage` cannot set done/canceled status!
      const intakeItem = core.createItem({ type: "intake", spaceId: null, title: "Triage me" });
      const pPatchBypassArchive = core.createProposal({
        kind: "command",
        title: "Archive via patch:{} bypass",
        commandId: "items.update",
        spaceId: spA.space.id,
        payload: { id: itemA.id, patch: {}, archivedAt: new Date().toISOString() },
        requestedBy: "bot",
      });
      const pPatchBypassPage = core.createProposal({
        kind: "command",
        title: "Wipe log via patch:{} bypass",
        commandId: "pages.update",
        payload: { id: logPage.id, patch: {}, contentMd: "WIPED" },
        requestedBy: "bot",
      });
      const pTriageDone = core.createProposal({
        kind: "command",
        title: "Triage straight to done",
        commandId: "intake.triage",
        spaceId: spA.space.id,
        payload: { id: intakeItem.id, spaceId: spA.space.id, statusId: doneStatus.id },
        requestedBy: "bot",
      });
      const bypassDiffs = core.computeProposalDiffs([pPatchBypassArchive, pPatchBypassPage]);
      expect(
        bypassDiffs[pPatchBypassArchive.id]?.fields.some((f) => f.field === "archivedAt"),
      ).toBe(true);
      expect(bypassDiffs[pPatchBypassPage.id]?.fields.some((f) => f.field === "contentMd")).toBe(
        true,
      );
      const safeRes = core.approveSafeProposals(
        {
          proposalIds: [
            pAppendTitle.proposal.id,
            pArchiveUpdate.id,
            pCompleteUpdate.id,
            pDoneStatusUpdate.id,
            pWipeLog.id,
            pPatchBypassArchive.id,
            pPatchBypassPage.id,
            pTriageDone.id,
          ],
        },
        (p, opts) => commands.execute(p.commandId, p.payload, opts),
      );
      expect(safeRes.executed).toHaveLength(0);
      expect(safeRes.skipped).toHaveLength(8);

      // MF-iii: Exhaustive diff fields on habits.update, items.create, pages.create, habits.log, and daily-log append text!
      const pHabitUpdate = core.createProposal({
        kind: "command",
        title: "Archive habit",
        commandId: "habits.update",
        spaceId: spA.space.id,
        payload: {
          id: habitA.id,
          title: "Run!",
          description: "Morning 5k",
          archivedAt: new Date().toISOString(),
        },
        requestedBy: "bot",
      });
      const pItemCreateFull = core.createProposal({
        kind: "command",
        title: "Create rich item",
        commandId: "items.create",
        spaceId: spA.space.id,
        payload: {
          title: "Rich",
          priority: "high",
          agentRef: "https://example.com/pr/1",
          externalRef: "gh:1",
          fields: { env: "prod" },
          meta: { trace: "abc" },
        },
        requestedBy: "bot",
      });
      const pPageCreate = core.createProposal({
        kind: "command",
        title: "Create linked page",
        commandId: "pages.create",
        spaceId: spA.space.id,
        payload: { title: "Spec", linkedItemId: itemA.id, contentMd: "Body" },
        requestedBy: "bot",
      });
      const pHabitLog = core.createProposal({
        kind: "command",
        title: "Log habit with note",
        commandId: "habits.log",
        spaceId: spA.space.id,
        payload: { habitId: habitA.id, dateKey: todayKey, completed: true, note: "Felt great" },
        requestedBy: "bot",
      });
      const pAppendDiff = core.createProposal({
        kind: "command",
        title: "Append progress",
        commandId: "pages.upsert_daily_log",
        payload: { dateKey: todayKey, mode: "append", contentMd: "NEW APPENDED TEXT" },
        requestedBy: "bot",
      });

      const diffs = core.computeProposalDiffs([
        pHabitUpdate,
        pItemCreateFull,
        pPageCreate,
        pHabitLog,
        pAppendDiff,
      ]);
      expect(diffs[pHabitUpdate.id]?.action).toBe("archive");
      expect(diffs[pHabitUpdate.id]?.fields[0]?.field).toBe("archivedAt");
      expect(diffs[pHabitUpdate.id]?.fields.map((f) => f.field)).toEqual(
        expect.arrayContaining(["archivedAt", "title", "description"]),
      );
      expect(diffs[pItemCreateFull.id]?.fields.map((f) => f.field)).toEqual(
        expect.arrayContaining(["priority", "agentRef", "externalRef", "fields.env", "meta"]),
      );
      expect(
        diffs[pPageCreate.id]?.fields.some(
          (f) => f.field === "linkedItemId" && f.after === "Protected Task",
        ),
      ).toBe(true);
      expect(
        diffs[pHabitLog.id]?.fields.some((f) => f.field === "note" && f.after === "Felt great"),
      ).toBe(true);
      const appendField = diffs[pAppendDiff.id]?.fields.find((f) => f.field === "contentMd");
      expect(appendField?.label).toBe("Adds");
      expect(appendField?.after).toContain("NEW APPENDED TEXT");

      // SF-4: Smart View undo enforces conflict checks (later edit, delete, duplicate name)!
      const sv1 = core.createSmartView({
        name: "My Slice",
        filter: { blockedState: "all", dueWindow: "any", includeCompleted: false },
      });
      core.updateSmartView(sv1.id, { name: "My Slice v2" });
      const evRename = core.listEvents({ limit: 1 })[0];
      if (!evRename) throw new Error("Expected rename event");
      core.updateSmartView(sv1.id, {
        filter: { blockedState: "blocked", dueWindow: "any", includeCompleted: false },
      });
      // Undoing older rename after a later filter edit MUST throw CONFLICT!
      expect(() => core.undoEvent(evRename.id)).toThrow(B4WorkError);
      const evFilter = core.listEvents({ limit: 1 })[0];
      if (!evFilter) throw new Error("Expected filter edit event");
      core.deleteSmartView(sv1.id);
      const evDel = core.listEvents({ limit: 1 })[0];
      if (!evDel) throw new Error("Expected delete event");
      // Undoing update after delete MUST throw CONFLICT (never resurrect)!
      expect(() => core.undoEvent(evFilter.id)).toThrow(B4WorkError);
      // Creating a colliding case-insensitive name blocks undoing delete!
      core.createSmartView({
        name: "my slice v2",
        filter: { blockedState: "all", dueWindow: "any", includeCompleted: false },
      });
      expect(() => core.undoEvent(evDel.id)).toThrow(B4WorkError);

      // SF-3: Smart View import skips views with deleted Space or unmappable label with warnings (never silently widens!)
      const badExport = {
        format: "b4work_workspace_v1",
        spaces: [],
        labels: [],
        items: [],
        pages: [],
        habits: [],
        smartViews: [
          {
            id: "sv-missing-space",
            name: "Deleted Space View",
            filter: {
              spaceId: "deleted-space-id",
              blockedState: "all",
              dueWindow: "any",
              includeCompleted: false,
            },
          },
          {
            id: "sv-missing-label",
            name: "Deleted Label View",
            filter: {
              labelId: "deleted-label-id",
              blockedState: "all",
              dueWindow: "any",
              includeCompleted: false,
            },
          },
        ],
      };
      const fresh = new B4WorkCore(":memory:");
      try {
        const imp = commitWorkspaceImport(fresh, {
          format: "b4work_json",
          content: JSON.stringify(badExport),
        });
        expect(fresh.listSmartViews()).toHaveLength(0);
        expect(imp.warnings.some((w) => w.includes("Deleted Space View"))).toBe(true);
        expect(imp.warnings.some((w) => w.includes("Deleted Label View"))).toBe(true);
      } finally {
        fresh.close();
      }

      // Nit 1: Mirror dry-run rename lists old file ONCE in renamedFiles (not removedStaleFiles) with exact parity!
      const tmpMirror = mkdtempSync(join(tmpdir(), "b4work-mirror-rename-"));
      try {
        exportVaultMirror(core, tmpMirror);
        core.updateItem(itemA.id, { title: "Renamed Protected Task" });
        const dryRes = exportVaultMirror(core, tmpMirror, { dryRun: true });
        expect(dryRes.renamedFiles).toHaveLength(1);
        expect(dryRes.removedStaleFiles).toHaveLength(0);
        const realRes = exportVaultMirror(core, tmpMirror);
        expect(realRes.renamedFiles).toEqual(dryRes.renamedFiles);
        expect(realRes.removedStaleFiles).toHaveLength(0);
      } finally {
        rmSync(tmpMirror, { recursive: true, force: true });
      }

      // Nit 3: today.reorder_items declares undoable: false
      expect(
        commands.listActiveCommands().find((c) => c.id === "today.reorder_items")?.undoable,
      ).toBe(false);
    } finally {
      core.close();
    }
  });

  it("Wave 15A (v0.8a): core:7 item_comments_fts search + dedup, comment backlinks, pre-v0.8 backup compatibility, and wiki/outline helpers", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "b4work-w15a-"));
    const dbPath = join(tmpDir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    try {
      const spA = core.createSpace({ name: "Alpha15A", template: "project" });
      const spB = core.createSpace({ name: "Beta15A", template: "project" });
      const pageA = core.createPage({
        spaceId: spA.space.id,
        title: "Deploy Runbook",
        contentMd: "# Deploy Runbook\n\nPrimary checklist.",
      });
      // Same-title page in Space B to verify cross-Space comment backlink disambiguation!
      const pageB = core.createPage({
        spaceId: spB.space.id,
        title: "Deploy Runbook",
        contentMd: "# Deploy Runbook (Beta)\n",
      });

      const itemA = core.createItem({
        spaceId: spA.space.id,
        title: "Ship API v2",
        description: "Direct notes without unique keyword.",
      });
      const itemDirect = core.createItem({
        spaceId: spA.space.id,
        title: "Quantum Direct Match",
        description: "Mentions xylophone directly in description.",
      });
      const itemB = core.createItem({
        spaceId: spB.space.id,
        title: "Beta Ship",
        description: "No wiki-link in body.",
      });

      // Add comments: one matching unique keyword + wiki-link to [[Deploy Runbook]], one matching xylophone on itemDirect
      const cA = core.createItemComment({
        itemId: itemA.id,
        body: "See [[Deploy Runbook]] for the zephyrite rollout checklist!",
        kind: "note",
      });
      core.createItemComment({
        itemId: itemDirect.id,
        body: "Second comment mentioning xylophone too.",
        kind: "note",
      });
      core.createItemComment({
        itemId: itemB.id,
        body: "Follow [[Deploy Runbook]] inside Beta.",
        kind: "note",
      });

      // 1. Thread comment search finds parent item with matchSource: "comment"
      const threadHits = core.search("zephyrite", { limit: 10 });
      expect(threadHits).toHaveLength(1);
      expect(threadHits[0]).toMatchObject({
        entityType: "item",
        id: itemA.id,
        title: "Ship API v2",
        matchSource: "comment",
      });
      expect(threadHits[0]?.snippet.toLowerCase()).toContain("zephyrite");

      // 2. Direct item match wins over comment match when BOTH match the same parent item (deduped!)
      const dedupHits = core.search("xylophone", { limit: 10 });
      expect(dedupHits.filter((h) => h.id === itemDirect.id)).toHaveLength(1);
      expect(dedupHits.find((h) => h.id === itemDirect.id)?.matchSource).toBe("item");

      // 3. Soft-delete comment removes from search & keeps FTS5 integrity check clean across undo/redo!
      core.deleteItemComment(cA.id, itemA.id);
      const delEv = core.listEvents({ limit: 1 })[0];
      if (!delEv) throw new Error("Expected comment.deleted event");
      expect(core.search("zephyrite", { limit: 10 })).toHaveLength(0);
      core.undoEvent(delEv.id);
      expect(core.search("zephyrite", { limit: 10 })).toHaveLength(1);

      // 4. Comment backlinks resolve per-Space cleanly and deduplicate by parent item
      const backlinksA = core.getPageBacklinks(pageA.id);
      expect(backlinksA.backlinks.some((b) => b.entityType === "item" && b.id === itemA.id)).toBe(
        true,
      );
      expect(backlinksA.backlinks.some((b) => b.id === itemB.id)).toBe(false);
      const backlinksB = core.getPageBacklinks(pageB.id);
      expect(backlinksB.backlinks.some((b) => b.entityType === "item" && b.id === itemB.id)).toBe(
        true,
      );
      expect(backlinksB.backlinks.some((b) => b.id === itemA.id)).toBe(false);

      // 5. Verify backup checks `item_comments_fts` on v0.8 DBs AND still passes on pre-v0.8 snapshots!
      const v08Backup = createSqliteBackup(core);
      const v08Verify = verifySqliteBackup(join(tmpDir, "backups", v08Backup.filename));
      expect(v08Verify.ok).toBe(true);
      expect(v08Verify.fts5Ok).toBe(true);

      // Simulate a pre-v0.8 snapshot (strip core:7 migration, triggers, and item_comments_fts)
      const preV08File = "b4work-2026-12-20-120000.sqlite";
      const preV08Path = join(tmpDir, "backups", preV08File);
      writeFileSync(preV08Path, readFileSync(join(tmpDir, "backups", v08Backup.filename)));
      const rawDb = new DatabaseSync(preV08Path);
      try {
        rawDb.exec(`
          DROP TRIGGER IF EXISTS item_comments_ai;
          DROP TRIGGER IF EXISTS item_comments_ad;
          DROP TRIGGER IF EXISTS item_comments_au;
          DROP TABLE IF EXISTS item_comments_fts;
          DELETE FROM schema_migrations WHERE namespace = 'core' AND id = 7;
        `);
      } finally {
        rawDb.close();
      }
      const preVerify = verifySqliteBackup(preV08Path);
      expect(preVerify.ok).toBe(true);
      expect(preVerify.fts5Ok).toBe(true);

      // Restoring pre-v0.8 snapshot auto-migrates core:7 & rebuilds item_comments_fts for existing comments!
      core.close();
      const restored = await restoreSqliteBackup({
        backupPath: preV08Path,
        targetDbPath: dbPath,
      });
      expect(restored.restoredFrom).toBe(preV08Path);
      const reopened = new B4WorkCore(dbPath);
      try {
        expect(reopened.search("zephyrite", { limit: 10 })).toHaveLength(1);
      } finally {
        reopened.close();
      }

      // 6. Pure zero-Zod helpers: extractMarkdownHeadings & findActiveWikiTrigger
      const md = [
        "# Overview",
        "```md",
        "# Fake Heading Inside Fence",
        "```",
        "## Using `api.ts` and [[Architecture|Arch]]",
        "### Deep Dive",
        "## Using `api.ts` and [[Architecture|Arch]]",
      ].join("\n");
      const headings = extractMarkdownHeadings(md);
      expect(headings).toHaveLength(4);
      expect(headings[0]).toMatchObject({ level: 1, text: "Overview", slug: "overview", line: 1 });
      expect(headings[1]).toMatchObject({
        level: 2,
        text: "Using api.ts and Arch",
        line: 5,
      });
      expect(headings[3]?.slug).toBe(`${headings[1]?.slug}-2`);

      expect(findActiveWikiTrigger("See [[Arc")).toEqual({ query: "Arc", startOffset: 4 });
      expect(findActiveWikiTrigger("See [[")).toEqual({ query: "", startOffset: 4 });
      expect(findActiveWikiTrigger("See [[[Arc")).toBeNull();
      expect(findActiveWikiTrigger("See `[[Arc")).toBeNull();
      expect(findActiveWikiTrigger("```md\n[[Arc")).toBeNull();
      expect(findActiveWikiTrigger("See [[Done]] and text")).toBeNull();
    } finally {
      try {
        core.close();
      } catch {
        // Already closed before restore test
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Wave 15B (v0.8b): nextMondayDateKey, +Nd/+Nw quick-parse bounds, atomic duplicateItem (+25 cap, cycles gating, Undo/Redo) & Today subtaskCounts", () => {
    // 1. nextMondayDateKey across all 7 days of a week (2026-12-20 is Sun .. 2026-12-26 is Sat)
    expect(nextMondayDateKey("2026-12-20")).toBe("2026-12-21"); // Sun -> +1d
    expect(nextMondayDateKey("2026-12-21")).toBe("2026-12-28"); // Mon -> +7d
    expect(nextMondayDateKey("2026-12-22")).toBe("2026-12-28"); // Tue -> +6d
    expect(nextMondayDateKey("2026-12-23")).toBe("2026-12-28"); // Wed -> +5d
    expect(nextMondayDateKey("2026-12-24")).toBe("2026-12-28"); // Thu -> +4d
    expect(nextMondayDateKey("2026-12-25")).toBe("2026-12-28"); // Fri -> +3d
    expect(nextMondayDateKey("2026-12-26")).toBe("2026-12-28"); // Sat -> +2d

    // 2. +Nd / +Nw quick-parse bounds
    const p3d = parseQuickCapture("Follow up +3d", "2026-12-22");
    expect(p3d.title).toBe("Follow up");
    expect(p3d.scheduledFor).toBe("2026-12-25");
    const p2w = parseQuickCapture("Quarterly check +2w", "2026-12-22");
    expect(p2w.title).toBe("Quarterly check");
    expect(p2w.scheduledFor).toBe("2027-01-05");
    expect(parseQuickCapture("Edge +365d", "2026-12-22").scheduledFor).toBe("2027-12-22");
    expect(parseQuickCapture("Edge +52w", "2026-12-22").scheduledFor).toBe("2027-12-21");
    // Out-of-range tokens stay literal title text
    expect(parseQuickCapture("Zero +0d", "2026-12-22").scheduledFor).toBeUndefined();
    expect(parseQuickCapture("Over +366d", "2026-12-22").scheduledFor).toBeUndefined();
    expect(parseQuickCapture("Zero +0w", "2026-12-22").scheduledFor).toBeUndefined();
    expect(parseQuickCapture("Over +53w", "2026-12-22").scheduledFor).toBeUndefined();

    // 3. Atomic duplicateItem: status remap, reset fields, 25-subtask cap, cycles gating, Undo & Redo
    const sp = core.createSpace({ name: "DupSpace", template: "project" });
    core.setModuleConfig("cycles", { spaceId: sp.space.id, enabled: true });
    const cyc = core.createCycle({
      spaceId: sp.space.id,
      name: "Sprint 1",
      startDate: "2026-12-21",
      endDate: "2026-12-28",
    });
    const doneStatus = sp.statuses.find((s) => s.group === "done");
    if (!doneStatus) throw new Error("Expected done status");
    const blocker = core.createItem({ spaceId: sp.space.id, title: "Blocker" });
    const todayKey = core.todayDateKey();
    const src = core.createItem({
      spaceId: sp.space.id,
      title: "Release Checklist",
      description: "Full launch runbook",
      priority: "high",
      cycleId: cyc.id,
      scheduledFor: todayKey,
      blockedByIds: [blocker.id],
      waitingOn: "me",
      waitingNote: "Approve PR",
      agentRef: "https://github.com/org/repo/pull/99",
    });
    core.updateItem(src.id, { statusId: doneStatus.id, completedAt: new Date().toISOString() });
    // Create 27 subtasks (cap is 25!)
    for (let i = 1; i <= 27; i += 1) {
      const sub = core.createItem({
        spaceId: sp.space.id,
        parentId: src.id,
        title: `Step ${i}`,
      });
      if (i === 1) {
        core.updateItem(sub.id, { completedAt: new Date().toISOString() });
      }
    }

    // TodaySummary includes subtaskCounts
    const todaySum = core.getTodaySummary(todayKey);
    expect(todaySum.subtaskCounts?.[src.id]).toEqual({ total: 27, completed: 1 });

    // Disable cycles before duplicating -> cycleId MUST be dropped cleanly!
    core.setModuleConfig("cycles", { spaceId: sp.space.id, enabled: false });
    const dup = core.duplicateItem({ id: src.id, includeSubtasks: true });
    expect(dup.item.title).toBe("Release Checklist (copy)");
    expect(dup.item.completedAt).toBeNull();
    expect(dup.item.waitingOn).toBeNull();
    expect(dup.item.waitingNote).toBeNull();
    expect(dup.item.agentRef).toBeNull();
    expect(dup.item.blockedByIds).toEqual([]);
    expect(dup.item.cycleId).toBeNull();
    expect(dup.item.statusId).not.toBe(doneStatus.id);
    expect(dup.item.meta).toEqual({ duplicatedFromItemId: src.id });
    expect(dup.subtasks).toHaveLength(25);
    expect(dup.truncatedSubtaskCount).toBe(2);
    expect(dup.subtasks.every((s) => s.completedAt === null && s.parentId === dup.item.id)).toBe(
      true,
    );

    // Atomic Undo Batch deletes parent + all 25 subtasks; Redo Batch restores parent + all 25 subtasks!
    core.undoBatch(dup.batchId);
    expect(core.getItem(dup.item.id)).toBeNull();
    expect(core.listSubtasks(dup.item.id)).toHaveLength(0);
    core.redoBatch(dup.batchId);
    expect(core.getItem(dup.item.id)?.title).toBe("Release Checklist (copy)");
    expect(core.listSubtasks(dup.item.id)).toHaveLength(25);

    // Agent actor respects open-status-only guardrail & sets source: "agent"
    const agentDup = core.duplicateItem(
      { id: src.id, includeSubtasks: false, title: "Agent Copy" },
      { actor: { type: "agent", id: "bot-1" } },
    );
    expect(agentDup.item.source).toBe("agent");
    expect(agentDup.item.completedAt).toBeNull();
    expect(agentDup.subtasks).toHaveLength(0);
  });

  it("Wave 15C: supports idPrefix PK range scan, Standing Order live telemetry, and resilient batch threadId", () => {
    const core = new B4WorkCore(":memory:");
    const commands = new CommandRegistry(core);
    const sp = core.createSpace({ name: "Ops", template: "project" });

    // 1. idPrefix lookup + validation
    const itemA = core.createItem({ spaceId: sp.space.id, title: "Alpha task" });
    const itemB = core.createItem({ spaceId: sp.space.id, title: "Beta task" });
    const prefix = itemA.id.slice(0, 6);
    const matched = core.listItems({ idPrefix: prefix });
    expect(matched.some((i) => i.id === itemA.id)).toBe(true);
    expect(matched.every((i) => i.id.toLowerCase().startsWith(prefix.toLowerCase()))).toBe(true);
    expect(core.countItems({ idPrefix: prefix })).toBe(matched.length);
    // Reject invalid / too-short idPrefix safely
    expect(() => core.listItems({ idPrefix: "ab" })).toThrow();
    expect(() => core.listItems({ idPrefix: "zzzz-not-hex!" })).toThrow();
    expect(itemB.id).not.toBe(itemA.id);

    // 2. Standing Order live telemetry (1h, 24h, lifetime, executed + failed vs rejected)
    const order = core.createStandingOrder({
      name: "Allow creates",
      enabled: true,
      commandId: "items.create",
      spaceId: sp.space.id,
      maxPerHour: 5,
    });
    const idleStats = core.getStandingOrderStats([order.id]);
    expect(idleStats[order.id]).toEqual({
      lastHourCount: 0,
      last24hCount: 0,
      totalApproved: 0,
      lastTriggeredAt: null,
    });

    const sub1 = core.submitProposal(
      {
        kind: "command",
        commandId: "items.create",
        spaceId: sp.space.id,
        title: "Create follow-up",
        payload: { spaceId: sp.space.id, title: "Auto-created follow-up" },
      },
      (p, execOpts) => commands.execute(p.commandId, p.payload, execOpts),
      { actor: { type: "agent", id: "bot-ops" } },
    );
    expect(sub1.autoApproved).toBe(true);

    // Insert historical executed/failed rows at 2h ago and 48h ago to test bucket boundaries
    const nowMs = Date.now();
    const twoHoursAgo = new Date(nowMs - 2 * 3_600_000).toISOString();
    const twoDaysAgo = new Date(nowMs - 48 * 3_600_000).toISOString();
    const resolvedBy = `standing_order:${order.id}`;
    core.conn.db
      .prepare(
        `INSERT INTO proposals
           (id, space_id, thread_id, kind, command_id, title, payload_json, status, requested_by, resolved_by, tainted, created_at, resolved_at)
         VALUES
           ('p-fail-2h', ?, NULL, 'command', 'items.create', 'Failed auto', '{}', 'failed', 'bot-ops', ?, 0, ?, ?),
           ('p-exec-48h', ?, NULL, 'command', 'items.create', 'Old auto', '{}', 'executed', 'bot-ops', ?, 0, ?, ?)`,
      )
      .run(
        sp.space.id,
        resolvedBy,
        twoHoursAgo,
        twoHoursAgo,
        sp.space.id,
        resolvedBy,
        twoDaysAgo,
        twoDaysAgo,
      );

    const liveStats = core.getStandingOrderStats([order.id], new Date(nowMs + 1_000).toISOString());
    expect(liveStats[order.id]?.lastHourCount).toBe(1);
    expect(liveStats[order.id]?.last24hCount).toBe(2); // 1 recent executed + 1 failed 2h ago
    expect(liveStats[order.id]?.totalApproved).toBe(2); // 1 recent executed + 1 executed 48h ago (failed excluded)
    expect(liveStats[order.id]?.lastTriggeredAt).toBeTruthy();

    // 3. listBatches finds threadId even if the first event in a batch had threadId: null
    const batchId = "batch-mixed-thread-test";
    core.updateItem(
      itemA.id,
      { priority: "high" },
      { actor: { type: "agent", id: "bot-ops" }, batchId },
    );
    core.updateItem(
      itemB.id,
      { priority: "low" },
      { actor: { type: "agent", id: "bot-ops" }, batchId, threadId: "thread-xyz-9" },
    );
    const batches = core.listBatches({ limit: 20 });
    const found = batches.find((b) => b.batchId === batchId);
    expect(found).toBeTruthy();
    expect(found?.threadId).toBe("thread-xyz-9");
    expect(found?.events.length).toBe(2);
  });

  it("Wave 15.5 (Opus v0.8 fixes): preserves sense provenance + safe emoji title on duplicate, deduplicates noisy comment threads & disabled Spaces in search, and keeps old backlinks beyond 300 newer comments", () => {
    const core = new B4WorkCore(":memory:");
    const spVis = core.createSpace({ name: "VisibleSpace", template: "project" });
    const spNoPages = core.createSpace({ name: "HiddenPagesSpace", template: "project" });
    core.setModuleConfig("pages", { spaceId: spNoPages.space.id, enabled: false });

    // SF-4 + emoji nit: duplicating a sense item preserves source: "sense" (with null externalRef) and never splits emoji surrogate pairs!
    const longEmojiTitle = `${"A".repeat(232)}🚀🔥`;
    const upserted = core.upsertExternalItem({
      spaceId: spVis.space.id,
      title: longEmojiTitle,
      description: "Untrusted PR body",
      source: "sense",
      externalRef: "github:org/repo#999",
    });
    const senseSub = core.createItem({
      spaceId: spVis.space.id,
      parentId: upserted.item.id,
      title: "Untrusted sub",
      source: "sense",
    });
    expect(senseSub.source).toBe("sense");
    const dupHuman = core.duplicateItem({ id: upserted.item.id, includeSubtasks: true });
    expect(dupHuman.item.source).toBe("sense");
    expect(dupHuman.item.externalRef).toBeNull();
    expect(dupHuman.item.title.endsWith(" (copy)")).toBe(true);
    expect(dupHuman.item.title.length).toBeLessThanOrEqual(240);
    // Ensure zero unpaired lone UTF-16 surrogates in truncated title!
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        dupHuman.item.title,
      ),
    ).toBe(false);
    expect(dupHuman.subtasks[0]?.source).toBe("sense");
    const dupAgent = core.duplicateItem(
      { id: upserted.item.id, includeSubtasks: false },
      { actor: { type: "agent", id: "bot-1" } },
    );
    expect(dupAgent.item.source).toBe("sense");

    // SF-7a: 70 matching comments on itemA must NEVER starve itemB's comment hit at limit 16!
    const noisyA = core.createItem({ spaceId: spVis.space.id, title: "Noisy Thread A" });
    const quietB = core.createItem({ spaceId: spVis.space.id, title: "Quiet Thread B" });
    for (let i = 0; i < 70; i += 1) {
      core.createItemComment({
        itemId: noisyA.id,
        body: `hypernova noisy log #${i}`,
        kind: "note",
      });
    }
    core.createItemComment({ itemId: quietB.id, body: "hypernova quiet finding", kind: "note" });
    const searchHits = core.search("hypernova", { limit: 16 });
    expect(searchHits.some((r) => r.id === noisyA.id)).toBe(true);
    expect(searchHits.some((r) => r.id === quietB.id)).toBe(true);

    // SF-7b: 45 matching pages in a Pages-disabled Space must NEVER starve a visible matching page!
    for (let i = 0; i < 45; i += 1) {
      core.conn.db
        .prepare(
          `INSERT INTO pages (id, space_id, kind, title, content_md, version, created_at, updated_at)
           VALUES (?, ?, 'doc', ?, 'starlight disabled content', 1, datetime('now'), datetime('now'))`,
        )
        .run(`hidden-pg-${i}`, spNoPages.space.id, `Starlight Hidden ${i}`);
    }
    const visPage = core.createPage({
      spaceId: spVis.space.id,
      kind: "doc",
      title: "Starlight Visible Page",
      contentMd: "Visible starlight body",
    });
    const pageSearch = core.search("starlight", { limit: 10 });
    expect(pageSearch.some((r) => r.entityType === "page" && r.id === visPage.id)).toBe(true);
    expect(pageSearch.some((r) => r.spaceId === spNoPages.space.id)).toBe(false);

    // SF-8: 310 newer unrelated [[Other]] comments must NEVER evict an older [[Old Ref]] comment backlink!
    const oldTarget = core.createPage({
      spaceId: spVis.space.id,
      kind: "doc",
      title: "Old Ref",
      contentMd: "Archive reference",
    });
    const oldLinker = core.createItem({ spaceId: spVis.space.id, title: "Old Linker Item" });
    core.createItemComment({
      itemId: oldLinker.id,
      body: "References [[Old Ref]] early on",
      kind: "note",
    });
    const fillerItem = core.createItem({ spaceId: spVis.space.id, title: "Busy Filler Item" });
    const insertStmt = core.conn.db.prepare(
      `INSERT INTO item_comments (id, item_id, actor_type, actor_id, kind, body, created_at, updated_at)
       VALUES (?, ?, 'user', 'local', 'note', 'Unrelated [[Other Page]] note', ?, ?)`,
    );
    const futureBase = Date.now() + 60_000;
    for (let i = 0; i < 310; i += 1) {
      const ts = new Date(futureBase + i * 1000).toISOString();
      insertStmt.run(`filler-c-${i}`, fillerItem.id, ts, ts);
    }
    const bl = core.getPageBacklinks(oldTarget.id);
    expect(bl.backlinks.some((b) => b.entityType === "item" && b.id === oldLinker.id)).toBe(true);
  });

  it("Wave 16A (v0.9a): applies core:8 performance indexes, skips weekly_review_page routine in per_space Pages mode, and matches N+1-free listBatches/listBlockedByItems/getBootstrap counts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-w16a-"));
    const dbPath = join(dir, "w16a.sqlite");
    const core = new B4WorkCore(dbPath);
    try {
      // 1. Verify core:8 indexes exist and empty DB getBootstrap returns 0s (never null!)
      const idxRows = core.conn.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
        .all() as Array<{ name: string }>;
      const idxNames = new Set(idxRows.map((r) => r.name));
      expect(idxNames.has("idx_items_completed_at")).toBe(true);
      expect(idxNames.has("idx_items_due_at")).toBe(true);
      expect(idxNames.has("idx_items_archived_at")).toBe(true);
      expect(idxNames.has("idx_pages_linked_item")).toBe(true);
      expect(idxNames.has("idx_event_log_actor_created")).toBe(true);

      const emptyBoot = core.getBootstrap();
      expect(emptyBoot.counts).toEqual({
        intake: 0,
        today: 0,
        todayAttention: 0,
        openItems: 0,
        pages: 0,
        needsMe: 0,
        waitingOnAgents: 0,
        pendingProposals: 0,
        later: 0,
        laterStale: 0,
        untouchedBacklog: 0,
      });

      // 2. weekly_review_page skips cleanly when pages is in per_space mode (creates 0 hidden global docs!)
      const spA = core.createSpace({ name: "Alpha", template: "project" });
      const spB = core.createSpace({ name: "Beta", template: "project" });
      core.setModuleConfig("pages", { globalMode: "per_space" });
      core.setModuleConfig("pages", { spaceId: spA.space.id, enabled: true });
      const weeklyRoutine = core.listRoutines().find((r) => r.kind === "weekly_review_page");
      expect(weeklyRoutine).toBeTruthy();
      const runRes = await core.runRoutine(weeklyRoutine?.id ?? "", { manual: true });
      expect(runRes.run.status).toBe("ok");
      expect(runRes.run.summary).toBe("Skipped, because Pages is only on in some Spaces");
      const hiddenGlobal = core.conn.db
        .prepare("SELECT COUNT(*) AS cnt FROM pages WHERE space_id IS NULL AND deleted_at IS NULL")
        .get() as { cnt: number };
      expect(hiddenGlobal.cnt).toBe(0);

      // 3. listBlockedByItems preserves order & excludes archived/deleted/deleted-space blockers in 1 SQL query
      const b1 = core.createItem({ spaceId: spA.space.id, title: "Blocker 1" });
      const b2 = core.createItem({ spaceId: spA.space.id, title: "Blocker 2" });
      const b3 = core.createItem({ spaceId: spB.space.id, title: "Blocker 3" });
      const dep = core.createItem({
        spaceId: spA.space.id,
        title: "Dependent",
        blockedByIds: [b2.id, b1.id, b3.id],
      });
      core.updateItem(b1.id, { archivedAt: new Date().toISOString() });
      expect(core.listBlockedByItems(dep).map((x) => x.id)).toEqual([b2.id, b3.id]);
      core.deleteSpace(spB.space.id);
      expect(core.listBlockedByItems(dep).map((x) => x.id)).toEqual([b2.id]);

      // 4. listBatches({ spaceId }) returns exact batches touching spaceA across item & comment events
      const batchA = "batch-w16a-space-a";
      core.updateItem(
        dep.id,
        { priority: "high" },
        { actor: { type: "agent", id: "bot-a" }, batchId: batchA },
      );
      core.createItemComment(
        { itemId: dep.id, body: "Batched comment", kind: "note" },
        { actor: { type: "agent", id: "bot-a" }, batchId: batchA },
      );
      const spaceBatches = core.listBatches({ spaceId: spA.space.id, limit: 20 });
      expect(spaceBatches.some((b) => b.batchId === batchA && b.eventCount === 2)).toBe(true);

      // 5. Verify populated getBootstrap counts match every bucket cleanly!
      const todayKey = core.todayDateKey();
      core.createItem({ type: "intake", title: "Intake One" });
      core.createItem({ spaceId: spA.space.id, title: "Today Task", scheduledFor: todayKey });
      core.createItem({ spaceId: spA.space.id, title: "Needs Me Task", waitingOn: "me" });
      core.createItem({ spaceId: spA.space.id, title: "Agent Task", waitingOn: "agent" });
      core.createItem({ type: "task", title: "Personal Later", waitingOn: "date" });
      const popBoot = core.getBootstrap({ dateKey: todayKey });
      expect(popBoot.counts.intake).toBe(1);
      expect(popBoot.counts.today).toBe(1);
      expect(popBoot.counts.needsMe).toBe(1);
      expect(popBoot.counts.todayAttention).toBe(2);
      expect(popBoot.counts.waitingOnAgents).toBe(1);
      expect(popBoot.counts.later).toBe(1);

      // 6. Backup verification passes cleanly with core:8!
      const bk = createSqliteBackup(core);
      const report = verifySqliteBackup(join(dir, "backups", bk.filename));
      expect(report.ok).toBe(true);
    } finally {
      core.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Wave 16B (v0.9b): supports archivedOnly filter ordered by archived_at DESC and excluding soft-deleted & deleted-Space items", () => {
    const core = new B4WorkCore(":memory:");
    const spA = core.createSpace({ name: "ArchA", template: "project" });
    const spB = core.createSpace({ name: "ArchB", template: "project" });

    const active = core.createItem({ spaceId: spA.space.id, title: "Still Active" });
    const olderArch = core.createItem({ spaceId: spA.space.id, title: "Older Archived" });
    const newerArch = core.createItem({ spaceId: spA.space.id, title: "Newer Archived" });
    const delSpaceArch = core.createItem({ spaceId: spB.space.id, title: "Deleted Space Arch" });
    const softDelArch = core.createItem({ spaceId: spA.space.id, title: "Soft Deleted Arch" });

    core.updateItem(olderArch.id, { archivedAt: "2026-12-20T10:00:00.000Z" });
    core.updateItem(newerArch.id, { archivedAt: "2026-12-21T10:00:00.000Z" });
    core.updateItem(delSpaceArch.id, { archivedAt: "2026-12-22T10:00:00.000Z" });
    core.updateItem(softDelArch.id, { archivedAt: "2026-12-22T11:00:00.000Z" });
    core.deleteItem(softDelArch.id);
    core.deleteSpace(spB.space.id);

    const archived = core.listItems({ archivedOnly: true });
    expect(archived.map((i) => i.id)).toEqual([newerArch.id, olderArch.id]);
    expect(core.countItems({ archivedOnly: true })).toBe(2);
    expect(archived.some((i) => i.id === active.id)).toBe(false);

    // Restoring removes from archivedOnly cleanly
    core.updateItem(newerArch.id, { archivedAt: null });
    expect(core.listItems({ archivedOnly: true }).map((i) => i.id)).toEqual([olderArch.id]);
    expect(core.countItems({ archivedOnly: true })).toBe(1);
  });

  it("Wave 16.5 (Opus v0.9 fixes): SQL global undo/redo, batch atomicity, skipKeys conflict recovery, append diff/indent, archive waitingNote & unchanged cycleId", () => {
    const core = new B4WorkCore(":memory:");
    const sp = core.createSpace({ name: "W165", template: "project" });
    const cyc = core.createCycle({
      spaceId: sp.space.id,
      name: "Sprint 1",
      startDate: "2026-12-20",
      endDate: "2026-12-27",
    });

    // MF-1: Undo -> Redo -> Redo again MUST NOT revert back!
    const it1 = core.createItem({ spaceId: sp.space.id, title: "RedoTest" });
    core.updateItem(it1.id, { title: "RedoEdited" });
    const u1 = core.undoLatestUserAction();
    expect(u1?.events[0]?.summary).toBe('Undid: Renamed "RedoEdited"');
    expect(core.getItem(it1.id)?.title).toBe("RedoTest");
    const r1 = core.redoLatestUserAction();
    expect(r1?.events[0]?.summary).toBe('Redid: Renamed "RedoEdited"');
    expect(core.getItem(it1.id)?.title).toBe("RedoEdited");
    // Pressing Redo a second time MUST return null and keep "RedoEdited"!
    expect(core.redoLatestUserAction()).toBeNull();
    expect(core.getItem(it1.id)?.title).toBe("RedoEdited");

    // New edit after undo invalidates redo frontier
    core.undoLatestUserAction();
    expect(core.getItem(it1.id)?.title).toBe("RedoTest");
    core.updateItem(it1.id, { title: "BrandNewBranch" });
    expect(core.redoLatestUserAction()).toBeNull();

    // MF-2: Atomic batch undo NEVER splits after >10 batched moves or 31 agent events or >30-item batch!
    const bulkItems = [
      core.createItem({ spaceId: sp.space.id, title: "Bulk 1" }),
      core.createItem({ spaceId: sp.space.id, title: "Bulk 2" }),
      core.createItem({ spaceId: sp.space.id, title: "Bulk 3" }),
    ];
    const bulkRes = core.bulkUpdateItems({
      ids: bulkItems.map((b) => b.id),
      patch: { priority: "high" },
    });
    // Push 12 single-event batched moves AND 32 agent updates on top of the bulk batch!
    const noiseItem = core.createItem({ spaceId: sp.space.id, title: "Noise" });
    for (let i = 0; i < 12; i += 1) {
      core.updateItem(noiseItem.id, { title: `Noise ${i}` }, { batchId: `single-batch-${i}` });
    }
    for (let i = 0; i < 32; i += 1) {
      core.updateItem(
        noiseItem.id,
        { description: `Agent note ${i}` },
        { actor: { type: "agent", id: "noisy-bot" } },
      );
    }
    // Undo the 12 batched moves + creation of noiseItem
    for (let i = 0; i < 13; i += 1) {
      expect(core.undoLatestUserAction()).not.toBeNull();
    }
    // Next global undo MUST atomically undo ALL 3 bulk items together!
    const bulkUndo = core.undoLatestUserAction();
    expect(bulkUndo?.kind).toBe("batch");
    expect(bulkUndo?.batchId).toBe(bulkRes.batchId);
    expect(bulkItems.map((b) => core.getItem(b.id)?.priority)).toEqual(["none", "none", "none"]);
    // Next global redo MUST atomically redo ALL 3 bulk items together!
    const bulkRedo = core.redoLatestUserAction();
    expect(bulkRedo?.kind).toBe("batch");
    expect(bulkItems.map((b) => core.getItem(b.id)?.priority)).toEqual(["high", "high", "high"]);
    // Continuing to redo walks back up the remaining 13 stacked undos (Noise creation + 12 moves) and then stops at null!
    for (let i = 0; i < 13; i += 1) {
      expect(core.redoLatestUserAction()).not.toBeNull();
    }
    expect(core.redoLatestUserAction()).toBeNull();

    // SF-8: Conflict on latest user event carries `details.targetKey` so `skipKeys` reaches older undos!
    const conflictTarget = core.createItem({ spaceId: sp.space.id, title: "BeforeHuman" });
    const olderTarget = core.createItem({ spaceId: sp.space.id, title: "OlderBefore" });
    core.updateItem(olderTarget.id, { title: "OlderAfter" });
    core.updateItem(conflictTarget.id, { title: "HumanEdit" });
    core.updateItem(
      conflictTarget.id,
      { title: "AgentOverwrite" },
      { actor: { type: "agent", id: "bot" } },
    );
    let conflictKey: string | null = null;
    try {
      core.undoLatestUserAction();
    } catch (err) {
      expect(err).toBeInstanceOf(B4WorkError);
      conflictKey = ((err as B4WorkError).details?.targetKey as string | undefined) ?? null;
    }
    expect(conflictKey).toBeTruthy();
    const skippedRes = core.undoLatestUserAction({ skipKeys: [conflictKey as string] });
    expect(skippedRes).not.toBeNull();
    expect(core.getItem(olderTarget.id)?.title).toBe("OlderBefore");

    // Adding to a page keeps the indentation, and an approval shows only the new text
    const doc = core.createPage({
      spaceId: sp.space.id,
      title: "Indent Doc",
      contentMd: "- parent",
    });
    const appended = core.updatePage(doc.id, {
      mode: "append",
      contentMd: "\n\n  - nested child\n  - second",
    });
    expect(appended.contentMd).toBe("- parent\n\n  - nested child\n  - second");

    const prop = core.createProposal({
      kind: "command",
      commandId: "pages.update",
      title: "Append note",
      payload: { id: doc.id, mode: "append", contentMd: "  - third child" },
      spaceId: sp.space.id,
    });
    const diffs = core.computeProposalDiffs([prop]);
    const diffFields = diffs[prop.id]?.fields ?? [];
    expect(diffFields).toEqual([
      { field: "contentMd", label: "Adds", before: null, after: "- third child" },
    ]);

    // Nits: archiving clears BOTH waitingOn & waitingNote; unchanged cycleId works with Cycles disabled!
    const waitingItem = core.createItem({
      spaceId: sp.space.id,
      title: "Waiting Task",
      waitingOn: "me",
      waitingNote: "Approve PR #42",
      cycleId: cyc.id,
    });
    const archivedItem = core.updateItem(waitingItem.id, { archivedAt: core.nowIso() });
    expect(archivedItem.waitingOn).toBeNull();
    expect(archivedItem.waitingNote).toBeNull();

    core.setModuleConfig("cycles", { globalMode: "disabled" });
    const resendCycle = core.updateItem(waitingItem.id, {
      title: "Renamed While Cycles Off",
      cycleId: cyc.id,
    });
    expect(resendCycle.title).toBe("Renamed While Cycles Off");
    expect(resendCycle.cycleId).toBe(cyc.id);
  });

  it("Wave 17A (v1.0a): deleted-Space ghost proposal filtering, and disabled intake/habits zero-trace parity", () => {
    const core = new B4WorkCore(":memory:");
    const spB = core.createSpace({ name: "W17A Beta", template: "project" });

    // 2. Deleted Space's pending proposals disappear from bootstrap counts & listProposals!
    const propB = core.createProposal({
      kind: "command",
      commandId: "items.create",
      title: "Create in Beta",
      payload: { spaceId: spB.space.id, title: "Beta Task" },
      spaceId: spB.space.id,
    });
    expect(core.getBootstrap().counts.pendingProposals).toBe(1);
    expect(core.listProposals({ status: "pending" }).map((p) => p.id)).toEqual([propB.id]);
    core.deleteSpace(spB.space.id);
    expect(core.getBootstrap().counts.pendingProposals).toBe(0);
    expect(core.listProposals({ status: "pending" })).toEqual([]);

    // 3. Disabled `intake` module hides personal intake items & comments from search!
    const intakeItem = core.createItem({
      type: "intake",
      spaceId: null,
      title: "SecretIntakeZebra",
    });
    core.createItemComment({ itemId: intakeItem.id, body: "IntakeCommentZebra", kind: "note" });
    expect(core.search("SecretIntakeZebra")).toHaveLength(1);
    expect(core.search("IntakeCommentZebra")).toHaveLength(1);
    core.setModuleConfig("intake", { globalMode: "disabled" });
    expect(core.search("SecretIntakeZebra")).toEqual([]);
    expect(core.search("IntakeCommentZebra")).toEqual([]);
  });

  it("Opus v0.9.5 closure (NMF-1, NSF-1, NSF-3): blocks cross-Space cycle smuggling, attaches targetKey on NOT_FOUND/VALIDATION undo errors & redo skipKeys, and redoes only exact undo-batch scope", async () => {
    const core = new B4WorkCore(":memory:");
    const commands = new CommandRegistry(core);
    const spA = core.createSpace({ name: "CycA", template: "project" });
    const spB = core.createSpace({ name: "CycB", template: "project" });
    const cycA = core.createCycle({
      spaceId: spA.space.id,
      name: "Cycle A",
      startDate: "2026-12-20",
      endDate: "2026-12-27",
    });

    // NMF-1: moving an item to Space B while resending Space A's cycleId MUST fail in updateItem AND bulkUpdateItems!
    const moved = core.createItem({
      spaceId: spA.space.id,
      title: "Cycle Smuggle Test",
      cycleId: cycA.id,
    });
    expect(() => core.updateItem(moved.id, { spaceId: spB.space.id, cycleId: cycA.id })).toThrow(
      B4WorkError,
    );
    expect(() =>
      core.bulkUpdateItems({
        ids: [moved.id],
        patch: { spaceId: spB.space.id, cycleId: cycA.id },
      }),
    ).toThrow(B4WorkError);
    expect(core.getItem(moved.id)?.spaceId).toBe(spA.space.id);

    // NSF-1: NOT_FOUND error during global undo attaches `details.targetKey` so `skipKeys` reaches older undos!
    const olderItem = core.createItem({ spaceId: spA.space.id, title: "OlderBefore" });
    const parentItem = core.createItem({ spaceId: spA.space.id, title: "TempParent" });
    const childItem = core.createItem({
      spaceId: spA.space.id,
      title: "Child",
      parentId: parentItem.id,
    });
    core.updateItem(olderItem.id, { title: "OlderAfter" });
    core.updateItem(childItem.id, { parentId: null });
    core.deleteItem(parentItem.id, { actor: { type: "agent", id: "bot" } });
    let notFoundKey: string | null = null;
    try {
      core.undoLatestUserAction();
    } catch (err) {
      expect(err).toBeInstanceOf(B4WorkError);
      expect((err as B4WorkError).code).toBe("NOT_FOUND");
      notFoundKey = ((err as B4WorkError).details?.targetKey as string | undefined) ?? null;
    }
    expect(notFoundKey).toBeTruthy();
    const pastNotFound = core.undoLatestUserAction({ skipKeys: [notFoundKey as string] });
    expect(pastNotFound).not.toBeNull();
    expect(core.getItem(olderItem.id)?.title).toBe("OlderBefore");

    // NSF-3: Redoing an undo-batch NEVER resurrects an item the user had already undone separately!
    const b1 = core.createItem({ spaceId: spA.space.id, title: "B1" });
    const b2 = core.createItem({ spaceId: spA.space.id, title: "B2" });
    const b3 = core.createItem({ spaceId: spA.space.id, title: "B3" });
    const bulk = core.bulkUpdateItems({
      ids: [b1.id, b2.id, b3.id],
      patch: { priority: "high" },
    });
    const b2Ev = core
      .listEvents({ limit: 10 })
      .find((e) => e.batchId === bulk.batchId && e.entityId === b2.id);
    if (!b2Ev) throw new Error("Expected bulk event for b2");
    core.undoEvent(b2Ev.id);
    expect([b1, b2, b3].map((x) => core.getItem(x.id)?.priority)).toEqual(["high", "none", "high"]);
    // Global undo reverts only remaining b1 & b3
    const undoneRest = core.undoLatestUserAction();
    expect(undoneRest?.kind).toBe("batch");
    expect([b1, b2, b3].map((x) => core.getItem(x.id)?.priority)).toEqual(["none", "none", "none"]);
    // Global redo restores ONLY b1 & b3 (leaving b2 at "none"!)
    const redoneRest = core.redoLatestUserAction();
    expect(redoneRest?.kind).toBe("batch");
    expect([b1, b2, b3].map((x) => core.getItem(x.id)?.priority)).toEqual(["high", "none", "high"]);

    // Wave 17.5 MF-2: undoLatestUserAction returns exact undoBatchId, and redoUndoBatch restores ONLY that subset!
    const undoneAgain = core.undoLatestUserAction();
    expect(undoneAgain?.undoBatchId).toBeTruthy();
    expect([b1, b2, b3].map((x) => core.getItem(x.id)?.priority)).toEqual(["none", "none", "none"]);
    core.redoUndoBatch(undoneAgain?.undoBatchId as string);
    expect([b1, b2, b3].map((x) => core.getItem(x.id)?.priority)).toEqual(["high", "none", "high"]);

    // Wave 17.5 Nits: per_space agents pendingProposals & per_space/disabled pages pagesCount
    const spAgentsOff = core.createSpace({ name: "Agents Off Space", template: "life_area" });
    core.setModuleConfig("agents", { globalMode: "enabled" });
    core.setModuleConfig("agents", { spaceId: spA.space.id, enabled: true });
    core.setModuleConfig("agents", { spaceId: spAgentsOff.space.id, enabled: true });
    core.createProposal({
      kind: "command",
      commandId: "items.create",
      title: "Prop in enabled space",
      spaceId: spA.space.id,
      payload: { title: "P1" },
    });
    core.createProposal({
      kind: "command",
      commandId: "items.create",
      title: "Prop in disabled space",
      spaceId: spAgentsOff.space.id,
      payload: { title: "P2" },
    });
    core.setModuleConfig("agents", { globalMode: "per_space" });
    core.setModuleConfig("agents", { spaceId: spAgentsOff.space.id, enabled: false });
    expect(core.getBootstrap().counts.pendingProposals).toBe(1);
    core.setModuleConfig("agents", { globalMode: "disabled" });
    expect(core.getBootstrap().counts.pendingProposals).toBe(0);

    // Wave 18A: single-query activeCycles on bootstrap & core + habits includeArchived/archivedOnly/totalCompletions + connector batchId undo
    core.setModuleConfig("cycles", { globalMode: "enabled" });
    const cSp = core.createSpace({ name: "Cycles Hub", template: "project" });
    const todayK = core.todayDateKey();
    const actCyc = core.createCycle({
      spaceId: cSp.space.id,
      name: "Sprint 18",
      startDate: todayK,
      endDate: todayK,
    });
    core.createItem({ spaceId: cSp.space.id, title: "Sprint Task", cycleId: actCyc.id });
    const bootWithCyc = core.getBootstrap({ dateKey: todayK });
    expect(bootWithCyc.activeCycles?.some((c) => c.id === actCyc.id && c.totalItems === 1)).toBe(
      true,
    );
    // Disabling cycles globally hides activeCycles cleanly
    core.setModuleConfig("cycles", { globalMode: "disabled" });
    expect(core.getBootstrap({ dateKey: todayK }).activeCycles).toEqual([]);
    core.setModuleConfig("cycles", { globalMode: "enabled" });

    // Connector sync returns atomic batchId that can be undone in 1 step!
    const { syncIcsToCore } = await import("../connectors.ts");
    const icsPayload = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:wave18a-batch-1",
      `DTSTART;VALUE=DATE:${todayK.replaceAll("-", "")}`,
      "SUMMARY:Board Sync Call",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:wave18a-batch-2",
      `DTSTART;VALUE=DATE:${todayK.replaceAll("-", "")}`,
      "SUMMARY:Design Critique",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const syncRes = syncIcsToCore(core, { icsText: icsPayload, spaceId: cSp.space.id });
    expect(syncRes.created).toBe(2);
    expect(syncRes.batchId).toBeTruthy();
    expect(
      core.listItems({ spaceId: cSp.space.id }).filter((i) => i.source === "sense"),
    ).toHaveLength(2);
    // Re-sync with no changes returns batchId: null
    const unchangedSync = syncIcsToCore(core, { icsText: icsPayload, spaceId: cSp.space.id });
    expect(unchangedSync.created).toBe(0);
    expect(unchangedSync.updated).toBe(0);
    expect(unchangedSync.batchId).toBeNull();
    // 1-click undoBatch removes BOTH imported events atomically, and redoUndoBatch restores both!
    const undoneSync = core.undoBatch(syncRes.batchId as string);
    expect(
      core.listItems({ spaceId: cSp.space.id }).filter((i) => i.source === "sense"),
    ).toHaveLength(0);
    core.redoUndoBatch(undoneSync.undoBatchId as string);
    expect(
      core.listItems({ spaceId: cSp.space.id }).filter((i) => i.source === "sense"),
    ).toHaveLength(2);

    // Direct agent status mutations stay forbidden, while valid human-approved status proposals are accepted (#147)
    const agentOpts = { actor: { type: "agent" as const, id: "bot-1" } };
    expect(() =>
      core.createStatus({ spaceId: cSp.space.id, name: "AgentCreated", group: "todo" }, agentOpts),
    ).toThrow(B4WorkError);
    const cycTodoSt = cSp.statuses.find((s) => s.group === "todo");
    if (!cycTodoSt) throw new Error("Missing todo status");
    expect(() => core.updateStatus(cycTodoSt.id, { name: "RenamedByBot" }, agentOpts)).toThrow(
      B4WorkError,
    );
    // Invalid fallback (deleting a status into itself) still fails validation
    expect(() =>
      commands.validateProposalCommand(
        "statuses.delete",
        { id: cycTodoSt.id, fallbackStatusId: cycTodoSt.id },
        cSp.space.id,
      ),
    ).toThrow(B4WorkError);
    expect(
      commands.validateProposalCommand(
        "statuses.create",
        { spaceId: cSp.space.id, name: "Review", group: "in_progress" },
        cSp.space.id,
      ).targetSpaceId,
    ).toBe(cSp.space.id);

    // Spaces without the Cycles module are left out
    const cSpOff = core.createSpace({ name: "Cycles Disabled Space", template: "project" });
    core.createCycle({
      spaceId: cSpOff.space.id,
      name: "Hidden Sprint",
      startDate: todayK,
      endDate: todayK,
    });
    core.setModuleConfig("cycles", { spaceId: cSpOff.space.id, enabled: false });
    const coldCycles = core.listCycles({ dateKey: todayK });
    expect(coldCycles.some((c) => c.id === actCyc.id)).toBe(true);
    expect(coldCycles.some((c) => c.spaceId === cSpOff.space.id)).toBe(false);
  });

  it("Wave 19A (v1.2a): core:9 covering indexes, SQL-pushed paginated listPages/countPages, Unicode-safe FTS5 getPageBacklinks, and zero-trace agents gating on Today/Evening Draft", () => {
    // 1. Verify core:9 covering indexes exist in sqlite_master
    const indexNames = (
      core.conn.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{
        name: string;
      }>
    ).map((r) => r.name);
    expect(indexNames).toContain("idx_event_log_undoes_seq");
    expect(indexNames).toContain("idx_pages_space_updated");
    expect(indexNames).toContain("idx_habit_entries_habit_completed");

    // 2. Paginated listPages + countPages push per_space module visibility into SQL cleanly!
    core.setModuleConfig("pages", { globalMode: "enabled" });
    const spVis = core.createSpace({ name: "Pages On", template: "project" });
    const spHid = core.createSpace({ name: "Pages Off", template: "project" });
    core.createPage({ spaceId: spVis.space.id, title: "Visible Page 1", contentMd: "One" });
    core.createPage({ spaceId: spVis.space.id, title: "Visible Page 2", contentMd: "Two" });
    core.createPage({ spaceId: spVis.space.id, title: "Visible Page 3", contentMd: "Three" });
    core.createPage({ spaceId: spHid.space.id, title: "Hidden Page 1", contentMd: "Hidden" });
    core.setModuleConfig("pages", { spaceId: spHid.space.id, enabled: false });

    const totalVis = core.countPages({ kind: "doc" });
    expect(totalVis).toBe(3);
    const slice1 = core.listPages({ kind: "doc", sort: "title", limit: 2, offset: 0 });
    const slice2 = core.listPages({ kind: "doc", sort: "title", limit: 2, offset: 2 });
    expect(slice1.map((p) => p.title)).toEqual(["Visible Page 1", "Visible Page 2"]);
    expect(slice2.map((p) => p.title)).toEqual(["Visible Page 3"]);

    // 3. Unicode-safe FTS5 pre-filter + LIKE fallback in getPageBacklinks (no café -> caf false negative!)
    const asciiTarget = core.createPage({
      spaceId: spVis.space.id,
      title: "Design System",
      contentMd: "Base tokens",
    });
    const cafeTarget = core.createPage({
      spaceId: spVis.space.id,
      title: "Café",
      contentMd: "Espresso notes",
    });
    const cppTarget = core.createPage({
      spaceId: spVis.space.id,
      title: "C++",
      contentMd: "Systems",
    });
    const cjkTarget = core.createPage({
      spaceId: spVis.space.id,
      title: "日本語ノート",
      contentMd: "Notes",
    });
    const citing = core.createPage({
      spaceId: spVis.space.id,
      title: "Index Hub",
      contentMd: "Links: [[Design System]], [[Café]], [[C++]], [[日本語ノート]]",
    });
    const citingItem = core.createItem({
      spaceId: spVis.space.id,
      title: "Check specs",
      description: "See [[Design System]] and [[Café]]",
    });
    expect(core.getPageBacklinks(asciiTarget.id).backlinks.map((b) => b.id)).toEqual(
      expect.arrayContaining([citing.id, citingItem.id]),
    );
    expect(core.getPageBacklinks(cafeTarget.id).backlinks.map((b) => b.id)).toEqual(
      expect.arrayContaining([citing.id, citingItem.id]),
    );
    expect(core.getPageBacklinks(cppTarget.id).backlinks.map((b) => b.id)).toContain(citing.id);
    expect(core.getPageBacklinks(cjkTarget.id).backlinks.map((b) => b.id)).toContain(citing.id);

    // 4. Zero-trace agents gating in getTodaySummary & getEveningDraft
    core.setModuleConfig("agents", { globalMode: "enabled" });
    core.createItem(
      {
        spaceId: spVis.space.id,
        title: "Agent Delegated Work",
        waitingOn: "agent",
      },
      { actor: { type: "agent", id: "bot-today" } },
    );
    expect(core.getTodaySummary().waitingOnAgentItems).toHaveLength(1);
    expect(core.getEveningDraft().agentHighlights.length).toBeGreaterThanOrEqual(1);
    expect(core.getEveningDraft().draftMd).toContain("### What agents did");

    core.setModuleConfig("agents", { globalMode: "disabled" });
    expect(core.getTodaySummary().waitingOnAgentItems).toEqual([]);
    expect(core.getEveningDraft().agentHighlights).toEqual([]);
    expect(core.getEveningDraft().draftMd).not.toContain("### What agents did");
  });

  it("Wave 19B: wiki-link rename refactor (atomic Undo/Redo, same-Space disambiguation, agent forbidden), recurring subtask carry-over & skip, habit day notes undo/redo, manual focus log & enriched weekly review", () => {
    const spA = core.createSpace({ name: "AlphaDocs", template: "project" });
    const spB = core.createSpace({ name: "BetaDocs", template: "project" });
    core.setModuleConfig("pages", { globalMode: "enabled" });
    core.setModuleConfig("habits", { globalMode: "enabled" });

    // 1. Atomic [[Wiki-Link]] Rename Refactor across Pages, Items & Comments (respecting same-Space precedence & code blocks!)
    const targetA = core.createPage({
      spaceId: spA.space.id,
      title: "Architecture",
      contentMd: "Core architecture doc",
    });
    const sameNameB = core.createPage({
      spaceId: spB.space.id,
      title: "Architecture",
      contentMd: "Beta architecture doc",
    });
    const citingPageA = core.createPage({
      spaceId: spA.space.id,
      title: "Overview A",
      contentMd:
        "See [[Architecture#Intro|Arch]] and `[[Architecture]]` and\n```\n[[Architecture]]\n```",
    });
    const citingPageB = core.createPage({
      spaceId: spB.space.id,
      title: "Overview B",
      contentMd: "Beta refers to [[Architecture]] (must NOT change when Space A renames!)",
    });
    const citingItemA = core.createItem({
      spaceId: spA.space.id,
      title: "Review Arch",
      description: "Read [[Architecture]] before shipping",
    });
    const citingCommentA = core.createItemComment({
      itemId: citingItemA.id,
      body: "Updated [[Architecture|docs]]",
      kind: "note",
    });

    // Agents can refactor [[wiki-links]] in Spaces they can access, while closed Spaces stay untouched (#139)
    const spClosed = core.createSpace({ name: "PrivateDocs", template: "project" });
    core.setModuleConfig("agents", { spaceId: spClosed.space.id, enabled: false });
    const closedPage = core.createPage({
      spaceId: spClosed.space.id,
      title: "Private Ref",
      contentMd: "Secret ref to [[Agent Guide]]",
    });
    const agentTarget = core.createPage({
      spaceId: spA.space.id,
      title: "Agent Guide",
      contentMd: "Guide body",
    });
    const agentCitingA = core.createPage({
      spaceId: spA.space.id,
      title: "Agent Index",
      contentMd: "See [[Agent Guide]]",
    });
    expect(() =>
      core.updatePageWithRefactor(
        closedPage.id,
        { title: "Hijacked Private", refactorWikiLinks: true },
        { actor: { type: "agent", id: "bot" } },
      ),
    ).toThrow(B4WorkError);
    const agentRefRes = core.updatePageWithRefactor(
      agentTarget.id,
      { title: "Agent Handbook", refactorWikiLinks: true },
      { actor: { type: "agent", id: "bot" } },
    );
    expect(agentRefRes.refactoredPages).toBe(1);
    expect(agentRefRes.skippedClosedSpaceLinks).toBe(0);
    expect(core.getPage(agentCitingA.id)?.contentMd).toBe("See [[Agent Handbook]]");
    expect(core.getPage(closedPage.id)?.contentMd).toBe("Secret ref to [[Agent Guide]]");

    const refRes = core.updatePageWithRefactor(targetA.id, {
      title: "System Architecture",
      refactorWikiLinks: true,
    });
    expect(refRes.page.title).toBe("System Architecture");
    expect(refRes.refactoredPages).toBe(1);
    expect(refRes.refactoredItems).toBe(1);
    expect(refRes.refactoredComments).toBe(1);
    expect(refRes.batchId).toBeTruthy();

    // Preserved inline code & fenced code, updated real link & alias, left Space B untouched!
    expect(core.getPage(citingPageA.id)?.contentMd).toBe(
      "See [[System Architecture#Intro|Arch]] and `[[Architecture]]` and\n```\n[[Architecture]]\n```",
    );
    expect(core.getPage(citingPageB.id)?.contentMd).toContain("[[Architecture]]");
    expect(core.getPage(sameNameB.id)?.title).toBe("Architecture");
    expect(core.getItem(citingItemA.id)?.description).toBe(
      "Read [[System Architecture]] before shipping",
    );
    expect(
      core.listItemComments(citingItemA.id).find((c) => c.id === citingCommentA.id)?.body,
    ).toBe("Updated [[System Architecture|docs]]");

    // 1-click Undo Batch atomically reverts Page title + citing Page + citing Item + citing Comment!
    core.undoBatch(refRes.batchId as string);
    expect(core.getPage(targetA.id)?.title).toBe("Architecture");
    expect(core.getPage(citingPageA.id)?.contentMd).toContain("[[Architecture#Intro|Arch]]");
    expect(core.getItem(citingItemA.id)?.description).toBe("Read [[Architecture]] before shipping");
    expect(
      core.listItemComments(citingItemA.id).find((c) => c.id === citingCommentA.id)?.body,
    ).toBe("Updated [[Architecture|docs]]");

    // 1-click Redo Batch reapplies everything cleanly!
    core.redoBatch(refRes.batchId as string);
    expect(core.getPage(targetA.id)?.title).toBe("System Architecture");
    expect(
      core.listItemComments(citingItemA.id).find((c) => c.id === citingCommentA.id)?.body,
    ).toBe("Updated [[System Architecture|docs]]");

    // 2. Recurring subtask carry-over + skipRecurringOccurrence (forward-only, preserves dueAt lead time)
    const today = core.todayDateKey();
    const recParent = core.createItem({
      spaceId: spA.space.id,
      title: "Weekly Release Checklist",
      scheduledFor: today,
      dueAt: `${today}T23:59:59.000Z`,
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
    });
    const sub1Created = core.createItem({
      spaceId: spA.space.id,
      parentId: recParent.id,
      title: "Run smoke suite",
    });
    const sub1 = core.updateItem(sub1Created.id, { completedAt: core.nowIso() });
    const sub2 = core.createItem({
      spaceId: spA.space.id,
      parentId: recParent.id,
      title: "Tag changelog",
    });
    expect(sub1.completedAt).toBeTruthy();
    expect(sub2.completedAt).toBeNull();

    // Skip advances scheduledFor + dueAt cleanly without completing or spawning duplicate
    const skipped = core.skipRecurringOccurrence(recParent.id);
    expect(skipped.completedAt).toBeNull();
    expect(skipped.scheduledFor).not.toBe(today);
    expect(skipped.dueAt?.slice(0, 10)).toBe(skipped.scheduledFor);
    expect(
      core
        .listItems({ spaceId: spA.space.id, topLevelOnly: true })
        .filter((i) => i.title === recParent.title),
    ).toHaveLength(1);

    // Completing recurring item carries over subtasks reset to open under the same undoable batch!
    core.updateItem(recParent.id, { completedAt: core.nowIso() });
    const nextParent = core
      .listItems({ spaceId: spA.space.id, topLevelOnly: true, includeCompleted: false })
      .find((i) => i.title === "Weekly Release Checklist");
    expect(nextParent).toBeTruthy();
    const carriedSubs = core.listSubtasks(nextParent?.id ?? "");
    expect(carriedSubs.map((s) => s.title)).toEqual(["Run smoke suite", "Tag changelog"]);
    expect(carriedSubs.every((s) => s.completedAt === null)).toBe(true);

    const hab = core.createHabit({ title: "Walk Outside", targetPerWeek: 5 });
    core.logHabit({ habitId: hab.id, dateKey: today, completed: true });

    // 3. Manual focus log (human-only, undoable), also in the weekly review
    expect(() =>
      core.logManualFocusSession(
        { actualMinutes: 30, label: "Rogue" },
        { actor: { type: "agent", id: "bot" } },
      ),
    ).toThrow(B4WorkError);
    const manual = core.logManualFocusSession({
      spaceId: spA.space.id,
      actualMinutes: 45,
      label: "Deep architecture review",
      note: "Mapped Wave 19C",
    });
    expect(manual.status).toBe("completed");
    expect(manual.actualMinutes).toBe(45);
    expect(manual.note).toBe("Mapped Wave 19C");

    const { done } = core.getWeeklyReview();
    expect(done.habits.map((h) => [h.id, h.daysDone])).toEqual([[hab.id, 1]]);
    expect(done.spaces.find(({ space }) => space?.id === spA.space.id)?.focusMinutes).toBe(45);

    const manualEv = core
      .listEvents({ limit: 5 })
      .find((e) => e.action === "focus.logged_manual" && e.entityId === manual.id);
    expect(manualEv?.undoable).toBe(true);
    core.undoEvent(manualEv?.id ?? "");
    expect(core.listFocusSessions({ dateKey: today }).some((s) => s.id === manual.id)).toBe(false);
  });

  it("Wave 19C: Vault Mirror v2 (due_at/waiting_note round-trip, fmVersion compatibility, opt-in importNewPages with dryRun/Undo/symlink/NUL safety, and persisted vault dir)", () => {
    const vaultDir = mkdtempSync(join(tmpdir(), "b4work-mirror-v2-"));
    try {
      const sp = core.createSpace({ name: "Mirror Space", template: "project" });
      const item = core.createItem({
        spaceId: sp.space.id,
        title: "Roundtrip Task",
        dueAt: "2026-12-28T23:59:59.000Z",
        waitingOn: "other",
        waitingNote: "Waiting on #42 review",
      });

      // Persisted vault mirror directory: human succeeds, agent throws FORBIDDEN
      expect(core.getVaultMirrorDir()).toBeNull();
      expect(() =>
        core.setVaultMirrorDir(vaultDir, { actor: { type: "agent", id: "bot" } }),
      ).toThrow(B4WorkError);
      const savedDir = core.setVaultMirrorDir(vaultDir);
      expect(core.getVaultMirrorDir()).toBe(savedDir);

      // Export writes fmVersion: 2 + due_at & waiting_note frontmatter!
      const exp = exportVaultMirror(core, vaultDir);
      expect(exp.itemsWritten).toBe(1);
      const itemsDir = join(vaultDir, "Spaces", sp.space.slug, "Items");
      const itemFileName = readdirSync(itemsDir).find((f) => f.endsWith(".md"));
      if (!itemFileName) throw new Error("Expected exported item markdown file");
      const itemFile = join(itemsDir, itemFileName);
      const rawItemMd = readFileSync(itemFile, "utf8");
      expect(rawItemMd).toContain("due_at:");
      expect(rawItemMd).toContain("waiting_note:");
      expect(rawItemMd).toContain("Waiting on #42 review");

      // Edit due_at and waiting_note (with unquoted # preserved!) in Obsidian and import back
      const editedItemMd = rawItemMd
        .replace(/due_at: .*/, 'due_at: "2026-12-30"')
        .replace(/waiting_note: .*/, "waiting_note: Follow up on #99 PR");
      writeFileSync(itemFile, editedItemMd, "utf8");
      const impEdit = importVaultMirror(core, vaultDir);
      expect(impEdit.itemsUpdated).toBe(1);
      const updatedItem = core.getItem(item.id);
      expect(updatedItem?.dueAt).toBe("2026-12-30T23:59:59.000Z");
      expect(updatedItem?.waitingNote).toBe("Follow up on #99 PR");

      // Clearing due_at and waiting_note with YAML null clears them in DB!
      const afterStampMd = readFileSync(itemFile, "utf8");
      const clearedMd = afterStampMd
        .replace(/due_at: .*/, "due_at: null")
        .replace(/waiting_note: .*/, "waiting_note: ~");
      writeFileSync(itemFile, clearedMd, "utf8");
      const impClear = importVaultMirror(core, vaultDir);
      expect(impClear.itemsUpdated).toBe(1);
      expect(core.getItem(item.id)?.dueAt).toBeNull();
      expect(core.getItem(item.id)?.waitingNote).toBeNull();

      // Legacy v1.1 manifest compatibility: omitting due_at/waiting_note without fmVersion: 2 must NOT clear DB values!
      core.updateItem(item.id, {
        dueAt: "2026-12-31T23:59:59.000Z",
        waitingNote: "Keep me safe",
      });
      exportVaultMirror(core, vaultDir);
      const manifestPath = join(vaultDir, ".b4work-mirror.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        files: Record<string, { fmVersion?: number; sha256: string }>;
      };
      for (const entry of Object.values(manifest.files)) {
        entry.fmVersion = undefined;
      }
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
      const strippedMd = readFileSync(itemFile, "utf8")
        .split("\n")
        .filter((l) => !l.startsWith("due_at:") && !l.startsWith("waiting_note:"))
        .join("\n")
        .concat("\nEdited body under legacy manifest\n");
      writeFileSync(itemFile, strippedMd, "utf8");
      const impLegacy = importVaultMirror(core, vaultDir);
      expect(impLegacy.itemsUpdated).toBe(1);
      expect(core.getItem(item.id)?.dueAt).toBe("2026-12-31T23:59:59.000Z");
      expect(core.getItem(item.id)?.waitingNote).toBe("Keep me safe");

      // Opt-in importNewPages: drop new Markdown files in Pages/, Spaces/<slug>/Pages/, and Daily/
      mkdirSync(join(vaultDir, "Pages"), { recursive: true });
      mkdirSync(join(vaultDir, "Spaces", sp.space.slug, "Pages"), { recursive: true });
      mkdirSync(join(vaultDir, "Daily"), { recursive: true });
      const newGlobalPath = join(vaultDir, "Pages", "fresh-obsidian-note.md");
      const newSpacePath = join(vaultDir, "Spaces", sp.space.slug, "Pages", "space-spec.md");
      const newDailyPath = join(vaultDir, "Daily", "2026-12-25.md");
      const nulFilePath = join(vaultDir, "Pages", "binary-nul.md");
      const symTarget = join(tmpdir(), `b4work-sym-outside-${Date.now()}.md`);
      const symLinkPath = join(vaultDir, "Pages", "evil-link.md");
      writeFileSync(newGlobalPath, "# Fresh Obsidian Note\n\nBody text from vault.\n", "utf8");
      writeFileSync(newSpacePath, "---\ntitle: Space Spec\n---\n\nSpace details.\n", "utf8");
      writeFileSync(newDailyPath, "# Christmas Reflection\n\nCalm day.\n", "utf8");
      writeFileSync(nulFilePath, Buffer.from("hello\0world"));
      writeFileSync(symTarget, "# Outside Secret\n", "utf8");
      symlinkSync(symTarget, symLinkPath);

      try {
        // Default importNewPages: false ignores untracked files!
        const defaultImp = importVaultMirror(core, vaultDir);
        expect(defaultImp.pagesCreated ?? 0).toBe(0);
        expect(core.listPages().some((p) => p.title === "Fresh Obsidian Note")).toBe(false);

        // dryRun: true previews pagesCreated without mutating DB or stamping files!
        const dryImp = importVaultMirror(core, vaultDir, {
          importNewPages: true,
          dryRun: true,
        });
        expect(dryImp.pagesCreated).toBe(3);
        expect(core.listPages().some((p) => p.title === "Fresh Obsidian Note")).toBe(false);
        expect(readFileSync(newGlobalPath, "utf8")).not.toContain("b4work_id:");

        // Real import creates all 3 valid pages, ignores symlink & NUL file, stamps b4work_id back, and is 1-batch undoable!
        const realImp = importVaultMirror(core, vaultDir, { importNewPages: true });
        expect(realImp.pagesCreated).toBe(3);
        expect(realImp.batchId).toBeTruthy();
        const globalPage = core.listPages().find((p) => p.title === "Fresh Obsidian Note");
        const spacePage = core
          .listPages({ spaceId: sp.space.id })
          .find((p) => p.title === "Space Spec");
        const dailyPage = core.listPages({ kind: "daily_log", dateKey: "2026-12-25" })[0];
        const personalId = core.listSpaces().find((s) => s.slug === "personal")?.id;
        expect(globalPage?.spaceId).toBe(personalId);
        expect(spacePage?.spaceId).toBe(sp.space.id);
        expect(dailyPage?.contentMd).toContain("Calm day.");
        expect(core.listPages().some((p) => p.title === "Outside Secret")).toBe(false);
        expect(readFileSync(newGlobalPath, "utf8")).toContain(`b4work_id: "${globalPage?.id}"`);

        // 1-click Undo Batch removes all 3 newly imported pages atomically!
        core.undoBatch(realImp.batchId as string);
        expect(core.listPages().some((p) => p.title === "Fresh Obsidian Note")).toBe(false);
        expect(core.listPages({ spaceId: sp.space.id }).some((p) => p.title === "Space Spec")).toBe(
          false,
        );
        expect(core.listPages({ kind: "daily_log", dateKey: "2026-12-25" })).toHaveLength(0);

        // Impossible calendar dates in due_at & Daily/ filenames are rejected cleanly, and per_space Pages skips global Pages/!
        writeFileSync(
          itemFile,
          readFileSync(itemFile, "utf8").replace(/due_at: .*/, 'due_at: "2026-02-30T10:00:00Z"'),
          "utf8",
        );
        writeFileSync(join(vaultDir, "Daily", "2026-02-31.md"), "# Bad Date\n", "utf8");
        const badDateImp = importVaultMirror(core, vaultDir, { importNewPages: true });
        expect(badDateImp.conflicts.some((c) => /Invalid due_at/i.test(c.reason))).toBe(true);
        expect(core.listPages({ kind: "daily_log", dateKey: "2026-02-31" })).toHaveLength(0);

        core.setModuleConfig("pages", { globalMode: "per_space" });
        writeFileSync(join(vaultDir, "Pages", "blocked-global.md"), "# Blocked Global\n", "utf8");
        const psMirrorImp = importVaultMirror(core, vaultDir, { importNewPages: true });
        expect(psMirrorImp.pagesCreated ?? 0).toBe(0);
        expect(core.listPages().some((p) => p.title === "Blocked Global")).toBe(false);
      } finally {
        rmSync(symTarget, { force: true });
      }
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  it("Wave 19.5 (v1.2.0 Adversarial Backend & Undo Hardening): FIFO non-block, strict DateKey, per_space scope, refactor edges, O(1) recurrence, EOF mirror & safe Undo guards", () => {
    // 1. MF-2: Impossible calendar dates rejected across DateKeySchema, logManualFocusSession, logHabit & createItem
    expect(() =>
      core.logManualFocusSession({ actualMinutes: 25, dateKey: "2026-99-99" }),
    ).toThrow();
    expect(() =>
      core.logManualFocusSession({ actualMinutes: 25, dateKey: "2026-02-31" }),
    ).toThrow();
    expect(() => core.createItem({ title: "Bad Date Item", scheduledFor: "2026-04-31" })).toThrow();

    // 2. MF-3 & SF-2: per_space Pages & Habits hide global rows and reject global writes cleanly
    const sp = core.createSpace({ name: "Scoped Lab", template: "life_area" });
    const gPage = core.createPage({
      spaceId: null,
      title: "Global Secret Doc",
      contentMd: "Links to [[Scoped Target]]",
    });
    const sPage = core.createPage({
      spaceId: sp.space.id,
      title: "Scoped Target",
      contentMd: "Inside space",
    });
    const gHab = core.createHabit({ spaceId: null, title: "Global Stretch" });
    const sHab = core.createHabit({ spaceId: sp.space.id, title: "Space Walk" });
    core.logHabit({ habitId: gHab.id, dateKey: "2026-12-22", completed: true });
    core.logHabit({ habitId: sHab.id, dateKey: "2026-12-22", completed: true });

    core.setModuleConfig("pages", { globalMode: "per_space" });
    core.setModuleConfig("pages", { spaceId: sp.space.id, enabled: true });
    core.setModuleConfig("habits", { globalMode: "per_space" });
    core.setModuleConfig("habits", { spaceId: sp.space.id, enabled: true });

    expect(core.listPages().some((p) => p.id === gPage.id)).toBe(false);
    expect(core.listPages().some((p) => p.id === sPage.id)).toBe(true);
    expect(core.countPages()).toBe(1);
    expect(core.getPageBacklinks(sPage.id).backlinks.some((b) => b.id === gPage.id)).toBe(false);
    expect(() => core.createPage({ spaceId: null, title: "Should Fail" })).toThrow(B4WorkError);
    expect(() => core.createHabit({ spaceId: null, title: "Should Fail Habit" })).toThrow(
      B4WorkError,
    );
    expect(() =>
      core.logHabit({ habitId: gHab.id, dateKey: "2026-12-22", completed: false }),
    ).toThrow(B4WorkError);

    const draft = core.getEveningDraft("2026-12-22");
    expect(draft.completedHabits.map((h) => h.id)).toEqual([sHab.id]);

    // per_space agents: the number of open proposals includes those of the Space
    core.setModuleConfig("agents", { globalMode: "per_space" });
    core.setModuleConfig("agents", { spaceId: sp.space.id, enabled: true });
    core.submitProposal(
      {
        kind: "items.create",
        commandId: "items.create",
        spaceId: sp.space.id,
        title: "Space proposal",
        payload: { spaceId: sp.space.id, title: "Agent proposed item" },
      },
      (p, opts) => commands.execute(p.commandId, p.payload, opts),
      { actor: { type: "agent", id: "agent-1" } },
    );
    expect(core.getBootstrap().counts.pendingProposals).toBe(1);

    // Re-enable pages globally for refactor tests
    core.setModuleConfig("pages", { globalMode: "enabled" });

    // 3. SF-3: updatePageWithRefactor rejects delimiter chars, rewrites self-links, and handles blockquote-nested unclosed fences
    const selfRefPage = core.createPage({
      spaceId: sp.space.id,
      title: "Self Spec",
      contentMd: "See [[Self Spec]] and [[Self Spec|alias]].\n> ```\n> [[Self Spec]]\n",
    });
    expect(() =>
      core.updatePageWithRefactor(selfRefPage.id, {
        title: "Bad [Title]",
        refactorWikiLinks: true,
      }),
    ).toThrow(B4WorkError);
    const refRes = core.updatePageWithRefactor(selfRefPage.id, {
      title: "Self Spec v2",
      refactorWikiLinks: true,
    });
    expect(refRes.page.contentMd).toContain("See [[Self Spec v2]] and [[Self Spec v2|alias]].");
    // Unclosed blockquote fence preserves literal link untouched!
    expect(refRes.page.contentMd).toContain("> [[Self Spec]]");
    const bqRewrite = rewriteWikiLinks(
      "Before [[Foo]]\n> ```\n> [[Foo]]\nAfter [[Foo]]",
      "Foo",
      "Bar",
    );
    expect(bqRewrite.content).toContain("Before [[Bar]]");
    expect(bqRewrite.content).toContain("> [[Foo]]");
    expect(bqRewrite.content).toContain("After [[Bar]]");

    // 4. SF-4: O(1) ancient recurrence catch-up + overdue `from: "completion"` skip semantics
    const t0 = performance.now();
    const fastNext = computeNextOccurrenceDate(
      { frequency: "daily", interval: 1, from: "scheduled" },
      "1900-01-01",
      { minDateKey: "2026-12-23" },
    );
    expect(fastNext).toBe("2026-12-23");
    expect(performance.now() - t0).toBeLessThan(25);

    const todayKey = core.todayDateKey();
    const overdueComp = core.createItem({
      spaceId: sp.space.id,
      title: "Overdue Water Plants",
      scheduledFor: "2026-01-01",
      repeatRule: { frequency: "daily", interval: 5, from: "completion" },
    });
    const skippedOverdue = core.skipRecurringOccurrence(overdueComp.id);
    const expectedFromToday = computeNextOccurrenceDate(
      { frequency: "daily", interval: 5, from: "completion" },
      todayKey,
      {
        minDateKey: computeNextOccurrenceDate(
          { frequency: "daily", interval: 1, from: "scheduled" },
          todayKey,
        ),
      },
    );
    expect(skippedOverdue.scheduledFor).toBe(expectedFromToday);

    // 5. MF-1, SF-1 & Nit-3: Vault mirror rejects FIFO without hanging, parses EOF `---` without trailing newline, and preserves quoted "null" waiting_note
    const vaultDir = mkdtempSync(join(tmpdir(), "b4work-w195-mirror-"));
    try {
      const mItem = core.createItem({
        spaceId: sp.space.id,
        title: "Quoted Note Task",
        waitingOn: "me",
        waitingNote: "null",
      });
      exportVaultMirror(core, vaultDir);

      // Re-export & import preserves literal waiting_note: "null"
      const mFiles = readdirSync(join(vaultDir, "Spaces", sp.space.slug, "Items"));
      const mItemFile = join(
        vaultDir,
        "Spaces",
        sp.space.slug,
        "Items",
        mFiles.find((f) => f.includes("quoted-note")) ?? "",
      );
      const rawItemMd = readFileSync(mItemFile, "utf8");
      // Rewrite file with EOF closing `---` (no trailing newline) and quoted waiting_note: "null"
      const fmOnlyNoNewline = rawItemMd.replace(/\n---\n[\s\S]*$/, "\n---");
      writeFileSync(mItemFile, fmOnlyNoNewline, "utf8");
      const impEof = importVaultMirror(core, vaultDir);
      expect(impEof.conflicts).toHaveLength(0);
      expect(core.getItem(mItem.id)?.waitingNote).toBe("null");

      // POSIX FIFO in Pages/ must NOT hang importVaultMirror!
      if (process.platform !== "win32") {
        mkdirSync(join(vaultDir, "Pages"), { recursive: true });
        const fifoPath = join(vaultDir, "Pages", "trap.md");
        execFileSync("mkfifo", [fifoPath]);
        const impFifo = importVaultMirror(core, vaultDir, { importNewPages: true });
        expect(
          impFifo.conflicts.some((c) => /non-regular|FIFO|special/i.test(c.reason)) ||
            (impFifo.pagesCreated ?? 0) === 0,
        ).toBe(true);
      }
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
    }

    // 6. Craft audit Undo guards + habit_entries batch payload summary
    core.setModuleConfig("habits", { globalMode: "enabled" });
    const tmpSpace = core.createSpace({ name: "Undo Guard Space", template: "life_area" });
    const tmpHab = core.createHabit({ spaceId: tmpSpace.space.id, title: "Temp Habit" });
    core.logHabit({ habitId: tmpHab.id, dateKey: "2026-12-22", completed: true });
    const logEv = core
      .listEvents({ limit: 10 })
      .find((e) => e.action === "habit.logged" && e.entityId === tmpHab.id);
    const tmpItem = core.createItem({ spaceId: tmpSpace.space.id, title: "Focus Target" });
    const tmpFocus = core.logManualFocusSession({
      spaceId: tmpSpace.space.id,
      itemId: tmpItem.id,
      actualMinutes: 20,
      dateKey: "2026-12-22",
    });
    core.deleteFocusSession(tmpFocus.id);
    const focusDelEv = core
      .listEvents({ limit: 10 })
      .find((e) => e.action === "focus.deleted" && e.entityId === tmpFocus.id);
    core.deleteSpace(tmpSpace.space.id);
    expect(() => core.undoEvent(logEv?.id ?? "")).toThrow(B4WorkError);
    expect(() => core.undoEvent(focusDelEv?.id ?? "")).toThrow(B4WorkError);

    // Verify listBatches summarizes habit_entries payloads instead of leaking full arrays
    const impJson = JSON.stringify(buildWorkspaceJsonExport(core));
    const dstBatch = new B4WorkCore(":memory:");
    try {
      const impRes = commitWorkspaceImport(dstBatch, { format: "b4work_json", content: impJson });
      const batches = dstBatch.listBatches({ limit: 5 });
      const impBatch = batches.find((b) => b.batchId === impRes.batchId);
      const habEntriesEv = impBatch?.events.find((e) => e.entityType === "habit_entries");
      if (habEntriesEv?.patchAfter && typeof habEntriesEv.patchAfter === "object") {
        expect("entryCount" in habEntriesEv.patchAfter).toBe(true);
        expect("entries" in habEntriesEv.patchAfter).toBe(false);
      }
    } finally {
      dstBatch.close();
    }
  });

  it("Wave 19.5b (Backend Re-Check NEW-MF-1..5 & NEW-SF-1..4): per_space cross-Space/Mirror guards, 250 KiB page re-read, GCD weekdays recurrence, direct DateKey checks & orphan Undo guards", () => {
    // 1. NEW-MF-4: Direct Core impossible dates rejected on logHabit, createPage, upsertDailyLog, createCycle, updateCycle
    const sp = core.createSpace({ name: "ReCheck Space", template: "life_area" });
    core.setModuleConfig("cycles", { spaceId: sp.space.id, enabled: true });
    const h = core.createHabit({ spaceId: sp.space.id, title: "Stretch" });
    expect(() => core.logHabit({ habitId: h.id, dateKey: "2026-02-31", completed: true })).toThrow(
      B4WorkError,
    );
    expect(() =>
      core.createPage({
        spaceId: sp.space.id,
        kind: "daily_log",
        dateKey: "2026-04-31",
        title: "Bad",
      }),
    ).toThrow(B4WorkError);
    expect(() => core.upsertDailyLog({ dateKey: "2026-02-29", contentMd: "bad" })).toThrow(
      B4WorkError,
    );
    expect(() =>
      core.createCycle({
        spaceId: sp.space.id,
        name: "Bad Cycle",
        startDate: "2026-02-31",
        endDate: "2026-03-05",
      }),
    ).toThrow(B4WorkError);
    const validCyc = core.createCycle({
      spaceId: sp.space.id,
      name: "Good Cycle",
      startDate: "2026-12-21",
      endDate: "2026-12-28",
    });
    expect(() => core.updateCycle(validCyc.id, { endDate: "2026-02-30" })).toThrow(B4WorkError);

    // 2. NEW-MF-1 & NEW-SF-4: per_space cross-Space page/habit move blocked, bootstrap.counts.pages matches countPages, Mirror records conflict without aborting valid item import
    const gPage = core.createPage({ spaceId: null, title: "Global Page", contentMd: "secret" });
    const sPage = core.createPage({ spaceId: sp.space.id, title: "Space Page", contentMd: "ok" });
    const gHab = core.createHabit({ spaceId: null, title: "Global Habit" });
    core.setModuleConfig("pages", { globalMode: "per_space" });
    core.setModuleConfig("pages", { spaceId: sp.space.id, enabled: true });
    core.setModuleConfig("habits", { globalMode: "per_space" });
    core.setModuleConfig("habits", { spaceId: sp.space.id, enabled: true });

    expect(core.getBootstrap().counts.pages).toBe(core.countPages());
    expect(core.countPages()).toBe(1);
    expect(() => core.updatePage(gPage.id, { spaceId: sp.space.id })).toThrow(B4WorkError);
    expect(() => core.updatePageWithRefactor(gPage.id, { spaceId: sp.space.id })).toThrow(
      B4WorkError,
    );
    expect(() => core.updateHabit(gHab.id, { title: "Hijacked" })).toThrow(B4WorkError);
    expect(() => core.updateHabit(gHab.id, { spaceId: sp.space.id })).toThrow(B4WorkError);

    // Mirror Phase 1 skips per_space global page as per-file conflict without aborting valid Space item!
    core.setModuleConfig("pages", { globalMode: "enabled" });
    const mirItem = core.createItem({ spaceId: sp.space.id, title: "Mirrored Valid Item" });
    const vaultDir = mkdtempSync(join(tmpdir(), "b4work-w195b-mir-"));
    try {
      exportVaultMirror(core, vaultDir);
      core.setModuleConfig("pages", { globalMode: "per_space" });
      core.setModuleConfig("pages", { spaceId: sp.space.id, enabled: true });
      const personalPagesDir = join(vaultDir, "Spaces", "personal", "Pages");
      const gPageFile = join(personalPagesDir, readdirSync(personalPagesDir)[0] ?? "");
      writeFileSync(gPageFile, `${readFileSync(gPageFile, "utf8")}\nEdited global\n`, "utf8");
      const itemsDir = join(vaultDir, "Spaces", sp.space.slug, "Items");
      const itFile = join(
        itemsDir,
        readdirSync(itemsDir).find((f) => f.includes("mirrored-valid")) ?? "",
      );
      writeFileSync(itFile, `${readFileSync(itFile, "utf8")}\nEdited item body\n`, "utf8");
      const impMixed = importVaultMirror(core, vaultDir);
      expect(impMixed.conflicts.some((c) => c.entityType === "page")).toBe(true);
      expect(impMixed.itemsUpdated).toBe(1);
      expect(core.getItem(mirItem.id)?.description).toContain("Edited item body");

      // 3. NEW-MF-2: Tracked 250 KiB page re-reads cleanly in Phase 3 without hitting MAX_NEW_PAGE_BYTES (200 KiB)
      const bigBody = "A".repeat(250 * 1024);
      const bigPage = core.createPage({
        spaceId: sp.space.id,
        title: "Big Spec",
        contentMd: bigBody,
      });
      exportVaultMirror(core, vaultDir);
      const spPagesDir = join(vaultDir, "Spaces", sp.space.slug, "Pages");
      const bigFile = join(
        spPagesDir,
        readdirSync(spPagesDir).find((f) => f.includes("big-spec")) ?? "",
      );
      writeFileSync(bigFile, `${readFileSync(bigFile, "utf8")}\nAppended line\n`, "utf8");
      const impBig = importVaultMirror(core, vaultDir);
      expect(impBig.pagesUpdated).toBe(1);
      expect(impBig.warnings ?? []).toEqual([]);
      expect(readFileSync(bigFile, "utf8")).toContain("b4work_version: 2");
      expect(core.getPage(bigPage.id)?.version).toBe(2);
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
    }

    // 4. NEW-MF-3: O(1) weekdays catch-up preserves exact phase for intervals 1..11 (including non-multiples of 5!)
    expect(
      computeNextOccurrenceDate(
        { frequency: "weekdays", interval: 3, from: "scheduled" },
        "2020-01-06",
        { minDateKey: "2020-01-31" },
      ),
    ).toBe("2020-02-04");
    expect(
      computeNextOccurrenceDate(
        { frequency: "weekdays", interval: 3, from: "scheduled" },
        "2020-01-06",
        { minDateKey: "2026-12-23" },
      ),
    ).toBe("2026-12-24");

    // 5. NEW-MF-5: Redoing habit.created / undoing habit.deleted / page.deleted / cycle.deleted after Space deletion throws CONFLICT
    const orphanSp = core.createSpace({ name: "Orphan Target", template: "life_area" });
    core.setModuleConfig("pages", { spaceId: orphanSp.space.id, enabled: true });
    core.setModuleConfig("habits", { spaceId: orphanSp.space.id, enabled: true });
    core.setModuleConfig("cycles", { spaceId: orphanSp.space.id, enabled: true });
    const oHab1 = core.createHabit({ spaceId: orphanSp.space.id, title: "Redo Created Habit" });
    const oHab1Ev = core
      .listEvents({ limit: 5 })
      .find((e) => e.action === "habit.created" && e.entityId === oHab1.id);
    const oHab1Undo = core.undoEvent(oHab1Ev?.id ?? "");
    const oHab2 = core.createHabit({ spaceId: orphanSp.space.id, title: "Undo Deleted Habit" });
    core.deleteHabit(oHab2.id);
    const oHab2DelEv = core
      .listEvents({ limit: 5 })
      .find((e) => e.action === "habit.deleted" && e.entityId === oHab2.id);
    const oPage = core.createPage({
      spaceId: orphanSp.space.id,
      title: "Undo Deleted Page",
      contentMd: "x",
    });
    core.deletePage(oPage.id);
    const oPageDelEv = core
      .listEvents({ limit: 5 })
      .find((e) => e.action === "page.deleted" && e.entityId === oPage.id);
    const oCyc = core.createCycle({
      spaceId: orphanSp.space.id,
      name: "Undo Deleted Cycle",
      startDate: "2026-12-21",
      endDate: "2026-12-28",
    });
    core.deleteCycle(oCyc.id);
    const oCycDelEv = core
      .listEvents({ limit: 5 })
      .find((e) => e.action === "cycle.deleted" && e.entityId === oCyc.id);

    core.deleteSpace(orphanSp.space.id);
    expect(() => core.undoEvent(oHab1Undo.id)).toThrow(B4WorkError);
    expect(() => core.undoEvent(oHab2DelEv?.id ?? "")).toThrow(B4WorkError);
    expect(() => core.undoEvent(oPageDelEv?.id ?? "")).toThrow(B4WorkError);
    expect(() => core.undoEvent(oCycDelEv?.id ?? "")).toThrow(B4WorkError);

    // 6. extractWikiLinks matches rewriteWikiLinks on blockquote fence exit
    const fenceExitMd = "> ```\n> [[Foo]]\n```\n[[Foo]]\n```";
    expect(extractWikiLinks(fenceExitMd)).toEqual([]);
    expect(rewriteWikiLinks(fenceExitMd, "Foo", "Bar").replacements).toBe(0);
    // Keep unused sPage referenced cleanly
    expect(sPage.spaceId).toBe(sp.space.id);
  });

  it("Off-site Backup Copy: detects cloud drives, validates target path, additively copies verified snapshots, omits host path from export, and auto-copies on daily_backup", async () => {
    const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "b4work-offsite-")));
    const dbDir = join(rootDir, "data");
    const fakeHome = join(rootDir, "home");
    const gdriveMyDrive = join(fakeHome, "Library", "CloudStorage", "GoogleDrive-user", "My Drive");
    const oneDriveDir = join(fakeHome, "Library", "CloudStorage", "OneDrive-Org");
    const icloudDir = join(fakeHome, "Library", "Mobile Documents", "com~apple~CloudDocs");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(join(gdriveMyDrive, "Projects", "b4work-backups"), { recursive: true });
    mkdirSync(oneDriveDir, { recursive: true });
    mkdirSync(icloudDir, { recursive: true });

    const dbPath = join(dbDir, "state.sqlite");
    const fileCore = new B4WorkCore(dbPath);
    try {
      // 1. Auto-detects Google Drive (preferring existing Projects/b4work-backups), OneDrive & iCloud
      const detected = detectCloudBackupDestinations({ homeDir: fakeHome, platform: "darwin" });
      expect(detected.map((d) => d.kind)).toEqual(["google_drive", "onedrive", "icloud"]);
      expect(detected[0]?.path).toBe(join(gdriveMyDrive, "Projects", "b4work-backups"));

      // 2. Security: agents cannot configure off-site backup folder; B4Work's own data/backups dir is rejected
      const targetDir = join(gdriveMyDrive, "Projects", "b4work-backups");
      expect(() =>
        fileCore.setBackupOffsiteConfig(
          { dir: targetDir },
          { actor: { type: "agent", id: "bot" } },
        ),
      ).toThrow(B4WorkError);
      expect(() => fileCore.setBackupOffsiteConfig({ dir: dbDir })).toThrow(B4WorkError);
      expect(() => fileCore.setBackupOffsiteConfig({ dir: join(dbDir, "backups") })).toThrow(
        B4WorkError,
      );

      // 3. Configure target & verify host path is omitted from portable JSON v2 export
      const saved = fileCore.setBackupOffsiteConfig({ dir: targetDir, autoCopy: true });
      expect(saved.dir).toBe(targetDir);
      const exported = buildWorkspaceJsonExport(fileCore);
      expect("backup_offsite_config" in exported.appState).toBe(false);

      // 4. Create snapshot and sync additively; second sync skips unchanged file
      const computerDir = join(targetDir, saved.computerName ?? "");
      const snap = createSqliteBackup(fileCore);
      const firstSync = await syncBackupsToOffsiteDir(fileCore, { homeDir: fakeHome });
      expect(firstSync.copied).toEqual([snap.filename]);
      expect(firstSync.failed).toEqual([]);
      expect(existsSync(join(computerDir, snap.filename))).toBe(true);

      const secondSync = await syncBackupsToOffsiteDir(fileCore, { homeDir: fakeHome });
      expect(secondSync.copied).toEqual([]);
      expect(secondSync.skipped).toEqual([snap.filename]);

      // 5. Status reports synced snapshot cleanly
      const status = getBackupOffsiteStatus(fileCore, { homeDir: fakeHome, platform: "darwin" });
      expect(status.destinationAccessible).toBe(true);
      expect(status.syncedCount).toBe(1);
      expect(status.syncedFilenames).toEqual([snap.filename]);

      // 6. Symlink in destination is refused (never overwritten); non-SQLite invalid files are
      // ignored by off-site sync, while a corrupt SQLite file with a valid header fails verification
      const invalidNonSqlite = "b4work-2026-12-22-000000.sqlite";
      writeFileSync(join(dbDir, "backups", invalidNonSqlite), "not-a-sqlite-db", "utf8");
      const corruptSqliteName = "b4work-2026-12-22-000001.sqlite";
      writeFileSync(
        join(dbDir, "backups", corruptSqliteName),
        Buffer.concat([Buffer.from("SQLite format 3\0", "ascii"), Buffer.alloc(4080, 0xff)]),
      );
      const symlinkName = "b4work-2026-12-22-000002.sqlite";
      const snap2 = createSqliteBackup(fileCore);
      symlinkSync(join(rootDir, "nowhere.sqlite"), join(computerDir, snap2.filename));
      const guardSync = await syncBackupsToOffsiteDir(fileCore, { homeDir: fakeHome });
      expect(guardSync.copied).not.toContain(invalidNonSqlite);
      expect(guardSync.failed.some((f) => f.filename === invalidNonSqlite)).toBe(false);
      expect(existsSync(join(computerDir, invalidNonSqlite))).toBe(false);
      expect(guardSync.failed.some((f) => f.filename === corruptSqliteName)).toBe(true);
      expect(guardSync.failed.some((f) => f.filename === snap2.filename)).toBe(true);
      expect(existsSync(join(computerDir, symlinkName))).toBe(false);
      unlinkSync(join(dbDir, "backups", invalidNonSqlite));
      unlinkSync(join(dbDir, "backups", corruptSqliteName));
      unlinkSync(join(computerDir, snap2.filename));

      // 7. Unmounted cloud drive refuses to silently create a fake CloudStorage mount folder
      const missingDriveDir = join(
        fakeHome,
        "Library",
        "CloudStorage",
        "GoogleDrive-unmounted",
        "My Drive",
        "B4Work Backups",
      );
      await expect(
        syncBackupsToOffsiteDir(fileCore, { targetDir: missingDriveDir, homeDir: fakeHome }),
      ).rejects.toThrow(B4WorkError);
      expect(existsSync(join(fakeHome, "Library", "CloudStorage", "GoogleDrive-unmounted"))).toBe(
        false,
      );

      // 8. Running daily_backup routine auto-copies the new snapshot off-site
      const { run } = await fileCore.runRoutine("routine-daily-backup", { manual: true });
      expect(run.status).toBe("ok");
      expect(run.summary).toContain("and copied it to your other folder");
      const afterRoutine = getBackupOffsiteStatus(fileCore, {
        homeDir: fakeHome,
        platform: "darwin",
      });
      expect(afterRoutine.syncedCount).toBe(afterRoutine.totalLocalCount);
    } finally {
      fileCore.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
