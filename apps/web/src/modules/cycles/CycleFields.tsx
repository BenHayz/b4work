import { shiftDateKey } from "@b4work/contracts/date";
import { diffDateKeys } from "@b4work/contracts/recurrence";
import { useId } from "react";
import { DateField } from "../../ui/DateField.tsx";
import { FIELD } from "../../ui/fieldStyles.ts";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import type { CycleDraft } from "./nextCycle.ts";

const LENGTHS = [
  { value: "7", label: "1 week" },
  { value: "14", label: "2 weeks" },
  { value: "28", label: "4 weeks" },
];

/** Whether a cycle can be saved like this. */
export function isComplete({ name, startDate, endDate }: CycleDraft): boolean {
  return name.trim() !== "" && startDate <= endDate;
}

/** The name and the days of a cycle. */
export function CycleFields(props: { draft: CycleDraft; onChange: (draft: CycleDraft) => void }) {
  const { draft, onChange } = props;
  const { startDate, endDate } = draft;
  const days = diffDateKeys(startDate, endDate) + 1;
  const fieldId = useId();
  return (
    <>
      <label className="block space-y-1 text-xs">
        Name
        <input
          required
          dir="auto"
          maxLength={100}
          placeholder="Such as Sprint 1"
          value={draft.name}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
          className={FIELD}
        />
      </label>
      <div className="flex gap-3 *:min-w-0 *:flex-1">
        <div className="space-y-1 text-xs">
          <label htmlFor={`${fieldId}-from`}>From</label>
          <DateField
            id={`${fieldId}-from`}
            value={startDate}
            onCommit={(dateKey) => {
              // It stays as long as it was
              if (dateKey) {
                onChange({
                  ...draft,
                  startDate: dateKey,
                  endDate: shiftDateKey(dateKey, days - 1),
                });
              }
            }}
            className={FIELD}
          />
        </div>
        <div className="space-y-1 text-xs">
          <label htmlFor={`${fieldId}-to`}>To</label>
          <DateField
            id={`${fieldId}-to`}
            value={endDate}
            onCommit={(dateKey) => {
              if (dateKey) onChange({ ...draft, endDate: dateKey });
            }}
            className={FIELD}
          />
        </div>
      </div>
      <div className="flex">
        <SegmentedControl
          label="How long?"
          value={String(days)}
          options={LENGTHS}
          onChange={(length) =>
            onChange({ ...draft, endDate: shiftDateKey(startDate, Number(length) - 1) })
          }
        />
      </div>
      {days < 1 && (
        <p role="alert" className="text-xs text-danger">
          A cycle can't end before it starts.
        </p>
      )}
    </>
  );
}
