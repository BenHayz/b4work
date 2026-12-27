import { B4WorkCore } from "@b4work/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startRoutineScheduler } from "../scheduler.ts";

describe("startRoutineScheduler", () => {
  const cores: B4WorkCore[] = [];

  afterEach(() => {
    for (const c of cores.splice(0)) c.close();
  });

  it("runs due routines, skips non-due routines, prevents concurrent ticks, and respects stop() / AbortSignal", async () => {
    const core = new B4WorkCore(":memory:");
    cores.push(core);

    const routines = core.listRoutines();
    const weekly = routines.find((r) => r.kind === "weekly_review_page");
    expect(weekly).toBeTruthy();
    if (!weekly) return;

    // Disable all others so only weekly_review_page is enabled
    for (const r of routines) {
      core.updateRoutine(r.id, { enabled: r.id === weekly.id });
    }

    // It is due at once when that was before this week
    core.conn.db.prepare("UPDATE scheduled_routines SET updated_at = '2026-12-01'").run();

    const runSpy = vi.spyOn(core, "runRoutine");
    const controller = new AbortController();
    const handle = startRoutineScheduler(core, {
      intervalMs: 60_000,
      shutdownSignal: controller.signal,
    });

    // 1. Concurrent tickNow() calls while first tick is running MUST NOT double-execute!
    await Promise.all([handle.tickNow(), handle.tickNow()]);
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(core.listRoutineRuns(5).some((r) => r.routineId === weekly.id)).toBe(true);

    // 2. Subsequent tick skips because routine just ran (no longer due)
    await handle.tickNow();
    expect(runSpy).toHaveBeenCalledTimes(1);

    // 3. Aborting shutdownSignal stops scheduler so future tickNow() is a no-op
    controller.abort();
    core.updateRoutine(weekly.id, { enabled: true });
    await handle.tickNow();
    expect(runSpy).toHaveBeenCalledTimes(1);

    // 4. Explicit stop() is idempotent
    handle.stop();
    handle.stop();
  });

  it("returns 24-hour silent MCP agent items on tickNow() while leaving fresh items and unstarted handoffs alone", async () => {
    let now = new Date(2026, 11, 25, 22, 25, 0);
    const core = new B4WorkCore(":memory:", { clock: () => now });
    cores.push(core);
    core.completeOnboarding({ presetId: "builder_pm" });
    const { space } = core.createSpace({ name: "Workshop", template: "project" });

    // Disable scheduled routines so tickNow() exercises the silent-agent check directly
    for (const r of core.listRoutines()) {
      core.updateRoutine(r.id, { enabled: false });
    }

    const claude = { actor: { type: "agent", id: "claude-code" } as const, threadId: "win-1" };
    const silent = core.createItem({ spaceId: space.id, title: "Sharpen the saw blades" });
    core.startAgentWork({ itemId: silent.id }, claude);

    const handoff = core.createItem({ spaceId: space.id, title: "Copied prompt task" });
    core.handoffItemToAgent({ itemId: handoff.id, instructions: "Do this later" });

    const handle = startRoutineScheduler(core, { intervalMs: 60_000 });
    try {
      // 12 hours later: neither item is returned
      now = new Date(now.getTime() + 12 * 60 * 60 * 1000);
      await handle.tickNow();
      expect(core.getItem(silent.id)?.waitingOn).toBe("agent");
      expect(core.getItem(handoff.id)?.waitingOn).toBe("agent");

      // 25 hours after start: started agent item returns to Needs me; unstarted handoff stays with agent
      now = new Date(now.getTime() + 13 * 60 * 60 * 1000);
      await handle.tickNow();
      const after = core.getItem(silent.id);
      expect(after?.waitingOn).toBe("me");
      expect(after?.agentRef).toBe("claude-code");
      expect(after?.waitingNote).toMatch(/^Claude Code hasn't been heard of since /);
      expect(core.getItem(handoff.id)?.waitingOn).toBe("agent");
    } finally {
      handle.stop();
    }
  });

  it("checks the opt-in morning reminder during scheduler ticks and respects onlyEmitMorningReminderWhenListening", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 11, 27, 9, 5));
      const core = new B4WorkCore(":memory:", { clock: () => new Date() });
      cores.push(core);
      for (const r of core.listRoutines()) {
        core.updateRoutine(r.id, { enabled: false });
      }
      core.updateReminderSettings({ morningReminderEnabled: true, morningReminderTime: "09:00" });
      core.createItem({ title: "Pay the rent", dueAt: "2026-12-27T23:59:59.000Z" });

      const handle = startRoutineScheduler(core, {
        intervalMs: 60_000,
        onlyEmitMorningReminderWhenListening: true,
      });

      // With zero SSE listeners, the daemon does not burn today's morning reminder
      await handle.tickNow();
      expect(core.hasAlertListeners()).toBe(false);

      // Once a listener connects, the next tick emits exactly once for the day
      const received: string[] = [];
      const unsubscribe = core.onAlert((alert) => received.push(`${alert.title}: ${alert.text}`));
      await handle.tickNow();
      await handle.tickNow();
      expect(received).toEqual(["Due today: Pay the rent"]);

      unsubscribe();
      handle.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
