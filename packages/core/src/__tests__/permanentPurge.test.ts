import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addFile,
  B4WorkCore,
  CommandRegistry,
  createSqliteBackup,
  deleteOlderLocalBackups,
  findFile,
  listBackups,
  syncBackupsToOffsiteDir,
  verifySqliteBackup,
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
});
