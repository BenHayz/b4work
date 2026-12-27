import { shiftDateKey } from "./date.ts";
import type { RepeatRuleLike } from "./recurrence.ts";

/**
 * Repeating requests: items that wait for something to arrive, such as a record or a report. The
 * next one is dated from the day the last one arrived. A Space turns this on for its monthly
 * repeats by naming the custom fields that hold the dates (`Space.settings.requests`).
 */
export interface RequestFields {
  /** The day it arrived. */
  arrived: string;
  /** Days between asking and getting it. */
  leadDays?: string;
  /** The day it is wanted. */
  target?: string;
  /** The day the one before it arrived. */
  lastArrived?: string;
}

export const REQUEST_FIELD_TYPES = {
  arrived: "date",
  leadDays: "number",
  target: "date",
  lastArrived: "date",
} as const satisfies Record<keyof RequestFields, string>;

/** The fields a Space picked for its request dates, without any deleted since. Null when off. */
export function readRequestFields(
  spaceSettings: Record<string, unknown>,
  fieldDefinitions: ReadonlyArray<{ key: string; type: string }>,
): RequestFields | null {
  const saved = spaceSettings.requests as Partial<RequestFields> | null | undefined;
  const pick = (role: keyof RequestFields) =>
    fieldDefinitions.find((f) => f.key === saved?.[role] && f.type === REQUEST_FIELD_TYPES[role])
      ?.key;
  const arrived = pick("arrived");
  if (!arrived) return null;
  return {
    arrived,
    leadDays: pick("leadDays"),
    target: pick("target"),
    lastArrived: pick("lastArrived"),
  };
}

export function isDateKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    shiftDateKey(value, 0) === value
  );
}

/** The most days that many calendar months can take: 184 for six, from March 1 to September 1. */
function longestGap(months: number): number {
  const first = (month: number) => Date.UTC(2027, month, 1) / 86_400_000;
  return Math.max(...Array.from({ length: 12 }, (_, m) => first(m + months) - first(m)));
}

/**
 * When to ask for the request after `item`, and the day it is wanted. Counts from the day `item`
 * arrived, or from today when that is not filled in yet.
 *
 * It is wanted on the 1st of a month: the next one after the usual gap, or the one before that if
 * the next is more than the longest gap away. If the one before comes too soon, it is wanted right
 * after the usual gap. It is asked for the lead days before, or today once the longest gap is over.
 */
export function nextRequestDates(
  item: { repeatRule: RepeatRuleLike | null; fields: Record<string, unknown> },
  fields: RequestFields,
  todayKey: string,
): { arrivedOn: string; target: string; requestOn: string } {
  const months = item.repeatRule?.interval ?? 1;
  // An average month is 365/12 days, but a quarter counts as the customary 90
  const usual = months === 3 ? 90 : Math.floor((365 * months) / 12);
  const lead = Math.floor(Number(fields.leadDays ? item.fields[fields.leadDays] : 0));
  const leadDays = lead > 0 ? Math.min(lead, 365) : 0;

  const arrived = item.fields[fields.arrived];
  const arrivedOn = isDateKey(arrived) ? arrived : todayKey;
  const latest = shiftDateKey(arrivedOn, longestGap(months));
  if (todayKey > latest) {
    return { arrivedOn, target: shiftDateKey(todayKey, leadDays), requestOn: todayKey };
  }

  let target = shiftDateKey(arrivedOn, usual);
  const first = `${target.slice(0, 8)}01`;
  const followingFirst = `${shiftDateKey(first, 31).slice(0, 8)}01`;
  if (followingFirst <= latest) {
    target = followingFirst;
  } else if (
    first >= shiftDateKey(arrivedOn, Math.floor(usual / 2)) &&
    shiftDateKey(first, -leadDays) > arrivedOn
  ) {
    target = first;
  }

  const ask = shiftDateKey(target, -leadDays);
  const dayAfter = shiftDateKey(arrivedOn, 1);
  return { arrivedOn, target, requestOn: ask > dayAfter ? ask : dayAfter };
}
