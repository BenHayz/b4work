import type { Item, RepeatFrequency, RepeatFrom, RepeatRule } from "@b4work/contracts";
import { shiftDateKey } from "@b4work/contracts/date";
import { computeNextOccurrenceDate, formatRepeatRuleLabel } from "@b4work/contracts/recurrence";
import { isDateKey, nextRequestDates } from "@b4work/contracts/requests";
import { useId, useState } from "react";
import { formatHumanDateKey } from "../lib/date.ts";
import { describeWholeNumberError, parseWholeNumber } from "../lib/numbers.ts";
import { canSkip, getRequestFields } from "../lib/requests.ts";
import { QuietSelect } from "../ui/QuietSelect.tsx";
import { SECONDARY_BUTTON, TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { FIELD } from "../ui/fieldStyles.ts";
import { Field } from "./Field.tsx";
import type { PartProps } from "./partProps.ts";

type Interval = Pick<RepeatRule, "frequency" | "interval">;

const USUAL: readonly Interval[] = [
  { frequency: "daily", interval: 1 },
  { frequency: "weekdays", interval: 1 },
  { frequency: "weekly", interval: 1 },
  { frequency: "weekly", interval: 2 },
  { frequency: "monthly", interval: 1 },
];

const UNITS: ReadonlyArray<{ value: RepeatFrequency; label: string }> = [
  { value: "daily", label: "days" },
  { value: "weekdays", label: "weekdays" },
  { value: "weekly", label: "weeks" },
  { value: "monthly", label: "months" },
];

const OTHER = "other";
const keyOf = ({ frequency, interval }: Interval) => `${interval} ${frequency}`;

/** The day that an item goes on to when someone skips it. */
function nextDayOf(item: Item, rule: RepeatRule, todayKey: string): string {
  const day = item.scheduledFor ?? item.dueAt?.slice(0, 10) ?? todayKey;
  const isLate = day < todayKey;
  const { recurrenceAnchorDay } = item.meta;
  return computeNextOccurrenceDate(rule, isLate && rule.from === "completion" ? todayKey : day, {
    // The 31st stays the 31st, also after a month with fewer days
    anchorDay: typeof recurrenceAnchorDay === "number" ? recurrenceAnchorDay : Number(day.slice(8)),
    minDateKey: shiftDateKey(isLate ? todayKey : day, 1),
  });
}

/** How often an item comes back after it is done, and when the next time is. */
export function RepeatField(props: PartProps & { opensItself: boolean }) {
  const { item, place, actions, save } = props;
  const { repeatRule: rule, archivedAt, completedAt } = item;
  const [choosing, setChoosing] = useState<"usual" | "other" | "done">("usual");
  const requests = getRequestFields(item, place.entry);
  const choices =
    rule && !USUAL.some((usual) => keyOf(usual) === keyOf(rule)) ? [...USUAL, rule] : USUAL;

  function repeat(interval: Interval | null) {
    void save({ repeatRule: interval && { ...interval, from: rule?.from ?? "scheduled" } });
  }

  return (
    <>
      <Field label="Repeat">
        {(id) => (
          <>
            {choosing === "other" ? (
              <OtherInterval
                id={id}
                start={rule}
                onSet={(interval) => {
                  repeat(interval);
                  setChoosing("done");
                }}
                onCancel={() => setChoosing("done")}
              />
            ) : (
              <QuietSelect
                id={id}
                autoFocus={choosing === "done"}
                opensItself={props.opensItself && choosing === "usual"}
                isEmpty={!rule}
                value={rule ? keyOf(rule) : ""}
                onChange={({ target: { value } }) => {
                  if (value === OTHER) setChoosing("other");
                  else repeat(choices.find((choice) => keyOf(choice) === value) ?? null);
                }}
              >
                <option value="">Never</option>
                {choices.map((choice) => (
                  <option key={keyOf(choice)} value={keyOf(choice)}>
                    {formatRepeatRuleLabel(choice)}
                  </option>
                ))}
                <option value={OTHER}>Other…</option>
              </QuietSelect>
            )}
            {rule && requests && !completedAt && !archivedAt && (
              <NextRequest
                {...nextRequestDates(item, requests, actions.todayKey)}
                hasArrived={isDateKey(item.fields[requests.arrived])}
              />
            )}
            {rule && !archivedAt && canSkip(item, place.entry) && (
              <NextTime
                day={formatHumanDateKey(nextDayOf(item, rule, actions.todayKey))}
                onSkip={() => actions.skip(item)}
              />
            )}
          </>
        )}
      </Field>
      {rule && !requests && (
        <Field label="Counted from">
          {(id) => (
            <QuietSelect
              id={id}
              value={rule.from}
              onChange={(e) =>
                void save({ repeatRule: { ...rule, from: e.target.value as RepeatFrom } })
              }
            >
              <option value="scheduled">The day it is planned for</option>
              <option value="completion">The day it is done</option>
            </QuietSelect>
          )}
        </Field>
      )}
    </>
  );
}

const INTERVAL_RANGE = { min: 1, max: 365 };

function OtherInterval(props: {
  id: string;
  start: Interval | null;
  onSet: (interval: Interval) => void;
  onCancel: () => void;
}) {
  const [every, setEvery] = useState(String(props.start?.interval ?? 3));
  const [unit, setUnit] = useState<RepeatFrequency>(props.start?.frequency ?? "daily");
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  return (
    <form
      className="flex flex-wrap items-center gap-1.5 py-1 pl-1.75 text-xs text-ink-primary"
      onSubmit={(event) => {
        event.preventDefault();
        const parsed = parseWholeNumber(every, INTERVAL_RANGE);
        if (!parsed.ok) {
          setError(describeWholeNumberError(INTERVAL_RANGE));
          return;
        }
        props.onSet({ frequency: unit, interval: parsed.value });
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault(); // So that the panel stays open
        props.onCancel();
      }}
    >
      Every
      <span className="w-14">
        <input
          id={props.id}
          type="text"
          inputMode="numeric"
          // biome-ignore lint/a11y/noAutofocus: someone has just asked for it
          autoFocus
          aria-label="How many"
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={error ? errorId : undefined}
          value={every}
          onChange={(event) => {
            setEvery(event.target.value);
            setError(null);
          }}
          className={`${FIELD} tabular-nums`}
        />
      </span>
      <span>
        <select
          aria-label="Days, weeks or months"
          value={unit}
          onChange={(event) => setUnit(event.target.value as RepeatFrequency)}
          className={FIELD}
        >
          {UNITS.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </span>
      <button type="submit" className={SECONDARY_BUTTON}>
        Set
      </button>
      <button type="button" onClick={props.onCancel} className={TOOL_BUTTON}>
        Cancel
      </button>
      {error && (
        <p id={errorId} role="alert" className="w-full text-xs text-danger">
          {error}
        </p>
      )}
    </form>
  );
}

function NextTime(props: { day: string; onSkip: () => void }) {
  return (
    <p className="px-1.75 pb-1 text-xs text-ink-secondary">
      Next: {props.day}{" "}
      <button
        type="button"
        aria-label={`Skip this time, until ${props.day}`}
        onClick={props.onSkip}
        className="text-link ml-1 rounded outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
      >
        Skip this time
      </button>
    </p>
  );
}

/** A request is dated from the day that the last one arrived. */
function NextRequest(props: {
  hasArrived: boolean;
  arrivedOn: string;
  requestOn: string;
  target: string;
}) {
  return (
    <p className="px-1.75 pb-1 text-xs text-ink-secondary">
      {props.hasArrived
        ? `It arrived ${formatHumanDateKey(props.arrivedOn)}, so the next request is due `
        : "If it arrives today, the next request is due "}
      <strong className="font-medium text-ink-primary">
        {formatHumanDateKey(props.requestOn)}
      </strong>
      , for {formatHumanDateKey(props.target)}.
    </p>
  );
}
