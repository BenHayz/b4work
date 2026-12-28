import { CreateItemInputSchema, UpdateItemInputSchema } from "@b4work/contracts";
import { describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

describe("Wave 22A (v1.5.0) Focus Extend, Recently Deleted (Trash) & Event Log Filters", () => {
  it("extendFocusSession validates human-only actor, running state, 240m cap, and supports Undo/Redo", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const session = core.startFocusSession({ plannedMinutes: 25, label: "Deep work" });

      // Agent actor rejected (403)
      expect(() =>
        core.extendFocusSession(
          { id: session.id, addMinutes: 10 },
          { actor: { type: "agent", id: "mcp-agent" } },
        ),
      ).toThrow(/Only a human user/i);

      // Human extends +15m -> 40m
      const extended = core.extendFocusSession({ id: session.id, addMinutes: 15 });
      expect(extended.plannedMinutes).toBe(40);

      // Undo reverts plannedMinutes back to 25m
      const extEv = core.listEvents({ limit: 5 }).find((e) => e.action === "focus.extended");
      expect(extEv).toBeTruthy();
      const undoEv = core.undoEvent(extEv?.id ?? "");
      expect(core.getActiveFocusSession()?.plannedMinutes).toBe(25);

      // Redo restores 40m
      core.undoEvent(undoEv.id);
      expect(core.getActiveFocusSession()?.plannedMinutes).toBe(40);

      // Clamping to 240m and rejecting once already at 240m
      core.extendFocusSession({ id: session.id, addMinutes: 120 }); // 160m
      const capped = core.extendFocusSession({ id: session.id, addMinutes: 120 }); // clamped to 240m
      expect(capped.plannedMinutes).toBe(240);
      expect(() => core.extendFocusSession({ id: session.id, addMinutes: 5 })).toThrow(
        /at most 4 hours/i,
      );

      // Extending completed session rejected (409)
      core.completeFocusSession({ id: session.id, actualMinutes: 30 });
      expect(() => core.extendFocusSession({ id: session.id, addMinutes: 5 })).toThrow(
        /already finished/i,
      );
    } finally {
      core.close();
    }
  });

  it("extendFocusSession counts from now when the timer's time is already up, caps at 240m, and preserves Undo (#37)", () => {
    let now = new Date("2026-12-22T10:00:00.000Z");
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      // 1) Active timer (01:59 left) keeps adding directly to plannedMinutes
      const active = core.startFocusSession({ plannedMinutes: 25, label: "Draft the letter" });
      now = new Date("2026-12-22T10:23:01.000Z");
      const activeEffects = { addedMinutes: 0 };
      const extendedActive = core.extendFocusSession(
        { id: active.id, addMinutes: 5 },
        { focusExtendEffects: activeEffects },
      );
      expect(extendedActive.plannedMinutes).toBe(30);
      expect(activeEffects.addedMinutes).toBe(5);
      core.cancelFocusSession(active.id);

      // 2) Expired 25m timer returned to 32m after start (7m overdue): +5m -> 37m total
      now = new Date("2026-12-22T11:00:00.000Z");
      const expired = core.startFocusSession({ plannedMinutes: 25, label: "Draft the letter" });
      now = new Date("2026-12-22T11:32:00.000Z");
      const expiredEffects = { addedMinutes: 0 };
      const extendedExpired = core.extendFocusSession(
        { id: expired.id, addMinutes: 5 },
        { focusExtendEffects: expiredEffects },
      );
      expect(extendedExpired.plannedMinutes).toBe(37);
      expect(expiredEffects.addedMinutes).toBe(5);

      const extEv = core.listEvents({ limit: 5 }).find((e) => e.action === "focus.extended");
      expect(extEv?.summary).toBe('Extended focus "Draft the letter" by +5m (37m total)');

      // One Undo restores the original 25m planned duration; Redo brings 37m back
      const undoEv = core.undoEvent(extEv?.id ?? "");
      expect(core.getActiveFocusSession()?.plannedMinutes).toBe(25);
      core.undoEvent(undoEv.id);
      expect(core.getActiveFocusSession()?.plannedMinutes).toBe(37);

      // Five minutes later, stopping without explicit minutes logs 37m (matching the updated plan)
      now = new Date("2026-12-22T11:37:00.000Z");
      const completed = core.completeFocusSession({ id: expired.id });
      expect(completed.actualMinutes).toBe(37);

      // 3) Fractional seconds (32m 15s -> 37, 32m 45s -> 38) and 5m later completion matches plan
      now = new Date("2026-12-22T12:00:00.000Z");
      const fracLow = core.startFocusSession({ plannedMinutes: 25, label: "Low frac" });
      now = new Date("2026-12-22T12:32:15.000Z");
      expect(core.extendFocusSession({ id: fracLow.id, addMinutes: 5 }).plannedMinutes).toBe(37);
      now = new Date("2026-12-22T12:37:15.000Z");
      expect(core.completeFocusSession({ id: fracLow.id }).actualMinutes).toBe(37);

      now = new Date("2026-12-22T13:00:00.000Z");
      const fracHigh = core.startFocusSession({ plannedMinutes: 25, label: "High frac" });
      now = new Date("2026-12-22T13:32:45.000Z");
      expect(core.extendFocusSession({ id: fracHigh.id, addMinutes: 5 }).plannedMinutes).toBe(38);
      now = new Date("2026-12-22T13:37:45.000Z");
      expect(core.completeFocusSession({ id: fracHigh.id }).actualMinutes).toBe(38);

      // 4) Forgotten timer started 60m ago + 15m -> 75m (15:00 remaining immediately)
      now = new Date("2026-12-22T14:00:00.000Z");
      const forgotten = core.startFocusSession({ plannedMinutes: 25, label: "Forgotten" });
      now = new Date("2026-12-22T15:00:00.000Z");
      const forgottenEffects = { addedMinutes: 0 };
      const extendedForgotten = core.extendFocusSession(
        { id: forgotten.id, addMinutes: 15 },
        { focusExtendEffects: forgottenEffects },
      );
      expect(extendedForgotten.plannedMinutes).toBe(75);
      expect(forgottenEffects.addedMinutes).toBe(15);
      core.cancelFocusSession(forgotten.id);

      // 5) 240-minute cap: active at 230m + 15m -> 240m (+10m), expired at 235m + 15m -> 240m (+5m),
      //    and expired at >= 240m refuses cleanly without changing plannedMinutes
      now = new Date("2026-12-22T16:00:00.000Z");
      const nearCapActive = core.startFocusSession({ plannedMinutes: 230, label: "Long active" });
      const activeCapEffects = { addedMinutes: 0 };
      expect(
        core.extendFocusSession(
          { id: nearCapActive.id, addMinutes: 15 },
          { focusExtendEffects: activeCapEffects },
        ).plannedMinutes,
      ).toBe(240);
      expect(activeCapEffects.addedMinutes).toBe(10);
      core.cancelFocusSession(nearCapActive.id);

      now = new Date("2026-12-22T16:00:00.000Z");
      const nearCapExpired = core.startFocusSession({ plannedMinutes: 25, label: "Near cap" });
      now = new Date("2026-12-22T19:55:00.000Z"); // 235m elapsed
      const expiredCapEffects = { addedMinutes: 0 };
      expect(
        core.extendFocusSession(
          { id: nearCapExpired.id, addMinutes: 15 },
          { focusExtendEffects: expiredCapEffects },
        ).plannedMinutes,
      ).toBe(240);
      expect(expiredCapEffects.addedMinutes).toBe(5);
      core.cancelFocusSession(nearCapExpired.id);

      now = new Date("2026-12-22T16:00:00.000Z");
      const pastCapExpired = core.startFocusSession({ plannedMinutes: 25, label: "Overnight" });
      now = new Date("2026-12-22T20:00:00.000Z"); // 240m elapsed
      expect(() => core.extendFocusSession({ id: pastCapExpired.id, addMinutes: 5 })).toThrow(
        /4 hours long/i,
      );
      expect(core.getActiveFocusSession()?.plannedMinutes).toBe(25);
      now = new Date("2026-12-22T21:00:00.000Z"); // 300m elapsed
      expect(() => core.extendFocusSession({ id: pastCapExpired.id, addMinutes: 15 })).toThrow(
        /4 hours long/i,
      );
      expect(core.getActiveFocusSession()?.plannedMinutes).toBe(25);
    } finally {
      core.close();
    }
  });

  it("listTrash and restoreFromTrash enforce module gating, parentSpaceDeleted, healing invariants, and Undo/Redo", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const { space, statuses } = core.createSpace({ name: "Platform", template: "project" });
      core.setModuleConfig("habits", { spaceId: space.id, enabled: true });
      const label = core.createLabel({ spaceId: space.id, name: "Infra", color: "#6366f1" });
      const cycle = core.createCycle({
        spaceId: space.id,
        name: "Sprint 1",
        startDate: "2026-12-20",
        endDate: "2026-12-27",
      });
      const parentItem = core.createItem({
        spaceId: space.id,
        title: "Parent Epic",
        statusId: statuses[0]?.id,
      });
      const childItem = core.createItem({
        spaceId: space.id,
        title: "Child %_Task",
        parentId: parentItem.id,
        cycleId: cycle.id,
        labelIds: [label.id],
      });
      const page = core.createPage({
        spaceId: space.id,
        title: "Runbook",
        contentMd: "# Steps",
        linkedItemId: parentItem.id,
      });
      const habit = core.createHabit({
        spaceId: space.id,
        title: "Daily Stretch",
        targetPerWeek: 5,
      });

      // Soft-delete everything: child, parent, cycle, label, page, habit, then Space
      core.deleteItem(childItem.id);
      core.deleteItem(parentItem.id);
      core.deleteCycle(cycle.id);
      core.deleteLabel(label.id);
      core.deletePage(page.id);
      core.deleteHabit(habit.id);
      core.deleteSpace(space.id);

      // Agent actor cannot restore
      expect(() =>
        core.restoreFromTrash(
          { entityType: "space", id: space.id },
          { actor: { type: "agent", id: "bot" } },
        ),
      ).toThrow(/Only a human user/i);

      // Trash lists Space & marks children with parentSpaceDeleted: true
      const allTrash = core.listTrash({ limit: 50 });
      const trashedChild = allTrash.find((e) => e.id === childItem.id);
      expect(trashedChild?.parentSpaceDeleted).toBe(true);

      // Wildcard LIKE escaping: searching `%_` matches literal "Child %_Task" only
      const likeHits = core.listTrash({ q: "%_" });
      expect(likeHits.map((e) => e.id)).toEqual([childItem.id]);

      // Restoring child while parent Space is deleted MUST fail with CONFLICT
      expect(() => core.restoreFromTrash({ entityType: "item", id: childItem.id })).toThrow(
        /restore its Space first/i,
      );
      expect(() => core.restoreFromTrash({ entityType: "page", id: page.id })).toThrow(
        /restore its Space first/i,
      );
      expect(() => core.restoreFromTrash({ entityType: "habit", id: habit.id })).toThrow(
        /restore its Space first/i,
      );
      expect(() => core.restoreFromTrash({ entityType: "cycle", id: cycle.id })).toThrow(
        /restore its Space first/i,
      );

      // Creating another "Platform" while the original is in Trash auto-suffixes slug (`platform-2`)
      // so restoring the original Space never collides!
      const secondSpace = core.createSpace({ name: "Platform", template: "project" });
      expect(secondSpace.space.slug).toBe("platform-2");

      // Restore original Space -> succeeds!
      const restoredSpace = core.restoreFromTrash({ entityType: "space", id: space.id });
      expect(restoredSpace.entityType).toBe("space");
      expect(core.getSpace(space.id)).toBeTruthy();

      // Restore childItem while parentItem, cycle, and label are still deleted -> heals cleanly with warnings!
      const restoredChild = core.restoreFromTrash({ entityType: "item", id: childItem.id });
      expect(restoredChild.warnings.length).toBeGreaterThanOrEqual(1);
      const liveChild = core.getItem(childItem.id);
      expect(liveChild).toBeTruthy();
      expect(liveChild?.parentId).toBeNull();
      expect(liveChild?.cycleId).toBeNull();
      expect(liveChild?.labelIds).toEqual([]);

      // Undo `item.restored` puts childItem right back into Trash EVEN THOUGH its original parent is still deleted!
      const restoreEv = core
        .listEvents({ limit: 5 })
        .find((e) => e.action === "item.restored" && e.entityId === childItem.id);
      expect(restoreEv).toBeTruthy();
      const undoRestoreEv = core.undoEvent(restoreEv?.id ?? "");
      expect(core.getItem(childItem.id)).toBeNull();
      expect(core.listTrash({ entityType: "item" }).some((e) => e.id === childItem.id)).toBe(true);

      // Redo brings childItem back cleanly with healed fields!
      core.undoEvent(undoRestoreEv.id);
      expect(core.getItem(childItem.id)?.parentId).toBeNull();

      // Page restore keeps linkedItemId pointing to an item still in Trash (#66), just as an active
      // page keeps its link when its item is deleted, so restoring either order preserves the link.
      const restoredPage = core.restoreFromTrash({ entityType: "page", id: page.id });
      expect(restoredPage.warnings).toEqual([]);
      expect(core.getPage(page.id)?.linkedItemId).toBe(parentItem.id);

      // Daily log uniqueness collision guard on restore
      const log1 = core.upsertDailyLog({ dateKey: "2026-12-22", spaceId: null, contentMd: "v1" });
      core.deletePage(log1.id);
      core.upsertDailyLog({ dateKey: "2026-12-22", spaceId: null, contentMd: "v2" });
      expect(() => core.restoreFromTrash({ entityType: "page", id: log1.id })).toThrow(
        /already a daily log/i,
      );

      // Module gating: disabling Habits hides deleted habits from Trash and blocks restore
      core.setModuleConfig("habits", { globalMode: "disabled" });
      expect(core.listTrash({ entityType: "habit" })).toEqual([]);
      expect(() => core.restoreFromTrash({ entityType: "habit", id: habit.id })).toThrow(
        /Habits is off/i,
      );
      core.setModuleConfig("habits", { globalMode: "enabled" });
      expect(core.restoreFromTrash({ entityType: "habit", id: habit.id }).id).toBe(habit.id);

      // Cycle restore works cleanly once Space is active
      expect(core.restoreFromTrash({ entityType: "cycle", id: cycle.id }).id).toBe(cycle.id);
    } finally {
      core.close();
    }
  });

  it("restoreFromTrash blocks restoring an item that would introduce a dependency cycle", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const a = core.createItem({ title: "Node A" });
      const b = core.createItem({ title: "Node B", blockedByIds: [a.id] });
      const c = core.createItem({ title: "Node C", blockedByIds: [b.id] });
      // Delete B -> graph now has no path from C to A, so setting A blocked by C is allowed
      core.deleteItem(b.id);
      core.updateItem(a.id, { blockedByIds: [c.id] });
      // Now restoring B from Trash would close A -> C -> B -> A! Must reject!
      expect(() => core.restoreFromTrash({ entityType: "item", id: b.id })).toThrow(/in a loop/i);
    } finally {
      core.close();
    }
  });

  it("listEvents supports actorType, entityType, and LIKE-escaped q filtering", () => {
    const core = new B4WorkCore(":memory:");
    try {
      core.createItem({ title: "Human 100%_Goal" });
      core.createItem(
        { title: "Agent Discovery" },
        { actor: { type: "agent", id: "claude-code" } },
      );
      core.createPage({ title: "Spec Page", contentMd: "Hello" });

      const agentOnly = core.listEvents({ actorType: "agent" });
      expect(agentOnly.length).toBe(1);
      expect(agentOnly[0]?.actorType).toBe("agent");

      const pageOnly = core.listEvents({ entityType: "page" });
      expect(pageOnly.every((e) => e.entityType === "page")).toBe(true);
      expect(pageOnly.length).toBeGreaterThanOrEqual(1);

      const escapedSearch = core.listEvents({ q: "100%_" });
      expect(escapedSearch.length).toBe(1);
      expect(escapedSearch[0]?.summary).toContain("100%_Goal");
    } finally {
      core.close();
    }
  });

  it("closes v1.5.0 backend adversarial findings: externalRef CONFLICT, ended-focus extend undo guard, non-starving Trash SQL + template defaults, deleted-Space parent guard, and undo healing", () => {
    const core = new B4WorkCore(":memory:");
    try {
      // NF-1: non-integer addMinutes rejected
      const sess = core.startFocusSession({ plannedMinutes: 25, label: "Guard Test" });
      expect(() => core.extendFocusSession({ id: sess.id, addMinutes: 0.6 })).toThrow(
        /between 1 and 120 minutes/i,
      );
      core.extendFocusSession({ id: sess.id, addMinutes: 10 });
      const extEv = core.listEvents({ limit: 5 }).find((e) => e.action === "focus.extended");
      expect(extEv).toBeTruthy();

      // MF-3: cannot undo focus.extended after session completes!
      core.completeFocusSession({ id: sess.id, actualMinutes: 25 });
      expect(() => core.undoEvent(extEv?.id ?? "")).toThrow(/already ended/i);

      // MF-1: restoreFromTrash throws clean CONFLICT (not raw SQLite UNIQUE 500) on (source, externalRef) collision
      const ext1 = core.createItem({
        title: "GH #100",
        source: "sense",
        externalRef: "gh:org/repo#100",
      });
      core.deleteItem(ext1.id);
      core.createItem({
        title: "GH #100 recreated",
        source: "sense",
        externalRef: "gh:org/repo#100",
      });
      expect(() => core.restoreFromTrash({ entityType: "item", id: ext1.id })).toThrow(
        /same source/i,
      );

      // NF-2: restoring a done-status item clears stale waitingOn / waitingNote
      const { space: spWait, statuses: stWait } = core.createSpace({
        name: "Ops",
        template: "project",
      });
      const doneStatus = stWait.find((s) => s.group === "done");
      expect(doneStatus).toBeTruthy();
      const waitingItem = core.createItem({
        spaceId: spWait.id,
        title: "Done Waiting",
        waitingOn: "me",
        waitingNote: "Check soon",
      });
      // Force statusId to done while still carrying waitingOn, then delete and restore
      core.conn.db
        .prepare("UPDATE items SET status_id = ? WHERE id = ?")
        .run(doneStatus?.id ?? null, waitingItem.id);
      core.deleteItem(waitingItem.id);
      core.restoreFromTrash({ entityType: "item", id: waitingItem.id });
      const healedWait = core.getItem(waitingItem.id);
      expect(healedWait?.completedAt).not.toBeNull();
      expect(healedWait?.waitingOn).toBeNull();
      expect(healedWait?.waitingNote).toBeNull();

      // MF-6: assertValidParent rejects a parent item in a soft-deleted Space
      const { space: spDead } = core.createSpace({ name: "Doomed", template: "project" });
      const deadParent = core.createItem({ spaceId: spDead.id, title: "Parent in Doomed" });
      core.deleteSpace(spDead.id);
      expect(() => core.createItem({ title: "Orphan Child", parentId: deadParent.id })).toThrow(
        /Parent item not found/i,
      );

      // MF-4 & MF-5 & SF-3: Trash pushes module visibility into SQL (no starvation behind 210 disabled Intake items!)
      // and respects Space template defaults (habits template enables habits in per_space mode even after Space deletion)
      const keepItem = core.createItem({
        type: "task",
        title: "Visible Urgent Task",
        priority: "urgent",
      });
      core.deleteItem(keepItem.id);
      for (let i = 0; i < 210; i += 1) {
        const intakeIt = core.createItem({ type: "intake", title: `Intake Noise ${i}` });
        core.deleteItem(intakeIt.id);
      }
      core.setModuleConfig("intake", { globalMode: "disabled" });
      const visibleItems = core.listTrash({ entityType: "item", limit: 20 });
      expect(visibleItems.some((e) => e.id === keepItem.id)).toBe(true);
      expect(visibleItems.every((e) => e.meta !== "Intake")).toBe(true);

      // idPrefix + aligned metadata query (`urgent`)
      expect(core.listTrash({ entityType: "item", idPrefix: keepItem.id.slice(0, 8) })[0]?.id).toBe(
        keepItem.id,
      );
      expect(
        core.listTrash({ entityType: "item", q: "urgent" }).some((e) => e.id === keepItem.id),
      ).toBe(true);

      // MF-5: deleted Space uses exact SPACE_TEMPLATES defaults via resolveEffectiveModules!
      // Under globalMode="enabled", `project` template defaults habits=false while `life_area` defaults habits=true.
      const { space: spProj } = core.createSpace({ name: "ProjNoHabits", template: "project" });
      core.setModuleConfig("habits", { spaceId: spProj.id, enabled: true });
      const projHabit = core.createHabit({
        spaceId: spProj.id,
        title: "Hidden Project Habit",
        targetPerWeek: 5,
      });
      core.deleteHabit(projHabit.id);
      // Clear explicit space override so `project` template default (`habits: false`) governs, then delete Space
      core.conn.db
        .prepare("DELETE FROM module_configs WHERE module_id = 'habits' AND space_id = ?")
        .run(spProj.id);
      core.deleteSpace(spProj.id);
      expect(core.listTrash({ entityType: "habit" }).some((e) => e.id === projHabit.id)).toBe(
        false,
      );

      const { space: spLife } = core.createSpace({ name: "Health", template: "life_area" });
      const lifeHabit = core.createHabit({
        spaceId: spLife.id,
        title: "Morning Walk",
        targetPerWeek: 5,
      });
      core.deleteHabit(lifeHabit.id);
      core.deleteSpace(spLife.id);
      expect(core.listTrash({ entityType: "habit" }).some((e) => e.id === lifeHabit.id)).toBe(true);

      // SF-1: Undoing item.deleted heals dangling deleted parentId & deleted cycleId, and Redo re-deletes cleanly!
      const { space: spHeal } = core.createSpace({ name: "HealSpace", template: "project" });
      const cyc = core.createCycle({
        spaceId: spHeal.id,
        name: "C1",
        startDate: "2026-12-20",
        endDate: "2026-12-27",
      });
      const par = core.createItem({ spaceId: spHeal.id, title: "Par" });
      const ch = core.createItem({
        spaceId: spHeal.id,
        title: "Ch",
        parentId: par.id,
        cycleId: cyc.id,
      });
      const pg = core.createPage({
        spaceId: spHeal.id,
        title: "Linked Pg",
        contentMd: "hi",
        linkedItemId: par.id,
      });
      core.deleteItem(ch.id);
      const delChEv = core
        .listEvents({ limit: 5 })
        .find((e) => e.action === "item.deleted" && e.entityId === ch.id);
      core.deletePage(pg.id);
      const delPgEv = core
        .listEvents({ limit: 5 })
        .find((e) => e.action === "page.deleted" && e.entityId === pg.id);
      core.deleteItem(par.id);
      core.deleteCycle(cyc.id);

      const undoCh = core.undoEvent(delChEv?.id ?? "");
      expect(core.getItem(ch.id)?.parentId).toBeNull();
      expect(core.getItem(ch.id)?.cycleId).toBeNull();
      // Redo puts ch cleanly back in Trash
      core.undoEvent(undoCh.id);
      expect(core.getItem(ch.id)).toBeNull();

      const undoPg = core.undoEvent(delPgEv?.id ?? "");
      expect(core.getPage(pg.id)?.linkedItemId).toBe(par.id);
      core.undoEvent(undoPg.id);
      expect(core.getPage(pg.id)).toBeNull();

      // SF-2: Undoing edits on deleted space/label/field_def rejected; restoring label/field_def into deleted Space rejected!
      const { space: spSf2 } = core.createSpace({ name: "SF2", template: "project" });
      core.updateSpace(spSf2.id, { name: "SF2 Renamed" });
      const updSpEv = core
        .listEvents({ limit: 5 })
        .find((e) => e.action === "space.updated" && e.entityId === spSf2.id);
      const lbl = core.createLabel({ spaceId: spSf2.id, name: "TagA", color: "#10b981" });
      core.updateLabel(lbl.id, { name: "TagB" });
      const updLblEv = core
        .listEvents({ limit: 5 })
        .find((e) => e.action === "label.updated" && e.entityId === lbl.id);
      const fd = core.createFieldDefinition({
        spaceId: spSf2.id,
        key: "owner",
        label: "Owner",
        type: "text",
      });
      core.updateFieldDefinition(fd.id, { label: "Lead" });
      const updFdEv = core
        .listEvents({ limit: 5 })
        .find((e) => e.action === "field_def.updated" && e.entityId === fd.id);

      core.deleteLabel(lbl.id);
      const delLblEv = core
        .listEvents({ limit: 5 })
        .find((e) => e.action === "label.deleted" && e.entityId === lbl.id);
      core.deleteFieldDefinition(fd.id);
      const delFdEv = core
        .listEvents({ limit: 5 })
        .find((e) => e.action === "field_def.deleted" && e.entityId === fd.id);
      core.deleteSpace(spSf2.id);

      expect(() => core.undoEvent(updSpEv?.id ?? "")).toThrow(/deleted Space/i);
      expect(() => core.undoEvent(updLblEv?.id ?? "")).toThrow(/deleted label/i);
      expect(() => core.undoEvent(updFdEv?.id ?? "")).toThrow(/deleted custom field/i);
      expect(() => core.undoEvent(delLblEv?.id ?? "")).toThrow(/Space is in the Trash/i);
      expect(() => core.undoEvent(delFdEv?.id ?? "")).toThrow(/Space is in the Trash/i);

      // NF-4: Item fields rejects prototype-pollution keys
      const badCreate = CreateItemInputSchema.safeParse({
        title: "Test",
        fields: JSON.parse('{"__proto__":{"polluted":true}}'),
      });
      expect(badCreate.success).toBe(false);
      const badUpdate = UpdateItemInputSchema.safeParse({
        fields: JSON.parse('{"constructor":"bad"}'),
      });
      expect(badUpdate.success).toBe(false);
    } finally {
      core.close();
    }
  });
});
