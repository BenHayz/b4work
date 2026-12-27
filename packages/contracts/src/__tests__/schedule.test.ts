import { describe, expect, it } from "vitest";
import { reconcileScheduleAndWaiting } from "../schedule.ts";

describe("reconcileScheduleAndWaiting", () => {
  it("clears waitingOn='date' when an item in Later is given a planned day", () => {
    expect(
      reconcileScheduleAndWaiting(
        { scheduledFor: null, waitingOn: "date" },
        { scheduledFor: "2026-12-30" },
      ),
    ).toEqual({ scheduledFor: "2026-12-30", waitingOn: null });
  });

  it("clears scheduledFor when a planned item is put off to Later", () => {
    expect(
      reconcileScheduleAndWaiting(
        { scheduledFor: "2026-12-27", waitingOn: null },
        { waitingOn: "date" },
      ),
    ).toEqual({ scheduledFor: null, waitingOn: "date" });

    expect(
      reconcileScheduleAndWaiting(
        { scheduledFor: "2026-12-27", waitingOn: "other" },
        { waitingOn: "date" },
      ),
    ).toEqual({ scheduledFor: null, waitingOn: "date" });
  });

  it("lets the planned day win when a single change sets both scheduledFor and waitingOn='date'", () => {
    expect(
      reconcileScheduleAndWaiting(
        { scheduledFor: null, waitingOn: null },
        { scheduledFor: "2026-12-30", waitingOn: "date" },
      ),
    ).toEqual({ scheduledFor: "2026-12-30", waitingOn: null });

    expect(
      reconcileScheduleAndWaiting(
        { scheduledFor: "2026-12-20", waitingOn: null },
        { scheduledFor: "2026-12-30", waitingOn: "date" },
      ),
    ).toEqual({ scheduledFor: "2026-12-30", waitingOn: null });

    expect(
      reconcileScheduleAndWaiting(
        { scheduledFor: null, waitingOn: "date" },
        { scheduledFor: "2026-12-30", waitingOn: "date" },
      ),
    ).toEqual({ scheduledFor: "2026-12-30", waitingOn: null });
  });

  it("keeps the planned day when waiting on someone else, an agent, or me", () => {
    for (const who of ["me", "agent", "other"] as const) {
      expect(
        reconcileScheduleAndWaiting(
          { scheduledFor: "2026-12-28", waitingOn: null },
          { waitingOn: who },
        ),
      ).toEqual({ scheduledFor: "2026-12-28", waitingOn: who });

      expect(
        reconcileScheduleAndWaiting(
          { scheduledFor: null, waitingOn: who },
          { scheduledFor: "2026-12-28" },
        ),
      ).toEqual({ scheduledFor: "2026-12-28", waitingOn: who });

      expect(
        reconcileScheduleAndWaiting(
          { scheduledFor: null, waitingOn: null },
          { scheduledFor: "2026-12-28", waitingOn: who },
        ),
      ).toEqual({ scheduledFor: "2026-12-28", waitingOn: who });
    }
  });

  it("handles explicit clearing and un-migrated items with both fields set", () => {
    expect(
      reconcileScheduleAndWaiting(
        { scheduledFor: "2026-12-20", waitingOn: "date" },
        { scheduledFor: "2026-12-27" },
      ),
    ).toEqual({ scheduledFor: "2026-12-27", waitingOn: null });

    expect(
      reconcileScheduleAndWaiting(
        { scheduledFor: "2026-12-20", waitingOn: "date" },
        { scheduledFor: null },
      ),
    ).toEqual({ scheduledFor: null, waitingOn: "date" });

    expect(
      reconcileScheduleAndWaiting(
        { scheduledFor: "2026-12-20", waitingOn: "date" },
        { scheduledFor: null, waitingOn: "date" },
      ),
    ).toEqual({ scheduledFor: null, waitingOn: "date" });

    expect(
      reconcileScheduleAndWaiting({ scheduledFor: "2026-12-20", waitingOn: "date" }, {}),
    ).toEqual({ scheduledFor: "2026-12-20", waitingOn: null });

    expect(
      reconcileScheduleAndWaiting(
        { scheduledFor: "2026-12-20", waitingOn: null },
        { scheduledFor: null },
      ),
    ).toEqual({ scheduledFor: null, waitingOn: null });
  });
});
