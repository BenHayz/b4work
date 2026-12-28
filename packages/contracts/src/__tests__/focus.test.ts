import { describe, expect, it } from "vitest";
import {
  canExtendFocusSession,
  focusExtendBaseMinutes,
  MAX_FOCUS_MINUTES,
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
