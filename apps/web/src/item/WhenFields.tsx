import { formatDuration } from "@b4work/contracts/date";
import { normalizeStartTime } from "@b4work/contracts/schedule";
import { capitalize } from "@b4work/contracts/words";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { dayInWords } from "../lib/date.ts";
import { isItemOpen } from "../lib/items.ts";
import { canSkip } from "../lib/requests.ts";
import {
  isCalendarEvent,
  startTimeOf,
  TIMES_OF_DAY,
  type TimeOfDay,
  toDaySlot,
} from "../lib/timeOfDay.ts";
import { TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { DateField } from "../ui/DateField.tsx";
import { QUIET_FIELD } from "../ui/fieldStyles.ts";
import { QuietSelect } from "../ui/QuietSelect.tsx";
import { SnoozePopover } from "../ui/SnoozePopover.tsx";
import { ClearButton, Field } from "./Field.tsx";
import type { PartProps } from "./partProps.ts";
import { RepeatField } from "./RepeatField.tsx";
import type { Parts } from "./useParts.ts";

/** In minutes (multi-day presets use 8h work days, 5-day work week). */
const ESTIMATES = [5, 10, 15, 30, 45, 60, 90, 120, 180, 240, 360, 480, 960, 1440, 2400];

function formatEstimateOption(minutes: number): string {
  if (minutes === 960) return "2 days (16h)";
  if (minutes === 1440) return "3 days (24h)";
  if (minutes === 2400) return "1 week (40h)";
  return formatDuration(minutes);
}

const AT_TIME = "at_time";

/** The day and the time of an item, how often it comes back, and how long it takes. */
export function WhenFields(props: PartProps & { parts: Parts }) {
  const { item, place, parts, actions, save } = props;
  const { todayKey } = actions;
  const { scheduledFor, estimatedMinutes } = item;
  const isOpen = isItemOpen(item, place.entry);
  const dueOn = item.dueAt?.slice(0, 10) ?? "";
  const isOverdue = isOpen && dueOn !== "" && dueOn < todayKey;
  const estimates = [...new Set([...ESTIMATES, estimatedMinutes ?? 5])].sort((a, b) => a - b);

  const startTime = startTimeOf(item);
  const isCalendar = isCalendarEvent(item);
  const [isPickingTime, setIsPickingTime] = useState(false);
  const [timeDraft, setTimeDraft] = useState(startTime ?? "");

  const isWaitingOther = item.waitingOn === "other";
  const scheduledRowRef = useRef<HTMLDivElement | null>(null);
  const clearDayRef = useRef<HTMLButtonElement | null>(null);
  const todayButtonRef = useRef<HTMLButtonElement | null>(null);
  const timeInputRef = useRef<HTMLInputElement | null>(null);
  const scheduledIdRef = useRef<string>("");
  const timeIdRef = useRef<string>("");
  const dueIdRef = useRef<string>("");
  const pendingFocusRef = useRef<"afterToday" | "afterClearDay" | "afterClearDue" | null>(null);

  useEffect(() => {
    setTimeDraft(startTime ?? "");
    if (startTime) setIsPickingTime(false);
  }, [startTime]);

  useEffect(() => {
    if (isPickingTime) {
      timeInputRef.current?.focus();
    }
  }, [isPickingTime]);

  useLayoutEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    const isLost = () => {
      const active = document.activeElement;
      return (
        !active ||
        active === document.body ||
        active === document.documentElement ||
        !active.isConnected
      );
    };
    if (pending === "afterToday" && scheduledFor === todayKey) {
      pendingFocusRef.current = null;
      if (!isLost()) return;
      const target =
        clearDayRef.current ??
        scheduledRowRef.current?.querySelector<HTMLElement>(
          '[data-row-action="snooze"]:not(:disabled)',
        ) ??
        (scheduledIdRef.current ? document.getElementById(scheduledIdRef.current) : null);
      target?.focus();
    } else if (pending === "afterClearDay" && !scheduledFor) {
      pendingFocusRef.current = null;
      if (!isLost()) return;
      const target =
        todayButtonRef.current ??
        (scheduledIdRef.current ? document.getElementById(scheduledIdRef.current) : null);
      target?.focus();
    } else if (pending === "afterClearDue" && !dueOn) {
      pendingFocusRef.current = null;
      if (!isLost()) return;
      const target = dueIdRef.current ? document.getElementById(dueIdRef.current) : null;
      target?.focus();
    }
  }, [scheduledFor, todayKey, dueOn]);

  const timeSelectValue = isPickingTime
    ? AT_TIME
    : item.daySlot
      ? item.daySlot
      : startTime
        ? AT_TIME
        : "any";
  const showTimeInput =
    isPickingTime || (startTime !== null && item.daySlot === null && !isCalendar);

  return (
    <>
      <Field label={isWaitingOther ? "Ask again on" : "Scheduled"}>
        {(id) => {
          scheduledIdRef.current = id;
          return (
            <div ref={scheduledRowRef} className="flex items-center">
              <div className="min-w-0 flex-1">
                <DateField
                  id={id}
                  value={scheduledFor ?? ""}
                  words={
                    scheduledFor
                      ? capitalize(dayInWords(scheduledFor, todayKey))
                      : item.waitingOn === "date"
                        ? "Later"
                        : "No day"
                  }
                  onCommit={(dateKey) =>
                    dateKey ? actions.schedule(item, dateKey) : actions.unschedule(item)
                  }
                  className={QUIET_FIELD}
                />
              </div>
              {scheduledFor && (
                <ClearButton
                  ref={clearDayRef}
                  label="Clear the day"
                  onClick={() => {
                    pendingFocusRef.current = "afterClearDay";
                    actions.unschedule(item);
                  }}
                />
              )}
              {isOpen && scheduledFor !== todayKey && (
                <button
                  ref={todayButtonRef}
                  type="button"
                  title={isWaitingOther ? "Ask again today" : "Schedule for today"}
                  onClick={() => {
                    pendingFocusRef.current = "afterToday";
                    actions.scheduleToday(item);
                  }}
                  className={TOOL_BUTTON}
                >
                  Today
                </button>
              )}
              {isOpen && (
                <SnoozePopover
                  todayKey={todayKey}
                  currentDateKey={
                    scheduledFor && scheduledFor > todayKey ? scheduledFor : undefined
                  }
                  itemTitle={item.title}
                  onSelectDate={(dateKey) => actions.schedule(item, dateKey)}
                  onSelectLater={
                    item.waitingOn === "date" && !scheduledFor
                      ? undefined
                      : () => actions.moveToLater(item)
                  }
                  onSkipOccurrence={
                    canSkip(item, place.entry, todayKey) ? () => actions.skip(item) : undefined
                  }
                />
              )}
            </div>
          );
        }}
      </Field>
      {parts.has("time") && (
        <Field label="Time of day">
          {(id) => {
            timeIdRef.current = id;
            return (
              <div className="flex flex-wrap items-center gap-1">
                <div className="min-w-0 flex-1">
                  <QuietSelect
                    id={id}
                    opensItself={parts.isNew("time")}
                    isEmpty={!item.daySlot && !startTime && !isPickingTime}
                    value={timeSelectValue}
                    onChange={(e) => {
                      const next = e.target.value;
                      if (next === AT_TIME) {
                        if (startTime) {
                          if (item.daySlot !== null) void save({ daySlot: null });
                          else if (!isCalendar) setIsPickingTime(true);
                        } else {
                          setIsPickingTime(true);
                        }
                        return;
                      }
                      setIsPickingTime(false);
                      if (next === "any") {
                        setTimeDraft("");
                        void save({
                          daySlot: null,
                          ...(startTime && !isCalendar ? { startTime: null } : {}),
                        });
                        return;
                      }
                      const slot = toDaySlot(next as TimeOfDay);
                      void save({
                        ...(scheduledFor === null && slot !== null
                          ? { scheduledFor: todayKey }
                          : {}),
                        daySlot: slot,
                        ...(startTime && !isCalendar ? { startTime: null } : {}),
                      });
                    }}
                  >
                    {TIMES_OF_DAY.filter(({ value }) => !(isCalendar && value === "any")).map(
                      ({ value, label }) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ),
                    )}
                    <option value={AT_TIME}>{startTime ? `At ${startTime}` : "At a time…"}</option>
                  </QuietSelect>
                </div>
                {showTimeInput && (
                  <>
                    <input
                      ref={timeInputRef}
                      type="time"
                      aria-label="Start time"
                      value={timeDraft}
                      onChange={(e) => {
                        const next = e.target.value;
                        setTimeDraft(next);
                        if (next === "") {
                          if (startTime) void save({ startTime: null, daySlot: null });
                          return;
                        }
                        const normalized = normalizeStartTime(next);
                        if (normalized && normalized !== startTime) {
                          setIsPickingTime(false);
                          void save({
                            ...(scheduledFor === null ? { scheduledFor: todayKey } : {}),
                            startTime: normalized,
                            daySlot: null,
                          });
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Escape" && !startTime) {
                          e.preventDefault();
                          setIsPickingTime(false);
                          setTimeDraft("");
                          const selectEl = timeIdRef.current
                            ? document.getElementById(timeIdRef.current)
                            : null;
                          selectEl?.focus();
                        }
                      }}
                      className={`${QUIET_FIELD} w-auto`}
                    />
                    <ClearButton
                      label="Clear the time"
                      onClick={() => {
                        setIsPickingTime(false);
                        setTimeDraft("");
                        if (startTime) void save({ startTime: null, daySlot: null });
                        const selectEl = timeIdRef.current
                          ? document.getElementById(timeIdRef.current)
                          : null;
                        selectEl?.focus();
                      }}
                    />
                  </>
                )}
              </div>
            );
          }}
        </Field>
      )}
      {parts.has("repeat") && <RepeatField {...props} opensItself={parts.isNew("repeat")} />}
      <Field label="Due date">
        {(id) => {
          dueIdRef.current = id;
          return (
            <div className="flex items-center">
              <div className="min-w-0 flex-1">
                <DateField
                  id={id}
                  value={dueOn}
                  words={
                    !dueOn ? (
                      "None"
                    ) : isOverdue ? (
                      <span className="text-amber-200">
                        {capitalize(dayInWords(dueOn, todayKey))}, overdue
                      </span>
                    ) : (
                      capitalize(dayInWords(dueOn, todayKey))
                    )
                  }
                  onCommit={(dateKey) =>
                    void save({ dueAt: dateKey ? `${dateKey}T23:59:59.000Z` : null })
                  }
                  className={QUIET_FIELD}
                />
              </div>
              {dueOn && (
                <ClearButton
                  label="Clear the due date"
                  onClick={() => {
                    pendingFocusRef.current = "afterClearDue";
                    void save({ dueAt: null });
                  }}
                />
              )}
            </div>
          );
        }}
      </Field>
      {parts.has("estimate") && (
        <Field label="Estimate">
          {(id) => (
            <QuietSelect
              id={id}
              opensItself={parts.isNew("estimate")}
              isEmpty={estimatedMinutes === null}
              value={estimatedMinutes ?? ""}
              onChange={(e) => void save({ estimatedMinutes: Number(e.target.value) || null })}
            >
              <option value="">None</option>
              {estimates.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {formatEstimateOption(minutes)}
                </option>
              ))}
            </QuietSelect>
          )}
        </Field>
      )}
    </>
  );
}
