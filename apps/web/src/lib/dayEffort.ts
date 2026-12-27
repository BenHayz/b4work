import type { Item } from "@b4work/contracts";
import { formatDuration } from "@b4work/contracts/date";

/** Effort total for a day or period, along with how many open items have no estimate yet. */
export interface DayEffort {
  minutes: number;
  unestimatedCount: number;
}

/**
 * Imported all-day or multi-day calendar events intentionally have no single-day minute estimate,
 * so they shouldn't make a day say "1 without an estimate".
 */
export function isExemptFromEstimate(item: Pick<Item, "meta">): boolean {
  if (item.meta?.connector !== "ics") return false;
  if (item.meta.allDay === true) return true;
  return typeof item.meta.endDate === "string" && item.meta.endDate.length === 10;
}

/** Computes deduplicated effort totals across a set of open items. */
export function effortFromItems(items: readonly Item[]): DayEffort {
  const seen = new Set<string>();
  let minutes = 0;
  let unestimatedCount = 0;
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    if (item.estimatedMinutes !== null) {
      minutes += item.estimatedMinutes;
    } else if (!isExemptFromEstimate(item)) {
      unestimatedCount += 1;
    }
  }
  return { minutes, unestimatedCount };
}

/** True when a configured daily capacity is exceeded. */
export function isOverCapacity(
  minutes: number,
  capacityMinutes: number | null | undefined,
): boolean {
  return Boolean(capacityMinutes && capacityMinutes > 0 && minutes > capacityMinutes);
}

/**
 * Plain-language effort summary for Today, Plan the day, and period headings.
 * - Within capacity or without setting: `"~1h 15m to do"` or `"~1h to do, and 1 without an estimate"`
 * - Over capacity: `"~17h 30m, of 6h"` or `"~17h 30m, of 6h, and 1 without an estimate"`
 */
export function formatEffortToDo(
  effort: DayEffort,
  capacityMinutes?: number | null,
): { text: string; overCapacity: boolean } {
  if (effort.minutes <= 0) {
    return { text: "", overCapacity: false };
  }
  const overCapacity = isOverCapacity(effort.minutes, capacityMinutes);
  const base =
    overCapacity && capacityMinutes
      ? `~${formatDuration(effort.minutes)}, of ${formatDuration(capacityMinutes)}`
      : `~${formatDuration(effort.minutes)} to do`;
  const text =
    effort.unestimatedCount > 0
      ? `${base}, and ${effort.unestimatedCount} without an estimate`
      : base;
  return { text, overCapacity };
}

/**
 * Compact effort summary for Calendar day headers and hover tooltips.
 */
export function formatDaySumCompact(
  effort: DayEffort,
  capacityMinutes?: number | null,
): { text: string; title: string; overCapacity: boolean } {
  if (effort.minutes <= 0) {
    return { text: "", title: "", overCapacity: false };
  }
  const overCapacity = isOverCapacity(effort.minutes, capacityMinutes);
  const text =
    overCapacity && capacityMinutes
      ? `~${formatDuration(effort.minutes)}, of ${formatDuration(capacityMinutes)}`
      : `~${formatDuration(effort.minutes)}`;

  const unestimatedSuffix =
    effort.unestimatedCount > 0 ? `, and ${effort.unestimatedCount} without an estimate` : "";
  const title = capacityMinutes
    ? `~${formatDuration(effort.minutes)}${overCapacity ? ", of " : " of "}${formatDuration(capacityMinutes)}${unestimatedSuffix}`
    : effort.unestimatedCount > 0
      ? `~${formatDuration(effort.minutes)} to do${unestimatedSuffix}`
      : "Work planned or due on this day";
  return { text, title, overCapacity };
}
