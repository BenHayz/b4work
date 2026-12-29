import type {
  Label,
  SmartView,
  SmartViewFilter,
  SpaceWithMeta,
  UpdatedWindow,
} from "@b4work/contracts";
import { sanitizeLabelColor } from "@b4work/contracts/labels";
import { EMPTY_SMART_VIEW_FILTER, normalizeSmartViewFilter } from "@b4work/contracts/smartViews";
import { STATUS_KINDS } from "@b4work/contracts/statuses";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { createClientBatchId } from "../lib/batchId.ts";
import {
  ACTIVITY_WINDOWS,
  BLOCKED_STATES,
  DUE_WINDOWS,
  ESTIMATE_FILTERS,
  PLANNED_WINDOWS,
  UPDATED_WINDOWS,
} from "../lib/filterChoices.ts";
import { isDuplicateGlobalLabel } from "../lib/labels.ts";
import { PRIORITIES } from "../lib/priority.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useOfferUndo } from "../lib/useUndoableChange.ts";
import { waitingOnChoices } from "../lib/waitingOn.ts";
import { Bidi } from "../ui/BidiText.tsx";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Pill } from "../ui/Pill.tsx";

const FIELD =
  "w-full rounded-md border border-border-subtle bg-surface-card px-2.5 py-1.5 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent disabled:opacity-45";

const NO_SPACE_VALUE = "__no_space__";
const NO_LABEL_VALUE = "__no_label__";
const CUSTOM_UNTOUCHED_PREFIX = "__untouched__:";

