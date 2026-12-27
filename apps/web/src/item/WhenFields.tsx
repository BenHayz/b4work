import { formatDuration } from "@b4work/contracts/date";
import { capitalize } from "@b4work/contracts/words";
import { dayInWords } from "../lib/date.ts";
import { canSkip } from "../lib/requests.ts";
import { type TimeOfDay, timeChoices, toDaySlot } from "../lib/timeOfDay.ts";
import { TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { DateField } from "../ui/DateField.tsx";
import { QUIET_FIELD } from "../ui/fieldStyles.ts";
import { QuietSelect } from "../ui/QuietSelect.tsx";
import { SnoozePopover } from "../ui/SnoozePopover.tsx";
import { ClearButton, Field } from "./Field.tsx";
import type { PartProps } from "./partProps.ts";
import { RepeatField } from "./RepeatField.tsx";
import type { Parts } from "./useParts.ts";

/** In minutes. */
const ESTIMATES = [5, 10, 15, 30, 45, 60, 90, 120, 180, 240, 360, 480];

/** The day and the time of an item, how often it comes back, and how long it takes. */
export function WhenFields(props: PartProps & { parts: Parts }) {
  const { item, place, parts, actions, save } = props;
  const { todayKey } = actions;
  const { scheduledFor, estimatedMinutes } = item;
  const isOpen = !item.completedAt && !item.archivedAt;
  const dueOn = item.dueAt?.slice(0, 10) ?? "";
  const isOverdue = isOpen && dueOn !== "" && dueOn < todayKey;
  const estimates = [...new Set([...ESTIMATES, estimatedMinutes ?? 5])].sort((a, b) => a - b);

  const isWaitingOther = item.waitingOn === "other";

  return (
    <>
      <Field label={isWaitingOther ? "Ask again on" : "Scheduled"}>
        {(id) => (
          <div className="flex items-center">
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
              <ClearButton label="Clear the day" onClick={() => actions.unschedule(item)} />
            )}
            {isOpen && scheduledFor !== todayKey && (
              <button
                type="button"
                title={isWaitingOther ? "Ask again today" : "Schedule for today"}
                onClick={() => actions.scheduleToday(item)}
                className={TOOL_BUTTON}
              >
                Today
              </button>
            )}
            {isOpen && (
              <SnoozePopover
                todayKey={todayKey}
                currentDateKey={scheduledFor && scheduledFor > todayKey ? scheduledFor : undefined}
                itemTitle={item.title}
                onSelectDate={(dateKey) => actions.schedule(item, dateKey)}
                onSelectLater={
                  item.waitingOn === "date" && !scheduledFor
                    ? undefined
                    : () => actions.moveToLater(item)
                }
                onSkipOccurrence={canSkip(item, place.entry) ? () => actions.skip(item) : undefined}
              />
            )}
          </div>
        )}
      </Field>
      {parts.has("time") && (
        <Field label="Time of day">
          {(id) => (
            <QuietSelect
              id={id}
              opensItself={parts.isNew("time")}
              isEmpty={!item.daySlot}
              value={item.daySlot ?? "any"}
              onChange={(e) => void save({ daySlot: toDaySlot(e.target.value as TimeOfDay) })}
            >
              {timeChoices(item).map(({ value, label }) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </QuietSelect>
          )}
        </Field>
      )}
      {parts.has("repeat") && <RepeatField {...props} opensItself={parts.isNew("repeat")} />}
      <Field label="Due date">
        {(id) => (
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
              <ClearButton label="Clear the due date" onClick={() => void save({ dueAt: null })} />
            )}
          </div>
        )}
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
                  {formatDuration(minutes)}
                </option>
              ))}
            </QuietSelect>
          )}
        </Field>
      )}
    </>
  );
}
