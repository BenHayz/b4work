import type { Cycle } from "@b4work/contracts";
import { mondayOf, nextMondayDateKey, shiftDateKey } from "@b4work/contracts/date";
import { diffDateKeys } from "@b4work/contracts/recurrence";

export type CycleDraft = Pick<Cycle, "name" | "startDate" | "endDate" | "description">;

const TWO_WEEKS = 14;

/** "Sprint 13" after "Sprint 12: Offline sync". Empty after a name without such a number. */
function nameAfter(name: string): string {
  const [, words, number] = /^(\D{2,}?)(\d{1,3})\b/.exec(name) ?? [];
  if (!words || !number) return "";
  return words + String(Number(number) + 1).padStart(number.length, "0");
}

/** The day after a cycle. After one from a Monday to a Friday, that is the next Monday. */
function dayAfter({ startDate, endDate }: Cycle): string {
  const isWorkWeek =
    startDate === mondayOf(startDate) && endDate === shiftDateKey(mondayOf(endDate), 4);
  return isWorkWeek ? nextMondayDateKey(endDate) : shiftDateKey(endDate, 1);
}

/** The cycle that would come next: named like the last one, right after it, and as long. */
export function suggestCycle(cycles: readonly Cycle[], todayKey: string): CycleDraft {
  const [last] = [...cycles].sort(
    (a, b) => b.startDate.localeCompare(a.startDate) || b.endDate.localeCompare(a.endDate),
  );
  const days = last ? diffDateKeys(last.startDate, last.endDate) + 1 : TWO_WEEKS;
  let startDate = last ? dayAfter(last) : todayKey;
  const wasFinishedEarly = last?.status === "completed" && startDate > todayKey;
  // A few days late still fits the usual weeks, a longer break doesn't
  if (wasFinishedEarly || startDate < mondayOf(todayKey)) startDate = todayKey;
  return {
    name: last ? nameAfter(last.name) : "",
    startDate,
    endDate: shiftDateKey(startDate, days - 1),
    description: "",
  };
}
