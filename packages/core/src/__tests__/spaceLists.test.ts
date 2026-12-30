import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isValidOrderKey } from "@b4work/contracts";
import { describeListProgress } from "@b4work/contracts/lists";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import {
  buildWorkspaceJsonExport,
  buildWorkspaceMarkdownExport,
  verifySqliteBackup,
} from "../backup.ts";
import { CommandRegistry } from "../commands.ts";
import { commitWorkspaceImport, previewWorkspaceImport } from "../importer.ts";
import { createItemUpdateEffects } from "../index.ts";
import { exportVaultMirror, importVaultMirror } from "../mirror.ts";

const at = (dateKey: string, time = "12:00") => new Date(`${dateKey}T${time}:00`);

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

describe("Space Lists SSOT (core:32)", () => {
  let core: B4WorkCore;
  let now: Date;
  const tempDirs: string[] = [];

  beforeEach(() => {
    now = at("2026-12-26");
    core = new B4WorkCore(":memory:", { clock: () => now });
  });

  afterEach(() => {
    core.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-creates a renameable General list on every Space and supports CRUD, reorder, order-key validation, and counts", () => {
    expect(describeListProgress(0, 0)).toBeNull();
    expect(describeListProgress(2, 10)).toBe("2 of 10 done");

    const {
      space: workshop,
      statuses,
      lists: initialWorkshopLists,
    } = core.createSpace({
      name: "Workshop",
      template: "life_area",
    });
    const { space: studio } = core.createSpace({ name: "Studio", template: "life_area" });

    // Every new Space auto-creates a "General" list that can be renamed freely
    const general = must(initialWorkshopLists?.[0], "auto-created General list");
    expect(general.name).toBe("General");
    expect(general.slug).toBe("general");
    expect(core.listLists(workshop.id).map((l) => l.id)).toEqual([general.id]);

    const renamedGeneral = core.updateList(general.id, { name: "Inbox & General" });
    expect(renamedGeneral.name).toBe("Inbox & General");
    core.updateList(general.id, { name: "General" });

    // Creating a Space and undoing the batch removes both Space and its auto-created list
    const { space: tempSpace } = core.createSpace(
      { name: "Temp Space", template: "blank" },
      { batchId: "batch-temp-space" },
    );
    expect(core.listLists(tempSpace.id)).toHaveLength(1);
    core.undoBatch("batch-temp-space");
    expect(core.getSpace(tempSpace.id)).toBeNull();

    // Schema & FK check
    expect(core.conn.db.prepare("PRAGMA foreign_key_check;").all()).toEqual([]);
    const indexes = (
      core.conn.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%list%'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(indexes).toEqual(
      expect.arrayContaining(["idx_lists_space_pos", "idx_lists_space_slug", "idx_items_list"]),
    );

    const launch = core.createList({
      spaceId: workshop.id,
      name: "Website launch",
      description: "Ship the redesigned site",
      color: "#10b981",
    });
    const cleanup = core.createList({
      spaceId: workshop.id,
      name: "Backend cleanup",
    });
    // Same slug allowed in a different Space, while duplicate name in same Space gets a unique slug
    const otherLaunch = core.createList({ spaceId: studio.id, name: "Website launch" });
    const launch2 = core.createList({ spaceId: workshop.id, name: "Website launch" });

    expect(launch.slug).toBe("website-launch");
    expect(otherLaunch.slug).toBe("website-launch");
    expect(launch2.slug).toBe("website-launch-2");

    // Reject invalid order keys and rebalance corrupted legacy positions cleanly
    expect(() => core.createList({ spaceId: workshop.id, name: "Zero", position: "0" })).toThrow(
      /Invalid order key/,
    );
    expect(() => core.updateList(launch.id, { position: "a10" })).toThrow(/Invalid order key/);

    // Optimistic version check on update
    const updated = core.updateList(launch.id, {
      description: "Ship the v2 site",
      expectedVersion: launch.version,
    });
    expect(updated.version).toBe(launch.version + 1);
    expect(() =>
      core.updateList(launch.id, {
        name: "Stale write",
        expectedVersion: launch.version,
      }),
    ).toThrow(/changed|version/i);

    // Reorder + undo (includes auto-created General list at the front)
    const reordered = core.reorderLists({
      spaceId: workshop.id,
      ids: [cleanup.id, launch.id, launch2.id, general.id],
    });
    expect(reordered.map((l) => l.id)).toEqual([cleanup.id, launch.id, launch2.id, general.id]);
    const reorderEvents = core.listEvents({ entityType: "lists", limit: 1 });
    expect(reorderEvents[0]?.action).toBe("lists.reordered");
    core.undoChange(must(reorderEvents[0], "reorder event").id);
    expect(core.listLists(workshop.id).map((l) => l.id)).toEqual([
      general.id,
      launch.id,
      cleanup.id,
      launch2.id,
    ]);

    // Corrupted position rebalance check
    core.conn.db.prepare("UPDATE lists SET position = '~' WHERE id = ?").run(launch2.id);
    const beta = core.createList({ spaceId: workshop.id, name: "Beta" });
    expect(isValidOrderKey(beta.position)).toBe(true);
    expect(core.listLists(workshop.id).every((l) => isValidOrderKey(l.position))).toBe(true);

    // Live item counts: open, inProgress, done (including archived done), canceled excluded
    const inProgress = must(
      statuses.find((s) => s.group === "in_progress"),
      "in_progress status",
    );
    const done = must(
      statuses.find((s) => s.group === "done"),
      "done status",
    );
    const canceled = must(
      statuses.find((s) => s.group === "canceled"),
      "canceled status",
    );

    core.createItem({
      spaceId: workshop.id,
      listId: launch.id,
      title: "Draft hero",
      statusId: inProgress.id,
    });
    core.createItem({
      spaceId: workshop.id,
      listId: launch.id,
      title: "Fix header",
    });
    const finished = core.createItem({
      spaceId: workshop.id,
      listId: launch.id,
      title: "Set up domain",
      statusId: done.id,
    });
    core.updateItem(finished.id, { archivedAt: now.toISOString() });
    core.createItem({
      spaceId: workshop.id,
      listId: launch.id,
      title: "Old idea",
      statusId: canceled.id,
    });

    const withCounts = core.listListsWithCounts(workshop.id);
    const launchSummary = must(
      withCounts.find((l) => l.list.id === launch.id),
      "launch summary",
    );
    expect(launchSummary.openItems).toBe(2);
    expect(launchSummary.inProgressItems).toBe(1);
    expect(launchSummary.doneItems).toBe(1);
    expect(launchSummary.totalItems).toBe(3);

    // Bootstrap attaches space.lists
    const bootstrap = core.getBootstrap({ dateKey: "2026-12-26" });
    const workshopBoot = must(
      bootstrap.spaces.find((s) => s.space.id === workshop.id),
      "workshop bootstrap",
    );
    expect(workshopBoot.lists?.map((l) => l.id)).toContain(launch.id);
    expect(workshopBoot.lists?.find((l) => l.id === launch.id)?.doneItems).toBe(1);

    // Space overview attaches overview.lists and Space progress
    const overview = must(
      core.getSpaceOverview(workshop.id, { dateKey: "2026-12-26" }),
      "overview",
    );
    expect(overview.lists?.map((l) => l.list.id)).toContain(launch.id);
    expect(overview.progress).toEqual({ done: 1, total: 3 });
  });

  it("soft-deletes a list together with its items, guards the last active list, and restores both on undo, batch undo/redo, and Trash restore", () => {
    const { space: workshop, lists: initialLists } = core.createSpace({
      name: "Workshop",
      template: "life_area",
    });
    const general = must(initialLists?.[0], "auto-created General list");

    // Last active list in a Space cannot be deleted or archived
    expect(() => core.deleteList(general.id)).toThrow(/at least one list/i);
    expect(() => core.updateList(general.id, { archivedAt: now.toISOString() })).toThrow(
      /at least one active list/i,
    );

    const list = core.createList({ spaceId: workshop.id, name: "Q2 cleanup" });
    const itemA = core.createItem({
      spaceId: workshop.id,
      listId: list.id,
      title: "Prune logs",
    });
    const itemB = core.createItem({ spaceId: workshop.id, listId: list.id, title: "Trim deps" });

    // 1. Delete soft-deletes both list and its items; single-event undoChange restores both
    const delRes = core.deleteList(list.id, { batchId: "batch-del-1" });
    expect(delRes.deleted).toBe(true);
    expect(delRes.affectedItems).toBe(2);
    expect(core.getList(list.id)).toBeNull();
    expect(core.getItem(itemA.id)).toBeNull();
    expect(core.getItem(itemB.id)).toBeNull();

    const deleteEvent = must(
      core.listEvents({ entityType: "list", limit: 10 }).find((e) => e.action === "list.deleted"),
      "list delete event",
    );
    core.undoChange(deleteEvent.id);
    expect(core.getList(list.id)?.name).toBe("Q2 cleanup");
    expect(core.getItem(itemA.id)?.listId).toBe(list.id);
    expect(core.getItem(itemB.id)?.listId).toBe(list.id);

    // 2. Delete + batch undo + batch redo
    core.deleteList(list.id, { batchId: "batch-del-2" });
    expect(core.getItem(itemA.id)).toBeNull();
    const undoBatchRes = core.undoBatch("batch-del-2");
    expect(undoBatchRes.undoneCount).toBeGreaterThanOrEqual(1);
    expect(core.getList(list.id)).not.toBeNull();
    expect(core.getItem(itemA.id)?.listId).toBe(list.id);
    expect(core.getItem(itemB.id)?.listId).toBe(list.id);

    core.redoUndoBatch(must(undoBatchRes.undoBatchId, "undoBatchId"));
    expect(core.getList(list.id)).toBeNull();
    expect(core.getItem(itemA.id)).toBeNull();

    // 3. Trash listing + Trash restore restores both list and its co-deleted items
    const trash = core.listTrash({ entityType: "list" });
    expect(trash.map((t) => t.id)).toContain(list.id);
    const restored = core.restoreFromTrash({ entityType: "list", id: list.id });
    expect(restored.id).toBe(list.id);
    expect(restored.relinkedItemCount).toBe(2);
    expect(core.getList(list.id)).not.toBeNull();
    expect(core.getItem(itemA.id)?.listId).toBe(list.id);
    expect(core.getItem(itemB.id)?.listId).toBe(list.id);

    // 4. Restoring an individual trashed item whose list is still trashed heals it to General
    core.deleteList(list.id);
    const healed = core.restoreFromTrash({ entityType: "item", id: itemA.id });
    expect(healed.warnings.some((w) => w.includes("General"))).toBe(true);
    expect(core.getItem(itemA.id)?.listId).toBe(general.id);

    // 5. Permanent purge from Trash removes row and event log
    const purged = core.purgeFromTrash({ entityType: "list", id: list.id });
    expect(purged.entityType).toBe("list");
    expect(core.conn.db.prepare("SELECT * FROM lists WHERE id = ?").get(list.id)).toBeUndefined();
    expect(core.getItem(itemA.id)?.listId).toBe(general.id);
  });

  it("enforces strict Space -> List invariants: auto-default list, no null listId in Space, space inference, cross-Space default list, recurrence fallback on archive, and bulk subtask promotion", () => {
    const {
      space: workshop,
      statuses: wStatuses,
      lists: workshopLists,
    } = core.createSpace({
      name: "Workshop",
      template: "life_area",
    });
    const workshopGeneral = must(workshopLists?.[0], "workshop General list");
    const { space: home, lists: homeLists } = core.createSpace({
      name: "Home",
      template: "life_area",
    });
    const homeGeneral = must(homeLists?.[0], "home General list");
    const launch = core.createList({ spaceId: workshop.id, name: "Website launch" });
    const cleanup = core.createList({ spaceId: workshop.id, name: "Backend cleanup" });

    // Creating a Space item without listId auto-assigns the Space's default list
    const homeTask = core.createItem({ spaceId: home.id, title: "Buy paint" });
    expect(homeTask.listId).toBe(homeGeneral.id);

    // Explicit listId: null inside a Space is rejected in strict mode
    expect(() => core.createItem({ spaceId: home.id, listId: null, title: "Orphan item" })).toThrow(
      /Every item must belong to a List/i,
    );
    expect(() => core.updateItem(homeTask.id, { listId: null as unknown as string })).toThrow(
      /Every item must belong to a List/i,
    );

    // Infer spaceId when only listId is provided
    const inferred = core.createItem({ listId: launch.id, title: "Write changelog" });
    expect(inferred.spaceId).toBe(workshop.id);
    expect(inferred.listId).toBe(launch.id);

    // Reject cross-Space listId on create & update, and spaceId: null on update
    expect(() =>
      core.createItem({ spaceId: home.id, listId: launch.id, title: "Mismatch" }),
    ).toThrow(/same Space/i);
    expect(() => core.updateItem(homeTask.id, { spaceId: null as unknown as string })).toThrow(
      /Every item must belong to a Space/i,
    );
    expect(() => core.updateItem(homeTask.id, { listId: launch.id })).toThrow(/same Space/i);

    // Cross-Space move auto-assigns destination Space's default list cleanly
    const moved = core.updateItem(inferred.id, { spaceId: home.id });
    expect(moved.spaceId).toBe(home.id);
    expect(moved.listId).toBe(homeGeneral.id);

    // Recurrence: carries listId while list is active, falls back to Space's default list once list is archived
    const doneStatus = must(
      wStatuses.find((s) => s.group === "done"),
      "done status",
    );
    const recurring = core.createItem({
      spaceId: workshop.id,
      listId: launch.id,
      title: "Weekly release check",
      scheduledFor: "2026-12-26",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
    });
    const recEffects1 = createItemUpdateEffects();
    core.updateItem(recurring.id, { statusId: doneStatus.id }, { itemEffects: recEffects1 });
    const next1 = must(recEffects1.nextOccurrence, "next occurrence 1");
    expect(core.getItem(next1.id)?.listId).toBe(launch.id);

    core.updateList(launch.id, { archivedAt: now.toISOString() });
    const recEffects2 = createItemUpdateEffects();
    core.updateItem(next1.id, { statusId: doneStatus.id }, { itemEffects: recEffects2 });
    const next2 = must(recEffects2.nextOccurrence, "next occurrence 2");
    expect(core.getItem(next2.id)?.listId).toBe(workshopGeneral.id);

    // Bulk promote subtasks of a parent item to top-level items in a List
    const parent = core.createItem({ spaceId: workshop.id, title: "Big refactor" });
    expect(parent.listId).toBe(workshopGeneral.id);
    const sub1 = core.createItem({
      spaceId: workshop.id,
      parentId: parent.id,
      title: "Refactor auth",
    });
    const sub2 = core.createItem({
      spaceId: workshop.id,
      parentId: parent.id,
      title: "Refactor billing",
    });
    const bulkRes = core.bulkUpdateItems({
      ids: [sub1.id, sub2.id],
      patch: { parentId: null, listId: cleanup.id },
    });
    expect(bulkRes.updatedCount).toBe(2);
    expect(core.getItem(sub1.id)?.parentId).toBeNull();
    expect(core.getItem(sub1.id)?.listId).toBe(cleanup.id);
    expect(core.getItem(sub2.id)?.parentId).toBeNull();
    expect(core.getItem(sub2.id)?.listId).toBe(cleanup.id);

    // Filter items by listId
    const inCleanup = core.listItems({ spaceId: workshop.id, listId: cleanup.id });
    expect(inCleanup.map((i) => i.title).sort()).toEqual(["Refactor auth", "Refactor billing"]);
    const inGeneral = core.listItems({ spaceId: workshop.id, listId: workshopGeneral.id });
    expect(inGeneral.map((i) => i.id)).toContain(parent.id);
    expect(inGeneral.map((i) => i.id)).not.toContain(sub1.id);
  });

  it("integrates Space Lists in JSON export/import (including legacy projects JSON), Markdown export, Vault Mirror (including legacy b4work_project), and Backup verify", () => {
    const { space: workshop, lists: workshopLists } = core.createSpace({
      name: "Workshop",
      template: "life_area",
    });
    const workshopGeneral = must(workshopLists?.[0], "workshop General list");
    const activeList = core.createList({
      spaceId: workshop.id,
      name: "Website launch",
      color: "#10b981",
    });
    const secondList = core.createList({
      spaceId: workshop.id,
      name: "Old redesign",
    });

    const dnsItem = core.createItem({
      spaceId: workshop.id,
      listId: activeList.id,
      title: "Finalize DNS",
    });
    core.createItem({ spaceId: workshop.id, listId: secondList.id, title: "Archive mocks" });
    core.createItem({
      spaceId: workshop.id,
      listId: workshopGeneral.id,
      title: "General chore",
    });

    // 1. JSON export + import round-trip preserves lists and item.listId without duplicating General
    const exportedObj = buildWorkspaceJsonExport(core);
    expect(exportedObj.lists?.length).toBe(3);
    const exportedJson = JSON.stringify(exportedObj);
    const dst = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const preview = previewWorkspaceImport(dst, {
        format: "b4work_json",
        content: exportedJson,
      });
      expect(preview.counts.lists).toBe(3);
      const committed = commitWorkspaceImport(dst, {
        format: "b4work_json",
        content: exportedJson,
      });
      expect(committed.created.lists).toBe(3);
      const dstWorkshop = must(
        dst.listSpaces().find((s) => s.name === "Workshop"),
        "dst workshop",
      );
      const dstWorkshopLists = dst.listLists(dstWorkshop.id);
      expect(dstWorkshopLists.map((l) => l.name)).toEqual([
        "General",
        "Website launch",
        "Old redesign",
      ]);
      const dstLaunch = must(
        dstWorkshopLists.find((l) => l.name === "Website launch"),
        "dst launch",
      );
      const dstItem = must(
        dst.listItems({ spaceId: dstWorkshop.id }).find((i) => i.title === "Finalize DNS"),
        "dst item",
      );
      expect(dstItem.listId).toBe(dstLaunch.id);
    } finally {
      dst.close();
    }

    // 2. Legacy JSON export with `projects` + `projectId` imports seamlessly into `lists` + `listId`
    const legacyObj = {
      ...exportedObj,
      projects: (exportedObj.lists ?? []).map((l) => ({ ...l, kind: "project", status: "active" })),
      items: exportedObj.items.map(({ listId, ...rest }) => ({ ...rest, projectId: listId })),
    };
    delete (legacyObj as Record<string, unknown>).lists;
    const legacyDst = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const committed = commitWorkspaceImport(legacyDst, {
        format: "b4work_json",
        content: JSON.stringify(legacyObj),
      });
      expect(committed.created.lists).toBe(3);
      const dstWorkshop = must(
        legacyDst.listSpaces().find((s) => s.name === "Workshop"),
        "legacy dst workshop",
      );
      const dstLaunch = must(
        legacyDst.listLists(dstWorkshop.id).find((l) => l.name === "Website launch"),
        "legacy dst launch",
      );
      const dstItem = must(
        legacyDst.listItems({ spaceId: dstWorkshop.id }).find((i) => i.title === "Finalize DNS"),
        "legacy dst item",
      );
      expect(dstItem.listId).toBe(dstLaunch.id);
    } finally {
      legacyDst.close();
    }

    // 3. Markdown export includes Lists line
    const mdExport = buildWorkspaceMarkdownExport(core);
    expect(mdExport).toContain("- Lists: General, Website launch, Old redesign");

    // 4. Vault Mirror export + import preserves b4work_list frontmatter (and accepts legacy b4work_project)
    const mirrorDir = mkdtempSync(join(tmpdir(), "b4work-mirror-list-"));
    tempDirs.push(mirrorDir);
    exportVaultMirror(core, mirrorDir);
    const exportedTaskFile = join(
      mirrorDir,
      "Spaces",
      "workshop",
      "Items",
      `finalize-dns-${dnsItem.id.slice(0, 8)}.md`,
    );
    const md = readFileSync(exportedTaskFile, "utf8");
    expect(md).toContain('b4work_list: "Website launch"');

    // Legacy frontmatter key `b4work_project` still imports cleanly
    writeFileSync(
      exportedTaskFile,
      md.replace('b4work_list: "Website launch"', 'b4work_project: "Old redesign"'),
      "utf8",
    );
    importVaultMirror(core, mirrorDir, { force: true });
    const reimported = must(
      core.listItems({ spaceId: workshop.id }).find((i) => i.title === "Finalize DNS"),
      "reimported item",
    );
    expect(reimported.listId).toBe(secondList.id);

    // 5. Backup verification counts lists
    const dbDir = mkdtempSync(join(tmpdir(), "b4work-bak-list-"));
    tempDirs.push(dbDir);
    const dbPath = join(dbDir, "state.sqlite");
    const diskCore = new B4WorkCore(dbPath);
    try {
      const { space: s } = diskCore.createSpace({ name: "Workshop", template: "life_area" });
      diskCore.createList({ spaceId: s.id, name: "Website launch" });
    } finally {
      diskCore.close();
    }
    const verified = verifySqliteBackup(dbPath);
    expect(verified.ok).toBe(true);
    expect(verified.counts.lists).toBe(2); // General + Website launch
  });

  it("covers audit invariants: redaction, settings/create undo+redo, subtask inheritance, archive-done scope, mirror clear, view import remap, batch undo, and standing orders", () => {
    const {
      space: workshop,
      statuses,
      lists: workshopLists,
    } = core.createSpace({
      name: "Workshop",
      template: "life_area",
    });
    const workshopGeneral = must(workshopLists?.[0], "workshop General list");
    const { space: studio, lists: studioLists } = core.createSpace({
      name: "Studio",
      template: "life_area",
    });
    const studioGeneral = must(studioLists?.[0], "studio General list");
    const todo = must(
      statuses.find((s) => s.group === "todo"),
      "todo",
    );
    const inProgress = must(
      statuses.find((s) => s.group === "in_progress"),
      "inProgress",
    );
    const done = must(
      statuses.find((s) => s.group === "done"),
      "done",
    );

    // History redaction scrubs list.created snapshots & uses List nouns
    const secretList = core.createList({
      spaceId: workshop.id,
      name: "TopSecretList",
      description: "Initial secret notes",
    });
    core.updateList(secretList.id, { description: "Public notes" });
    const listEvents = core.listEvents({ limit: 50 }).filter((e) => e.entityId === secretList.id);
    const updateEv = must(
      listEvents.find((e) => e.action === "list.updated"),
      "list.updated event",
    );
    const createEv = must(
      listEvents.find((e) => e.action === "list.created"),
      "list.created event",
    );
    core.redactEvent(updateEv.id);
    const afterRedactCreate = core.conn.db
      .prepare("SELECT patch_after_json FROM event_log WHERE id = ?")
      .get(createEv.id) as { patch_after_json: string | null };
    expect(afterRedactCreate.patch_after_json ?? "").not.toContain("Initial secret notes");
    core.redactEvent(createEv.id);
    const createRow = core.conn.db
      .prepare("SELECT summary FROM event_log WHERE id = ?")
      .get(createEv.id) as { summary: string };
    expect(createRow.summary).toBe("List created");

    // Undo & Redo of list.settings never 409s
    const settingsBatch = "batch-list-settings";
    core.updateList(secretList.id, { settings: { note: "custom" } }, { batchId: settingsBatch });
    expect(core.getList(secretList.id)?.settings.note).toBe("custom");
    core.undoBatch(settingsBatch);
    expect(core.getList(secretList.id)?.settings.note).toBeUndefined();
    core.redoBatch(settingsBatch);
    expect(core.getList(secretList.id)?.settings.note).toBe("custom");

    // Undoing list.created is skipped while items still live in it, and succeeds once empty (with Redo restoring it)
    const tempList = core.createList(
      { spaceId: workshop.id, name: "Undoable Launch" },
      { batchId: "batch-list-create" },
    );
    const member = core.createItem(
      { spaceId: workshop.id, listId: tempList.id, title: "Member task" },
      { batchId: "batch-member-create" },
    );
    expect(core.listItems({ spaceId: workshop.id, listId: tempList.id }).map((i) => i.id)).toEqual([
      member.id,
    ]);
    const blockedPreview = core.previewUndoBatch("batch-list-create");
    expect(blockedPreview.keptCreated.some((s) => s.id === tempList.id)).toBe(true);
    core.updateItem(member.id, { listId: workshopGeneral.id });
    core.undoBatch("batch-list-create");
    expect(core.getList(tempList.id)).toBeNull();
    core.redoBatch("batch-list-create");
    expect(core.getList(tempList.id)).not.toBeNull();

    // Subtasks inherit parent listId, follow parent list changes, and show up in list/search filters
    const alpha = core.createList({
      spaceId: workshop.id,
      name: "Alpha Build",
    });
    const beta = core.createList({ spaceId: workshop.id, name: "Beta Build" });
    const parentTask = core.createItem({
      spaceId: workshop.id,
      listId: alpha.id,
      statusId: todo.id,
      title: "Build release pipeline",
    });
    const childSub = core.createItem({
      spaceId: workshop.id,
      parentId: parentTask.id,
      statusId: inProgress.id,
      title: "Configure signing step",
    });
    expect(childSub.listId).toBe(alpha.id);
    // Strict Space root enforces NOT NULL items.list_id; subtask matches list filter & search cleanly
    expect(() =>
      core.conn.db.prepare("UPDATE items SET list_id = NULL WHERE id = ?").run(childSub.id),
    ).toThrow(/NOT NULL/);
    expect(
      core
        .listItems({ spaceId: workshop.id, listId: alpha.id, topLevelOnly: false })
        .some((i) => i.id === childSub.id),
    ).toBe(true);
    expect(
      core.search("Configure signing", { listIds: [alpha.id] }).some((r) => r.id === childSub.id),
    ).toBe(true);

    // Moving parent to Beta cascades listId to subtask atomically (with Undo)
    core.updateItem(parentTask.id, { listId: beta.id }, { batchId: "batch-move-list" });
    expect(core.getItem(childSub.id)?.listId).toBe(beta.id);
    core.undoBatch("batch-move-list");
    expect(core.getItem(parentTask.id)?.listId).toBe(alpha.id);

    // Archive done scoped to listId only archives that list's finished items
    const doneAlpha = core.createItem({
      spaceId: workshop.id,
      listId: alpha.id,
      statusId: done.id,
      title: "Done in alpha",
    });
    const doneBeta = core.createItem({
      spaceId: workshop.id,
      listId: beta.id,
      statusId: done.id,
      title: "Done in beta",
    });
    const doneNone = core.createItem({
      spaceId: workshop.id,
      statusId: done.id,
      title: "Done in general",
    });
    const archPreview = core.previewArchiveDoneItems({
      spaceId: workshop.id,
      statusId: done.id,
      listId: alpha.id,
      dateKey: "2026-12-26",
    });
    expect(archPreview.counts.all).toBe(1);
    const archRes = core.archiveDoneItems({
      spaceId: workshop.id,
      statusId: done.id,
      listId: alpha.id,
      olderThan: "all",
      dateKey: "2026-12-26",
    });
    expect(archRes.archivedCount).toBe(1);
    expect(core.getItem(doneAlpha.id)?.archivedAt).not.toBeNull();
    expect(core.getItem(doneBeta.id)?.archivedAt).toBeNull();
    expect(core.getItem(doneNone.id)?.archivedAt).toBeNull();

    // Vault Mirror moves item back to Space's default list when b4work_list is removed from frontmatter
    const mirrorDir = mkdtempSync(join(tmpdir(), "b4work-mirror-clear-list-"));
    tempDirs.push(mirrorDir);
    exportVaultMirror(core, mirrorDir);
    const taskFile = join(
      mirrorDir,
      "Spaces",
      workshop.slug,
      "Items",
      `build-release-pipeline-${parentTask.id.slice(0, 8)}.md`,
    );
    const taskMd = readFileSync(taskFile, "utf8");
    expect(taskMd).toContain('b4work_list: "Alpha Build"');
    const strippedMd = taskMd.replace(/^b4work_list:.*\n/m, "");
    writeFileSync(taskFile, strippedMd, "utf8");
    const impClear = importVaultMirror(core, mirrorDir, { force: true });
    expect(impClear.conflicts).toEqual([]);
    expect(core.getItem(parentTask.id)?.listId).toBe(workshopGeneral.id);

    // JSON import remaps Saved View & Smart View listIds when list dedupes by name
    const savedView = {
      id: "sv-alpha",
      name: "Alpha items",
      filterText: "",
      statusIds: [],
      statusGroups: [],
      priorities: [],
      labelIds: [],
      noLabel: false,
      listIds: [alpha.id, "none"],
      cycleIds: [],
      waitingOn: [],
      planned: [],
      dueWindows: [],
      estimates: [],
      addedWindow: null,
      changedWindow: null,
      finishedWindow: null,
      showCompleted: true,
      groupBy: "status" as const,
      sortBy: "manual" as const,
      sortAsc: true,
    };
    core.updateSpace(workshop.id, { settings: { savedViews: [savedView] } });
    core.createSmartView({
      name: "Smart Alpha",
      icon: "filter",
      color: "#6366f1",
      filter: {
        spaceIds: [workshop.id],
        listIds: [alpha.id, "none"],
      },
    });
    const exportJson = JSON.stringify(buildWorkspaceJsonExport(core));
    const destCore = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const { space: destWorkshop } = destCore.createSpace({
        name: "Workshop",
        template: "life_area",
      });
      const existingDestAlpha = destCore.createList({
        spaceId: destWorkshop.id,
        name: "Alpha Build",
      });
      commitWorkspaceImport(destCore, {
        format: "b4work_json",
        content: exportJson,
      });
      const liveDestWorkshop = must(destCore.getSpace(destWorkshop.id), "dest workshop");
      const importedSavedViews = (liveDestWorkshop.settings.savedViews ?? []) as Array<{
        name: string;
        listIds?: string[];
      }>;
      const importedSv = must(
        importedSavedViews.find((v) => v.name === "Alpha items"),
        "imported saved view",
      );
      expect(importedSv.listIds).toEqual([existingDestAlpha.id, "none"]);
      const importedSmart = must(
        destCore.listSmartViews().find((v) => v.name === "Smart Alpha"),
        "imported smart view",
      );
      expect(importedSmart.filter.listIds).toEqual([existingDestAlpha.id, "none"]);
    } finally {
      destCore.close();
    }

    // Batch Undo couples listId with spaceId when spaceId conflicts
    const moveItem = core.createItem({
      spaceId: workshop.id,
      listId: beta.id,
      title: "Cross-space move item",
    });
    core.updateItem(moveItem.id, { spaceId: studio.id }, { batchId: "batch-space-move" });
    expect(core.getItem(moveItem.id)?.listId).toBe(studioGeneral.id);
    const { space: attic } = core.createSpace({ name: "Attic", template: "life_area" });
    core.updateItem(moveItem.id, { spaceId: attic.id });
    const moveVersionBeforeUndo = must(core.getItem(moveItem.id), "moveItem").version;
    const moveUndoPreview = core.previewUndoBatch("batch-space-move");
    expect(moveUndoPreview.undoableCount).toBe(0);
    expect(moveUndoPreview.skipped.length).toBe(1);
    expect(moveUndoPreview.skipped[0]?.fields).toContain("listId");
    expect(() => core.undoBatch("batch-space-move")).toThrow(/changed again later/);
    expect(core.getItem(moveItem.id)?.version).toBe(moveVersionBeforeUndo);

    // Batch Undo handles lists.reordered conflict cleanly (skips reorder while undoing sibling change)
    const siblingItem = core.createItem({ spaceId: workshop.id, title: "Reorder sibling" });
    core.updateItem(
      siblingItem.id,
      { title: "Reorder sibling renamed" },
      { batchId: "batch-reorder-1" },
    );
    const reordered1 = core.reorderLists(
      { spaceId: workshop.id, ids: [beta.id, alpha.id] },
      { batchId: "batch-reorder-1" },
    );
    expect(reordered1[0]?.id).toBe(beta.id);
    core.reorderLists({ spaceId: workshop.id, ids: [alpha.id, beta.id] });
    const reorderUndoPreview = core.previewUndoBatch("batch-reorder-1");
    expect(reorderUndoPreview.skipped.some((s) => s.entityType === "lists")).toBe(true);
    const reorderUndoResult = core.undoBatch("batch-reorder-1");
    expect(reorderUndoResult.skipped.some((s) => s.entityType === "lists")).toBe(true);
    expect(core.getItem(siblingItem.id)?.title).toBe("Reorder sibling");

    // summarizeBatch uses "Deleted list ..." when deleting a list with items
    const delList = core.createList({ spaceId: workshop.id, name: "Temporary Initiative" });
    core.createItem({ spaceId: workshop.id, listId: delList.id, title: "Attached item" });
    const delRes = core.deleteList(delList.id);
    const delBatches = core.listBatches({ limit: 10 });
    const delBatch = must(
      delBatches.find((b) => b.batchId === delRes.batchId),
      "delete list batch",
    );
    expect(delBatch.summary).toBe('Deleted list "Temporary Initiative"');

    // Standing Order for items.create matches when spaceId is omitted and inferred from listId
    const commands = new CommandRegistry(core);
    core.createStandingOrder({
      name: "Auto add in Workshop",
      commandId: "items.create",
      spaceId: workshop.id,
      enabled: true,
      maxPerHour: 20,
    });
    const { parsed: validatedCreate, targetSpaceId } = commands.validateProposalCommand(
      "items.create",
      { title: "Auto-approved list task", listId: beta.id },
    );
    expect(targetSpaceId).toBe(workshop.id);
    const proposalOutcome = core.submitProposal(
      {
        commandId: "items.create",
        payload: validatedCreate,
        spaceId: targetSpaceId,
        title: 'Add "Auto-approved list task"',
        requestedBy: "agent-test",
        kind: "command",
      },
      (proposal, execOpts) => commands.execute(proposal.commandId, proposal.payload, execOpts),
      { actor: { type: "agent", id: "agent-test" } },
    );
    expect(proposalOutcome.autoApproved).toBe(true);
  });
});
