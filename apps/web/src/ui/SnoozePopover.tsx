import {
  formatHumanDateKey,
  nextMondayDateKey,
  shiftDateKey,
  shiftDateKeyMonths,
} from "@b4work/contracts/date";
import { Calendar, CalendarClock } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { clearTrackedEditableField } from "../lib/shortcutState.ts";
import { QUIET_BUTTON } from "./buttonStyles.ts";
import { PickDayPanel } from "./PickDayPanel.tsx";
import { useMenu } from "./useMenu.ts";

export interface SnoozeOption {
  id: "today" | "tomorrow" | "nextday" | "nextmon" | "nextwk" | "plus3d" | "nextmonth";
  label: string;
  dateKey: string;
}

/**
 * Builds the dated choices for Snooze, deduplicated by day (named days win: Today, Tomorrow /
 * A day later, Next Monday, In a week, In 3 days, In a month) and sorted in chronological order.
 */
export function buildSnoozeOptions(todayKey: string, currentDateKey?: string): SnoozeOption[] {
  const base = currentDateKey ?? todayKey;
  const isToday = base === todayKey;
  const tomorrowKey = shiftDateKey(todayKey, 1);

  const candidates: SnoozeOption[] = [];
  if (!isToday) {
    candidates.push({ id: "today", label: "Today", dateKey: todayKey });
  }
  if (tomorrowKey !== base) {
    candidates.push({ id: "tomorrow", label: "Tomorrow", dateKey: tomorrowKey });
  } else {
    candidates.push({ id: "nextday", label: "A day later", dateKey: shiftDateKey(base, 1) });
  }
  candidates.push({ id: "nextmon", label: "Next Monday", dateKey: nextMondayDateKey(base) });
  candidates.push({
    id: "nextwk",
    label: isToday ? "In a week" : "A week later",
    dateKey: shiftDateKey(base, 7),
  });
  candidates.push({
    id: "plus3d",
    label: isToday ? "In 3 days" : "3 days later",
    dateKey: shiftDateKey(base, 3),
  });
  candidates.push({
    id: "nextmonth",
    label: isToday ? "In a month" : "A month later",
    dateKey: shiftDateKeyMonths(base, 1),
  });

  const seen = new Set<string>();
  const unique: SnoozeOption[] = [];
  for (const option of candidates) {
    if (seen.has(option.dateKey)) continue;
    seen.add(option.dateKey);
    unique.push(option);
  }
  unique.sort((a, b) => (a.dateKey < b.dateKey ? -1 : a.dateKey > b.dateKey ? 1 : 0));
  return unique;
}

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
  const [pickingDate, setPickingDate] = useState(false);
  const discardingDateRef = useRef(false);
  const { open, setOpen, rootRef, triggerRef, menuRef } = useMenu({
    paused: pickingDate,
    onClose: () => {
      discardingDateRef.current = true;
      clearTrackedEditableField(rootRef.current);
      setPickingDate(false);
    },
  });

  const options = useMemo(
    () => buildSnoozeOptions(props.todayKey, props.currentDateKey),
    [props.todayKey, props.currentDateKey],
  );

  const hasFooterActions = Boolean(props.onSkipOccurrence || props.onSelectLater);

  function commitDate(dateKey: string) {
    clearTrackedEditableField(rootRef.current);
    setPickingDate(false);
    setOpen(false);
    triggerRef.current?.focus();
    props.onSelectDate(dateKey);
  }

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
        onMouseDown={(e) => {
          if (open && pickingDate) e.preventDefault();
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (open) {
            discardingDateRef.current = true;
            clearTrackedEditableField(rootRef.current);
            setPickingDate(false);
            setOpen(false);
            triggerRef.current?.focus();
          } else {
            discardingDateRef.current = false;
            setPickingDate(false);
            setOpen(true);
          }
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

      {open &&
        (pickingDate ? (
          <div
            ref={menuRef}
            role="dialog"
            aria-label={`Pick a day for "${props.itemTitle}"`}
            className="fixed inset-x-4 bottom-4 z-50 overflow-y-auto rounded-lg border border-border-strong bg-surface-elevated p-1 text-xs shadow-2xl sm:absolute sm:inset-x-auto sm:top-full sm:right-0 sm:bottom-auto sm:z-40 sm:mt-1 sm:w-52 sm:shadow-xl sm:data-above:top-auto sm:data-above:bottom-full sm:data-above:mt-0 sm:data-above:mb-1"
          >
            <PickDayPanel
              value={props.currentDateKey ?? ""}
              discardingRef={discardingDateRef}
              onSelectDate={commitDate}
              onBack={() => {
                clearTrackedEditableField(rootRef.current);
                setPickingDate(false);
              }}
            />
          </div>
        ) : (
          <div
            ref={menuRef}
            role="menu"
            aria-label={`Snooze "${props.itemTitle}"`}
            className="fixed inset-x-4 bottom-4 z-50 overflow-y-auto rounded-lg border border-border-strong bg-surface-elevated p-1 text-xs shadow-2xl sm:absolute sm:inset-x-auto sm:top-full sm:right-0 sm:bottom-auto sm:z-40 sm:mt-1 sm:w-48 sm:shadow-xl sm:data-above:top-auto sm:data-above:bottom-full sm:data-above:mt-0 sm:data-above:mb-1"
          >
            {options.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="menuitem"
                onClick={(e) => {
                  e.stopPropagation();
                  commitDate(opt.dateKey);
                }}
                className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-ink-primary hover:bg-surface-hover"
              >
                <span className="font-medium">{opt.label}</span>
                <span className="text-[10px] text-ink-muted">
                  {formatHumanDateKey(opt.dateKey)}
                </span>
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
            <div className="my-1 border-t border-border-subtle" />
            <button
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation();
                discardingDateRef.current = false;
                setPickingDate(true);
              }}
              className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-ink-primary hover:bg-surface-hover"
            >
              <span className="inline-flex items-center gap-1.5 font-medium">
                <Calendar className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
                Pick a day…
              </span>
            </button>
          </div>
        ))}
    </div>
  );
}
