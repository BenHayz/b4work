import {
  formatHumanDateKey,
  nextMondayDateKey,
  shiftDateKey,
  shiftDateKeyMonths,
} from "@b4work/contracts/date";
import { CalendarClock } from "lucide-react";
import { useMemo } from "react";
import { QUIET_BUTTON } from "./buttonStyles.ts";
import { useMenu } from "./useMenu.ts";

/** Puts an item off: to another day, to Later, or to the next time that it repeats. */
export function SnoozePopover(props: {
  todayKey: string;
  /** The day that the item is on, or that the page shows. */
  currentDateKey?: string;
  itemTitle: string;
  /** Says "Snooze" next to the icon. */
  withLabel?: boolean;
  disabled?: boolean;
  onSelectDate: (dateKey: string) => void;
  /** Omit when the item is already in Later. */
  onSelectLater?: () => void;
  onSkipOccurrence?: () => void;
}) {
  const { open, setOpen, rootRef, triggerRef, menuRef } = useMenu();

  const options = useMemo(() => {
    const base = props.currentDateKey ?? props.todayKey;
    const isToday = base === props.todayKey;
    const list: Array<{ id: string; label: string; dateKey: string }> = [];
    if (!isToday) {
      list.push({ id: "today", label: "Today", dateKey: props.todayKey });
    }
    const tomorrowKey = shiftDateKey(props.todayKey, 1);
    if (tomorrowKey !== base) {
      list.push({ id: "tomorrow", label: "Tomorrow", dateKey: tomorrowKey });
    } else {
      list.push({ id: "nextday", label: "A day later", dateKey: shiftDateKey(base, 1) });
    }
    const plus3 = shiftDateKey(base, 3);
    if (!list.some((o) => o.dateKey === plus3)) {
      list.push({ id: "plus3d", label: isToday ? "In 3 days" : "3 days later", dateKey: plus3 });
    }
    const nextMon = nextMondayDateKey(base);
    if (!list.some((o) => o.dateKey === nextMon)) {
      list.push({ id: "nextmon", label: "Next Monday", dateKey: nextMon });
    }
    const nextWk = shiftDateKey(base, 7);
    if (!list.some((o) => o.dateKey === nextWk)) {
      list.push({ id: "nextwk", label: isToday ? "In a week" : "A week later", dateKey: nextWk });
    }
    const nextMonth = shiftDateKeyMonths(base, 1);
    if (!list.some((o) => o.dateKey === nextMonth)) {
      list.push({
        id: "nextmonth",
        label: isToday ? "In a month" : "A month later",
        dateKey: nextMonth,
      });
    }
    return list;
  }, [props.todayKey, props.currentDateKey]);

  const hasFooterActions = Boolean(props.onSkipOccurrence || props.onSelectLater);

  return (
    <div ref={rootRef} className="relative inline-flex">
      <button
        ref={triggerRef}
        type="button"
        data-row-action="snooze"
        disabled={props.disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Snooze "${props.itemTitle}"`}
        title="Snooze"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className={
          props.withLabel
            ? QUIET_BUTTON
            : "rounded p-1 text-ink-secondary hover:bg-surface-hover hover:text-indigo-200 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-35"
        }
      >
        <CalendarClock className="h-3.5 w-3.5" />
        {props.withLabel && "Snooze"}
      </button>

      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={`Snooze "${props.itemTitle}"`}
          className="fixed inset-x-4 bottom-4 z-50 overflow-hidden rounded-lg border border-border-strong bg-surface-elevated p-1 text-xs shadow-2xl sm:absolute sm:inset-x-auto sm:top-full sm:right-0 sm:bottom-auto sm:z-40 sm:mt-1 sm:w-48 sm:shadow-xl sm:data-above:top-auto sm:data-above:bottom-full sm:data-above:mt-0 sm:data-above:mb-1"
        >
          {options.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation();
                setOpen(false);
                triggerRef.current?.focus();
                props.onSelectDate(opt.dateKey);
              }}
              className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-ink-primary hover:bg-surface-hover"
            >
              <span className="font-medium">{opt.label}</span>
              <span className="text-[10px] text-ink-muted">{formatHumanDateKey(opt.dateKey)}</span>
            </button>
          ))}
          {hasFooterActions && <div className="my-1 border-t border-border-subtle" />}
          {props.onSkipOccurrence && (
            <button
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation();
                setOpen(false);
                triggerRef.current?.focus();
                props.onSkipOccurrence?.();
              }}
              className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-indigo-200 hover:bg-surface-hover"
            >
              <span className="font-medium">Skip this time</span>
            </button>
          )}
          {props.onSelectLater && (
            <button
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation();
                setOpen(false);
                triggerRef.current?.focus();
                props.onSelectLater?.();
              }}
              className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
            >
              <span>Later</span>
              <span className="text-[10px] text-ink-muted">No day</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
