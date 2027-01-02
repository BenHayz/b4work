import type {
  RepeatBreak,
  RepeatFrequency,
  RepeatFrom,
  RepeatMonthWeek,
  RepeatMonthWeekday,
  RepeatRule,
  RepeatWeekday,
} from "@b4work/contracts";
import {
  describeMonthPosition,
  formatOrdinalDay,
  formatRepeatBreakRange,
  formatRepeatIntervalLabel,
  isCalendarAnchoredRepeatRule,
  MAX_REPEAT_BREAKS,
  MAX_REPEAT_COUNT,
  nextOccurrenceForItem,
  REPEAT_WEEKDAYS,
  weekdayOfDateKey,
} from "@b4work/contracts/recurrence";
import { isDateKey, nextRequestDates } from "@b4work/contracts/requests";
import { Plus, X } from "lucide-react";
import { useId, useState } from "react";
import { formatHumanDateKey } from "../lib/date.ts";
import { isCanceledItem, isItemOpen } from "../lib/items.ts";
import { describeWholeNumberError, parseWholeNumber } from "../lib/numbers.ts";
import { getRequestFields } from "../lib/requests.ts";
import { SECONDARY_BUTTON, TOOL_BUTTON } from "../ui/buttonStyles.ts";
import { DateField } from "../ui/DateField.tsx";
import { FIELD, QUIET_FIELD } from "../ui/fieldStyles.ts";
import { QuietSelect } from "../ui/QuietSelect.tsx";
import { Field } from "./Field.tsx";
import type { PartProps } from "./partProps.ts";

type Interval = Pick<RepeatRule, "frequency" | "interval">;

const USUAL: readonly Interval[] = [
  { frequency: "daily", interval: 1 },
  { frequency: "weekdays", interval: 1 },
  { frequency: "weekly", interval: 1 },
  { frequency: "weekly", interval: 2 },
  { frequency: "monthly", interval: 1 },
  { frequency: "yearly", interval: 1 },
];

const UNITS: ReadonlyArray<{ value: RepeatFrequency; label: string }> = [
  { value: "daily", label: "days" },
  { value: "weekdays", label: "weekdays" },
  { value: "weekly", label: "weeks" },
  { value: "monthly", label: "months" },
  { value: "yearly", label: "years" },
];

const WEEKDAY_BUTTONS: ReadonlyArray<{
  key: RepeatWeekday;
  short: string;
  full: string;
}> = [
  { key: "mon", short: "Mo", full: "Monday" },
  { key: "tue", short: "Tu", full: "Tuesday" },
  { key: "wed", short: "We", full: "Wednesday" },
  { key: "thu", short: "Th", full: "Thursday" },
  { key: "fri", short: "Fr", full: "Friday" },
  { key: "sat", short: "Sa", full: "Saturday" },
  { key: "sun", short: "Su", full: "Sunday" },
];

const WEEKDAY_FULL_BY_KEY: Record<RepeatWeekday, string> = {
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
  sun: "Sunday",
};

const ORDINAL_WEEK_LABEL: Record<RepeatMonthWeek, string> = {
  1: "first",
  2: "second",
  3: "third",
  4: "fourth",
  [-1]: "last",
};

const OTHER = "other";
const keyOf = ({ frequency, interval }: Interval) => `${interval} ${frequency}`;

function buildMonthlyModeValue(rule: RepeatRule): string {
  if (rule.monthLastDay) return "last_day";
  if (rule.monthWeekday) return `weekday:${rule.monthWeekday.week}:${rule.monthWeekday.weekday}`;
  return "day";
}

function buildMonthlyModeChoices(
  anchorDateKey: string,
  current: RepeatMonthWeekday | undefined,
): Array<{ value: string; label: string }> {
  const pos = describeMonthPosition(anchorDateKey);
  const choices: Array<{ value: string; label: string }> = [
    { value: "day", label: `On the ${formatOrdinalDay(pos.day)}` },
  ];
  const fullDay = WEEKDAY_FULL_BY_KEY[pos.weekday];
  if (pos.week <= 4) {
    const week = pos.week as RepeatMonthWeek;
    choices.push({
      value: `weekday:${week}:${pos.weekday}`,
      label: `On the ${ORDINAL_WEEK_LABEL[week]} ${fullDay}`,
    });
  }
  if (pos.isLastWeekday) {
    const val = `weekday:-1:${pos.weekday}`;
    if (!choices.some((c) => c.value === val)) {
      choices.push({ value: val, label: `On the last ${fullDay}` });
    }
  }
  if (current) {
    const curVal = `weekday:${current.week}:${current.weekday}`;
    if (!choices.some((c) => c.value === curVal)) {
      choices.push({
        value: curVal,
        label: `On the ${ORDINAL_WEEK_LABEL[current.week]} ${WEEKDAY_FULL_BY_KEY[current.weekday]}`,
      });
    }
  }
  choices.push({ value: "last_day", label: "On the last day" });
  return choices;
}

