import type { BootstrapPayload, Item } from "@b4work/contracts";
import { formatDuration } from "@b4work/contracts/date";
import { AlertTriangle, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import type { ListItemsParams } from "../../lib/api.ts";
import { dayInWords } from "../../lib/date.ts";
import { type DayEffort, formatEffortToDo } from "../../lib/dayEffort.ts";
import { isModuleOn } from "../../lib/modules.ts";
import { activeSpaces } from "../../lib/spaces.ts";
import { TIMES_OF_DAY, type TimeOfDay, timeInWords, toDaySlot } from "../../lib/timeOfDay.ts";
import type { ItemActions } from "../../lib/useItemActions.ts";
import { useWorkspaceIndex } from "../../lib/useWorkspaceIndex.ts";
import { SECONDARY_BUTTON } from "../../ui/buttonStyles.ts";
import { ItemPicker } from "../../ui/ItemPicker.tsx";

interface SourceGroup {
  heading?: string;
  sources: Array<{ id: string; label: string; params: ListItemsParams }>;
}

const EVERYTHING = "all";

/** Where the items can come from. */
function listSources(bootstrap: BootstrapPayload): SourceGroup[] {
  const groups: SourceGroup[] = [
    {
      sources: [
        { id: EVERYTHING, label: "Everything", params: {} },
        {
          id: "urgent",
          label: "Urgent and high priority",
          params: { priority: ["urgent", "high"] },
        },
        ...(isModuleOn(bootstrap, "intake")
          ? [{ id: "intake", label: "Intake", params: { spaceId: null, type: "intake" } as const }]
          : []),
      ],
    },
    {
      heading: "Cycles",
      sources: (bootstrap.activeCycles ?? []).map(({ id, name, spaceName }) => ({
        id,
        label: `${name} (${spaceName})`,
        params: { cycleId: id },
      })),
    },
    {
      heading: "Spaces",
      sources: [
        ...activeSpaces(bootstrap.spaces).map(({ space: { id, name } }) => ({
          id,
          label: name,
          params: { spaceId: id },
        })),
        { id: "none", label: "No Space", params: { spaceId: null } },
      ],
    },
  ];
  return groups.filter(({ sources }) => sources.length > 0);
}

/** Items without a day, to add them to the plan for a day. */
export function PlanPicker(props: {
  bootstrap: BootstrapPayload;
  dateKey: string;
  todayKey: string;
  /** Asks for a time of the day too. */
  byTime: boolean;
  /** Current planned + unscheduled-due effort for this day. */
  dayEffort?: DayEffort;
  actions: ItemActions;
  onOpenItem: (itemId: string) => void;
  onClose: () => void;
}) {
  const { bootstrap, dateKey, todayKey, dayEffort, actions } = props;
  const { labelById, spaceById } = useWorkspaceIndex(bootstrap);
  const groups = useMemo(() => listSources(bootstrap), [bootstrap]);
  const [from, setFrom] = useState(EVERYTHING);
  const source = groups.flatMap(({ sources }) => sources).find(({ id }) => id === from);
  const capacityMinutes = bootstrap.dailyCapacityMinutes ?? null;
  const effortSummary = dayEffort ? formatEffortToDo(dayEffort, capacityMinutes) : null;
  const statusBar =
    dayEffort && (effortSummary?.text || capacityMinutes) ? (
      <div
        data-plan-effort
        data-over-capacity={effortSummary?.overCapacity ? "true" : undefined}
        className={`flex items-center gap-1.5 border-b border-border-subtle px-3 py-1.5 text-xs ${
          effortSummary?.overCapacity
            ? "bg-warning/10 font-medium text-warning"
            : "text-ink-secondary"
        }`}
      >
        {effortSummary?.overCapacity && (
          <AlertTriangle aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        )}
        <span>
          {effortSummary?.overCapacity
            ? effortSummary.text
            : capacityMinutes
              ? dayEffort.minutes > 0
                ? `~${formatDuration(dayEffort.minutes)} of ${formatDuration(capacityMinutes)}${
                    dayEffort.unestimatedCount > 0
                      ? `, and ${dayEffort.unestimatedCount} without an estimate`
                      : ""
                  }`
                : `0m of ${formatDuration(capacityMinutes)}`
              : effortSummary?.text}
        </span>
      </div>
    ) : undefined;

  function add(item: Item, time?: TimeOfDay): void {
    actions.change(
      item,
      {
        scheduledFor: dateKey,
        ...(time ? { daySlot: toDaySlot(time) } : {}),
      },
      `Added "${item.title}" to the plan`,
      "plan",
    );
  }

  return (
    <ItemPicker
      label={`Items to add for ${dayInWords(dateKey, todayKey)}`}
      searchLabel="Search items without a day"
      params={{ ...source?.params, unscheduled: true, topLevelOnly: true }}
      isFiltered={from !== EVERYTHING}
      statusBar={statusBar}
      filter={
        <select
          aria-label="Show items from"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          className="max-w-48 rounded-md border border-border-subtle bg-surface-card px-2 py-1.5 text-xs text-ink-primary"
        >
          {groups.map(({ heading, sources }) => {
            const options = sources.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ));
            return heading ? (
              <optgroup key={heading} label={heading}>
                {options}
              </optgroup>
            ) : (
              options
            );
          })}
        </select>
      }
      canAdd={(item) => item.scheduledFor === null}
      emptyText="All your items have a day already."
      noMatchText="No items without a day match this."
      actions={actions}
      labelById={labelById}
      spaceOf={(item) => spaceById.get(item.spaceId ?? "")?.space}
      onOpenItem={props.onOpenItem}
      onClose={props.onClose}
      addButtons={(item) =>
        props.byTime ? (
          <div className="flex flex-wrap">
            {TIMES_OF_DAY.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                data-row-action={`add-${value}`}
                aria-label={`Plan "${item.title}" for ${timeInWords(value)}`}
                onClick={() => add(item, value)}
                className="rounded px-2 py-1 text-xs text-ink-secondary focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent pointer-coarse:py-2"
              >
                {label}
              </button>
            ))}
          </div>
        ) : (
          <button
            type="button"
            data-row-action="add"
            aria-label={`Add "${item.title}" to the plan`}
            onClick={() => add(item)}
            className={SECONDARY_BUTTON}
          >
            <Plus className="h-3.5 w-3.5" />
            Add
          </button>
        )
      }
    />
  );
}
