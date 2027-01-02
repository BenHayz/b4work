import { shiftDateKey } from "@b4work/contracts/date";
import { Calendar } from "lucide-react";

function formatShortMonthDay(dateKey: string, todayKey: string): string {
  const parts = dateKey.split("-").map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (!year || !month || !day) return dateKey;
  const currentYear = Number(todayKey.slice(0, 4));
  return new Date(year, month - 1, day).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(currentYear && year !== currentYear ? { year: "numeric" } : {}),
  });
}

function formatDueBadge(
  dueAt: string | null,
  todayKey: string,
): { label: string; isOverdue: boolean } | null {
  if (!dueAt) return null;
  const dueKey = dueAt.slice(0, 10);
  if (dueKey < todayKey) {
    return { label: `Overdue · ${formatShortMonthDay(dueKey, todayKey)}`, isOverdue: true };
  }
  if (dueKey === todayKey) {
    return { label: "Due today", isOverdue: false };
  }
  if (dueKey === shiftDateKey(todayKey, 1)) {
    return { label: "Due tomorrow", isOverdue: false };
  }
  return { label: `Due ${formatShortMonthDay(dueKey, todayKey)}`, isOverdue: false };
}

export function DueBadge(props: { dueAt: string | null; todayKey: string }) {
  const badge = formatDueBadge(props.dueAt, props.todayKey);
  if (!badge) return null;
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-2xs font-medium ${
        badge.isOverdue ? "bg-amber-500/15 text-amber-200" : "bg-sky-500/15 text-sky-200"
      }`}
    >
      <Calendar className="h-2.5 w-2.5" />
      {badge.label}
    </span>
  );
}
