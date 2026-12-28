import { formatDateRange, formatDuration } from "./date.ts";
import type { BootstrapActiveCycle, CycleFinishedSummary, CycleStatus, Item } from "./index.ts";
import { diffDateKeys } from "./recurrence.ts";
import { countOf } from "./words.ts";

/** Filter sentinel matching whichever cycle is running today. */
export const ACTIVE_CYCLE_FILTER = "active";

/** Filter sentinel matching items that are in no cycle. */
export const NO_CYCLE_FILTER = "none";

type CycleProgress = Pick<
  BootstrapActiveCycle,
  "status" | "startDate" | "endDate" | "totalItems" | "completedItems" | "inProgressItems"
> & {
  canceledItems?: number;
  remainingMinutes?: number;
  unestimatedOpenItems?: number;
  addedAfterStart?: number;
  finishedSummary?: CycleFinishedSummary | null;
};

/** 1st, 2nd, 3rd, 4th, 11th, 12th, 13th, 21st... */
export function ordinal(n: number): string {
  const abs = Math.abs(Math.trunc(n));
  const mod100 = abs % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (abs % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/** How many distinct cycles an item currently in a cycle has been placed in. */
export function itemCycleCount(item: Pick<Item, "cycleId" | "meta">): number {
  if (!item.cycleId) return 0;
  const ids = new Set<string>([item.cycleId]);
  const raw = item.meta?.cycleHistory;
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === "string" && entry.length > 0) ids.add(entry);
    }
  }
  return ids.size;
}

function describeRemainingEffort(
  remainingMinutes: number | undefined,
  unestimatedOpenItems: number | undefined,
): string | null {
  if (!remainingMinutes || remainingMinutes <= 0) return null;
  const formatted = formatDuration(remainingMinutes);
  if (unestimatedOpenItems && unestimatedOpenItems > 0) {
    return `~${formatted}, ${unestimatedOpenItems} without an estimate`;
  }
  return `~${formatted} to do`;
}

/** Such as "Dec 14 – 27", "5 days left", "4 of 9 done", "2 in progress" and "~14h to do". */
export function describeCycle(cycle: CycleProgress, todayKey: string): string[] {
  const {
    status,
    startDate,
    endDate,
    totalItems,
    completedItems,
    inProgressItems,
    canceledItems = 0,
    remainingMinutes = 0,
    unestimatedOpenItems = 0,
    addedAfterStart = 0,
    finishedSummary,
  } = cycle;
  const words = [formatDateRange(startDate, endDate)];

  if (status === "upcoming") {
    const days = diffDateKeys(todayKey, startDate);
    words.push(days === 1 ? "starts tomorrow" : `starts in ${days} days`);
  }
  if (status === "active") {
    const days = diffDateKeys(todayKey, endDate);
    words.push(days === 0 ? "ends today" : days === 1 ? "ends tomorrow" : `${days} days left`);
  }

  const effectiveCanceled =
    status === "completed" && finishedSummary ? finishedSummary.canceledItems : canceledItems;
  const effectiveAddedLater =
    status === "completed" && finishedSummary
      ? (finishedSummary.addedAfterStart ?? 0)
      : addedAfterStart;

  if (totalItems === 0) {
    if (effectiveCanceled > 0) {
      words.push(`${effectiveCanceled} canceled`);
    } else {
      words.push(status === "completed" ? "no items" : "no items yet");
    }
    return words;
  }

  if (status === "upcoming" && completedItems === 0) {
    words.push(totalItems === 1 ? "1 item" : `${totalItems} items`);
    if (effectiveCanceled > 0) words.push(`${effectiveCanceled} canceled`);
    const effort = describeRemainingEffort(remainingMinutes, unestimatedOpenItems);
    if (effort) words.push(effort);
    return words;
  }

  words.push(`${completedItems} of ${totalItems} done`);
  if (effectiveCanceled > 0) words.push(`${effectiveCanceled} canceled`);
  if (status === "active" && inProgressItems > 0) words.push(`${inProgressItems} in progress`);
  if (status === "overdue") words.push(`${totalItems - completedItems} still open`);

  if (status !== "completed") {
    const effort = describeRemainingEffort(remainingMinutes, unestimatedOpenItems);
    if (effort) words.push(effort);
  }
  if (status !== "upcoming" && effectiveAddedLater > 0) {
    words.push(`${effectiveAddedLater} added later`);
  }
  if (status === "completed" && finishedSummary && finishedSummary.movedItems > 0) {
    if (finishedSummary.movedToCycleName) {
      words.push(`${finishedSummary.movedItems} moved to ${finishedSummary.movedToCycleName}`);
    } else if (finishedSummary.tookOut) {
      words.push(`${finishedSummary.movedItems} taken out`);
    } else {
      words.push(`${finishedSummary.movedItems} moved on`);
    }
  }
  return words;
}

/**
 * Summarizes recent completed-cycle throughput next to creating a new cycle,
 * e.g. "In the last three you finished 5, 7 and 6 items."
 */
export function describeRecentCyclePace(
  cycles: ReadonlyArray<{
    status: CycleStatus;
    totalItems: number;
    completedItems: number;
  }>,
): string | null {
  const recent = cycles
    .filter((entry) => entry.status === "completed" && entry.totalItems > 0)
    .slice(0, 3)
    .reverse();
  if (recent.length === 0) return null;
  if (recent.length === 1) {
    const only = recent[0];
    if (!only) return null;
    return `In the last cycle you finished ${countOf(only.completedItems, "item")}.`;
  }
  if (recent.length === 2) {
    const [first, second] = recent;
    return `In the last two you finished ${first?.completedItems ?? 0} and ${second?.completedItems ?? 0} items.`;
  }
  const [first, second, third] = recent;
  return `In the last three you finished ${first?.completedItems ?? 0}, ${second?.completedItems ?? 0} and ${third?.completedItems ?? 0} items.`;
}

/**
 * Whether far less is done than half of the items or more could be by now. Early on nobody can tell,
 * so a cycle is never behind before half of its days are over.
 */
export function isCycleBehind(cycle: CycleProgress, todayKey: string): boolean {
  const { status, startDate, endDate, totalItems, completedItems } = cycle;
  if (status !== "active" || totalItems === 0) return false;
  const timeOver = diffDateKeys(startDate, todayKey) / (diffDateKeys(startDate, endDate) + 1);
  return timeOver >= 0.5 && completedItems / totalItems < timeOver - 0.15;
}
