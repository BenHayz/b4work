import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { B4WorkCore, createSqliteBackup, listBackups } from "@b4work/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";

const HUMAN_TOKEN = "human-token-0123456789abcdef";
const AGENT_TOKEN = "agent-token-0123456789abcdef";

function headers(token = HUMAN_TOKEN) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

describe("HTTP routes for subtasks cascades, Trash restore, and Backup deletion", () => {
  const dirs: string[] = [];

  function createFixture() {
    const dir = mkdtempSync(join(tmpdir(), "b4work-srv-p1-"));
    dirs.push(dir);
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    const app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
    return { dir, dbPath, core, app };
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("PATCH /api/items/:id surfaces affectedSubtasks, archivedBecauseNoCanceledStatus, and openSubtaskIds", async () => {
    const { core, app } = createFixture();
    try {
      const kitchen = core.createSpace({ name: "Kitchen", template: "project" });
      const garden = core.createSpace({ name: "Garden", template: "blank" });
      const canceled = kitchen.statuses.find((s) => s.group === "canceled");

      const parent = core.createItem({ spaceId: kitchen.space.id, title: "Plan party" });
      const sub1 = core.createItem({
        spaceId: kitchen.space.id,
        parentId: parent.id,
        title: "Buy candles",
      });
      const sub2 = core.createItem({
        spaceId: kitchen.space.id,
        parentId: parent.id,
        title: "Order cake",
      });

      // Normal edit omits extra fields
      const plainRes = await app.request(`/api/items/${parent.id}`, {
        method: "PATCH",
        headers: headers(),
        body: JSON.stringify({ priority: "high" }),
      });
      expect(plainRes.status).toBe(200);
      const plainBody = (await plainRes.json()) as Record<string, unknown>;
      expect(Object.keys(plainBody)).toEqual(["item"]);

      // Move Space returns affectedSubtasks
      const moveRes = await app.request(`/api/items/${parent.id}`, {
        method: "PATCH",
        headers: headers(),
        body: JSON.stringify({ spaceId: garden.space.id }),
      });
      expect(moveRes.status).toBe(200);
      expect(await moveRes.json()).toMatchObject({ affectedSubtasks: 2 });

      // Completing parent with open subtasks returns openSubtaskIds and leaves subtasks open
      const doneRes = await app.request(`/api/items/${parent.id}`, {
        method: "PATCH",
        headers: headers(),
        body: JSON.stringify({ completedAt: core.nowIso() }),
      });
      expect(doneRes.status).toBe(200);
      const doneBody = (await doneRes.json()) as { openSubtaskIds?: string[] };
      expect(doneBody.openSubtaskIds?.sort()).toEqual([sub1.id, sub2.id].sort());
      expect(core.getItem(sub1.id)?.completedAt).toBeNull();

      // Moving a canceled item to Blank Space reports archivedBecauseNoCanceledStatus
      const idea = core.createItem({
        spaceId: kitchen.space.id,
        title: "Old idea",
        statusId: canceled?.id,
      });
      const cancMoveRes = await app.request(`/api/items/${idea.id}`, {
        method: "PATCH",
        headers: headers(),
        body: JSON.stringify({ spaceId: garden.space.id }),
      });
      expect(cancMoveRes.status).toBe(200);
      expect(await cancMoveRes.json()).toMatchObject({
        archivedBecauseNoCanceledStatus: true,
        item: { spaceId: garden.space.id },
      });
      expect(core.getItem(idea.id)?.archivedAt).not.toBeNull();
    } finally {
      core.close();
    }
  });

  it("POST /api/trash/restore returns restoredSubtaskCount, relinkedItemCount, and supports includeParent", async () => {
    const { core, app } = createFixture();
    try {
      const { space } = core.createSpace({ name: "Bakery", template: "project" });
      const parent = core.createItem({ spaceId: space.id, title: "Opening day" });
      const sub = core.createItem({ spaceId: space.id, parentId: parent.id, title: "Order cups" });
      core.deleteItem(parent.id);

      const res = await app.request("/api/trash/restore", {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ entityType: "item", id: sub.id, includeParent: true }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        restored: { id: string; restoredSubtaskCount?: number };
      };
      expect(body.restored.id).toBe(parent.id);
      expect(body.restored.restoredSubtaskCount).toBe(1);
      expect(core.getItem(sub.id)?.parentId).toBe(parent.id);

      const cycle = core.createCycle({
        spaceId: space.id,
        name: "Week 1",
        startDate: "2026-12-21",
        endDate: "2026-12-27",
      });
      core.updateItem(parent.id, { cycleId: cycle.id });
      core.deleteCycle(cycle.id);

      const cycRes = await app.request("/api/trash/restore", {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ entityType: "cycle", id: cycle.id }),
      });
      expect(cycRes.status).toBe(200);
      expect(await cycRes.json()).toMatchObject({
        restored: { id: cycle.id, relinkedItemCount: 1 },
      });
      expect(core.getItem(parent.id)?.cycleId).toBe(cycle.id);
    } finally {
      core.close();
    }
  });

  it("DELETE /api/backups/:filename is human-only and removes the local backup file", async () => {
    const { dbPath, core, app } = createFixture();
    try {
      const snap = createSqliteBackup(core);

      // Agent token MUST be refused with 403
      const agentRes = await app.request(`/api/backups/${encodeURIComponent(snap.filename)}`, {
        method: "DELETE",
        headers: headers(AGENT_TOKEN),
      });
      expect(agentRes.status).toBe(403);
      expect(listBackups(dbPath).some((b) => b.filename === snap.filename)).toBe(true);

      // Human token succeeds
      const humanRes = await app.request(`/api/backups/${encodeURIComponent(snap.filename)}`, {
        method: "DELETE",
        headers: headers(HUMAN_TOKEN),
      });
      expect(humanRes.status).toBe(200);
      expect(await humanRes.json()).toEqual({ deleted: true, filename: snap.filename });
      expect(listBackups(dbPath).some((b) => b.filename === snap.filename)).toBe(false);

      // Deleting again returns 404
      const missingRes = await app.request(`/api/backups/${encodeURIComponent(snap.filename)}`, {
        method: "DELETE",
        headers: headers(HUMAN_TOKEN),
      });
      expect(missingRes.status).toBe(404);
    } finally {
      core.close();
    }
  });

  it("PATCH /api/items/:id and POST /api/items/bulk report movedPagesCount, droppedLabels, and droppedCycleName", async () => {
    const { core, app } = createFixture();
    try {
      const bakery = core.createSpace({ name: "Bakery", template: "project" });
      const pantry = core.createSpace({ name: "Pantry", template: "project" });
      const oven = core.createLabel({ spaceId: bakery.space.id, name: "oven", color: "#f97316" });
      const january = core.createCycle({
        spaceId: bakery.space.id,
        name: "January",
        startDate: "2026-12-20",
        endDate: "2026-12-27",
      });

      const flour = core.createItem({
        spaceId: bakery.space.id,
        title: "Order flour",
        labelIds: [oven.id],
        cycleId: january.id,
      });
      const flourPage = core.createPage({
        spaceId: bakery.space.id,
        title: "Order flour · Notes",
        linkedItemId: flour.id,
      });

      const moveRes = await app.request(`/api/items/${flour.id}`, {
        method: "PATCH",
        headers: headers(),
        body: JSON.stringify({ spaceId: pantry.space.id }),
      });
      expect(moveRes.status).toBe(200);
      expect(await moveRes.json()).toMatchObject({
        movedPagesCount: 1,
        droppedLabels: ["oven"],
        droppedCycleName: "January",
        item: { spaceId: pantry.space.id },
      });
      expect(core.getPage(flourPage.id)?.spaceId).toBe(pantry.space.id);

      const yeast = core.createItem({
        spaceId: bakery.space.id,
        title: "Order yeast",
        labelIds: [oven.id],
      });
      core.createPage({
        spaceId: bakery.space.id,
        title: "Yeast notes",
        linkedItemId: yeast.id,
      });
      const bulkRes = await app.request("/api/items/bulk", {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({
          action: "update",
          ids: [yeast.id],
          patch: { spaceId: pantry.space.id },
        }),
      });
      expect(bulkRes.status).toBe(200);
      expect(await bulkRes.json()).toMatchObject({
        updatedCount: 1,
        movedPagesCount: 1,
        droppedLabels: ["oven"],
      });

      // Moving a subtask across Spaces reports detachedFromParentTitle / detachedParents
      const fence = core.createItem({ spaceId: bakery.space.id, title: "Paint the fence" });
      const paint = core.createItem({
        spaceId: bakery.space.id,
        parentId: fence.id,
        title: "Buy the paint",
      });
      const brushes = core.createItem({
        spaceId: bakery.space.id,
        parentId: fence.id,
        title: "Buy brushes",
      });
      const singleDetach = await app.request(`/api/items/${paint.id}`, {
        method: "PATCH",
        headers: headers(),
        body: JSON.stringify({ spaceId: pantry.space.id }),
      });
      expect(singleDetach.status).toBe(200);
      expect(await singleDetach.json()).toMatchObject({
        detachedFromParentTitle: "Paint the fence",
        item: { spaceId: pantry.space.id, parentId: null },
      });

      const bulkDetach = await app.request("/api/items/bulk", {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({
          action: "update",
          ids: [brushes.id],
          patch: { spaceId: pantry.space.id },
        }),
      });
      expect(bulkDetach.status).toBe(200);
      expect(await bulkDetach.json()).toMatchObject({
        updatedCount: 1,
        detachedParents: ["Paint the fence"],
      });
    } finally {
      core.close();
    }
  });

  it("GET /api/spaces/:id/delete-info is human-only and reports pages belonging to items in other Spaces", async () => {
    const { core, app } = createFixture();
    try {
      const oldFlat = core.createSpace({ name: "Old flat", template: "project" });
      const newFlat = core.createSpace({ name: "New flat", template: "project" });
      const item = core.createItem({ spaceId: newFlat.space.id, title: "Measure the rooms" });
      core.createPage({
        spaceId: oldFlat.space.id,
        title: "Measure the rooms · Notes",
        linkedItemId: item.id,
      });

      const agentRes = await app.request(`/api/spaces/${oldFlat.space.id}/delete-info`, {
        method: "GET",
        headers: headers(AGENT_TOKEN),
      });
      expect(agentRes.status).toBe(403);

      const humanRes = await app.request(`/api/spaces/${oldFlat.space.id}/delete-info`, {
        method: "GET",
        headers: headers(HUMAN_TOKEN),
      });
      expect(humanRes.status).toBe(200);
      expect(await humanRes.json()).toEqual({
        externalLinkedPages: [
          { spaceId: newFlat.space.id, spaceName: "New flat", pageCount: 1, itemCount: 1 },
        ],
        completedItemsCount: 0,
        focusMinutes: 0,
      });
    } finally {
      core.close();
    }
  });

  it("surfaces endedRepeat/endedRepeatCount across PATCH, reorder, bulk, welcome-back, and rejects /skip on canceled/archived items (#32)", async () => {
    const { core, app } = createFixture();
    try {
      const work = core.createSpace({ name: "Work", template: "project" });
      const done = work.statuses.find((s) => s.group === "done");
      const canceled = work.statuses.find((s) => s.group === "canceled");
      if (!done || !canceled) throw new Error("Missing statuses");
      const weekly = { frequency: "weekly" as const, interval: 1, from: "scheduled" as const };

      // 1. PATCH cancel open repeating item -> endedRepeat: true; /skip -> 400
      const plants = core.createItem({
        spaceId: work.space.id,
        title: "Water the plants",
        scheduledFor: "2026-12-28",
        repeatRule: weekly,
      });
      const cancelRes = await app.request(`/api/items/${plants.id}`, {
        method: "PATCH",
        headers: headers(),
        body: JSON.stringify({ statusId: canceled.id }),
      });
      expect(cancelRes.status).toBe(200);
      expect(await cancelRes.json()).toMatchObject({ endedRepeat: true, endedRepeatCount: 1 });

      const skipCanceledRes = await app.request(`/api/items/${plants.id}/skip`, {
        method: "POST",
        headers: headers(),
        body: "{}",
      });
      expect(skipCanceledRes.status).toBe(422);
      expect((await skipCanceledRes.json()) as { error: string }).toMatchObject({
        error: expect.stringMatching(/canceled item/i),
      });

      // 2. PATCH archive open repeating item -> endedRepeat: true; /skip -> 400
      const cat = core.createItem({
        spaceId: work.space.id,
        title: "Feed the cat",
        scheduledFor: "2026-12-28",
        repeatRule: weekly,
      });
      const archiveRes = await app.request(`/api/items/${cat.id}`, {
        method: "PATCH",
        headers: headers(),
        body: JSON.stringify({ archivedAt: core.nowIso() }),
      });
      expect(archiveRes.status).toBe(200);
      expect(await archiveRes.json()).toMatchObject({ endedRepeat: true, endedRepeatCount: 1 });

      const skipArchivedRes = await app.request(`/api/items/${cat.id}/skip`, {
        method: "POST",
        headers: headers(),
        body: "{}",
      });
      expect(skipArchivedRes.status).toBe(422);
      expect((await skipArchivedRes.json()) as { error: string }).toMatchObject({
        error: expect.stringMatching(/archived item/i),
      });

      // 3. PATCH archive already-done repeating item -> NO endedRepeat
      const finished = core.createItem({
        spaceId: work.space.id,
        title: "Finished weekly",
        scheduledFor: "2026-12-28",
        repeatRule: weekly,
      });
      core.updateItem(finished.id, { statusId: done.id });
      const archiveDoneRes = await app.request(`/api/items/${finished.id}`, {
        method: "PATCH",
        headers: headers(),
        body: JSON.stringify({ archivedAt: core.nowIso() }),
      });
      expect(archiveDoneRes.status).toBe(200);
      const archiveDoneBody = (await archiveDoneRes.json()) as Record<string, unknown>;
      expect(archiveDoneBody.endedRepeat).toBeUndefined();
      expect(archiveDoneBody.endedRepeatCount).toBeUndefined();

      // 4. POST /api/items/reorder to Canceled -> endedRepeat: true
      const card = core.createItem({
        spaceId: work.space.id,
        title: "Weekly status update",
        scheduledFor: "2026-12-28",
        repeatRule: weekly,
      });
      const reorderRes = await app.request("/api/items/reorder", {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({
          spaceId: work.space.id,
          moves: [{ id: card.id, statusId: canceled.id, position: "a0" }],
        }),
      });
      expect(reorderRes.status).toBe(200);
      expect(await reorderRes.json()).toMatchObject({ endedRepeat: true, endedRepeatCount: 1 });

      // 5. POST /api/items/bulk -> endedRepeatCount
      const b1 = core.createItem({ spaceId: work.space.id, title: "B1", repeatRule: weekly });
      const b2 = core.createItem({ spaceId: work.space.id, title: "B2", repeatRule: weekly });
      const b3 = core.createItem({ spaceId: work.space.id, title: "B3" });
      const bulkRes = await app.request("/api/items/bulk", {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({
          action: "update",
          ids: [b1.id, b2.id, b3.id],
          patch: { archivedAt: core.nowIso() },
        }),
      });
      expect(bulkRes.status).toBe(200);
      expect(await bulkRes.json()).toMatchObject({ updatedCount: 3, endedRepeatCount: 2 });

      // 6. POST /api/today/welcome-back (drop_all) -> endedRepeatCount
      core.createItem({
        spaceId: work.space.id,
        title: "Earlier repeating",
        scheduledFor: "2026-01-01",
        repeatRule: weekly,
      });
      core.createItem({
        spaceId: work.space.id,
        title: "Earlier plain",
        scheduledFor: "2026-01-01",
      });
      const wbRes = await app.request("/api/today/welcome-back", {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ action: "drop_all", dateKey: "2026-12-28" }),
      });
      expect(wbRes.status).toBe(200);
      expect(await wbRes.json()).toMatchObject({ count: 2, endedRepeatCount: 1 });
    } finally {
      core.close();
    }
  });
});
