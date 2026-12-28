import { describe, expect, it } from "vitest";
import {
  canExtendFocusSession,
  computeFocusState,
  focusActiveElapsedMs,
  focusExtendBaseMinutes,
  focusPausedMinutes,
  isPausedFocusExpired,
  MAX_FOCUS_MINUTES,
  OPEN_ENDED_CHECKIN_MINUTES,
  PAUSED_AUTO_END_HOURS,
  planFocusExtension,
} from "../focus.ts";

const START = Date.parse("2026-12-22T10:00:00.000Z");
const at = (mins: number, secs = 0) => START + (mins * 60 + secs) * 1000;

describe("focus extension math", () => {
  it("keeps adding to plannedMinutes while the timer is still running", () => {
    const session = { startedAt: new Date(START).toISOString(), plannedMinutes: 25 };
    // 01:59 left (23m 01s elapsed)
    expect(focusExtendBaseMinutes(session, at(23, 1))).toBe(25);
    expect(planFocusExtension(session, 5, at(23, 1))).toEqual({
      baseMinutes: 25,
      nextPlannedMinutes: 30,
      addedMinutes: 5,
    });
    // 00:01 left (24m 59s elapsed)
    expect(planFocusExtension(session, 5, at(24, 59))).toEqual({
      baseMinutes: 25,
      nextPlannedMinutes: 30,
      addedMinutes: 5,
    });
  });

  it("counts from now once the timer's time is up, rounded to the nearest minute", () => {
    const session = { startedAt: new Date(START).toISOString(), plannedMinutes: 25 };

    // Exact expiry (25:00) and 1s past (25:01) stay smooth across 00:00
    expect(planFocusExtension(session, 5, at(25, 0))).toEqual({
      baseMinutes: 25,
      nextPlannedMinutes: 30,
      addedMinutes: 5,
    });
    expect(planFocusExtension(session, 5, at(25, 1))).toEqual({
      baseMinutes: 25,
      nextPlannedMinutes: 30,
      addedMinutes: 5,
    });

    // 32m 00s elapsed (7m overdue): +5m -> 37m total (05:00 remaining)
    expect(planFocusExtension(session, 5, at(32, 0))).toEqual({
      baseMinutes: 32,
      nextPlannedMinutes: 37,
      addedMinutes: 5,
    });

    // Fractional seconds: 32m 15s rounds to 32 -> 37 (04:45 left); 32m 30s rounds to 33 -> 38 (05:30 left)
    expect(planFocusExtension(session, 5, at(32, 15))).toEqual({
      baseMinutes: 32,
      nextPlannedMinutes: 37,
      addedMinutes: 5,
    });
    expect(planFocusExtension(session, 5, at(32, 30))).toEqual({
      baseMinutes: 33,
      nextPlannedMinutes: 38,
      addedMinutes: 5,
    });

    // Forgotten 60m timer + 15m -> 75m total (15:00 remaining)
    expect(planFocusExtension(session, 15, at(60, 0))).toEqual({
      baseMinutes: 60,
      nextPlannedMinutes: 75,
      addedMinutes: 15,
    });
  });

  it("always guarantees positive remaining time (>30s) even for +1m across any fractional second", () => {
    const session = { startedAt: new Date(START).toISOString(), plannedMinutes: 25 };
    for (let sec = 0; sec < 60; sec += 1) {
      const nowMs = at(32, sec);
      const { nextPlannedMinutes } = planFocusExtension(session, 1, nowMs);
      const elapsedSec = 32 * 60 + sec;
      const remainingSec = nextPlannedMinutes * 60 - elapsedSec;
      expect(remainingSec).toBeGreaterThanOrEqual(31);
      expect(remainingSec).toBeLessThanOrEqual(90);
    }
  });

  it("enforces the 240-minute maximum for both active and expired timers", () => {
    const activeNearCap = { startedAt: new Date(START).toISOString(), plannedMinutes: 230 };
    expect(canExtendFocusSession(activeNearCap, at(10))).toBe(true);
    expect(planFocusExtension(activeNearCap, 15, at(10))).toEqual({
      baseMinutes: 230,
      nextPlannedMinutes: MAX_FOCUS_MINUTES,
      addedMinutes: 10,
    });

    const activeAtCap = { startedAt: new Date(START).toISOString(), plannedMinutes: 240 };
    expect(canExtendFocusSession(activeAtCap, at(10))).toBe(false);
    expect(planFocusExtension(activeAtCap, 5, at(10))).toEqual({
      baseMinutes: 240,
      nextPlannedMinutes: MAX_FOCUS_MINUTES,
      addedMinutes: 0,
    });

    const expiredNearCap = { startedAt: new Date(START).toISOString(), plannedMinutes: 25 };
    expect(canExtendFocusSession(expiredNearCap, at(235))).toBe(true);
    expect(planFocusExtension(expiredNearCap, 15, at(235))).toEqual({
      baseMinutes: 235,
      nextPlannedMinutes: MAX_FOCUS_MINUTES,
      addedMinutes: 5,
    });

    // At 239m 29s: 1 minute left before cap (31s remaining)
    expect(canExtendFocusSession(expiredNearCap, at(239, 29))).toBe(true);
    expect(planFocusExtension(expiredNearCap, 5, at(239, 29))).toEqual({
      baseMinutes: 239,
      nextPlannedMinutes: MAX_FOCUS_MINUTES,
      addedMinutes: 1,
    });

    // At 239m 30s, 240m, and 300m: already at or past 240-minute maximum
    expect(canExtendFocusSession(expiredNearCap, at(239, 30))).toBe(false);
    expect(canExtendFocusSession(expiredNearCap, at(240, 0))).toBe(false);
    expect(canExtendFocusSession(expiredNearCap, at(300, 0))).toBe(false);
    expect(planFocusExtension(expiredNearCap, 5, at(300, 0))).toEqual({
      baseMinutes: 300,
      nextPlannedMinutes: MAX_FOCUS_MINUTES,
      addedMinutes: 0,
    });
  });

  it("handles invalid or future startedAt timestamps safely", () => {
    expect(focusExtendBaseMinutes({ startedAt: "not-a-date", plannedMinutes: 25 }, at(50))).toBe(
      25,
    );
    expect(
      focusExtendBaseMinutes(
        { startedAt: new Date(START + 10 * 60_000).toISOString(), plannedMinutes: 25 },
        START,
      ),
    ).toBe(25);
  });
});

