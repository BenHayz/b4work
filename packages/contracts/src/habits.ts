import type { HabitWithProgress } from "./index.ts";

/** "Every day", "5 days a week" or "1 day a week". */
export function describeHowOften(daysPerWeek: number): string {
  if (daysPerWeek >= 7) return "Every day";
  return daysPerWeek === 1 ? "1 day a week" : `${daysPerWeek} days a week`;
}

/** Such as "3 of 5 days this week", "1 day to spare" and "4 weeks in a row". */
export function describeHabitWeek(
  entry: Pick<HabitWithProgress, "habit" | "completedThisWeek" | "daysToSpare" | "weeksInARow">,
): string[] {
  const { completedThisWeek, daysToSpare, weeksInARow } = entry;
  const goal = entry.habit.targetPerWeek;
  const words = [
    completedThisWeek > goal
      ? `${completedThisWeek} days this week`
      : `${completedThisWeek} of ${goal} ${goal === 1 ? "day" : "days"} this week`,
  ];
  if (daysToSpare)
    words.push(daysToSpare === 1 ? "1 day to spare" : `${daysToSpare} days to spare`);
  if (weeksInARow > 1) words.push(`${weeksInARow} weeks in a row`);
  return words;
}
