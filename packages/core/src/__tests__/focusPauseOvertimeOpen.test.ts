import { getLocalDateKey } from "@b4work/contracts";
import { describe, expect, it } from "vitest";
import {
  B4WorkCore,
  buildWorkspaceJsonExport,
  commitWorkspaceImport,
  previewWorkspaceImport,
} from "../index.ts";

describe("Focus timer pause, overtime, open-ended sessions, and forgotten timers (#115)", () => {
  it("excludes break time across a single pause and two pauses, persisting one session with pausedMs", () => {
    let now = new Date("2026-12-22T10:00:00.000Z");
    const advanceMin = (mins: number) => {
      now = new Date(now.getTime() + mins * 60_000);
    };
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const { space } = core.createSpace({ name: "Studio", template: "project" });
      const item = core.createItem({ spaceId: space.id, title: "Draft the proposal" });

      // Single pause: 10m work -> 12m phone call -> 15m work = 25m focus, 12m break
      const s1 = core.startFocusSession({ itemId: item.id, plannedMinutes: 25 });
      advanceMin(10);
      const paused = core.pauseFocusSession(s1.id);
      expect(paused.status).toBe("paused");
      expect(paused.pausedAt).toBe(now.toISOString());
      expect(core.getActiveFocusSession()?.status).toBe("paused");

      // Cannot start a second session while one is paused
      expect(() => core.startFocusSession({ plannedMinutes: 25, label: "Other" })).toThrow(
        /paused/i,
      );

      // Paused session is not counted in Metrics yet
      const day = getLocalDateKey(now);
      expect(core.getMetricsSummary({ days: 7, dateKey: day }).total.focusMinutes).toBe(0);

      advanceMin(12);
      const resumed = core.resumeFocusSession(s1.id);
      expect(resumed.status).toBe("running");
      expect(resumed.pausedAt).toBeNull();
      expect(resumed.pausedMs).toBe(12 * 60_000);

      advanceMin(15);
      const done1 = core.completeFocusSession({ id: s1.id });
      expect(done1.status).toBe("completed");
      expect(done1.actualMinutes).toBe(25);
      expect(done1.pausedMs).toBe(12 * 60_000);

      // Two pauses: 10m work -> 5m break -> 15m work -> 10m break -> 10m work = 35m focus, 15m breaks
      const s2 = core.startFocusSession({ itemId: item.id, plannedMinutes: 50 });
      advanceMin(10);
      core.pauseFocusSession(s2.id);
      advanceMin(5);
      core.resumeFocusSession(s2.id);
      advanceMin(15);
      core.pauseFocusSession(s2.id);
      advanceMin(10);
      core.resumeFocusSession(s2.id);
      advanceMin(10);
      const done2 = core.completeFocusSession({ id: s2.id });
      expect(done2.actualMinutes).toBe(35);
      expect(done2.pausedMs).toBe(15 * 60_000);

      // Single row per session in item summary and Metrics total = 25 + 35 = 60m
      const itemSummary = core.getItemFocusSummary(item.id);
      expect(itemSummary.completedCount).toBe(2);
      expect(itemSummary.totalMinutes).toBe(60);
      expect(core.getMetricsSummary({ days: 7, dateKey: day }).total.focusMinutes).toBe(60);
    } finally {
      core.close();
    }
  });

  it("handles a pause over midnight accurately while keeping the start day's dateKey", () => {
    let now = new Date(2026, 11, 22, 23, 45, 0);
    const advanceMin = (mins: number) => {
      now = new Date(now.getTime() + mins * 60_000);
    };
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const startDay = getLocalDateKey(now);
      const session = core.startFocusSession({ plannedMinutes: 25, label: "Late edit" });
      advanceMin(10); // 23:55
      core.pauseFocusSession(session.id);
      advanceMin(20); // 00:15 next day
      const resumed = core.resumeFocusSession(session.id);
      expect(resumed.pausedMs).toBe(20 * 60_000);
      advanceMin(15); // 00:30 next day
      const completed = core.completeFocusSession({ id: session.id });
      expect(completed.actualMinutes).toBe(25);
      expect(completed.pausedMs).toBe(20 * 60_000);
      expect(completed.dateKey).toBe(startDay);
    } finally {
      core.close();
    }
  });

  it("auto-ends a forgotten paused timer after 4 hours with only the time from before the pause", () => {
    let now = new Date("2026-12-22T10:00:00.000Z");
    const advanceMin = (mins: number) => {
      now = new Date(now.getTime() + mins * 60_000);
    };
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const s = core.startFocusSession({ plannedMinutes: 25, label: "Call interrupted" });
      advanceMin(18);
      const pauseTimeIso = now.toISOString();
      core.pauseFocusSession(s.id);

      // 3h 59m later: still paused
      advanceMin(239);
      expect(core.checkFocusSession()).toBeNull();
      expect(core.getActiveFocusSession()?.status).toBe("paused");

      // At 4h 00m paused: auto-ends, saving 18m from before the pause and 0ms break
      advanceMin(1);
      const settled = core.checkFocusSession();
      expect(settled?.status).toBe("completed");
      expect(settled?.actualMinutes).toBe(18);
      expect(settled?.pausedMs).toBe(0);
      expect(settled?.endedAt).toBe(pauseTimeIso);
      expect(core.getActiveFocusSession()).toBeNull();

      // A timer paused after <30 seconds and forgotten for 4h cancels instead of logging 1 bogus minute
      const brief = core.startFocusSession({ plannedMinutes: 25, label: "Brief start" });
      now = new Date(now.getTime() + 10_000);
      core.pauseFocusSession(brief.id);
      advanceMin(245);
      // Starting a new timer settles the forgotten paused timer automatically!
      const fresh = core.startFocusSession({ plannedMinutes: 25, label: "Fresh start" });
      expect(fresh.status).toBe("running");
      expect(
        core.listFocusSessions({ dateKey: getLocalDateKey(now) }).find((r) => r.id === brief.id)
          ?.status,
      ).toBe("canceled");
    } finally {
      core.close();
    }
  });

  it("captures overtime honestly when explicitly chosen, while clamping default save to plannedMinutes", () => {
    let now = new Date("2026-12-22T10:00:00.000Z");
    const advanceMin = (mins: number) => {
      now = new Date(now.getTime() + mins * 60_000);
    };
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      // 1. Default save on 25m timer after 70m -> 25m ("never more than planned, unless you say so")
      const s1 = core.startFocusSession({ plannedMinutes: 25, label: "Quiet writing" });
      advanceMin(70);
      const defaultDone = core.completeFocusSession({ id: s1.id });
      expect(defaultDone.actualMinutes).toBe(25);

      // 2. Explicit overtime save on 25m timer after 70m -> 70m, Undo reopens timer cleanly!
      const s2 = core.startFocusSession({ plannedMinutes: 25, label: "Deep work" });
      advanceMin(70);
      const overtimeDone = core.completeFocusSession({ id: s2.id, actualMinutes: 70 });
      expect(overtimeDone.actualMinutes).toBe(70);

      const completeEv = core
        .listEvents({ limit: 5 })
        .find((e) => e.action === "focus.completed" && e.entityId === s2.id);
      expect(completeEv).toBeTruthy();
      core.undoEvent(completeEv?.id ?? "");
      expect(core.getActiveFocusSession()?.id).toBe(s2.id);
    } finally {
      core.close();
    }
  });

  it("supports open-ended count-up sessions, 3-hour check-in, and overnight cap", () => {
    let now = new Date("2026-12-22T09:00:00.000Z");
    const advanceMin = (mins: number) => {
      now = new Date(now.getTime() + mins * 60_000);
    };
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const open = core.startFocusSession({ plannedMinutes: null, label: "Open study" });
      expect(open.plannedMinutes).toBeNull();

      // Open-ended timers cannot be extended
      expect(() => core.extendFocusSession({ id: open.id, addMinutes: 5 })).toThrow(/open-ended/i);

      // Pause for 15m after 30m, then work 20m -> 50m logged with 15m break
      advanceMin(30);
      core.pauseFocusSession(open.id);
      advanceMin(15);
      core.resumeFocusSession(open.id);
      advanceMin(20);
      const finished = core.completeFocusSession({ id: open.id });
      expect(finished.actualMinutes).toBe(50);
      expect(finished.pausedMs).toBe(15 * 60_000);
      expect(finished.plannedMinutes).toBeNull();

      // Forgotten open-ended timer overnight (10h without check-in) caps safely at 180m (3h)
      const forgotten = core.startFocusSession({ plannedMinutes: null, label: "Overnight open" });
      advanceMin(600);
      const forgottenDone = core.completeFocusSession({ id: forgotten.id });
      expect(forgottenDone.actualMinutes).toBe(180);

      // Checked-in open-ended timer allows up to 240m (4h)
      const longWork = core.startFocusSession({ plannedMinutes: null, label: "Long session" });
      // Cannot check in before 3 hours of active focus
      expect(() => core.checkInFocusSession(longWork.id)).toThrow(/3 hours/i);
      advanceMin(179);
      expect(() => core.checkInFocusSession(longWork.id)).toThrow(/3 hours/i);

      // Cannot check in while paused, even once active elapsed >= 3 hours
      advanceMin(6); // 185m active
      core.pauseFocusSession(longWork.id);
      expect(() => core.checkInFocusSession(longWork.id)).toThrow(/resume/i);
      core.resumeFocusSession(longWork.id);

      const checked = core.checkInFocusSession(longWork.id);
      expect(checked.checkedInAt).toBe(now.toISOString());
      // Repeated check-in is idempotent and does not record a duplicate event
      const checkInEventsBefore = core
        .listEvents({ limit: 50 })
        .filter((e) => e.action === "focus.checked_in" && e.entityId === longWork.id).length;
      advanceMin(2);
      const checkedAgain = core.checkInFocusSession(longWork.id);
      expect(checkedAgain.checkedInAt).toBe(checked.checkedInAt);
      const checkInEventsAfter = core
        .listEvents({ limit: 50 })
        .filter((e) => e.action === "focus.checked_in" && e.entityId === longWork.id).length;
      expect(checkInEventsAfter).toBe(checkInEventsBefore);

      advanceMin(23); // 210m total
      const longDone = core.completeFocusSession({ id: longWork.id });
      expect(longDone.actualMinutes).toBe(210);
    } finally {
      core.close();
    }
  });

  it("settles expired paused timers before resume, check-in, complete, cancel, and extend, and keeps complete endedAt coherent", () => {
    let now = new Date("2026-12-22T10:00:00.000Z");
    const advanceMin = (mins: number) => {
      now = new Date(now.getTime() + mins * 60_000);
    };
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const actions: Array<{
        name: string;
        plannedMinutes: number | null;
        run: (id: string) => void;
      }> = [
        { name: "resume", plannedMinutes: 25, run: (id) => core.resumeFocusSession(id) },
        { name: "check-in", plannedMinutes: null, run: (id) => core.checkInFocusSession(id) },
        { name: "complete", plannedMinutes: 25, run: (id) => core.completeFocusSession({ id }) },
        { name: "cancel", plannedMinutes: 25, run: (id) => core.cancelFocusSession(id) },
        {
          name: "extend",
          plannedMinutes: 25,
          run: (id) => core.extendFocusSession({ id, addMinutes: 10 }),
        },
      ];

      for (const action of actions) {
        const s = core.startFocusSession({
          plannedMinutes: action.plannedMinutes,
          label: `Expired before ${action.name}`,
        });
        advanceMin(15);
        core.pauseFocusSession(s.id);
        advanceMin(245); // > 4 hours paused

        expect(
          () => action.run(s.id),
          `${action.name} should refuse expired paused session`,
        ).toThrow(/already finished/i);
        // Settlement committed despite the CONFLICT error
        expect(core.getActiveFocusSession()).toBeNull();
        const settled = core.listFocusSessions({ limit: 50 }).find((entry) => entry.id === s.id);
        expect(settled?.status).toBe("completed");
        expect(settled?.actualMinutes).toBe(15);
      }

      // completeFocusSession never stores endedAt < startedAt + actualMinutes (including while paused or with explicit minutes)
      const immediate = core.startFocusSession({ plannedMinutes: 25, label: "Immediate override" });
      const immediateDone = core.completeFocusSession({ id: immediate.id, actualMinutes: 60 });
      expect(Date.parse(immediateDone.endedAt ?? "")).toBeGreaterThanOrEqual(
        Date.parse(immediateDone.startedAt) + 60 * 60_000,
      );

      const pausedOverride = core.startFocusSession({
        plannedMinutes: 25,
        label: "Paused override",
      });
      advanceMin(5);
      core.pauseFocusSession(pausedOverride.id);
      advanceMin(10);
      core.resumeFocusSession(pausedOverride.id);
      advanceMin(5);
      core.pauseFocusSession(pausedOverride.id);
      const pausedDone = core.completeFocusSession({ id: pausedOverride.id, actualMinutes: 40 });
      expect(Date.parse(pausedDone.endedAt ?? "")).toBeGreaterThanOrEqual(
        Date.parse(pausedDone.startedAt) + 40 * 60_000 + pausedDone.pausedMs,
      );
    } finally {
      core.close();
    }
  });

  it("supports Undo/Redo for pause, resume, and complete-while-paused, blocks agent actors, and round-trips JSON export/import", () => {
    let now = new Date("2026-12-22T10:00:00.000Z");
    const advanceMin = (mins: number) => {
      now = new Date(now.getTime() + mins * 60_000);
    };
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const s = core.startFocusSession({ plannedMinutes: null, label: "Undoable open" });
      expect(() =>
        core.pauseFocusSession(s.id, { actor: { type: "agent", id: "mcp-agent" } }),
      ).toThrow(/Only a human user/i);

      advanceMin(10);
      core.pauseFocusSession(s.id);
      const pauseEv = core.listEvents({ limit: 5 }).find((e) => e.action === "focus.paused");
      expect(pauseEv).toBeTruthy();

      // Undo pause -> running again; Redo pause -> paused again
      const undoPause = core.undoEvent(pauseEv?.id ?? "");
      expect(core.getActiveFocusSession()?.status).toBe("running");
      core.undoEvent(undoPause.id);
      expect(core.getActiveFocusSession()?.status).toBe("paused");

      // Resume -> Undo resume -> restores pausedAt and pausedMs
      advanceMin(10);
      core.resumeFocusSession(s.id);
      const resumeEv = core.listEvents({ limit: 5 }).find((e) => e.action === "focus.resumed");
      expect(core.getActiveFocusSession()?.pausedMs).toBe(10 * 60_000);
      core.undoEvent(resumeEv?.id ?? "");
      expect(core.getActiveFocusSession()?.status).toBe("paused");
      expect(core.getActiveFocusSession()?.pausedMs).toBe(0);

      // Complete while paused -> saves 10m (excludes the pause!), Undo reopens as paused
      const done = core.completeFocusSession({ id: s.id });
      expect(done.actualMinutes).toBe(10);
      const doneEv = core.listEvents({ limit: 5 }).find((e) => e.action === "focus.completed");
      // Cannot undo pause/resume once session has ended
      expect(() => core.undoEvent(pauseEv?.id ?? "")).toThrow(/already ended/i);

      // Start another active session, then verify undoing the earlier completion gives a clean CONFLICT
      const other = core.startFocusSession({ plannedMinutes: 25, label: "Second timer" });
      expect(() => core.undoEvent(doneEv?.id ?? "")).toThrow(
        /another focus timer is already active/i,
      );
      core.cancelFocusSession(other.id);

      // Now undo works cleanly and restores paused status
      core.undoEvent(doneEv?.id ?? "");
      expect(core.getActiveFocusSession()?.status).toBe("paused");
      core.resumeFocusSession(s.id);
      advanceMin(5);
      core.completeFocusSession({ id: s.id });

      // Start a paused session that export/import must skip cleanly
      const pausedLive = core.startFocusSession({ plannedMinutes: 25, label: "Paused live" });
      core.pauseFocusSession(pausedLive.id);

      // Export & import into a fresh workspace preserves open-ended plannedMinutes: null and pausedMs
      const exported = buildWorkspaceJsonExport(core);
      const exportedJson = JSON.stringify(exported);
      const dest = new B4WorkCore(":memory:", { clock: () => now });
      try {
        const preview = previewWorkspaceImport(dest, {
          content: exportedJson,
          format: "b4work_json",
        });
        expect(preview.warnings.some((w) => w.includes("Paused live"))).toBe(true);
        const imported = commitWorkspaceImport(dest, {
          content: exportedJson,
          format: "b4work_json",
        });
        // Imports completed "Undoable open" and canceled "Second timer", skipping active "Paused live"
        expect(imported.created.focusSessions).toBe(2);
        const sessions = dest.listFocusSessions({ dateKey: getLocalDateKey(now) });
        expect(sessions.some((fs) => fs.label === "Paused live")).toBe(false);
        const importedOpen = sessions.find((fs) => fs.label === "Undoable open");
        expect(importedOpen?.plannedMinutes).toBeNull();
        expect(importedOpen?.pausedMs).toBe(10 * 60_000);
        expect(importedOpen?.actualMinutes).toBe(15);
      } finally {
        dest.close();
      }
    } finally {
      core.close();
    }
  });

  it("unlinks active focus timers cleanly on item trash, subtask cascade, bulk trash, Space trash, and Space archive with full Undo/Redo", () => {
    let now = new Date("2026-12-22T10:00:00.000Z");
    const advanceMin = (mins: number) => {
      now = new Date(now.getTime() + mins * 60_000);
    };
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const { space } = core.createSpace({ name: "Workshop", template: "project" });
      const item = core.createItem({ spaceId: space.id, title: "Sand the workbench" });

      // 1. Single item trash unlinks running timer in the same undoable batch (keeping Space & tracked time)
      const s1 = core.startFocusSession({ itemId: item.id, plannedMinutes: 25 });
      advanceMin(5);
      const del1 = core.deleteItem(item.id);
      expect(del1.batchId).not.toBe("");
      const afterItemTrash = core.getActiveFocusSession();
      expect(afterItemTrash).toMatchObject({
        id: s1.id,
        status: "running",
        itemId: null,
        spaceId: space.id,
        label: "Sand the workbench",
      });

      // Undo restores item AND relinks active focus timer cleanly; Redo unlinks and re-trashes
      const undo1 = core.undoLatestUserAction();
      expect(undo1?.status).toBe("undone");
      expect(core.getItem(item.id)).not.toBeNull();
      expect(core.getActiveFocusSession()).toMatchObject({
        id: s1.id,
        itemId: item.id,
        spaceId: space.id,
      });
      const redo1 = core.redoLatestUserAction();
      expect(redo1?.status).toBe("redone");
      expect(core.getItem(item.id)).toBeNull();
      expect(core.getActiveFocusSession()?.itemId).toBeNull();
      // Undo once more so item is active again before testing subtask cascade
      core.undoLatestUserAction();
      expect(core.getActiveFocusSession()?.itemId).toBe(item.id);
      core.cancelFocusSession(s1.id);

      // 2. Deleting a parent unlinks a paused timer on a descendant subtask, and Undo restores both
      const child = core.createItem({
        spaceId: space.id,
        parentId: item.id,
        title: "Buy sandpaper",
      });
      const s2 = core.startFocusSession({ itemId: child.id, plannedMinutes: 25 });
      advanceMin(4);
      core.pauseFocusSession(s2.id);
      const delParent = core.deleteItem(item.id);
      expect(delParent.deletedCount).toBe(2);
      expect(core.getActiveFocusSession()).toMatchObject({
        id: s2.id,
        status: "paused",
        itemId: null,
        spaceId: space.id,
      });
      core.undoBatch(delParent.batchId);
      expect(core.getItem(item.id)).not.toBeNull();
      expect(core.getItem(child.id)).not.toBeNull();
      expect(core.getActiveFocusSession()).toMatchObject({
        id: s2.id,
        status: "paused",
        itemId: child.id,
        spaceId: space.id,
      });
      core.cancelFocusSession(s2.id);

      // 3. Bulk item trash unlinks active focus session in the same batch and Undo restores it
      const extra = core.createItem({ spaceId: space.id, title: "Oil the top" });
      const s3 = core.startFocusSession({ itemId: extra.id, plannedMinutes: 25 });
      const bulkDel = core.bulkDeleteItems({ ids: [child.id, extra.id] });
      expect(bulkDel.deletedCount).toBe(2);
      expect(core.getActiveFocusSession()).toMatchObject({
        id: s3.id,
        status: "running",
        itemId: null,
        spaceId: space.id,
      });
      core.undoBatch(bulkDel.batchId);
      expect(core.getItem(extra.id)).not.toBeNull();
      expect(core.getActiveFocusSession()).toMatchObject({
        id: s3.id,
        itemId: extra.id,
        spaceId: space.id,
      });

      // 4. Archiving the Space unlinks both itemId and spaceId, and Undo/Redo restores/unlinks cleanly
      const archivedAt = now.toISOString();
      core.updateSpace(space.id, { archivedAt });
      expect(core.getSpace(space.id)?.archivedAt).toBe(archivedAt);
      expect(core.getActiveFocusSession()).toMatchObject({
        id: s3.id,
        status: "running",
        itemId: null,
        spaceId: null,
      });
      core.undoLatestUserAction();
      expect(core.getSpace(space.id)?.archivedAt).toBeNull();
      expect(core.getActiveFocusSession()).toMatchObject({
        id: s3.id,
        itemId: extra.id,
        spaceId: space.id,
      });
      core.redoLatestUserAction();
      expect(core.getSpace(space.id)?.archivedAt).toBe(archivedAt);
      expect(core.getActiveFocusSession()).toMatchObject({
        id: s3.id,
        itemId: null,
        spaceId: null,
      });
      core.undoLatestUserAction();
      expect(core.getActiveFocusSession()).toMatchObject({
        id: s3.id,
        itemId: extra.id,
        spaceId: space.id,
      });

      // 5. Trashing the Space unlinks both itemId and spaceId, Undo restores both, and completing still logs time
      core.deleteSpace(space.id);
      expect(core.getSpace(space.id)).toBeNull();
      expect(core.getActiveFocusSession()).toMatchObject({
        id: s3.id,
        status: "running",
        itemId: null,
        spaceId: null,
      });
      core.undoLatestUserAction();
      expect(core.getSpace(space.id)).not.toBeNull();
      expect(core.getActiveFocusSession()).toMatchObject({
        id: s3.id,
        itemId: extra.id,
        spaceId: space.id,
      });

      // Trash Space again, complete the still-running timer, and confirm tracked focus minutes are kept
      advanceMin(10);
      core.deleteSpace(space.id);
      const completed = core.completeFocusSession({ id: s3.id });
      expect(completed.status).toBe("completed");
      expect(completed.actualMinutes).toBe(10);
      expect(completed.spaceId).toBeNull();
      expect(completed.itemId).toBeNull();
      expect(core.listFocusSessions({ dateKey: getLocalDateKey(now) })).toContainEqual(
        expect.objectContaining({ id: s3.id, actualMinutes: 10 }),
      );
    } finally {
      core.close();
    }
  });
});
