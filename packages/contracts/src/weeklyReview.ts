import { mondayOf, shiftDateKey } from "./date.ts";
import { diffDateKeys } from "./recurrence.ts";

/** The weeks that someone can look back on. A week is from Monday to Sunday. */
export const REVIEWED_WEEKS = ["last", "this"] as const;
export type ReviewedWeek = (typeof REVIEWED_WEEKS)[number];

/** The first and the last day of a week. */
export function daysOfWeek(week: ReviewedWeek, todayKey: string): { from: string; to: string } {
  const from = shiftDateKey(mondayOf(todayKey), week === "last" ? -7 : 0);
  return { from, to: shiftDateKey(from, 6) };
}

/** Monday–Sunday week containing `dateKey` (such as any past week in Weekly review). */
export function daysOfWeekContaining(dateKey: string): { from: string; to: string } {
  const from = mondayOf(dateKey);
  return { from, to: shiftDateKey(from, 6) };
}

/** Until Wednesday there is little to say about the new week, so it is the one before. */
export function weekToReview(todayKey: string): ReviewedWeek {
  return diffDateKeys(mondayOf(todayKey), todayKey) < 3 ? "last" : "this";
}

/** Such as "Weekly review · Dec 21 – 27, 2026", for the week that starts on this Monday. */
export function weeklyPageTitle(monday: string): string {
  // The page is found again by its title, so that doesn't depend on the settings of the computer
  const days = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).formatRange(new Date(`${monday}T12:00`), new Date(`${shiftDateKey(monday, 6)}T12:00`));
  // The spaces around the dash are thin ones, which nobody can type
  return `Weekly review · ${days.replaceAll(/\s/g, " ")}`;
}
