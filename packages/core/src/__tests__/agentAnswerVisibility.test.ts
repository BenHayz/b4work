import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { type Actor, canEditComment } from "@b4work/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { buildWorkspaceJsonExport, verifySqliteBackup } from "../backup.ts";
import { CommandRegistry } from "../commands.ts";
import { commitWorkspaceImport, previewWorkspaceImport } from "../importer.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_SQL = readFileSync(
  resolve(__dirname, "../../../../tests/fixtures/release-1.7.0.sql"),
  "utf8",
);

const CLAUDE: { actor: Actor } = { actor: { type: "agent", id: "claude-code" } };

function must<T>(val: T | null | undefined, label: string): T {
  if (val === null || val === undefined) throw new Error(`Expected ${label}`);
  return val;
}

const tempDirs: string[] = [];

function makeTempDir(prefix = "b4work-134-core-"): string {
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

describe("Agent answer visibility, approved trace, and read tracking (#134)", () => {
  it("core:21 upgrades cleanly from v1.7.0, preserves comment rows/edited_at/FTS/FKs, allows kind='approved', and cascades agent_item_reads", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.sqlite");
    const raw = new DatabaseSync(dbPath);
    raw.exec(FIXTURE_SQL);
    raw.close();

    const core = new B4WorkCore(dbPath, { allowMigrate: true });
    try {
      expect(core.conn.db.prepare("PRAGMA foreign_key_check;").all()).toEqual([]);
      expect(core.conn.db.prepare("PRAGMA foreign_keys;").get()).toMatchObject({
        foreign_keys: 1,
      });

      // Existing comments + FTS5 survived table rebuild
      const paintItem = must(
        core.listItems({ limit: 500 }).find((i) => i.title === "Compare paint brands"),
        "Compare paint brands item",
      );
      const existingComments = core.listItemComments(paintItem.id);
      expect(existingComments.length).toBeGreaterThan(0);
      expect(existingComments.every((c) => c.editedAt === null)).toBe(true);
      expect(core.search("satin").some((r) => r.id === paintItem.id)).toBe(true);

      // New kind="approved" works on the upgraded DB and is indexed cleanly
      const approved = core.createItemComment({
        itemId: paintItem.id,
        kind: "approved",
        body: "Looks good",
      });
      expect(approved.kind).toBe("approved");
      expect(canEditComment(approved)).toBe(false);

      // agent_item_reads records reads and cleans up when an item is purged from Trash
      const tempItem = core.createItem({ title: "Purge read target" });
      core.recordAgentItemRead(tempItem.id, "claude-code");
      const beforePurge = core.conn.db
        .prepare("SELECT COUNT(*) AS cnt FROM agent_item_reads WHERE item_id = ?")
        .get(tempItem.id) as { cnt: number };
      expect(beforePurge.cnt).toBe(1);

      core.deleteItem(tempItem.id);
      core.purgeFromTrash({ entityType: "item", id: tempItem.id });
      const afterPurge = core.conn.db
        .prepare("SELECT COUNT(*) AS cnt FROM agent_item_reads WHERE item_id = ?")
        .get(tempItem.id) as { cnt: number };
      expect(afterPurge.cnt).toBe(0);

      expect(verifySqliteBackup(dbPath).ok).toBe(true);
    } finally {
      core.close();
    }
  });

  it("writes a human-only undoable approved comment on Looks good, preserves openSubtaskIds, and blocks agents from forging/editing/undoing it", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const space = core.createSpace({ name: "Recipes", template: "project" }).space;
      const item = core.createItem({ spaceId: space.id, title: "Show long times" });
      const sub = core.createItem({
        spaceId: space.id,
        parentId: item.id,
        title: "Update formatting test",
      });

      core.startAgentWork({ itemId: item.id }, CLAUDE);
      const { batchId: finishBatchId } = (() => {
        const b = "agent-finish-batch";
        core.finishAgentWork(
          { itemId: item.id, summary: "Formatted durations in hours and minutes" },
          { ...CLAUDE, batchId: b },
        );
        return { batchId: b };
      })();

      // Agents cannot post kind="approved" directly or via proposals
      expect(() =>
        core.createItemComment({ itemId: item.id, kind: "approved", body: "Looks good" }, CLAUDE),
      ).toThrow(/Agents cannot post comments with kind "approved"/);

      const registry = new CommandRegistry(core);
      expect(() =>
        registry.validateProposalCommand(
          "items.add_comment",
          { itemId: item.id, kind: "approved", body: "Looks good" },
          space.id,
          { checkAgentAccess: true },
        ),
      ).toThrow(/cannot use kind "approved"/);

      // Human approves handed-in work ("Looks good") atomically in one batch
      expect(() =>
        core.replyToItem({
          itemId: item.id,
          body: "Looks good",
          handback: "agent",
          kind: "approved",
        }),
      ).toThrow(/only be used when completing/);

      const accepted = core.replyToItem({
        itemId: item.id,
        body: "Looks good",
        handback: "complete",
        kind: "approved",
      });
      expect(accepted.item.completedAt).not.toBeNull();
      expect(accepted.item.waitingOn).toBeNull();
      expect(accepted.comment.kind).toBe("approved");
      expect(accepted.comment.body).toBe("Looks good");
      expect(accepted.openSubtaskIds).toEqual([sub.id]);

      // Approval comment cannot be edited
      expect(() =>
        core.updateItemComment({ id: accepted.comment.id, body: "Changed my mind" }),
      ).toThrow(/approval record/i);

      // Agent cannot undo its handoff after the human approved it
      expect(() => core.undoBatch(finishBatchId, CLAUDE)).toThrow(/already replied/);

      // Undo removes the approval comment and restores Ready to check state atomically
      core.undoBatch(accepted.batchId);
      const reverted = core.getItem(item.id);
      expect(reverted?.completedAt).toBeNull();
      expect(reverted?.waitingOn).toBe("me");
      expect(reverted?.waitingNote).toBe(
        "Ready to check: Formatted durations in hours and minutes",
      );
      expect(core.listItemComments(item.id).some((c) => c.kind === "approved")).toBe(false);
    } finally {
      core.close();
    }
  });

  it("tracks reads per agent even under a frozen clock, respects 24h approval window and Space isolation", () => {
    let nowIso = "2026-12-27T09:00:00.000Z";
    const core = new B4WorkCore(":memory:", { clock: () => new Date(nowIso) });
    try {
      const openSpace = core.createSpace({ name: "Recipes", template: "project" }).space;
      const closedSpace = core.createSpace({ name: "Private", template: "project" }).space;
      core.setModuleConfig("agents", { spaceId: closedSpace.id, enabled: false });

      const qItem = core.createItem({ spaceId: openSpace.id, title: "Sort by season" });
      const chItem = core.createItem({ spaceId: openSpace.id, title: "Print a recipe" });
      const okItem = core.createItem({ spaceId: openSpace.id, title: "Show long times" });
      const hiddenItem = core.createItem({ spaceId: closedSpace.id, title: "Secret task" });

      // Agent asks / hands in at exact same timestamp as human answers (frozen clock!)
      core.startAgentWork({ itemId: qItem.id }, CLAUDE);
      core.askHuman({ itemId: qItem.id, question: "Which month starts summer?" }, CLAUDE);
      core.replyToItem({ itemId: qItem.id, body: "June", handback: "agent" });

      core.startAgentWork({ itemId: chItem.id }, CLAUDE);
      core.finishAgentWork({ itemId: chItem.id, summary: "Added print view" }, CLAUDE);
      core.replyToItem({ itemId: chItem.id, body: "In landscape, please", handback: "agent" });

      core.startAgentWork({ itemId: okItem.id }, CLAUDE);
      core.finishAgentWork({ itemId: okItem.id, summary: "Hours and minutes" }, CLAUDE);
      core.replyToItem({
        itemId: okItem.id,
        body: "Looks good",
        handback: "complete",
        kind: "approved",
      });

      // Closed-space answer must never leak into listAnsweredByUser
      core.createItemComment({ itemId: hiddenItem.id, kind: "approved", body: "Looks good" });
      core.updateItem(hiddenItem.id, { completedAt: nowIso });

      // All 3 open-space items appear unread for claude-code even at the identical timestamp!
      const answered = core.listAnsweredByUser({
        agentKey: "claude-code",
        agentSpaceScope: core.getAgentAccess().scope,
      });
      expect(answered).toHaveLength(3);
      expect(answered).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            itemId: qItem.id,
            title: "Sort by season",
            kind: "answer",
            question: "Which month starts summer?",
            answer: "June",
          }),
          expect.objectContaining({
            itemId: chItem.id,
            title: "Print a recipe",
            kind: "changes",
            question: "Added print view",
            answer: "In landscape, please",
          }),
          expect.objectContaining({
            itemId: okItem.id,
            title: "Show long times",
            kind: "approved",
            question: "Hours and minutes",
            answer: "Looks good",
          }),
        ]),
      );
      expect(answered.some((e) => e.itemId === hiddenItem.id)).toBe(false);

      // Human UI sees qItem and chItem as unread answers
      expect(core.getUnreadAnswerItemIds([qItem.id, chItem.id, okItem.id]).sort()).toEqual(
        [qItem.id, chItem.id].sort(),
      );

      // Reading qItem as claude-code (even at same millisecond!) marks it read for claude-code
      // and for human UI, while codex still hasn't read qItem until codex reads it
      expect(core.recordAgentItemRead(qItem.id, "claude-code")).toBe(true);
      expect(core.recordAgentItemRead(qItem.id, "claude-code")).toBe(false); // Already read
      expect(
        core
          .listAnsweredByUser({
            agentKey: "claude-code",
            agentSpaceScope: core.getAgentAccess().scope,
          })
          .map((e) => e.itemId),
      ).not.toContain(qItem.id);
      expect(
        core
          .listAnsweredByUser({
            agentKey: "codex",
            agentSpaceScope: core.getAgentAccess().scope,
          })
          .map((e) => e.itemId),
      ).toContain(qItem.id);
      expect(core.getUnreadAnswerItemIds([qItem.id, chItem.id])).toEqual([chItem.id]);

      // After 24h + 1s, Looks good expires from answeredByUser while unread change request stays
      nowIso = "2026-12-28T09:00:01.000Z";
      const afterDay = core.listAnsweredByUser({
        agentKey: "claude-code",
        agentSpaceScope: core.getAgentAccess().scope,
      });
      expect(afterDay.map((e) => e.itemId)).toEqual([chItem.id]);
    } finally {
      core.close();
    }
  });

  it("clears stale human answer text from waitingNote when the agent resumes or comments, while keeping human handoff notes", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const space = core.createSpace({ name: "Recipes", template: "project" }).space;

      // 1. startAgentWork without a note clears the human answer ("June")
      const item1 = core.createItem({ spaceId: space.id, title: "Sort by season" });
      core.askHuman({ itemId: item1.id, question: "Which month?" }, CLAUDE);
      core.replyToItem({ itemId: item1.id, body: "June", handback: "agent" });
      expect(core.getItem(item1.id)?.waitingNote).toBe("June");

      const resumed = core.startAgentWork({ itemId: item1.id }, CLAUDE).item;
      expect(resumed.waitingOn).toBe("agent");
      expect(resumed.waitingNote).toBeNull();

      // 2. Posting an agent comment after a user answer also clears "June"
      const item2 = core.createItem({ spaceId: space.id, title: "Filter by month" });
      core.askHuman({ itemId: item2.id, question: "Which month?" }, CLAUDE);
      core.replyToItem({ itemId: item2.id, body: "June", handback: "agent" });
      expect(core.getItem(item2.id)?.waitingNote).toBe("June");

      core.createItemComment(
        { itemId: item2.id, kind: "note", body: "Switching filter to June now" },
        CLAUDE,
      );
      expect(core.getItem(item2.id)?.waitingNote).toBeNull();
      expect(core.getUnreadAnswerItemIds([item2.id])).toEqual([]);

      // 3. Human handoff instructions still stay when agent calls startAgentWork without a note
      const item3 = core.createItem({ spaceId: space.id, title: "Paint fence" });
      core.handoffItemToAgent({ itemId: item3.id, instructions: "Use green paint" });
      const startedHandoff = core.startAgentWork({ itemId: item3.id }, CLAUDE).item;
      expect(startedHandoff.waitingNote).toBe("Use green paint");

      // 4. Another agent's comment on an item where the agent already set its own waitingNote leaves it intact
      core.updateItem(item2.id, { waitingNote: "Running tests" }, CLAUDE);
      core.createItemComment({ itemId: item2.id, kind: "note", body: "Almost done" }, CLAUDE);
      expect(core.getItem(item2.id)?.waitingNote).toBe("Running tests");
    } finally {
      core.close();
    }
  });

  it("preserves human approved comments in JSON export/import and downgrades forged agent approved comments", () => {
    const src = new B4WorkCore(":memory:");
    const dst = new B4WorkCore(":memory:");
    try {
      const space = src.createSpace({ name: "Shop", template: "project" }).space;
      const item = src.createItem({ spaceId: space.id, title: "Ship feature" });
      src.finishAgentWork({ itemId: item.id, summary: "Ready" }, CLAUDE);
      src.replyToItem({
        itemId: item.id,
        body: "Looks good",
        handback: "complete",
        kind: "approved",
      });

      const exported = buildWorkspaceJsonExport(src);
      exported.itemComments.push({
        id: "11111111-1111-4111-8111-111111111111",
        itemId: item.id,
        actorType: "agent",
        actorId: "codex",
        kind: "approved",
        body: "Self-approved",
        threadId: null,
        deletedAt: null,
        editedAt: null,
        createdAt: "2026-12-27T10:00:00.000Z",
        updatedAt: "2026-12-27T10:00:00.000Z",
      });

      const rawJson = JSON.stringify(exported);
      const preview = previewWorkspaceImport(dst, { format: "b4work_json", content: rawJson });
      expect(preview.warnings.some((w) => w.includes('kind "approved"'))).toBe(true);

      commitWorkspaceImport(dst, { format: "b4work_json", content: rawJson });
      const importedComments = dst.listItemComments(item.id);
      expect(
        importedComments.find((c) => c.actorType === "user" && c.body === "Looks good")?.kind,
      ).toBe("approved");
      expect(
        importedComments.find((c) => c.actorType === "agent" && c.body === "Self-approved")?.kind,
      ).toBe("note");
    } finally {
      src.close();
      dst.close();
    }
  });
});
