import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addFile,
  B4WorkCore,
  CommandRegistry,
  createSqliteBackup,
  deleteOlderLocalBackups,
  findFile,
  listBackups,
  scrubSqliteStorage,
  syncBackupsToOffsiteDir,
  verifySqliteBackup,
  withSecureDelete,
} from "../index.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

function countSecretHitsInDb(core: B4WorkCore, secret: string): number {
  const like = `%${secret}%`;
  const checks: Array<{ sql: string; params: string[] }> = [
    {
      sql: "SELECT COUNT(*) AS cnt FROM items WHERE title LIKE ? OR description LIKE ? OR waiting_note LIKE ? OR fields_json LIKE ? OR meta_json LIKE ?",
      params: [like, like, like, like, like],
    },
    { sql: "SELECT COUNT(*) AS cnt FROM item_comments WHERE body LIKE ?", params: [like] },
    {
      sql: "SELECT COUNT(*) AS cnt FROM pages WHERE title LIKE ? OR content_md LIKE ?",
      params: [like, like],
    },
    {
      sql: "SELECT COUNT(*) AS cnt FROM page_revisions WHERE title LIKE ? OR content_md LIKE ?",
      params: [like, like],
    },
    {
      sql: "SELECT COUNT(*) AS cnt FROM spaces WHERE name LIKE ? OR description LIKE ? OR settings_json LIKE ?",
      params: [like, like, like],
    },
    {
      sql: "SELECT COUNT(*) AS cnt FROM habits WHERE title LIKE ? OR description LIKE ?",
      params: [like, like],
    },
    { sql: "SELECT COUNT(*) AS cnt FROM habit_entries WHERE note LIKE ?", params: [like] },
    {
      sql: "SELECT COUNT(*) AS cnt FROM cycles WHERE name LIKE ? OR description LIKE ?",
      params: [like, like],
    },
    {
      sql: "SELECT COUNT(*) AS cnt FROM focus_sessions WHERE label LIKE ? OR note LIKE ?",
      params: [like, like],
    },
    {
      sql: "SELECT COUNT(*) AS cnt FROM proposals WHERE title LIKE ? OR payload_json LIKE ? OR result_json LIKE ?",
      params: [like, like, like],
    },
    {
      sql: "SELECT COUNT(*) AS cnt FROM event_log WHERE summary LIKE ? OR patch_before_json LIKE ? OR patch_after_json LIKE ?",
      params: [like, like, like],
    },
  ];

  let total = 0;
  for (const { sql, params } of checks) {
    const row = core.conn.db.prepare(sql).get(...params) as { cnt: number };
    total += row.cnt;
  }
  return total;
}

