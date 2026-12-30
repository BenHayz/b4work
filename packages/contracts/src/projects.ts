import { diffDateKeys, getLocalDateKey } from "./date.ts";
import { isDateKey } from "./requests.ts";

/** Show a project's target date on Today starting this many days ahead of it. */
export const PROJECT_UPCOMING_DAYS = 7;

/** Default auto-created list name whenever a new Space is created. */
export const DEFAULT_LIST_NAME = "General";

/** Filter sentinel matching items in a Space that are not assigned to any List/Project. */
export const NO_PROJECT_FILTER = "none";

export const PROJECT_KINDS = ["list", "project"] as const;
export type ProjectKindValue = (typeof PROJECT_KINDS)[number];

/** Whether a Space List has been promoted to a tracked Project. */
export function isProjectKind(kind: string | undefined): boolean {
  return kind !== "list";
}

export const PROJECT_STATUSES = ["planned", "active", "paused", "done", "canceled"] as const;
export type ProjectStatusValue = (typeof PROJECT_STATUSES)[number];

export const PROJECT_STATUS_LABELS: Record<ProjectStatusValue, string> = {
  planned: "Planned",
  active: "Active",
  paused: "Paused",
  done: "Done",
  canceled: "Canceled",
};

/** Whether a Space Project is still open (not finished or canceled). */
export function isOpenProjectStatus(status: string): boolean {
  return status !== "done" && status !== "canceled";
}

export const INVALID_TARGET_DATE_MESSAGE =
  "Invalid target date. Use YYYY-MM-DD, such as 2027-03-01.";

/** Only Spaces created from the `project` template represent finite projects with an end day. */
export function isProjectSpace(space: { template: string }): boolean {
  return space.template === "project";
}

/** Optional target date (`YYYY-MM-DD`) stored in `Space.settings.targetDate`. */
export function readSpaceTargetDate(
  settings: Record<string, unknown> | null | undefined,
): string | null {
  if (!settings || typeof settings !== "object") return null;
  const raw = settings.targetDate;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return isDateKey(trimmed) ? trimmed : null;
}

/** Date (`YYYY-MM-DD`) when a quiet project was marked "Leave as is" in Weekly review. */
export function readSpaceLeftAsItIsOn(
  settings: Record<string, unknown> | null | undefined,
): string | null {
  if (!settings || typeof settings !== "object") return null;
  const raw = settings.leftAsItIsOn;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return isDateKey(trimmed) ? trimmed : null;
}

/** Alias for Space Projects using the same `settings.leftAsItIsOn` field. */
export const readProjectLeftAsItIsOn = readSpaceLeftAsItIsOn;

/** Formats a target day as "March 1" / "Mar 1", adding the year when far from `todayKey`. */
export function formatTargetDateLabel(
  dateKey: string,
  todayKey: string,
  style: "long" | "short" = "long",
): string {
  const parts = dateKey.split("-").map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (!year || !month || !day) return dateKey;
  const delta = diffDateKeys(todayKey, dateKey);
  const includeYear = delta < -180 || delta > 300;
  return new Date(year, month - 1, day).toLocaleDateString(undefined, {
    month: style,
    day: "numeric",
    ...(includeYear ? { year: "numeric" } : {}),
  });
}

export interface TargetDateDescription {
  dateLabel: string;
  relativeLabel: string;
  /** Such as "Done by March 1 · in 65 days" or "Target was Feb 28 · 2 days ago". */
  label: string;
  daysRemaining: number;
}

/** Plain-language summary of a project's target date relative to `todayKey`. */
export function describeTargetDate(
  targetDate: string,
  todayKey: string,
  options: { style?: "long" | "short" } = {},
): TargetDateDescription {
  const days = diffDateKeys(todayKey, targetDate);
  const dateLabel = formatTargetDateLabel(targetDate, todayKey, options.style ?? "long");
  const relativeLabel =
    days > 1
      ? `in ${days} days`
      : days === 1
        ? "tomorrow"
        : days === 0
          ? "today"
          : days === -1
            ? "yesterday"
            : `${-days} days ago`;
  const label =
    days < 0
      ? `Target was ${dateLabel} · ${relativeLabel}`
      : `Done by ${dateLabel} · ${relativeLabel}`;
  return { dateLabel, relativeLabel, label, daysRemaining: days };
}

/** Such as "nothing has a deadline after that", "1 item is due later", or "2 items are due later". */
export function describeItemsDueAfterTarget(count: number): string {
  if (count <= 0) return "nothing has a deadline after that";
  if (count === 1) return "1 item is due later";
  return `${count} items are due later`;
}

/** Such as "2 of 10 done", or null when a Space has no counted items yet. */
export function describeProjectProgress(done: number, total: number): string | null {
  if (total <= 0) return null;
  return `${done} of ${total} done`;
}

function formatQuietSinceDate(moment: string, todayKey: string): string {
  const raw: unknown = moment;
  const dateKey = isDateKey(raw)
    ? raw
    : (() => {
        const parsed = new Date(moment);
        return Number.isNaN(parsed.getTime()) ? moment.slice(0, 10) : getLocalDateKey(parsed);
      })();
  const parts = dateKey.split("-").map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (!year || !month || !day) return dateKey;
  const todayYear = Number(todayKey.slice(0, 4));
  return new Date(year, month - 1, day).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(todayYear && year !== todayYear ? { year: "numeric" } : {}),
  });
}

/** Such as "Nothing done since Dec 26, and nothing planned". */
export function describeQuietProject(
  project: { lastDoneAt: string | null; lastActivityAt: string | null },
  todayKey: string,
): string {
  if (project.lastDoneAt) {
    return `Nothing done since ${formatQuietSinceDate(project.lastDoneAt, todayKey)}, and nothing planned`;
  }
  if (project.lastActivityAt) {
    return `No change since ${formatQuietSinceDate(project.lastActivityAt, todayKey)}, and nothing planned`;
  }
  return "Nothing started, and nothing planned";
}
