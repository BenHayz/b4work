import { formatDateRange } from "./date.ts";
import type { BootstrapActiveCycle } from "./index.ts";
import { diffDateKeys } from "./recurrence.ts";

type CycleProgress = Pick<
  BootstrapActiveCycle,
  "status" | "startDate" | "endDate" | "totalItems" | "completedItems" | "inProgressItems"
>;

/** Such as "Dec 14 – 27", "5 days left", "4 of 9 done" and "2 in progress". */
export function describeCycle(cycle: CycleProgress, todayKey: string): string[] {
  const { status, startDate, endDate, totalItems, completedItems, inProgressItems } = cycle;
  const words = [formatDateRange(startDate, endDate)];

  if (status === "upcoming") {
    const days = diffDateKeys(todayKey, startDate);
    words.push(days === 1 ? "starts tomorrow" : `starts in ${days} days`);
  }
  if (status === "active") {
    const days = diffDateKeys(todayKey, endDate);
    words.push(days === 0 ? "ends today" : days === 1 ? "ends tomorrow" : `${days} days left`);
  }

  if (totalItems === 0) return [...words, status === "completed" ? "no items" : "no items yet"];
  if (status === "upcoming" && completedItems === 0) {
    return [...words, totalItems === 1 ? "1 item" : `${totalItems} items`];
  }
  words.push(`${completedItems} of ${totalItems} done`);
  if (status === "active" && inProgressItems > 0) words.push(`${inProgressItems} in progress`);
  if (status === "overdue") words.push(`${totalItems - completedItems} still open`);
  return words;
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