describe("Permanent purge, history redaction, and local backup cleanup (#74)", () => {
  let dir: string;
  let dbPath: string;
  let core: B4WorkCore;
  let now: Date;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-purge-74-"));
    dbPath = join(dir, "data", "state.sqlite");
    now = new Date("2026-12-26T12:00:00.000Z");
    core = new B4WorkCore(dbPath, { clock: () => now });
  });

  afterEach(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("Scenario 1: redacting an edited notes history event erases plum-tart-4821 everywhere while preserving seq and blocking Undo", () => {
    const item = core.createItem({
      title: "Router setup",
      description: "The login is admin / plum-tart-4821",
    });
    core.updateItem(item.id, { description: "The login is in the safe." });

    const [editEvent] = core.listEvents({ limit: 1 });
    expect(editEvent).toBeDefined();
    expect(editEvent?.action).toBe("item.updated");
    const originalSeq = editEvent?.seq;

    const result = core.redactEvent(editEvent?.id ?? "");

    // Row, seq, action, entity, and actor stay intact; details are wiped cleanly.
    expect(result.event.id).toBe(editEvent?.id);
    expect(result.event.seq).toBe(originalSeq);
    expect(result.event.action).toBe("item.updated");
    expect(result.event.entityId).toBe(item.id);
    expect(result.event.summary).toBe("Notes changed");
    expect(result.event.redacted).toBe(true);
    expect(result.event.undoable).toBe(false);
    expect(result.event.patchBefore).toBeNull();
    expect(result.event.patchAfter).toBeNull();

    // Zero trace of the secret in every SQL table, FTS index, History, item timeline, and raw DB file!
    expect(countSecretHitsInDb(core, "plum-tart-4821")).toBe(0);
    expect(
      core.conn.db.prepare("SELECT rowid FROM items_fts WHERE items_fts MATCH 'plum'").all(),
    ).toEqual([]);
    expect(JSON.stringify(core.listHistory({ limit: 50 }))).not.toContain("plum-tart-4821");
    expect(JSON.stringify(core.getItemTimeline(item.id))).not.toContain("plum-tart-4821");
    expect(readFileSync(dbPath).includes(Buffer.from("plum-tart-4821"))).toBe(false);

    // WAL mode stays intact after compaction.
    const modeRow = core.conn.db.prepare("PRAGMA journal_mode;").get() as { journal_mode: string };
    expect(modeRow.journal_mode.toLowerCase()).toBe("wal");

    // Undo refuses cleanly on a redacted event, and double-redact returns CONFLICT.
    expect(() => core.undoEvent(editEvent?.id ?? "")).toThrow(/removed from history/i);
    expect(() => core.undoChange(editEvent?.id ?? "")).toThrow(/removed from history/i);
    expect(() => core.redactEvent(editEvent?.id ?? "")).toThrow(/already removed/i);

    // Global undo skips the redacted edit event rather than getting stuck.
    const globalUndo = core.undoLatestUserAction();
    expect(globalUndo?.events[0]?.undoesSeq).not.toBe(originalSeq);
  });

  it("redacts page history events and removes older page versions cleanly", () => {
    const page = core.createPage({
      title: "Server notes",
      contentMd: "Password is plum-tart-4821",
    });
    now = new Date("2026-12-26T12:15:00.000Z");
    core.updatePage(page.id, { contentMd: "Password is in the safe." });

    const [editEvent] = core.listEvents({ limit: 1 });
    expect(editEvent?.action).toBe("page.updated");

    const redacted = core.redactEvent(editEvent?.id ?? "");
    expect(redacted.event.summary).toBe("Content changed");
    expect(redacted.event.redacted).toBe(true);
    expect(countSecretHitsInDb(core, "plum-tart-4821")).toBe(0);
    expect(
      core.conn.db.prepare("SELECT rowid FROM pages_fts WHERE pages_fts MATCH 'plum'").all(),
    ).toEqual([]);
    expect(core.listPageRevisions(page.id)).toHaveLength(1);
    expect(core.listPageRevisions(page.id)[0]?.contentMd).toBe("Password is in the safe.");

    // Create another version and verify explicit deletePageRevision works on older versions only
    now = new Date("2026-12-26T12:30:00.000Z");
    const extraFile = addFile(core, { name: "old-rev.txt", content: bytes("old rev content") });
    core.updatePage(page.id, { contentMd: `Draft with [old-rev.txt](${extraFile.address})` });
    now = new Date("2026-12-26T12:45:00.000Z");
    core.updatePage(page.id, { contentMd: "Final clean version" });

    const revisions = core.listPageRevisions(page.id);
    expect(revisions.length).toBeGreaterThanOrEqual(2);
    const currentRev = revisions[0];
    const olderRev = revisions[1];
    expect(currentRev).toBeDefined();
    expect(olderRev).toBeDefined();

    // Cannot remove current version
    expect(() => core.deletePageRevision(page.id, currentRev?.id ?? "")).toThrow(
      /current version/i,
    );

    // Removing older version deletes it cleanly
    const delRev = core.deletePageRevision(page.id, olderRev?.id ?? "");
    expect(delRev.deleted).toBe(true);
    expect(core.listPageRevisions(page.id).some((r) => r.id === olderRev?.id)).toBe(false);
  });

  it("Scenario 2: purgeFromTrash completely removes a deleted item, subtask, comments, focus sessions, proposals, events, and FTS hits", () => {
    const { space } = core.createSpace({ name: "Home", template: "project" });
    const item = core.createItem({
      spaceId: space.id,
      title: "Front door code 918244",
      description: "Pin is doorcode-918244",
    });
    const subtask = core.createItem({
      spaceId: space.id,
      parentId: item.id,
      title: "Reset keypad doorcode-918244",
    });
    core.createItemComment({
      itemId: item.id,
      kind: "note",
      body: "Confirmed keypad doorcode-918244 works",
    });
    const focus = core.startFocusSession({
      itemId: item.id,
      label: "Check doorcode-918244",
      plannedMinutes: 25,
    });
    core.completeFocusSession({ id: focus.id, actualMinutes: 5, note: "doorcode-918244 done" });
    core.togglePin({ entityType: "item", id: item.id });

    const commands = new CommandRegistry(core);
    core.submitProposal(
      {
        kind: "command",
        commandId: "items.update",
        title: "Update doorcode-918244",
        payload: { id: item.id, priority: "high" },
        requestedBy: "codex",
      },
      (proposal, opts) => commands.execute(proposal.commandId, proposal.payload, opts),
    );

    // Active item cannot be purged before moving to Trash
    expect(() => core.purgeFromTrash({ entityType: "item", id: item.id })).toThrow(/Trash/i);

    core.deleteItem(item.id);
    const purged = core.purgeFromTrash({ entityType: "item", id: item.id });
    expect(purged.entityType).toBe("item");
    expect(purged.id).toBe(item.id);
    expect(purged.purgedSubtaskCount).toBe(1);

    // Zero occurrences anywhere in DB, FTS tables, Trash, History, or raw SQLite bytes!
    expect(countSecretHitsInDb(core, "918244")).toBe(0);
    expect(countSecretHitsInDb(core, "doorcode")).toBe(0);
    expect(
      core.conn.db.prepare("SELECT rowid FROM items_fts WHERE items_fts MATCH 'doorcode'").all(),
    ).toEqual([]);
    expect(
      core.conn.db
        .prepare("SELECT rowid FROM item_comments_fts WHERE item_comments_fts MATCH 'doorcode'")
        .all(),
    ).toEqual([]);
    expect(core.listTrash()).toEqual([]);
    expect(
      core.conn.db.prepare("SELECT id FROM items WHERE id = ?").get(subtask.id),
    ).toBeUndefined();
    expect(readFileSync(dbPath).includes(Buffer.from("doorcode-918244"))).toBe(false);
  });

  it("purges deleted pages, habits, cycles, and entire deleted Spaces cleanly without FK errors", () => {
    const { space } = core.createSpace({
      name: "Secret Client Space",
      description: "client-secret-7731",
      template: "project",
    });
    core.setModuleConfig("habits", { enabled: true, spaceId: space.id });
    core.updateSpace(space.id, { settings: { agentInstructions: "client-secret-7731 rules" } });
    const page = core.createPage({
      spaceId: space.id,
      title: "Private Doc",
      contentMd: "page-secret-5501",
    });
    now = new Date("2026-12-26T12:15:00.000Z");
    core.updatePage(page.id, { contentMd: "page-secret-5501 updated" });
    core.deletePage(page.id);
    core.purgeFromTrash({ entityType: "page", id: page.id });
    expect(countSecretHitsInDb(core, "page-secret-5501")).toBe(0);
    expect(
      core.conn.db.prepare("SELECT rowid FROM pages_fts WHERE pages_fts MATCH '5501'").all(),
    ).toEqual([]);

    const habit = core.createHabit({
      spaceId: space.id,
      title: "Private habit-secret-6602",
    });
    core.logHabit({
      habitId: habit.id,
      dateKey: "2026-12-26",
      completed: true,
      note: "habit-secret-6602",
    });
    core.deleteHabit(habit.id);
    core.purgeFromTrash({ entityType: "habit", id: habit.id });
    expect(countSecretHitsInDb(core, "habit-secret-6602")).toBe(0);

    const cycle = core.createCycle({
      spaceId: space.id,
      name: "Cycle cycle-secret-8803",
      startDate: "2026-12-20",
      endDate: "2026-12-27",
    });
    const spaceItem = core.createItem({
      spaceId: space.id,
      cycleId: cycle.id,
      title: "In client-secret-7731 space",
      description: "Contains client-secret-7731",
    });
    core.createItemComment({
      itemId: spaceItem.id,
      kind: "note",
      body: "Comment client-secret-7731",
    });
    core.deleteCycle(cycle.id);
    core.purgeFromTrash({ entityType: "cycle", id: cycle.id });
    expect(countSecretHitsInDb(core, "cycle-secret-8803")).toBe(0);

    // Create a page and habit inside the space before deleting and purging the whole Space
    core.createPage({ spaceId: space.id, title: "Space page", contentMd: "client-secret-7731" });
    core.createHabit({ spaceId: space.id, title: "Space habit client-secret-7731" });
    core.deleteSpace(space.id);
    core.purgeFromTrash({ entityType: "space", id: space.id });

    expect(countSecretHitsInDb(core, "client-secret-7731")).toBe(0);
    expect(
      core.conn.db.prepare("SELECT id FROM spaces WHERE id = ?").get(space.id),
    ).toBeUndefined();
    expect(readFileSync(dbPath).includes(Buffer.from("client-secret-7731"))).toBe(false);
  });

  it("Scenario 3: purgeFromTrash deletes unreferenced scan.txt from disk while preserving files still referenced elsewhere", () => {
    const scan = addFile(core, { name: "scan.txt", content: bytes("passport scan payload") });
    const shared = addFile(core, { name: "shared.txt", content: bytes("shared handbook") });
    const keep = addFile(core, { name: "keep.txt", content: bytes("still needed") });

    const itemA = core.createItem({
      title: "Passport check",
      description: `See [scan.txt](${scan.address}) and [shared.txt](${shared.address})`,
    });
    core.createItem({
      title: "Keep these files",
      description: `Keep [keep.txt](${keep.address}) and [shared.txt](${shared.address})`,
    });

    // Remove the links from item A's notes, then delete item A (exact Issue #74 flow!)
    core.updateItem(itemA.id, { description: "Removed links" });
    core.deleteItem(itemA.id);

    // Before purge, scan.txt is still on disk (referenced in item A's history)
    expect(findFile(core.filesDir, scan.address)).not.toBeNull();

    const purged = core.purgeFromTrash({ entityType: "item", id: itemA.id });
    expect(purged.deletedFiles).toHaveLength(1);
    expect(findFile(core.filesDir, scan.address)).toBeNull();
    expect(findFile(core.filesDir, keep.address)).not.toBeNull();
    expect(findFile(core.filesDir, shared.address)).not.toBeNull();
  });

  it("cleans up now-unreferenced uploaded files after redacting history events", () => {
    const secretFile = addFile(core, { name: "secret.txt", content: bytes("redacted file") });
    const item = core.createItem({
      title: "Attachment test",
      description: `See [secret.txt](${secretFile.address})`,
    });
    core.updateItem(item.id, { description: "Link removed" });
    const [editEvent] = core.listEvents({ limit: 1 });
    expect(findFile(core.filesDir, secretFile.address)).not.toBeNull();

    const redacted = core.redactEvent(editEvent?.id ?? "");
    expect(redacted.deletedFiles).toHaveLength(1);
    expect(findFile(core.filesDir, secretFile.address)).toBeNull();
  });

  it("returns local & offsite backup awareness and deletes earlier local backups safely without touching offsite copies or escaping backups dir", async () => {
    const offsiteDir = join(dir, "offsite-copies");
    mkdirSync(offsiteDir, { recursive: true });
    const offsiteConfig = core.setBackupOffsiteConfig({ dir: offsiteDir, autoCopy: true });
    const offsiteComputerDir = join(offsiteDir, offsiteConfig.computerName ?? "");

    const item = core.createItem({
      title: "Secret backup test",
      description: "backup-secret-3319",
    });

    now = new Date("2026-12-26T10:00:00.000Z");
    const b1 = createSqliteBackup(core);
    now = new Date("2026-12-26T11:00:00.000Z");
    const b2 = createSqliteBackup(core);
    await syncBackupsToOffsiteDir(core);

    now = new Date("2026-12-26T12:00:00.000Z");
    core.deleteItem(item.id);
    const purged = core.purgeFromTrash({ entityType: "item", id: item.id });

    expect(purged.localBackups.map((b) => b.filename).sort()).toEqual(
      [b1.filename, b2.filename].sort(),
    );
    expect(purged.offsiteBackupDir).toBe(realpathSync(offsiteDir));

    // Path traversal is strictly rejected before deleting anything
    expect(() => deleteOlderLocalBackups(core, { filenames: ["../state.sqlite"] })).toThrow(
      /Invalid backup filename/i,
    );
    expect(existsSync(dbPath)).toBe(true);
    expect(listBackups(dbPath)).toHaveLength(2);

    // Delete earlier local backups while creating a fresh clean backup first
    now = new Date("2026-12-26T12:05:00.000Z");
    const cleanup = deleteOlderLocalBackups(core, {
      filenames: purged.localBackups.map((b) => b.filename),
      createFreshBackup: true,
    });
    expect(cleanup.deletedCount).toBe(2);
    expect(cleanup.deletedFilenames.sort()).toEqual([b1.filename, b2.filename].sort());
    expect(cleanup.freshBackup).not.toBeNull();
    expect(cleanup.remainingBackups).toHaveLength(1);
    expect(cleanup.remainingBackups[0]?.filename).toBe(cleanup.freshBackup?.filename);

    // The fresh backup is valid and contains ZERO trace of the purged secret!
    const freshPath = join(dir, "data", "backups", cleanup.freshBackup?.filename ?? "");
    expect(verifySqliteBackup(freshPath).ok).toBe(true);
    expect(readFileSync(freshPath).includes(Buffer.from("backup-secret-3319"))).toBe(false);

    // Off-site copies were NEVER deleted by B4Work!
    expect(existsSync(join(offsiteComputerDir, b1.filename))).toBe(true);
    expect(existsSync(join(offsiteComputerDir, b2.filename))).toBe(true);
  });

  it("blocks agent actors at the core layer for purgeFromTrash, redactEvent, and deletePageRevision", () => {
    const item = core.createItem({ title: "Agent blocked item" });
    const [ev] = core.listEvents({ limit: 1 });
    core.deleteItem(item.id);

    const page = core.createPage({ title: "Agent blocked page", contentMd: "v1" });
    now = new Date("2026-12-26T12:20:00.000Z");
    core.updatePage(page.id, { contentMd: "v2" });
    const olderRev = core.listPageRevisions(page.id)[1];

    const agentOpts = { actor: { type: "agent", id: "codex" } } as const;
    expect(() => core.purgeFromTrash({ entityType: "item", id: item.id }, agentOpts)).toThrow(
      /Only a human user/i,
    );
    expect(() => core.redactEvent(ev?.id ?? "", agentOpts)).toThrow(/Only a human user/i);
    expect(() => core.deletePageRevision(page.id, olderRev?.id ?? "", agentOpts)).toThrow(
      /Only a human user/i,
    );
  });

  it("erases page_revisions on page.created (even with 1ms tick), patchAfter edits, and event.undone while keeping live revision", () => {
    // Use an auto-ticking clock (+1ms per call) so page_revisions.created_at !== event_log.created_at
    let tickMs = Date.parse("2026-12-26T12:00:00.000Z");
    const tickDir = mkdtempSync(join(tmpdir(), "b4work-purge-tick-"));
    const tickDbPath = join(tickDir, "data", "state.sqlite");
    const tickCore = new B4WorkCore(tickDbPath, {
      clock: () => {
        tickMs += 1;
        return new Date(tickMs);
      },
    });
    try {
      // 1. Redacting page.created deletes rev version 1 even when created_at drifted by 1ms
      const p1 = tickCore.createPage({
        title: "Tick page",
        contentMd: "Created secret tick-secret-101",
      });
      tickCore.updatePage(p1.id, { contentMd: "Clean version 2" });
      const p1CreatedEv = tickCore
        .listEvents({ limit: 20 })
        .find((e) => e.entityId === p1.id && e.action === "page.created");
      expect(p1CreatedEv).toBeDefined();
      tickCore.redactEvent(p1CreatedEv?.id ?? "");
      expect(tickCore.listPageRevisions(p1.id).map((r) => r.contentMd)).toEqual([
        "Clean version 2",
      ]);
      expect(
        tickCore.conn.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM page_revisions WHERE content_md LIKE '%tick-secret-101%'",
          )
          .get(),
      ).toEqual({ cnt: 0 });

      // 2. Redacting a middle edit whose secret lives in patchAfter deletes that historical revision
      const p2 = tickCore.createPage({ title: "Middle page", contentMd: "Clean v1" });
      tickCore.updatePage(p2.id, { contentMd: "Middle secret mid-secret-202" });
      const midEv = tickCore.listEvents({ limit: 1 })[0];
      tickCore.updatePage(p2.id, { contentMd: "Clean v3" });
      expect(midEv?.action).toBe("page.updated");
      tickCore.redactEvent(midEv?.id ?? "");
      expect(
        tickCore.listPageRevisions(p2.id).some((r) => r.contentMd.includes("mid-secret-202")),
      ).toBe(false);
      expect(tickCore.listPageRevisions(p2.id)[0]?.contentMd).toBe("Clean v3");
      expect(
        tickCore.conn.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM page_revisions WHERE content_md LIKE '%mid-secret-202%'",
          )
          .get(),
      ).toEqual({ cnt: 0 });

      // 3. Redacting an event.undone row for a page also erases historical revisions holding the secret
      const p3 = tickCore.createPage({ title: "Undo page", contentMd: "Undo secret undo-rev-303" });
      tickCore.updatePage(p3.id, { contentMd: "Cleaned v2" });
      const editEv = tickCore.listEvents({ limit: 1 })[0];
      const undoEv = tickCore.undoEvent(editEv?.id ?? ""); // v3 back to secret
      tickCore.undoEvent(undoEv.id); // v4 back to clean (live revision)
      tickCore.redactEvent(undoEv.id);
      expect(tickCore.listPageRevisions(p3.id).map((r) => r.contentMd)).toEqual([
        "Cleaned v2",
        "Cleaned v2",
      ]);
      expect(countSecretHitsInDb(tickCore, "undo-rev-303")).toBe(0);
      expect(readFileSync(tickDbPath).includes(Buffer.from("undo-rev-303"))).toBe(false);
    } finally {
      tickCore.close();
      rmSync(tickDir, { recursive: true, force: true });
    }
  });

  it("hard-deletes soft-deleted item_comments and focus_sessions when redacting any comment or focus_session event", () => {
    const item = core.createItem({ title: "Comment & focus target" });

    // Soft-delete comment via deleteItemComment, then redact comment.deleted (not comment.created!)
    const c1 = core.createItemComment({
      itemId: item.id,
      kind: "note",
      body: "Deleted comment secret comment-del-401",
    });
    core.deleteItemComment(c1.id, item.id);
    const [delCommentEv] = core.listEvents({ limit: 1 });
    expect(delCommentEv?.action).toBe("comment.deleted");
    core.redactEvent(delCommentEv?.id ?? "");
    expect(
      core.conn.db.prepare("SELECT id FROM item_comments WHERE id = ?").get(c1.id),
    ).toBeUndefined();
    expect(
      core.conn.db
        .prepare("SELECT rowid FROM item_comments_fts WHERE item_comments_fts MATCH '401'")
        .all(),
    ).toEqual([]);

    // Soft-delete comment via undoEvent (event.undone), then redact event.undone
    const c2 = core.createItemComment({
      itemId: item.id,
      kind: "note",
      body: "Undone comment secret comment-undo-402",
    });
    const [c2CreatedEv] = core.listEvents({ limit: 1 });
    const c2UndoEv = core.undoEvent(c2CreatedEv?.id ?? "");
    core.redactEvent(c2UndoEv.id);
    expect(
      core.conn.db.prepare("SELECT id FROM item_comments WHERE id = ?").get(c2.id),
    ).toBeUndefined();
    expect(
      core.conn.db
        .prepare("SELECT rowid FROM item_comments_fts WHERE item_comments_fts MATCH '402'")
        .all(),
    ).toEqual([]);

    // Soft-delete focus session, then redact focus.deleted
    const f1 = core.logManualFocusSession({
      itemId: item.id,
      label: "Focus secret focus-del-403",
      actualMinutes: 20,
      dateKey: "2026-12-26",
      note: "Private note focus-del-403",
    });
    core.deleteFocusSession(f1.id);
    const [delFocusEv] = core.listEvents({ limit: 1 });
    expect(delFocusEv?.action).toBe("focus.deleted");
    core.redactEvent(delFocusEv?.id ?? "");
    expect(
      core.conn.db.prepare("SELECT id FROM focus_sessions WHERE id = ?").get(f1.id),
    ).toBeUndefined();
  });

  it("scrubs paired event.undone rows, space.created settings, item.created meta, and all 6 newly covered snapshot entity types", () => {
    // 1. Paired event.undone rows (both directions: redacting original scrubs undo+redo; redacting undo scrubs original)
    const itemA = core.createItem({ title: "Pair A", description: "Clean start" });
    core.updateItem(itemA.id, { description: "Oops pair-secret-501" });
    const [editA] = core.listEvents({ limit: 1 });
    const undoA = core.undoEvent(editA?.id ?? "");
    expect(countSecretHitsInDb(core, "pair-secret-501")).toBeGreaterThan(0);
    core.redactEvent(editA?.id ?? "");
    expect(countSecretHitsInDb(core, "pair-secret-501")).toBe(0);
    const undoARow = core.listEvents({ limit: 20 }).find((e) => e.id === undoA.id);
    expect(undoARow?.redacted).toBe(true);

    const itemB = core.createItem({ title: "Pair B", description: "Initial pair-secret-502" });
    core.updateItem(itemB.id, { description: "Cleaned B" });
    const [editB] = core.listEvents({ limit: 1 });
    const undoB = core.undoEvent(editB?.id ?? "");
    core.undoEvent(undoB.id); // redo back to "Cleaned B"
    core.redactEvent(undoB.id);
    expect(countSecretHitsInDb(core, "pair-secret-502")).toBe(0);

    // 2. space.created settings key-by-key scrubbing (retaining non-secret keys like itemTemplates)
    const { space } = core.createSpace({
      name: "Settings Space",
      template: "project",
      instructions: "Secret space-settings-503",
      templates: [
        {
          name: "Keep me",
          title: "Keep template",
          description: "Safe",
          subtasks: [],
        },
      ],
    });
    core.updateSpace(space.id, { settings: { agentInstructions: "Clean instructions" } });
    const [spaceUpdEv] = core.listEvents({ limit: 1 });
    core.redactEvent(spaceUpdEv?.id ?? "");
    expect(countSecretHitsInDb(core, "space-settings-503")).toBe(0);
    // Non-secret itemTemplates stayed intact in live space and creation snapshot
    expect(core.getSpace(space.id)?.settings.itemTemplates).toHaveLength(1);

    // 3. item.created meta key-by-key scrubbing even after another meta key changes
    const metaItem = core.createItem({
      spaceId: space.id,
      title: "Meta item",
      meta: {
        links: [{ id: "lnk1", url: "https://example.com/meta-secret-504", kind: "url" }],
        startTime: "09:30",
      },
    });
    core.updateItem(metaItem.id, {
      meta: {
        links: [{ id: "lnk1", url: "https://example.com/meta-secret-504", kind: "url" }],
        startTime: "10:00",
      },
    });
    core.updateItem(metaItem.id, { meta: { links: [], startTime: "10:00" } });
    const [metaClearEv] = core.listEvents({ limit: 1 });
    // Also redact the intermediate update that kept the secret link
    const intermediateMetaEv = core
      .listEvents({ limit: 10 })
      .find(
        (e) =>
          e.entityId === metaItem.id && e.action === "item.updated" && e.id !== metaClearEv?.id,
      );
    core.redactEvent(metaClearEv?.id ?? "");
    if (intermediateMetaEv) core.redactEvent(intermediateMetaEv.id);
    expect(countSecretHitsInDb(core, "meta-secret-504")).toBe(0);

    // 4. All 6 newly covered snapshot entity types:
    // 4a. focus_session (focus.started + focus.logged_manual)
    const startedFocus = core.startFocusSession({
      spaceId: space.id,
      label: "Started focus-snap-601",
      plannedMinutes: 25,
    });
    core.completeFocusSession({ id: startedFocus.id, actualMinutes: 10 });
    core.updateFocusSession(startedFocus.id, { label: "Clean focus" });
    const [focusStartedUpdEv] = core.listEvents({ limit: 1 });
    const focusCompletedEv = core
      .listEvents({ limit: 10 })
      .find((e) => e.entityId === startedFocus.id && e.action === "focus.completed");
    core.redactEvent(focusStartedUpdEv?.id ?? "");
    if (focusCompletedEv) core.redactEvent(focusCompletedEv.id);
    expect(countSecretHitsInDb(core, "focus-snap-601")).toBe(0);

    const manualFocus = core.logManualFocusSession({
      spaceId: space.id,
      label: "Manual focus-snap-602",
      actualMinutes: 15,
      dateKey: "2026-12-26",
      note: "Note focus-snap-602",
    });
    core.updateFocusSession(manualFocus.id, { label: "Clean manual", note: "Clean note" });
    core.redactEvent(core.listEvents({ limit: 1 })[0]?.id ?? "");
    expect(countSecretHitsInDb(core, "focus-snap-602")).toBe(0);

    // 4b. page_template
    const tpl = core.createUserPageTemplate({
      name: "Tpl snap-603",
      contentMd: "Body snap-603",
    });
    core.updateUserPageTemplate(tpl.id, { name: "Clean Tpl", contentMd: "Clean body" });
    core.redactEvent(core.listEvents({ limit: 1 })[0]?.id ?? "");
    expect(countSecretHitsInDb(core, "snap-603")).toBe(0);

    // 4c. smart_view
    const view = core.createSmartView({
      name: "View snap-604",
      filter: { spaceId: space.id, blockedState: "all", dueWindow: "any", includeCompleted: false },
    });
    core.updateSmartView(view.id, { name: "Clean View" });
    core.redactEvent(core.listEvents({ limit: 1 })[0]?.id ?? "");
    expect(countSecretHitsInDb(core, "snap-604")).toBe(0);

    // 4d. label
    const lbl = core.createLabel({ spaceId: space.id, name: "label-snap-605", color: "#10b981" });
    core.updateLabel(lbl.id, { name: "clean-label" });
    core.redactEvent(core.listEvents({ limit: 1 })[0]?.id ?? "");
    expect(countSecretHitsInDb(core, "label-snap-605")).toBe(0);

    // 4e. field_def
    const fd = core.createFieldDefinition({
      spaceId: space.id,
      label: "Field snap-606",
      type: "select",
      options: ["opt-snap-606"],
    });
    core.updateFieldDefinition(fd.id, { label: "Clean Field", options: ["clean-opt"] });
    core.redactEvent(core.listEvents({ limit: 1 })[0]?.id ?? "");
    expect(countSecretHitsInDb(core, "snap-606")).toBe(0);

    // 4f. status
    const st = core.createStatus({
      spaceId: space.id,
      name: "Status snap-607",
      group: "todo",
      color: "#6366f1",
    });
    core.updateStatus(st.id, { name: "Clean Status" });
    core.redactEvent(core.listEvents({ limit: 1 })[0]?.id ?? "");
    expect(countSecretHitsInDb(core, "snap-607")).toBe(0);

    // Raw SQLite file holds zero trace of any scrubbed snapshot secret
    const raw = readFileSync(dbPath);
    for (const secret of [
      "pair-secret-501",
      "pair-secret-502",
      "space-settings-503",
      "meta-secret-504",
      "focus-snap-601",
      "focus-snap-602",
      "snap-603",
      "snap-604",
      "label-snap-605",
      "snap-606",
      "snap-607",
    ]) {
      expect(raw.includes(Buffer.from(secret)), secret).toBe(false);
    }
  });

  it("removes today.reordered carry rows, prunes multi-item Today reorders, and purges module/status/standing_order/spaces events on Space purge", () => {
    const { space: keepSpace } = core.createSpace({ name: "Keep Space", template: "project" });
    const { space, statuses } = core.createSpace({
      name: "Purge Secret Space-701",
      template: "project",
    });
    const fallbackStatus = statuses.find((s) => s.group === "todo");
    if (!fallbackStatus) throw new Error("Expected default todo status");

    // 1. Space-scoped module updates (summary contains Space name!)
    core.setModuleConfig("habits", { spaceId: space.id, enabled: true });
    core.setModuleConfig("agents", {
      spaceId: space.id,
      enabled: true,
      settings: { access: "ask" },
    });

    // 2. Space reorder (summary contains Space name!)
    core.reorderSpaces({ spaceIds: [space.id, keepSpace.id], movedSpaceId: space.id });

    // 3. Create, rename, and HARD-DELETE a custom status BEFORE deleting the Space
    const tempStatus = core.createStatus({
      spaceId: space.id,
      name: "Status Secret-702",
      group: "in_progress",
      color: "#f59e0b",
    });
    core.updateStatus(tempStatus.id, { name: "Status Renamed-702" });
    core.deleteStatus(tempStatus.id, fallbackStatus.id);

    // 4. Create, update, and HARD-DELETE a standing order BEFORE deleting the Space
    const tempOrder = core.createStandingOrder({
      name: "Rule Secret-703",
      commandId: "items.create",
      spaceId: space.id,
      maxPerHour: 10,
      enabled: true,
    });
    core.updateStandingOrder(tempOrder.id, { name: "Rule Renamed-703" });
    core.deleteStandingOrder(tempOrder.id);

    // 5. Repeating item with explicit Today order -> complete -> spawns carryRecurringTodayOrder row (`Kept "..." in Today order`)
    const keepItem = core.createItem({
      spaceId: keepSpace.id,
      title: "Surviving today item",
      scheduledFor: "2026-12-26",
    });
    const secretItem = core.createItem({
      spaceId: space.id,
      title: "Recurring Secret-704",
      scheduledFor: "2026-12-26",
      repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
    });
    core.reorderTodayItems({
      dateKey: "2026-12-26",
      moves: [
        { id: secretItem.id, position: "a0" },
        { id: keepItem.id, position: "a1" },
      ],
    });
    const completed = core.updateItem(secretItem.id, { completedAt: core.nowIso() });
    expect(completed.completedAt).not.toBeNull();
    const spawned = core
      .listItems({ spaceId: space.id })
      .find((i) => i.id !== secretItem.id && i.title === "Recurring Secret-704");
    expect(spawned).toBeDefined();

    // Verify carryRecurringTodayOrder recorded `Kept "Recurring Secret-704" in Today order`
    expect(
      core.conn.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM event_log WHERE entity_type = 'today' AND summary LIKE '%Secret-704%'",
        )
        .get() as { cnt: number },
    ).toEqual({ cnt: 1 });

    // 6. Item-level purge removes carry row and prunes secretItem from multi-item today.reordered while keeping keepItem
    core.deleteItem(spawned?.id ?? "");
    core.purgeFromTrash({ entityType: "item", id: spawned?.id ?? "" });
    expect(
      core.conn.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM event_log WHERE entity_type = 'today' AND summary LIKE '%Secret-704%'",
        )
        .get() as { cnt: number },
    ).toEqual({ cnt: 0 });

    core.deleteItem(secretItem.id);
    core.purgeFromTrash({ entityType: "item", id: secretItem.id });
    const remainingTodayEvents = core.conn.db
      .prepare(
        "SELECT summary, patch_before_json, patch_after_json FROM event_log WHERE entity_type = 'today'",
      )
      .all() as Array<{
      summary: string;
      patch_before_json: string | null;
      patch_after_json: string | null;
    }>;
    expect(remainingTodayEvents).toHaveLength(1);
    expect(remainingTodayEvents[0]?.patch_after_json).toContain(keepItem.id);
    expect(remainingTodayEvents[0]?.patch_after_json).not.toContain(secretItem.id);

    // 7. Space-level purge wipes module, hard-deleted status, hard-deleted standing_order, and spaces.reordered leaks
    core.deleteSpace(space.id);
    core.purgeFromTrash({ entityType: "space", id: space.id });

    for (const secret of [
      "Purge Secret Space-701",
      "Status Secret-702",
      "Status Renamed-702",
      "Rule Secret-703",
      "Rule Renamed-703",
      "Recurring Secret-704",
    ]) {
      expect(countSecretHitsInDb(core, secret), secret).toBe(0);
      expect(readFileSync(dbPath).includes(Buffer.from(secret)), `raw DB ${secret}`).toBe(false);
    }

    // Surviving Space and item stay intact
    expect(core.getSpace(keepSpace.id)?.name).toBe("Keep Space");
    expect(core.getItem(keepItem.id)?.title).toBe("Surviving today item");
  });

  it("never hard-deletes an active focus timer during Trash purge and guards pre-existing linked active timers with CONFLICT", () => {
    const { space } = core.createSpace({ name: "Focus Space", template: "project" });
    const item = core.createItem({ spaceId: space.id, title: "Active focus task" });
    const subtask = core.createItem({
      spaceId: space.id,
      parentId: item.id,
      title: "Active focus subtask",
    });

    // 1. Normal trash flow unlinks active focus timer, so purging the trashed item leaves the timer alive
    const running = core.startFocusSession({ itemId: item.id, plannedMinutes: 25 });
    core.deleteItem(item.id);
    expect(core.getActiveFocusSession()).toMatchObject({
      id: running.id,
      status: "running",
      itemId: null,
      spaceId: space.id,
    });
    core.purgeFromTrash({ entityType: "item", id: item.id });
    expect(core.getActiveFocusSession()).toMatchObject({
      id: running.id,
      status: "running",
      itemId: null,
      spaceId: space.id,
    });
    expect(
      core.conn.db.prepare("SELECT id FROM items WHERE id = ?").get(subtask.id),
    ).toBeUndefined();
    core.cancelFocusSession(running.id);

    // 2. Defensive guard: pre-existing trashed item (or co-deleted subtask) still linked to an active
    //    (running or paused) focus session refuses purge with 409 CONFLICT without deleting the timer
    const legacyParent = core.createItem({ spaceId: space.id, title: "Legacy trashed parent" });
    const legacySub = core.createItem({
      spaceId: space.id,
      parentId: legacyParent.id,
      title: "Legacy trashed child",
    });
    const legacyTimer = core.startFocusSession({ itemId: legacySub.id, plannedMinutes: 25 });
    core.pauseFocusSession(legacyTimer.id);
    core.deleteItem(legacyParent.id);
    // Simulate a pre-existing DB row where the trashed child still has a linked paused focus session
    core.conn.db
      .prepare("UPDATE focus_sessions SET item_id = ? WHERE id = ?")
      .run(legacySub.id, legacyTimer.id);

    expect(() => core.purgeFromTrash({ entityType: "item", id: legacyParent.id })).toThrow(
      /focus timer/i,
    );
    expect(core.getActiveFocusSession()).toMatchObject({
      id: legacyTimer.id,
      status: "paused",
      itemId: legacySub.id,
    });
    expect(
      core.conn.db.prepare("SELECT id FROM items WHERE id = ?").get(legacyParent.id),
    ).toBeDefined();

    // Once the timer is finished, purgeFromTrash succeeds cleanly
    core.completeFocusSession({ id: legacyTimer.id, actualMinutes: 5 });
    core.purgeFromTrash({ entityType: "item", id: legacyParent.id });
    expect(
      core.conn.db.prepare("SELECT id FROM focus_sessions WHERE id = ?").get(legacyTimer.id),
    ).toBeUndefined();

    // 3. Defensive guard for Space purge: pre-existing active focus timer linked via space_id refuses CONFLICT
    const spaceTimer = core.startFocusSession({ spaceId: space.id, plannedMinutes: 25 });
    core.deleteSpace(space.id);
    expect(core.getActiveFocusSession()).toMatchObject({
      id: spaceTimer.id,
      status: "running",
      spaceId: null,
    });
    // Simulate a pre-existing DB row where the trashed Space still has a linked running focus session
    core.conn.db
      .prepare("UPDATE focus_sessions SET space_id = ? WHERE id = ?")
      .run(space.id, spaceTimer.id);

    expect(() => core.purgeFromTrash({ entityType: "space", id: space.id })).toThrow(
      /focus timer/i,
    );
    expect(core.getActiveFocusSession()).toMatchObject({
      id: spaceTimer.id,
      status: "running",
      spaceId: space.id,
    });
    expect(core.conn.db.prepare("SELECT id FROM spaces WHERE id = ?").get(space.id)).toBeDefined();

    // Soft-deleted (non-active) running focus row does NOT block purge and is removed
    core.deleteFocusSession(spaceTimer.id);
    expect(core.getActiveFocusSession()).toBeNull();
    core.purgeFromTrash({ entityType: "space", id: space.id });
    expect(
      core.conn.db.prepare("SELECT id FROM spaces WHERE id = ?").get(space.id),
    ).toBeUndefined();
    expect(
      core.conn.db.prepare("SELECT id FROM focus_sessions WHERE id = ?").get(spaceTimer.id),
    ).toBeUndefined();
  });

  it("permanently purges co-deleted subtasks trashed via Undo (Duplicate batch) without leaving orphans in Trash", () => {
    const { space } = core.createSpace({ name: "Private", template: "project" });
    const orig = core.createItem({ spaceId: space.id, title: "Original template task" });
    core.createItem({ spaceId: space.id, parentId: orig.id, title: "Original child step" });

    const dup = core.duplicateItem({
      id: orig.id,
      title: "Secret duplicate undo-purge-901",
      includeSubtasks: true,
    });
    const dupSub = dup.subtasks[0];
    if (!dupSub) throw new Error("Expected duplicated subtask");
    const dupBatchId = core
      .listEvents({ limit: 10 })
      .find((e) => e.entityId === dup.item.id && e.action === "item.created")?.batchId;
    expect(dupBatchId).toBeTruthy();

    // Soft-delete the duplicated parent + subtask together via Undo (`event.undone`)
    core.undoBatch(dupBatchId ?? "");
    expect(
      core
        .listTrash({ entityType: "item" })
        .map((e) => e.id)
        .sort(),
    ).toEqual([dup.item.id, dupSub.id].sort());

    // Permanently purging the parent must purge its Undo-trashed subtask too!
    const purged = core.purgeFromTrash({ entityType: "item", id: dup.item.id });
    expect(purged.purgedSubtaskCount).toBe(1);
    expect(core.listTrash({ entityType: "item" })).toEqual([]);
    expect(
      core.conn.db.prepare("SELECT id FROM items WHERE id = ?").get(dupSub.id),
    ).toBeUndefined();
    expect(countSecretHitsInDb(core, "undo-purge-901")).toBe(0);
    expect(readFileSync(dbPath).includes(Buffer.from("undo-purge-901"))).toBe(false);
  });

  it("purges tainted proposals matched via proposals.based_on_item_id (including pending bulk proposals) without leaving orphaned provenance", () => {
    const { space: spaceA } = core.createSpace({ name: "Inbox Space", template: "project" });
    const { space: spaceB } = core.createSpace({ name: "Other Space", template: "project" });
    core.setModuleConfig("agents", {
      spaceId: spaceB.id,
      enabled: true,
      settings: { access: "ask" },
    });

    // External email-like item in Space A containing a secret
    const mailItem = core.createItem({
      spaceId: spaceA.id,
      title: "Email with account-secret-9921",
      description: "Forwarded details account-secret-9921",
      source: "sense",
    });
    const survivingItem = core.createItem({
      spaceId: spaceB.id,
      title: "Surviving target item",
    });

    const commands = new CommandRegistry(core);
    const execProposal = (
      proposal: Parameters<Parameters<B4WorkCore["submitProposal"]>[1]>[0],
      opts: Parameters<Parameters<B4WorkCore["submitProposal"]>[1]>[1],
    ) => commands.execute(proposal.commandId, proposal.payload, opts);

    // 1. Tainted proposal targeting Space B with basedOnItemId = mailItem.id and NO mention of mailItem.id in payload/result!
    const { proposal: taintedProposal } = core.submitProposal(
      {
        spaceId: spaceB.id,
        kind: "command",
        commandId: "items.create",
        title: "Follow up on account-secret-9921",
        payload: { spaceId: spaceB.id, title: "Derived task quoting account-secret-9921" },
        requestedBy: "codex",
        basedOnItemId: mailItem.id,
      },
      execProposal,
    );
    expect(taintedProposal.tainted).toBe(true);
    expect(taintedProposal.basedOnItemId).toBe(mailItem.id);

    // 2. Pending bulk proposal with basedOnItemId = mailItem.id targeting [survivingItem.id, mailItem.id]
    //    must be purged completely (not stripped and left behind with based_on_item_id = NULL!)
    const { proposal: taintedBulk } = core.submitProposal(
      {
        spaceId: spaceB.id,
        kind: "command",
        commandId: "items.bulk_update",
        title: "Bulk act on account-secret-9921",
        payload: { ids: [survivingItem.id, mailItem.id], patch: { priority: "high" } },
        requestedBy: "codex",
        basedOnItemId: mailItem.id,
      },
      execProposal,
    );
    expect(taintedBulk.basedOnItemId).toBe(mailItem.id);

    // 3. Unrelated pending bulk proposal WITHOUT basedOnItemId pointing to mailItem still keeps survivingItem
    const { proposal: unrelatedBulk } = core.submitProposal(
      {
        spaceId: spaceB.id,
        kind: "command",
        commandId: "items.bulk_update",
        title: "Unrelated priority update",
        payload: { ids: [survivingItem.id, mailItem.id], patch: { priority: "low" } },
        requestedBy: "codex",
      },
      execProposal,
    );

    core.deleteItem(mailItem.id);
    core.purgeFromTrash({ entityType: "item", id: mailItem.id });

    // Both based_on_item_id proposals and their events are completely purged!
    expect(
      core.conn.db.prepare("SELECT id FROM proposals WHERE id = ?").get(taintedProposal.id),
    ).toBeUndefined();
    expect(
      core.conn.db.prepare("SELECT id FROM proposals WHERE id = ?").get(taintedBulk.id),
    ).toBeUndefined();
    expect(countSecretHitsInDb(core, "account-secret-9921")).toBe(0);
    expect(readFileSync(dbPath).includes(Buffer.from("account-secret-9921"))).toBe(false);

    // Unrelated bulk proposal survived with only mailItem.id stripped
    const keptBulk = core.conn.db
      .prepare("SELECT payload_json FROM proposals WHERE id = ?")
      .get(unrelatedBulk.id) as { payload_json: string } | undefined;
    expect(keptBulk).toBeDefined();
    expect(JSON.parse(keptBulk?.payload_json ?? "{}")).toMatchObject({
      ids: [survivingItem.id],
    });
  });

  it("restores PRAGMA secure_delete after purge/redact/deletePageRevision and retries busy/failed SQLite storage scrubs cleanly", async () => {
    const readSecureDelete = () =>
      (core.conn.db.prepare("PRAGMA secure_delete;").get() as { secure_delete: number })
        .secure_delete;

    expect(readSecureDelete()).toBe(0);

    // 1. purgeFromTrash, redactEvent, deletePageRevision, and failing calls always restore PRAGMA secure_delete
    const activeItem = core.createItem({
      title: "Secure delete check",
      description: "redact-me-sec-111",
    });
    expect(() => core.purgeFromTrash({ entityType: "item", id: activeItem.id })).toThrow(/Trash/i);
    expect(readSecureDelete()).toBe(0);

    core.updateItem(activeItem.id, { description: "Cleaned description" });
    const [editEv] = core.listEvents({ limit: 1 });
    core.redactEvent(editEv?.id ?? "");
    expect(readSecureDelete()).toBe(0);

    const page = core.createPage({ title: "Rev page", contentMd: "v1" });
    now = new Date("2026-12-26T12:10:00.000Z");
    core.updatePage(page.id, { contentMd: "v2" });
    const olderRev = core.listPageRevisions(page.id)[1];
    core.deletePageRevision(page.id, olderRev?.id ?? "");
    expect(readSecureDelete()).toBe(0);

    core.deleteItem(activeItem.id);
    core.purgeFromTrash({ entityType: "item", id: activeItem.id });
    expect(readSecureDelete()).toBe(0);

    // Custom prior PRAGMA secure_delete = FAST (2) is preserved across withSecureDelete (even on throw)
    core.conn.db.exec("PRAGMA secure_delete = FAST;");
    expect(readSecureDelete()).toBe(2);
    expect(() =>
      withSecureDelete(core.conn, () => {
        expect(readSecureDelete()).toBe(1);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(readSecureDelete()).toBe(2);
    core.conn.db.exec("PRAGMA secure_delete = OFF;");

    // 2. When VACUUM fails (e.g. SQLITE_FULL), WAL truncation still runs in its separate try block
    //    and schedules a single-flight retry
    core.createItem({ title: "Wal check item", description: "wal-vacuum-fail-secret" });
    const origExec = core.conn.db.exec.bind(core.conn.db);
    let failNextVacuum = true;
    const execSpy = vi.spyOn(core.conn.db, "exec").mockImplementation((sql: string) => {
      if (failNextVacuum && sql.trim().toUpperCase().startsWith("VACUUM")) {
        failNextVacuum = false;
        throw new Error("database or disk is full");
      }
      return origExec(sql);
    });
    try {
      const res = scrubSqliteStorage(core.conn, {
        deferVacuum: false,
        retryDelaysMs: [30, 60],
      });
      expect(res).toEqual({
        vacuumed: false,
        checkpointed: true,
        busy: false,
        retryScheduled: true,
      });
      expect(statSync(`${dbPath}-wal`).size).toBe(0);
      await vi.waitFor(() => expect(core.conn.hasPendingScrub()).toBe(false), { timeout: 2_000 });
    } finally {
      execSpy.mockRestore();
    }

    // 3. When another connection holds a WAL read snapshot so wal_checkpoint(TRUNCATE) returns { busy: 1 },
    //    scrubSqliteStorage returns promptly without waiting 5s, retries on a deferred single-flight timer,
    //    and truncates the WAL + scrubs plaintext once the reader finishes!
    const secretItem = core.createItem({
      title: "Busy wal item",
      description: "busy-wal-secret-8842",
    });
    core.deleteItem(secretItem.id);

    const reader = new DatabaseSync(dbPath);
    try {
      reader.exec("BEGIN; SELECT id FROM items LIMIT 1;");
      const startedMs = Date.now();
      // Delete the item with secure_delete, then run scrub with short retry delays while reader holds snapshot
      withSecureDelete(core.conn, () =>
        core.conn.transaction(() => {
          core.conn.db.prepare("DELETE FROM event_log WHERE entity_id = ?").run(secretItem.id);
          core.conn.db.prepare("DELETE FROM items WHERE id = ?").run(secretItem.id);
          core.conn.db.exec("INSERT INTO items_fts(items_fts) VALUES('optimize');");
        }),
      );
      const busyRes = scrubSqliteStorage(core.conn, {
        deferVacuum: false,
        busyTimeoutMs: 20,
        retryDelaysMs: [40, 40, 40, 80, 120],
      });
      const elapsedMs = Date.now() - startedMs;
      expect(elapsedMs).toBeLessThan(1_000);
      expect(busyRes.busy).toBe(true);
      expect(busyRes.checkpointed).toBe(false);
      expect(busyRes.retryScheduled).toBe(true);
      expect(core.conn.hasPendingScrub()).toBe(true);
      // Plaintext is still lingering in the un-truncated WAL while reader holds the lock
      expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);

      // Release the reader -> deferred single-flight retry completes VACUUM + WAL truncation!
      reader.exec("COMMIT;");
      await vi.waitFor(() => expect(core.conn.hasPendingScrub()).toBe(false), { timeout: 3_000 });
      expect(statSync(`${dbPath}-wal`).size).toBe(0);
      expect(readFileSync(dbPath).includes(Buffer.from("busy-wal-secret-8842"))).toBe(false);
      expect(readFileSync(`${dbPath}-wal`).includes(Buffer.from("busy-wal-secret-8842"))).toBe(
        false,
      );
    } finally {
      reader.close();
    }

    // 4. deferVacuum: true skips synchronous VACUUM inline while truncating WAL immediately,
    //    and conn.close() cancels any pending deferred scrub timer cleanly
    const deferredCore = new B4WorkCore(join(dir, "deferred", "state.sqlite"), {
      clock: () => now,
    });
    try {
      deferredCore.createItem({ title: "Deferred scrub check" });
      const deferredRes = scrubSqliteStorage(deferredCore.conn, {
        deferVacuum: true,
        deferDelayMs: 5_000,
      });
      expect(deferredRes).toEqual({
        vacuumed: false,
        checkpointed: true,
        busy: false,
        retryScheduled: true,
      });
      expect(deferredCore.conn.hasPendingScrub()).toBe(true);
    } finally {
      deferredCore.close();
    }
    expect(deferredCore.conn.hasPendingScrub()).toBe(false);
  });
});