/** Strips frequency-incompatible subfields cleanly when changing frequency or from-mode. */
function nextRuleWithInterval(
  current: RepeatRule | null,
  interval: Interval | null,
): RepeatRule | null {
  if (!interval) return null;
  const sameFreq = current?.frequency === interval.frequency;
  const keepWeekdays = sameFreq && interval.frequency === "weekly" ? current?.weekdays : undefined;
  const keepMonthWeekday =
    sameFreq && interval.frequency === "monthly" ? current?.monthWeekday : undefined;
  const keepMonthLastDay =
    sameFreq && interval.frequency === "monthly" ? current?.monthLastDay : undefined;
  const from: RepeatFrom =
    keepWeekdays?.length || keepMonthWeekday || keepMonthLastDay
      ? "scheduled"
      : (current?.from ?? "scheduled");
  return {
    frequency: interval.frequency,
    interval: interval.interval,
    from,
    ...(keepWeekdays?.length ? { weekdays: keepWeekdays } : {}),
    ...(keepMonthWeekday ? { monthWeekday: keepMonthWeekday } : {}),
    ...(keepMonthLastDay ? { monthLastDay: true } : {}),
    ...(current?.until ? { until: current.until } : {}),
    ...(current?.count !== undefined ? { count: current.count } : {}),
    ...(current?.breaks?.length ? { breaks: current.breaks } : {}),
  };
}

function cleanRulePatch(rule: RepeatRule): RepeatRule {
  return {
    frequency: rule.frequency,
    interval: rule.interval,
    from: rule.from,
    ...(rule.weekdays?.length ? { weekdays: rule.weekdays } : {}),
    ...(rule.monthWeekday ? { monthWeekday: rule.monthWeekday } : {}),
    ...(rule.monthLastDay ? { monthLastDay: true } : {}),
    ...(rule.until ? { until: rule.until } : {}),
    ...(rule.count !== undefined ? { count: rule.count } : {}),
    ...(rule.breaks?.length ? { breaks: rule.breaks } : {}),
  };
}

