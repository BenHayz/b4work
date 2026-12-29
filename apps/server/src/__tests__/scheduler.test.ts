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

    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    let inFlight = 0;
    let maxConcurrent = 0;
    const origRunRoutine = core.runRoutine.bind(core);
    const listSpy = vi.spyOn(core, "listRoutines");
    const runSpy = vi.spyOn(core, "runRoutine").mockImplementation(async (id, opts) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      try {
        // Suspend mid-flight BEFORE updating last_run_at so a missing `if (running) return;`
        // guard would re-list due routines and double-execute `runRoutine`.
        await runGate;
        return await origRunRoutine(id, opts);
      } finally {
        inFlight -= 1;
      }
    });
    const controller = new AbortController();
    const handle = startRoutineScheduler(core, {
      intervalMs: 60_000,
      shutdownSignal: controller.signal,
    });

    // 1. Start first tick and verify it is suspended mid-flight inside runRoutine()
    const firstTick = handle.tickNow();
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(inFlight).toBe(1);

    // 2. Concurrent tickNow() while first tick is in flight MUST exit immediately without
    //    re-listing or double-executing routines!
    await handle.tickNow();
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(maxConcurrent).toBe(1);

    // Release the suspended routine and let first tick finish cleanly
    releaseRun();
    await firstTick;
    expect(inFlight).toBe(0);
    expect(core.listRoutineRuns(5).some((r) => r.routineId === weekly.id)).toBe(true);

    // 3. Subsequent tick skips because routine just ran (no longer due)
    await handle.tickNow();
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(runSpy).toHaveBeenCalledTimes(1);

    // 4. Aborting shutdownSignal stops scheduler so future tickNow() is a no-op
    controller.abort();
    core.updateRoutine(weekly.id, { enabled: true });
    await handle.tickNow();
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(runSpy).toHaveBeenCalledTimes(1);

    // 5. Explicit stop() is idempotent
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

  it("catches timezoneSync and SQLite busy/full/corrupt errors inside tickNow and setInterval without unhandled rejections", async () => {
    const core = new B4WorkCore(":memory:");
    cores.push(core);
    for (const r of core.listRoutines()) {
      core.updateRoutine(r.id, { enabled: false });
    }

    const warnings: unknown[][] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => {
      warnings.push(args);
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    let failTz = true;
    let failListMode: "busy" | "full" | "corrupt" | null = "busy";
    const listSpy = vi.spyOn(core, "listRoutines").mockImplementation(() => {
      if (failListMode === "busy") {
        const err = new Error("database is locked") as Error & { errstr?: string };
        err.errstr = "SQLITE_BUSY";
        throw err;
      }
      if (failListMode === "full") {
        const err = new Error("database or disk is full") as Error & { errstr?: string };
        err.errstr = "SQLITE_FULL";
        throw err;
      }
      if (failListMode === "corrupt") {
        throw new Error("database disk image is malformed");
      }
      return [];
    });

    const handle = startRoutineScheduler(core, {
      intervalMs: 25,
      timezoneSync: {
        pinned: false,
        getCurrentTimeZone: () => "UTC",
        syncIfDue: () => false,
        syncNow: () => {
          if (failTz) throw new Error("tz fs failure");
          return false;
        },
        applyBrowserHint: () => false,
        applyDaemonHint: () => false,
        onChange: () => () => {},
      },
    });

    try {
      // 1. Both timezoneSync.syncNow() and listRoutines() throwing SQLITE_BUSY resolve cleanly
      await expect(handle.tickNow()).resolves.toBeUndefined();
      expect(warnings.some((w) => String(w[0]).includes("timezone sync failed"))).toBe(true);
      expect(warnings.some((w) => String(w[0]).includes("routine listing failed"))).toBe(true);

      // 2. SQLITE_FULL and corrupt DB errors also resolve cleanly and leave scheduler usable
      failTz = false;
      failListMode = "full";
      await expect(handle.tickNow()).resolves.toBeUndefined();

      failListMode = "corrupt";
      await expect(handle.tickNow()).resolves.toBeUndefined();

      // 3. Interval ticks recover cleanly and never produce unhandled rejections
      failListMode = "busy";
      await new Promise((r) => setTimeout(r, 80));
      failListMode = null;
      await expect(handle.tickNow()).resolves.toBeUndefined();
      expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(4);
      expect(unhandled).toEqual([]);
    } finally {
      await handle.drain();
      process.off("unhandledRejection", onUnhandled);
      listSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("drain() waits for an in-flight async routine run before resolving", async () => {
    const core = new B4WorkCore(":memory:");
    cores.push(core);

    const routines = core.listRoutines();
    const weekly = routines.find((r) => r.kind === "weekly_review_page");
    expect(weekly).toBeTruthy();
    if (!weekly) return;

    for (const r of routines) {
      core.updateRoutine(r.id, { enabled: r.id === weekly.id });
    }
    core.conn.db.prepare("UPDATE scheduled_routines SET updated_at = '2026-12-01'").run();

    let releaseRoutine!: () => void;
    let routineStarted = false;
    let routineFinished = false;
    const runSpy = vi.spyOn(core, "runRoutine").mockImplementation(async () => {
      routineStarted = true;
      await new Promise<void>((res) => {
        releaseRoutine = res;
      });
      routineFinished = true;
      return {
        run: {
          id: "run-1",
          routineId: weekly.id,
          startedAt: core.nowIso(),
          finishedAt: core.nowIso(),
          status: "ok",
          summary: "done",
          detail: {},
        },
        routine: weekly,
        batchId: null,
      };
    });

    const handle = startRoutineScheduler(core, { intervalMs: 60_000 });
    try {
      const tickPromise = handle.tickNow();
      expect(routineStarted).toBe(true);

      let drained = false;
      const drainPromise = handle.drain().then(() => {
        drained = true;
      });

      // Give microtasks a chance to settle — drain MUST still wait for runRoutine!
      await new Promise((r) => setTimeout(r, 20));
      expect(routineFinished).toBe(false);
      expect(drained).toBe(false);

      releaseRoutine();
      await Promise.all([tickPromise, drainPromise]);
      expect(routineFinished).toBe(true);
      expect(drained).toBe(true);
    } finally {
      runSpy.mockRestore();
      handle.stop();
    }
  });
});