/** Makes a view, or changes one. Uses the same filter vocabulary as Space filters. */
export function SmartViewEditor(props: {
  view: SmartView | null;
  spaces: readonly SpaceWithMeta[];
  labels: readonly Label[];
  agentsEnabled: boolean;
  onSaved: (view: SmartView) => void;
  onClose: () => void;
}) {
  const { view } = props;
  const queryClient = useQueryClient();
  const offerUndo = useOfferUndo();
  const [name, setName] = useState(view?.name ?? "");
  const [filter, setFilter] = useState<SmartViewFilter>(() =>
    view ? normalizeSmartViewFilter(view.filter) : { ...EMPTY_SMART_VIEW_FILTER },
  );
  const change = (patch: Partial<SmartViewFilter>) => setFilter((prev) => ({ ...prev, ...patch }));

  const spaceNames = new Map(props.spaces.map((s) => [s.space.id, s.space.name]));
  const isSpaceDeleted = filter.spaceIds.some((id) => id !== null && !spaceNames.has(id));

  const selectedRealSpaceIds = filter.spaceIds.filter(
    (id): id is string => id !== null && spaceNames.has(id),
  );
  const selectedSpaceIdSet = new Set(selectedRealSpaceIds);
  const archivedSpaceIds = new Set(
    props.spaces.filter(({ space }) => Boolean(space.archivedAt)).map(({ space }) => space.id),
  );
  const spaceOptions = [
    ...props.spaces
      .filter(({ space }) => !space.archivedAt || selectedSpaceIdSet.has(space.id))
      .map(({ space }) => ({
        value: space.id,
        label: space.archivedAt ? `${space.name} (archived)` : space.name,
        color: space.color,
      })),
    { value: NO_SPACE_VALUE, label: "No Space" },
  ];
  const chosenSpaces = filter.spaceIds
    .filter((id) => id === null || spaceNames.has(id))
    .map((id) => (id === null ? NO_SPACE_VALUE : id));

  const eligibleLabels = props.labels.filter(
    (label) =>
      label.spaceId === null ||
      (selectedRealSpaceIds.length === 0
        ? !archivedSpaceIds.has(label.spaceId) || filter.labelIds.includes(label.id)
        : selectedRealSpaceIds.includes(label.spaceId)),
  );
  const labelOptions = [
    ...eligibleLabels.map((label) => ({
      value: label.id,
      label:
        label.spaceId && selectedRealSpaceIds.length !== 1
          ? `${label.name} (${spaceNames.get(label.spaceId) ?? ""})`
          : isDuplicateGlobalLabel(label, eligibleLabels)
            ? `${label.name} (In all Spaces)`
            : label.name,
      color: sanitizeLabelColor(label.color),
    })),
    { value: NO_LABEL_VALUE, label: "No label" },
  ];
  const chosenLabels = [
    ...filter.labelIds.filter((id) => eligibleLabels.some((label) => label.id === id)),
    ...(filter.noLabel ? [NO_LABEL_VALUE] : []),
  ];

  const waitingOptions = [
    ...waitingOnChoices(props.agentsEnabled || filter.waitingOn.includes("agent")),
    ...(filter.waitingOn.includes("any")
      ? [{ value: "any" as const, label: "Anyone, or a later date" }]
      : []),
  ];

  const customUntouchedValue =
    filter.untouchedDays !== undefined ? `${CUSTOM_UNTOUCHED_PREFIX}${filter.untouchedDays}` : null;
  const changedOptions: Array<{ value: string; label: string }> = [
    ...UPDATED_WINDOWS,
    ...(customUntouchedValue
      ? [{ value: customUntouchedValue, label: `Not changed for ${filter.untouchedDays} days` }]
      : []),
  ];
  const chosenChanged = customUntouchedValue
    ? [customUntouchedValue]
    : filter.updatedWindow === "any"
      ? []
      : [filter.updatedWindow];

  const moreActiveCount =
    (filter.planned.length > 0 ? 1 : 0) +
    (filter.estimates.length > 0 ? 1 : 0) +
    (filter.createdWindow !== "any" ? 1 : 0) +
    (filter.updatedWindow !== "any" || filter.untouchedDays !== undefined ? 1 : 0) +
    (filter.completedWindow !== "any" ? 1 : 0);

  const save = useMutation({
    mutationFn: async () => {
      const input = {
        name: name.trim(),
        filter,
      };
      const batchId = createClientBatchId();
      const { smartView } = view
        ? await api.updateSmartView(view.id, isSpaceDeleted ? { name: input.name } : input, {
            batchId,
          })
        : await api.createSmartView(input, { batchId });
      return { smartView, batchId };
    },
    onSuccess: ({ smartView, batchId }) => {
      queryClient.setQueryData(
        queryKeys.smartViews(),
        (prev: { smartViews: SmartView[] } | undefined) => {
          const existing = prev?.smartViews ?? [];
          const hasIt = existing.some((entry) => entry.id === smartView.id);
          return {
            smartViews: hasIt
              ? existing.map((entry) => (entry.id === smartView.id ? smartView : entry))
              : [...existing, smartView],
          };
        },
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.smartViews() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.smartViewItemsPrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
      offerUndo(`${view ? "Updated" : "Created"} view "${smartView.name}"`, batchId);
      props.onSaved(smartView);
    },
  });

  function updateSpaces(next: string[]) {
    const nextSpaceIds = next.map((value) => (value === NO_SPACE_VALUE ? null : value));
    const nextReal = nextSpaceIds.filter((id): id is string => id !== null);
    const nextEligible = new Set(
      props.labels
        .filter((l) => l.spaceId === null || nextReal.length === 0 || nextReal.includes(l.spaceId))
        .map((l) => l.id),
    );
    change({
      spaceIds: nextSpaceIds,
      labelIds: filter.labelIds.filter((id) => nextEligible.has(id)),
    });
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim() && !save.isPending) save.mutate();
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        props.onClose();
      }}
      className="space-y-4 rounded-lg border border-border-strong bg-surface-elevated p-4 text-xs"
    >
      <h2 className="text-sm font-semibold text-ink-primary">
        {view ? (
          <>
            Edit "<Bidi className="b4-bidi">{view.name}</Bidi>"
          </>
        ) : (
          "New view"
        )}
      </h2>

      <label className="grid max-w-sm gap-1 text-ink-secondary">
        <span>View name</span>
        <input
          // biome-ignore lint/a11y/noAutofocus: opened by a click to type in it
          autoFocus
          dir="auto"
          maxLength={60}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Such as Waiting for a reply"
          className={FIELD}
        />
      </label>
      {isSpaceDeleted && (
        <div className="flex flex-wrap items-center gap-2 text-warning">
          <p>
            The Space of this view was deleted. You can rename the view, or pick another Space to
            change its filters.
          </p>
          <button type="button" onClick={() => updateSpaces(chosenSpaces)} className={QUIET_BUTTON}>
            Clear deleted Space
          </button>
        </div>
      )}

      <div className="space-y-4">
        <Choices
          name="Spaces"
          options={spaceOptions}
          chosen={chosenSpaces}
          onChange={updateSpaces}
        />
        <Choices
          name="How far it is"
          disabled={isSpaceDeleted}
          options={STATUS_KINDS.map((kind) => ({
            value: kind.group,
            label: kind.name,
            color: kind.color,
          }))}
          chosen={filter.statusGroups}
          onChange={(statusGroups) => change({ statusGroups })}
        />
        <Choices
          name="Priority"
          disabled={isSpaceDeleted}
          options={PRIORITIES}
          chosen={filter.priorities}
          onChange={(priorities) => change({ priorities })}
        />
        <Choices
          name="Waiting on"
          disabled={isSpaceDeleted}
          options={waitingOptions}
          chosen={filter.waitingOn}
          onChange={(waitingOn) => change({ waitingOn })}
        />
        <Choices
          name="Labels"
          disabled={isSpaceDeleted}
          options={labelOptions}
          chosen={chosenLabels}
          onChange={(next) =>
            change({
              labelIds: next.filter((value) => value !== NO_LABEL_VALUE),
              noLabel: next.includes(NO_LABEL_VALUE),
            })
          }
        />
        <Choices
          name="Due"
          disabled={isSpaceDeleted}
          options={DUE_WINDOWS}
          chosen={filter.dueWindows}
          onChange={(dueWindows) => change({ dueWindows })}
        />
        <Choices
          name="Blocked by other items"
          disabled={isSpaceDeleted}
          options={BLOCKED_STATES}
          chosen={filter.blockedState === "all" ? [] : [filter.blockedState]}
          onChange={(states) => change({ blockedState: states.at(-1) ?? "all" })}
        />

        <details open={moreActiveCount > 0} className="group border-t border-border-subtle pt-3">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 font-medium text-ink-secondary hover:text-ink-primary [&::-webkit-details-marker]:hidden">
            <ChevronRight
              aria-hidden="true"
              className="h-3.5 w-3.5 transition-transform group-open:rotate-90"
            />
            More filters
            {moreActiveCount > 0 && (
              <span className="rounded-full bg-accent px-1.5 text-2xs text-white">
                {moreActiveCount}
              </span>
            )}
          </summary>
          <div className="mt-3 space-y-4">
            <Choices
              name="Planned"
              disabled={isSpaceDeleted}
              options={PLANNED_WINDOWS}
              chosen={filter.planned}
              onChange={(planned) => change({ planned, unscheduled: undefined })}
            />
            <Choices
              name="Estimate"
              disabled={isSpaceDeleted}
              options={ESTIMATE_FILTERS}
              chosen={filter.estimates}
              onChange={(estimates) => change({ estimates })}
            />
            <Choices
              name="Added"
              disabled={isSpaceDeleted}
              options={ACTIVITY_WINDOWS}
              chosen={filter.createdWindow === "any" ? [] : [filter.createdWindow]}
              onChange={(windows) => change({ createdWindow: windows.at(-1) ?? "any" })}
            />
            <Choices
              name="Changed"
              disabled={isSpaceDeleted}
              options={changedOptions}
              chosen={chosenChanged}
              onChange={(values) => {
                const picked = values.at(-1);
                if (!picked) {
                  change({ updatedWindow: "any", untouchedDays: undefined });
                } else if (picked.startsWith(CUSTOM_UNTOUCHED_PREFIX)) {
                  const days = Number(picked.slice(CUSTOM_UNTOUCHED_PREFIX.length));
                  change({ updatedWindow: "any", untouchedDays: days });
                } else {
                  change({ updatedWindow: picked as UpdatedWindow, untouchedDays: undefined });
                }
              }}
            />
            <Choices
              name="Finished"
              disabled={isSpaceDeleted}
              options={ACTIVITY_WINDOWS}
              chosen={filter.completedWindow === "any" ? [] : [filter.completedWindow]}
              onChange={(windows) => change({ completedWindow: windows.at(-1) ?? "any" })}
            />
          </div>
        </details>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-3">
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-ink-secondary">
          <input
            type="checkbox"
            disabled={isSpaceDeleted}
            checked={filter.includeCompleted}
            onChange={(e) => change({ includeCompleted: e.target.checked })}
            className="h-3.5 w-3.5 accent-accent disabled:opacity-45"
          />
          Show completed
        </label>
        <div className="flex gap-2">
          <button type="button" onClick={props.onClose} className={SECONDARY_BUTTON}>
            Cancel
          </button>
          <button
            type="submit"
            disabled={!name.trim() || save.isPending}
            className={PRIMARY_BUTTON}
          >
            {view ? "Save changes" : "Save view"}
          </button>
        </div>
      </div>
    </form>
  );
}

function Choices<Value extends string>(props: {
  name: string;
  options: ReadonlyArray<{ value: Value; label: string; color?: string }>;
  chosen: readonly Value[];
  disabled?: boolean;
  onChange: (chosen: Value[]) => void;
}) {
  if (props.options.length === 0) return null;
  return (
    <fieldset disabled={props.disabled}>
      <legend className="mb-1.5 font-medium text-ink-secondary">{props.name}</legend>
      <div className="flex flex-wrap gap-1.5">
        {props.options.map((option) => {
          const isChosen = props.chosen.includes(option.value);
          return (
            <Pill
              key={option.value}
              pressed={isChosen}
              disabled={props.disabled}
              onClick={() =>
                props.onChange(
                  isChosen
                    ? props.chosen.filter((value) => value !== option.value)
                    : [...props.chosen, option.value],
                )
              }
            >
              {option.color && (
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: option.color }}
                />
              )}
              <span className="b4-bidi truncate">{option.label}</span>
            </Pill>
          );
        })}
      </div>
    </fieldset>
  );
}