/** How often an item comes back after it is done, and when the next time is. */
export function RepeatField(props: PartProps & { opensItself: boolean }) {
  const { item, place, actions, save } = props;
  const { repeatRule: rule, archivedAt, completedAt } = item;
  const [choosing, setChoosing] = useState<"usual" | "other" | "done">("usual");
  const [editingEnd, setEditingEnd] = useState<"until" | "count" | null>(null);
  const [addingBreak, setAddingBreak] = useState(false);
  const requests = getRequestFields(item, place.entry);
  const isCanceled = isCanceledItem(item, place.entry);
  const isClosed = !isItemOpen(item, place.entry);
  const choices =
    rule && !USUAL.some((usual) => keyOf(usual) === keyOf(rule)) ? [...USUAL, rule] : USUAL;

  const itemDay = item.scheduledFor ?? item.dueAt?.slice(0, 10) ?? null;
  const itemWeekday = itemDay ? weekdayOfDateKey(itemDay) : null;
  const monthlyAnchorDay = itemDay ?? actions.todayKey;

  const nextOnComplete =
    rule && !requests && !isClosed
      ? nextOccurrenceForItem({ ...item, repeatRule: rule }, actions.todayKey, "complete")
      : null;
  const nextOnSkip =
    rule && !requests && !isClosed
      ? nextOccurrenceForItem({ ...item, repeatRule: rule }, actions.todayKey, "skip")
      : null;

  const showWeeklyDays = Boolean(rule && rule.frequency === "weekly" && rule.from === "scheduled");
  const showMonthlyOn = Boolean(
    rule && rule.frequency === "monthly" && !requests && rule.from === "scheduled",
  );
  const showCountedFrom = Boolean(rule && !requests && !isCalendarAnchoredRepeatRule(rule));

  const endMode: "" | "until" | "count" =
    editingEnd ?? (rule?.until ? "until" : rule?.count !== undefined ? "count" : "");

  function repeat(interval: Interval | null) {
    if (!interval) {
      setEditingEnd(null);
      setAddingBreak(false);
    }
    void save({ repeatRule: nextRuleWithInterval(rule, interval) });
  }

  function updateRule(next: RepeatRule) {
    void save({ repeatRule: cleanRulePatch(next) });
  }

  function toggleWeekday(day: RepeatWeekday) {
    if (rule?.frequency !== "weekly") return;
    const currentSet = new Set<RepeatWeekday>(
      rule.weekdays?.length ? rule.weekdays : itemWeekday ? [itemWeekday] : [],
    );
    if (currentSet.has(day)) {
      if (currentSet.size <= 1) return;
      currentSet.delete(day);
    } else {
      currentSet.add(day);
    }
    const ordered = REPEAT_WEEKDAYS.filter((w) => currentSet.has(w));
    const isJustItemDay =
      ordered.length === 1 && itemWeekday !== null && ordered[0] === itemWeekday;
    const { weekdays: _omitWeekdays, ...rest } = rule;
    updateRule({
      ...rest,
      from: "scheduled",
      ...(isJustItemDay ? {} : { weekdays: ordered }),
    });
  }

  function setMonthlyMode(value: string) {
    if (rule?.frequency !== "monthly") return;
    const { monthWeekday: _mw, monthLastDay: _ml, ...rest } = rule;
    if (value === "day") {
      updateRule(rest);
      return;
    }
    if (value === "last_day") {
      updateRule({ ...rest, from: "scheduled", monthLastDay: true });
      return;
    }
    const match = /^weekday:(-1|[1-4]):(mon|tue|wed|thu|fri|sat|sun)$/.exec(value);
    if (match) {
      updateRule({
        ...rest,
        from: "scheduled",
        monthWeekday: {
          week: Number(match[1]) as RepeatMonthWeek,
          weekday: match[2] as RepeatWeekday,
        },
      });
    }
  }

  function removeBreak(target: RepeatBreak) {
    if (!rule?.breaks) return;
    const remaining = rule.breaks.filter((b) => !(b.from === target.from && b.to === target.to));
    const { breaks: _omitBreaks, ...rest } = rule;
    updateRule(remaining.length > 0 ? { ...rest, breaks: remaining } : rest);
  }

  function addBreak(brk: RepeatBreak) {
    if (!rule) return;
    const existing = rule.breaks ?? [];
    if (existing.some((b) => b.from === brk.from && b.to === brk.to)) {
      setAddingBreak(false);
      return;
    }
    const nextBreaks = [...existing, brk].sort(
      (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
    );
    updateRule({ ...rule, breaks: nextBreaks });
    setAddingBreak(false);
  }

  const activeWeekdays = new Set<RepeatWeekday>(
    rule?.weekdays?.length ? rule.weekdays : itemWeekday ? [itemWeekday] : [],
  );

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
                    {formatRepeatIntervalLabel(choice)}
                  </option>
                ))}
                <option value={OTHER}>Other…</option>
              </QuietSelect>
            )}
            {showWeeklyDays && (
              <fieldset
                aria-label="Days of the week"
                className="flex flex-wrap gap-1 border-0 px-1.75 pt-1 pb-1"
              >
                {WEEKDAY_BUTTONS.map(({ key, short, full }) => {
                  const pressed = activeWeekdays.has(key);
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-label={full}
                      aria-pressed={pressed}
                      title={full}
                      onClick={() => toggleWeekday(key)}
                      className={`min-w-7 rounded border px-1.5 py-0.5 text-2xs transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent ${
                        pressed
                          ? "border-accent bg-accent/20 font-medium text-ink-primary forced-colors:bg-[Highlight] forced-colors:text-[HighlightText]"
                          : "border-border-subtle bg-transparent text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
                      }`}
                    >
                      {short}
                    </button>
                  );
                })}
              </fieldset>
            )}
            {rule && requests && !isClosed && (
              <NextRequest
                {...nextRequestDates(item, requests, actions.todayKey)}
                hasArrived={isDateKey(item.fields[requests.arrived])}
              />
            )}
            {rule && !requests && !isClosed && nextOnComplete && nextOnSkip && (
              <NextTime
                nextCompleteDay={
                  nextOnComplete.dateKey ? formatHumanDateKey(nextOnComplete.dateKey) : null
                }
                nextSkipDay={nextOnSkip.dateKey ? formatHumanDateKey(nextOnSkip.dateKey) : null}
                onSkip={() => actions.skip(item)}
              />
            )}
            {rule && !completedAt && (archivedAt || isCanceled) && (
              <p className="px-1.75 pb-1 text-xs text-ink-secondary">
                {archivedAt ? "Won't come back while archived." : "Won't come back while canceled."}
              </p>
            )}
          </>
        )}
      </Field>
      {showMonthlyOn && rule && (
        <Field label="On">
          {(id) => (
            <QuietSelect
              id={id}
              value={buildMonthlyModeValue(rule)}
              onChange={(e) => setMonthlyMode(e.target.value)}
            >
              {buildMonthlyModeChoices(monthlyAnchorDay, rule.monthWeekday).map(
                ({ value, label }) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ),
              )}
            </QuietSelect>
          )}
        </Field>
      )}
      {showCountedFrom && rule && (
        <Field label="Counted from">
          {(id) => (
            <QuietSelect
              id={id}
              value={rule.from}
              onChange={(e) => updateRule({ ...rule, from: e.target.value as RepeatFrom })}
            >
              <option value="scheduled">The day it is planned for</option>
              <option value="completion">The day it is done</option>
            </QuietSelect>
          )}
        </Field>
      )}
      {rule && !requests && (
        <Field label="Ends">
          {(id) => (
            <div className="space-y-1">
              <QuietSelect
                id={id}
                isEmpty={endMode === ""}
                value={endMode}
                onChange={(e) => {
                  const nextMode = e.target.value as "" | "until" | "count";
                  if (nextMode === "") {
                    setEditingEnd(null);
                    const { until: _u, count: _c, ...rest } = rule;
                    updateRule(rest);
                  } else if (nextMode === "until") {
                    setEditingEnd("until");
                  } else {
                    setEditingEnd("count");
                  }
                }}
              >
                <option value="">Never</option>
                <option value="until">On a day</option>
                <option value="count">After a number of times</option>
              </QuietSelect>
              {endMode === "until" && (
                <div className="flex items-center gap-1">
                  <div className="min-w-0 flex-1">
                    <DateField
                      aria-label="Repeat until"
                      pickerLabel="Open end date calendar"
                      value={rule.until ?? ""}
                      words={rule.until ? formatHumanDateKey(rule.until) : "Pick a day"}
                      opensItself={editingEnd === "until" && !rule.until}
                      onCommit={(dateKey) => {
                        setEditingEnd(null);
                        const { until: _u, count: _c, ...rest } = rule;
                        updateRule(dateKey ? { ...rest, until: dateKey } : rest);
                      }}
                      className={QUIET_FIELD}
                    />
                  </div>
                </div>
              )}
              {endMode === "count" && (
                <EndCountEditor
                  current={rule.count}
                  isEditing={editingEnd === "count" || rule.count === undefined}
                  onStartEdit={() => setEditingEnd("count")}
                  onSet={(count) => {
                    setEditingEnd(null);
                    const { until: _u, ...rest } = rule;
                    updateRule({ ...rest, count });
                  }}
                  onCancel={() => setEditingEnd(null)}
                />
              )}
            </div>
          )}
        </Field>
      )}
      {rule && !requests && (
        <Field label="Breaks">
          <div className="space-y-1 py-0.5 pl-1.75">
            {rule.breaks && rule.breaks.length > 0 && (
              <ul className="flex flex-wrap gap-1.5">
                {rule.breaks.map((brk) => {
                  const text = formatRepeatBreakRange(brk, Number(actions.todayKey.slice(0, 4)));
                  return (
                    <li
                      key={`${brk.from}:${brk.to}`}
                      className="inline-flex items-center gap-1 rounded border border-border-subtle bg-surface-card px-1.5 py-0.5 text-2xs text-ink-primary"
                    >
                      <span>{text}</span>
                      <button
                        type="button"
                        aria-label={`Remove break ${text}`}
                        onClick={() => removeBreak(brk)}
                        className="rounded p-0.5 text-ink-muted hover:text-ink-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <X className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {addingBreak ? (
              <AddBreakForm
                todayKey={actions.todayKey}
                onAdd={addBreak}
                onCancel={() => setAddingBreak(false)}
              />
            ) : (
              (rule.breaks?.length ?? 0) < MAX_REPEAT_BREAKS && (
                <button
                  type="button"
                  onClick={() => setAddingBreak(true)}
                  className={`${TOOL_BUTTON} inline-flex items-center gap-1 px-1.5 py-0.5 text-xs text-ink-secondary`}
                >
                  <Plus className="h-3 w-3" aria-hidden="true" />
                  Add a break
                </button>
              )
            )}
          </div>
        </Field>
      )}
    </>
  );
}

const INTERVAL_RANGE = { min: 1, max: 365 };
const COUNT_RANGE = { min: 1, max: MAX_REPEAT_COUNT };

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
          aria-label="Days, weeks, months or years"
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

function EndCountEditor(props: {
  current: number | undefined;
  isEditing: boolean;
  onStartEdit: () => void;
  onSet: (count: number) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(String(props.current ?? 10));
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();

  if (!props.isEditing && props.current !== undefined) {
    return (
      <div className="flex flex-wrap items-center gap-2 px-1.75 py-0.5 text-xs text-ink-secondary">
        <span>{props.current === 1 ? "Last time" : `${props.current} times left`}</span>
        <button
          type="button"
          onClick={() => {
            setDraft(String(props.current));
            setError(null);
            props.onStartEdit();
          }}
          className="text-link rounded focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
        >
          Change
        </button>
      </div>
    );
  }

  return (
    <form
      className="flex flex-wrap items-center gap-1.5 py-0.5 pl-1.75 text-xs text-ink-primary"
      onSubmit={(event) => {
        event.preventDefault();
        const parsed = parseWholeNumber(draft, COUNT_RANGE);
        if (!parsed.ok) {
          setError(describeWholeNumberError(COUNT_RANGE));
          return;
        }
        props.onSet(parsed.value);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        props.onCancel();
      }}
    >
      <span className="w-16">
        <input
          type="text"
          inputMode="numeric"
          // biome-ignore lint/a11y/noAutofocus: someone has just asked for it
          autoFocus
          aria-label="How many times"
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={error ? errorId : undefined}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            setError(null);
          }}
          className={`${FIELD} tabular-nums`}
        />
      </span>
      <span className="text-ink-secondary">times</span>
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

function AddBreakForm(props: {
  todayKey: string;
  onAdd: (brk: RepeatBreak) => void;
  onCancel: () => void;
}) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();

  return (
    <form
      className="space-y-1.5 py-1 text-xs text-ink-primary"
      onSubmit={(event) => {
        event.preventDefault();
        if (!from || !to) {
          setError("Pick both a start day and an end day.");
          return;
        }
        if (to < from) {
          setError("The end day must be on or after the start day.");
          return;
        }
        props.onAdd({ from, to });
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        props.onCancel();
      }}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-ink-secondary">From</span>
        <div className="min-w-28 flex-1">
          <DateField
            aria-label="Break start"
            pickerLabel="Open break start calendar"
            value={from}
            words={from ? formatHumanDateKey(from) : "Start day"}
            opensItself
            onCommit={(dateKey) => {
              const next = dateKey ?? "";
              setFrom(next);
              if (next && !to) setTo(next);
              setError(null);
            }}
            className={FIELD}
          />
        </div>
        <span className="text-ink-secondary">to</span>
        <div className="min-w-28 flex-1">
          <DateField
            aria-label="Break end"
            pickerLabel="Open break end calendar"
            value={to}
            words={to ? formatHumanDateKey(to) : "End day"}
            onCommit={(dateKey) => {
              setTo(dateKey ?? "");
              setError(null);
            }}
            className={FIELD}
          />
        </div>
      </div>
      <div className="flex items-center gap-1.5">
        <button type="submit" className={SECONDARY_BUTTON}>
          Add break
        </button>
        <button type="button" onClick={props.onCancel} className={TOOL_BUTTON}>
          Cancel
        </button>
      </div>
      {error && (
        <p id={errorId} role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
    </form>
  );
}

function NextTime(props: {
  nextCompleteDay: string | null;
  nextSkipDay: string | null;
  onSkip: () => void;
}) {
  if (!props.nextCompleteDay) {
    return (
      <p className="px-1.75 pb-1 text-xs text-ink-secondary">
        This is the last time.
        {props.nextSkipDay && (
          <>
            {" "}
            <button
              type="button"
              aria-label={`Skip this time, until ${props.nextSkipDay}`}
              onClick={props.onSkip}
              className="text-link ml-1 rounded focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
            >
              Skip this time
            </button>
          </>
        )}
      </p>
    );
  }
  const shownDay = props.nextSkipDay ?? props.nextCompleteDay;
  return (
    <p className="px-1.75 pb-1 text-xs text-ink-secondary">
      Next: {shownDay}{" "}
      {props.nextSkipDay && (
        <button
          type="button"
          aria-label={`Skip this time, until ${props.nextSkipDay}`}
          onClick={props.onSkip}
          className="text-link ml-1 rounded focus-visible:outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-accent"
        >
          Skip this time
        </button>
      )}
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