describe("pause, overtime, and open-ended focus timing math (#115)", () => {
  it("freezes elapsed time while paused and shifts the end back after one or two pauses", () => {
    const pausedAfter10m = {
      startedAt: new Date(START).toISOString(),
      plannedMinutes: 25,
      status: "paused" as const,
      pausedAt: new Date(at(10)).toISOString(),
      pausedMs: 0,
    };

    // 15m into the phone call: still only 10m focused, 15m left
    const duringPause = computeFocusState(pausedAfter10m, at(25));
    expect(duringPause).toMatchObject({
      isPaused: true,
      elapsedSec: 600,
      remainingSec: 900,
      currentPauseSec: 900,
      isDone: false,
      defaultSaveMinutes: 10,
    });

    // Resumed after 10m break, then worked 15m more (wall clock 35m = 25m focus + 10m break)
    const afterOnePause = {
      startedAt: new Date(START).toISOString(),
      plannedMinutes: 25,
      status: "running" as const,
      pausedAt: null,
      pausedMs: 10 * 60_000,
    };
    expect(computeFocusState(afterOnePause, at(25))).toMatchObject({
      isPaused: false,
      elapsedSec: 900,
      remainingSec: 600,
      isDone: false,
      defaultSaveMinutes: 15,
    });
    expect(computeFocusState(afterOnePause, at(35))).toMatchObject({
      elapsedSec: 1500,
      remainingSec: 0,
      isDone: true,
      isOvertime: false,
      defaultSaveMinutes: 25,
    });

    // Two pauses totaling 25m: 60m wall clock -> 35m focused
    const afterTwoPauses = {
      startedAt: new Date(START).toISOString(),
      plannedMinutes: 50,
      status: "running" as const,
      pausedAt: null,
      pausedMs: 25 * 60_000,
    };
    expect(focusActiveElapsedMs(afterTwoPauses, at(60))).toBe(35 * 60_000);
    expect(computeFocusState(afterTwoPauses, at(60))).toMatchObject({
      elapsedMinutes: 35,
      remainingSec: 15 * 60,
      defaultSaveMinutes: 35,
    });
  });

  it("handles a pause spanning midnight accurately", () => {
    const startLate = Date.parse("2026-12-22T23:50:00.000Z");
    const resumedAfterMidnight = {
      startedAt: new Date(startLate).toISOString(),
      plannedMinutes: 25,
      status: "running" as const,
      pausedAt: null,
      pausedMs: 15 * 60_000, // paused 23:55 -> 00:10
    };
    const at0025 = Date.parse("2026-12-23T00:25:00.000Z");
    expect(computeFocusState(resumedAfterMidnight, at0025)).toMatchObject({
      elapsedMinutes: 20,
      remainingSec: 5 * 60,
      isDone: false,
      defaultSaveMinutes: 20,
    });
  });

  it("detects expired paused timers at the 4-hour threshold and rounds break minutes cleanly", () => {
    const paused = {
      startedAt: new Date(START).toISOString(),
      plannedMinutes: 25,
      status: "paused" as const,
      pausedAt: new Date(at(10)).toISOString(),
      pausedMs: 0,
    };
    expect(isPausedFocusExpired(paused, at(10 + PAUSED_AUTO_END_HOURS * 60 - 1))).toBe(false);
    expect(isPausedFocusExpired(paused, at(10 + PAUSED_AUTO_END_HOURS * 60))).toBe(true);
    expect(focusPausedMinutes(20_000)).toBe(0);
    expect(focusPausedMinutes(30_000)).toBe(1);
    expect(focusPausedMinutes(10 * 60_000)).toBe(10);
  });

  it("reports overtime truthfully while keeping default save capped at plannedMinutes", () => {
    const timed = { startedAt: new Date(START).toISOString(), plannedMinutes: 25 };

    // 70 minutes worked on a 25-minute timer
    expect(computeFocusState(timed, at(70))).toMatchObject({
      isDone: true,
      isOvertime: true,
      elapsedMinutes: 70,
      overtimeSuggestedMinutes: 70,
      defaultSaveMinutes: 25,
    });

    // Forgotten overnight (8 hours = 480m): still reports elapsed, omits unsafe quick-save above 240m
    expect(computeFocusState(timed, at(480))).toMatchObject({
      isDone: true,
      isOvertime: true,
      elapsedMinutes: 480,
      overtimeSuggestedMinutes: null,
      defaultSaveMinutes: 25,
      canExtend: false,
    });
  });

  it("counts up open-ended timers, asks after 3 hours, and guards overnight sessions", () => {
    const open = {
      startedAt: new Date(START).toISOString(),
      plannedMinutes: null,
      status: "running" as const,
      pausedAt: null,
      pausedMs: 0,
      checkedInAt: null,
    };
    expect(canExtendFocusSession(open, at(30))).toBe(false);
    expect(computeFocusState(open, at(42))).toMatchObject({
      isOpenEnded: true,
      elapsedMinutes: 42,
      remainingSec: null,
      isDone: false,
      needsCheckIn: false,
      msUntilCheckIn: (OPEN_ENDED_CHECKIN_MINUTES - 42) * 60_000,
      defaultSaveMinutes: 42,
    });

    // At 3 hours: check-in activates, default save caps at 180m if forgotten overnight
    expect(computeFocusState(open, at(180))).toMatchObject({
      needsCheckIn: true,
      msUntilCheckIn: 0,
      defaultSaveMinutes: 180,
    });
    expect(computeFocusState(open, at(600))).toMatchObject({
      needsCheckIn: true,
      isOverMax: true,
      defaultSaveMinutes: 180,
    });

    // After confirming "Still here": check-in clears, can save up to 240m max
    const checkedIn = { ...open, checkedInAt: new Date(at(180)).toISOString() };
    expect(computeFocusState(checkedIn, at(210))).toMatchObject({
      needsCheckIn: false,
      isOverMax: false,
      defaultSaveMinutes: 210,
    });
    expect(computeFocusState(checkedIn, at(600))).toMatchObject({
      needsCheckIn: false,
      isOverMax: true,
      defaultSaveMinutes: MAX_FOCUS_MINUTES,
    });
  });
});
