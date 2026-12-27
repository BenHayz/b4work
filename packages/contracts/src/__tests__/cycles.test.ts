import { describe, expect, it } from "vitest";
import { describeCycle, isCycleBehind } from "../cycles.ts";
import { formatDateRange } from "../date.ts";
import type { CycleStatus } from "../index.ts";

/** Two weeks, from Monday to Sunday. */
const makeCycle = (status: CycleStatus, [done, total]: [number, number], inProgressItems = 0) => ({
  status,
  startDate: "2026-12-14",
  endDate: "2026-12-27",
  completedItems: done,
  totalItems: total,
  inProgressItems,
});
/** Some versions of the date formatter put thin spaces around the dash. */
const plain = (text: string) => text.replaceAll(/\s/g, " ");

describe("a range of days", () => {
  it("only says what is needed to tell which days are meant", () => {
    expect(plain(formatDateRange("2026-12-14", "2026-12-27"))).toBe("Dec 14 – 27");
    expect(plain(formatDateRange("2026-11-30", "2026-12-13"))).toBe("Nov 30 – Dec 13");
    expect(plain(formatDateRange("2026-12-24", "2026-12-24"))).toBe("Dec 24");
    expect(plain(formatDateRange("2025-12-01", "2025-12-14"))).toBe("Dec 1 – 14, 2025");
    expect(plain(formatDateRange("2026-12-28", "2027-01-10"))).toBe("Dec 28 – Jan 10");
    expect(plain(formatDateRange("2025-12-28", "2026-01-10"))).toBe("Dec 28 – Jan 10");
    expect(plain(formatDateRange("2024-12-28", "2025-01-10"))).toBe("Dec 28, 2024 – Jan 10, 2025");
    expect(plain(formatDateRange("2026-12-28", "2028-01-10"))).toBe("Dec 28, 2026 – Jan 10, 2028");
  });
});

describe("a cycle in words", () => {
  const describeOn = (day: string, ...cycle: Parameters<typeof makeCycle>) =>
    describeCycle(makeCycle(...cycle), day)
      .map(plain)
      .join(" · ");

  it("says how long it goes on, and how much is done", () => {
    expect(describeOn("2026-12-22", "active", [4, 9], 2)).toBe(
      "Dec 14 – 27 · 5 days left · 4 of 9 done · 2 in progress",
    );
    expect(describeOn("2026-12-26", "active", [9, 9])).toBe(
      "Dec 14 – 27 · ends tomorrow · 9 of 9 done",
    );
    expect(describeOn("2026-12-27", "active", [0, 0])).toBe(
      "Dec 14 – 27 · ends today · no items yet",
    );
  });

  it("says when it starts", () => {
    expect(describeOn("2026-12-10", "upcoming", [0, 3])).toBe(
      "Dec 14 – 27 · starts in 4 days · 3 items",
    );
    expect(describeOn("2026-12-13", "upcoming", [0, 1])).toBe(
      "Dec 14 – 27 · starts tomorrow · 1 item",
    );
    // Someone can be early
    expect(describeOn("2026-12-13", "upcoming", [1, 3])).toBe(
      "Dec 14 – 27 · starts tomorrow · 1 of 3 done",
    );
  });

  it("says what is still open once its time is up", () => {
    expect(describeOn("2026-12-28", "overdue", [6, 9], 1)).toBe(
      "Dec 14 – 27 · 6 of 9 done · 3 still open",
    );
    expect(describeOn("2026-12-28", "completed", [8, 9])).toBe("Dec 14 – 27 · 8 of 9 done");
    expect(describeOn("2026-12-28", "completed", [0, 0])).toBe("Dec 14 – 27 · no items");
  });
});

describe("a cycle that is behind", () => {
  const isBehind = (day: string, ...cycle: Parameters<typeof makeCycle>) =>
    isCycleBehind(makeCycle(...cycle), day);

  it("has far less done than time gone by, and that is only said in the second half", () => {
    expect(isBehind("2026-12-20", "active", [0, 10])).toBe(false);
    expect(isBehind("2026-12-21", "active", [3, 10])).toBe(true);
    expect(isBehind("2026-12-21", "active", [4, 10])).toBe(false);
    expect(isBehind("2026-12-27", "active", [7, 10])).toBe(true);
    expect(isBehind("2026-12-27", "active", [8, 10])).toBe(false);
  });

  it("has something in it, and runs", () => {
    expect(isBehind("2026-12-27", "active", [0, 0])).toBe(false);
    expect(isBehind("2026-12-28", "overdue", [1, 10])).toBe(false);
    expect(isBehind("2026-12-28", "completed", [1, 10])).toBe(false);
  });
});
