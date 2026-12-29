import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { buildWorkspaceJsonExport, buildWorkspaceMarkdownExport } from "../backup.ts";
import { commitWorkspaceImport } from "../importer.ts";
import { exportVaultMirror, importVaultMirror } from "../mirror.ts";

describe("Wave 20A: Quick Capture v2, Effort Estimates & Day Plan (core:10)", () => {
  it("persists estimatedMinutes & daySlot across CRUD, Undo/Redo, bulkUpdate, duplicate, recurring spawn, JSON v2 & proposals", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const work = core.createSpace({ name: "Work", template: "project" });
      const created = core.createItem({
        spaceId: work.space.id,
        title: "Write architecture doc",
        scheduledFor: "2026-12-22",
        estimatedMinutes: 60,
        daySlot: "morning",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      expect(created.estimatedMinutes).toBe(60);
      expect(created.daySlot).toBe("morning");

      // Update + Undo + Redo
      const updated = core.updateItem(created.id, {
        estimatedMinutes: 90,
        daySlot: "afternoon",
        expectedVersion: created.version,
      });
      expect(updated.estimatedMinutes).toBe(90);
      expect(updated.daySlot).toBe("afternoon");

      const undoRes = core.undoLatestUserAction();
      expect(undoRes).not.toBeNull();
      const undone = core.getItem(created.id);
      expect(undone?.estimatedMinutes).toBe(60);
      expect(undone?.daySlot).toBe("morning");

      const redoRes = core.redoLatestUserAction();
      expect(redoRes).not.toBeNull();
      const redone = core.getItem(created.id);
      expect(redone?.estimatedMinutes).toBe(90);
      expect(redone?.daySlot).toBe("afternoon");

      // Subtask + Duplicate carry-over
      const sub = core.createItem({
        spaceId: work.space.id,
        parentId: created.id,
        title: "Draft diagram",
        estimatedMinutes: 20,
      });
      const dup = core.duplicateItem({ id: created.id, includeSubtasks: true });
      expect(dup.item.estimatedMinutes).toBe(90);
      expect(dup.item.daySlot).toBe("afternoon");
      expect(dup.subtasks[0]?.estimatedMinutes).toBe(20);
      expect(dup.subtasks[0]?.daySlot).toBeNull();

      // Bulk update atomic Undo
      const bulk = core.bulkUpdateItems({
        ids: [created.id, dup.item.id],
        patch: { daySlot: "evening", estimatedMinutes: 45 },
      });
      expect(bulk.updatedCount).toBe(2);
      expect(core.getItem(created.id)?.daySlot).toBe("evening");
      expect(core.getItem(dup.item.id)?.estimatedMinutes).toBe(45);
      core.undoBatch(bulk.batchId);
      expect(core.getItem(created.id)?.daySlot).toBe("afternoon");
      expect(core.getItem(created.id)?.estimatedMinutes).toBe(90);

      // Recurring completion spawns next occurrence carrying estimatedMinutes + daySlot + subtask estimate
      const doneStatus = work.statuses.find((s) => s.group === "done");
      if (!doneStatus) throw new Error("Expected done status");
      core.updateItem(created.id, { statusId: doneStatus.id });
      const allItems = core.listItems({ spaceId: work.space.id, includeCompleted: true });
      const spawned = allItems.find(
        (it) => it.meta.spawnedFromItemId === created.id && !it.completedAt,
      );
      if (!spawned) throw new Error("Expected spawned recurring item");
      expect(spawned.estimatedMinutes).toBe(90);
      expect(spawned.daySlot).toBe("afternoon");
      const spawnedSub = core.listSubtasks(spawned.id)[0];
      expect(spawnedSub?.title).toBe(sub.title);
      expect(spawnedSub?.estimatedMinutes).toBe(20);

      // Markdown export includes ~Nm and slot:
      const md = buildWorkspaceMarkdownExport(core);
      expect(md).toContain("~90m");
      expect(md).toContain("slot:afternoon");

      // JSON v2 export -> fresh DB lossless import
      const exportedJson = JSON.stringify(buildWorkspaceJsonExport(core));
      const fresh = new B4WorkCore(":memory:");
      try {
        const res = commitWorkspaceImport(fresh, {
          format: "b4work_json",
          content: exportedJson,
        });
        expect(res.created.items).toBeGreaterThan(0);
        const importedDoc = fresh
          .listItems({ includeCompleted: true })
          .find((i) => i.title === "Write architecture doc" && !i.completedAt);
        expect(importedDoc?.estimatedMinutes).toBe(90);
        expect(importedDoc?.daySlot).toBe("afternoon");
      } finally {
        fresh.close();
      }

      // Proposal diff formats Estimate & Time of day cleanly
      const proposal = core.createProposal({
        kind: "item_update",
        commandId: "items.update",
        title: "Plan effort",
        payload: { id: spawned.id, estimatedMinutes: 120, daySlot: "morning" },
        requestedBy: "planner-agent",
      });
      const diff = core.computeProposalDiffs([proposal])[proposal.id];
      expect(diff?.fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field: "estimatedMinutes",
            label: "Estimate",
            before: "~1h 30m",
            after: "~2h",
          }),
          expect.objectContaining({
            field: "daySlot",
            label: "Time of day",
            before: "Afternoon",
            after: "Morning",
          }),
        ]),
      );
    } finally {
      core.close();
    }
  });

  it("round-trips estimate_min & day_slot in Vault Mirror v3 while preserving fields on legacy fmVersion 2 vaults", () => {
    const core = new B4WorkCore(":memory:");
    const vaultDir = mkdtempSync(join(tmpdir(), "b4work-w20a-mirror-"));
    try {
      const work = core.createSpace({ name: "Work", template: "project" });
      const item = core.createItem({
        spaceId: work.space.id,
        title: "Mirror effort test",
        scheduledFor: "2026-12-22",
        estimatedMinutes: 30,
        daySlot: "morning",
      });

      const exp = exportVaultMirror(core, vaultDir);
      expect(exp.itemsWritten).toBe(1);

      const itemRel = join(
        "Spaces",
        "work",
        "Items",
        `mirror-effort-test-${item.id.slice(0, 8)}.md`,
      );
      const itemPath = join(vaultDir, itemRel);
      const content = readFileSync(itemPath, "utf8");
      expect(content).toContain("estimate_min: 30");
      expect(content).toContain('day_slot: "morning"');

      // Edit estimate_min and day_slot in vault & import
      const edited = content
        .replace("estimate_min: 30", "estimate_min: 75")
        .replace('day_slot: "morning"', 'day_slot: "evening"');
      writeFileSync(itemPath, edited, "utf8");
      const imp1 = importVaultMirror(core, vaultDir);
      expect(imp1.itemsUpdated).toBe(1);
      expect(imp1.conflicts).toEqual([]);
      expect(core.getItem(item.id)?.estimatedMinutes).toBe(75);
      expect(core.getItem(item.id)?.daySlot).toBe("evening");

      // Simulate legacy fmVersion: 2 manifest entry without estimate_min/day_slot lines:
      // editing body MUST NOT wipe DB's estimatedMinutes or daySlot!
      const manifestPath = join(vaultDir, ".b4work-mirror.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        version: 1;
        files: Record<string, { fmVersion?: number; sha256: string; dbVersion: number }>;
      };
      const entry = manifest.files[itemRel];
      if (!entry) throw new Error("Expected manifest entry");
      entry.fmVersion = 2;
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

      const legacyFile = `${readFileSync(itemPath, "utf8")
        .split("\n")
        .filter((line) => !line.startsWith("estimate_min:") && !line.startsWith("day_slot:"))
        .join("\n")}\nLegacy body note\n`;
      writeFileSync(itemPath, legacyFile, "utf8");

      const impLegacy = importVaultMirror(core, vaultDir);
      expect(impLegacy.itemsUpdated).toBe(1);
      expect(core.getItem(item.id)?.estimatedMinutes).toBe(75);
      expect(core.getItem(item.id)?.daySlot).toBe("evening");

      // Now manifest is stamped fmVersion: 3; deleting estimate_min & day_slot lines clears them cleanly
      const clearedFile = readFileSync(itemPath, "utf8")
        .split("\n")
        .filter((line) => !line.startsWith("estimate_min:") && !line.startsWith("day_slot:"))
        .join("\n");
      writeFileSync(itemPath, clearedFile, "utf8");
      const impClear = importVaultMirror(core, vaultDir);
      expect(impClear.itemsUpdated).toBe(1);
      expect(core.getItem(item.id)?.estimatedMinutes).toBeNull();
      expect(core.getItem(item.id)?.daySlot).toBeNull();
    } finally {
      core.close();
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });
});
