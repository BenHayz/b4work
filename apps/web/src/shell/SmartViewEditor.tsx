import type {
  Label,
  SmartView,
  SmartViewDueWindow,
  SmartViewFilter,
  SpaceWithMeta,
} from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { api } from "../lib/api.ts";
import { createClientBatchId } from "../lib/batchId.ts";
import { BLOCKED_STATES, DUE_WINDOWS } from "../lib/filterChoices.ts";
import { isDuplicateGlobalLabel } from "../lib/labels.ts";
import { PRIORITIES } from "../lib/priority.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { pickableSpaces } from "../lib/spaces.ts";
import { useOfferUndo } from "../lib/useUndoableChange.ts";
import { waitingOnChoices } from "../lib/waitingOn.ts";
import { Bidi } from "../ui/BidiText.tsx";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Pill } from "../ui/Pill.tsx";

const FIELD =
  "w-full rounded-md border border-border-subtle bg-surface-card px-2.5 py-1.5 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent disabled:opacity-45";

const ALL_SPACES = "all";
const NO_SPACE = "none";

const UNTOUCHED_DAY_CHOICES = [
  { value: 7, label: "7 days" },
  { value: 30, label: "30 days" },
  { value: 90, label: "90 days (3 months)" },
  { value: 180, label: "180 days (6 months)" },
  { value: 365, label: "1 year" },
] as const;

function toSpaceChoice(filter: SmartViewFilter | undefined): string {
  if (filter?.spaceId === undefined) return ALL_SPACES;
  return filter.spaceId ?? NO_SPACE;
}

function toSpaceId(choice: string): string | null | undefined {
  if (choice === ALL_SPACES) return undefined;
  return choice === NO_SPACE ? null : choice;
}

/** Makes a view, or changes one. */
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
  const [spaceChoice, setSpaceChoice] = useState(toSpaceChoice(view?.filter));
  const [filter, setFilter] = useState<SmartViewFilter>(
    view?.filter ?? { blockedState: "all", dueWindow: "any", includeCompleted: false },
  );
  const change = (patch: Partial<SmartViewFilter>) => setFilter((prev) => ({ ...prev, ...patch }));

  // The filters of a view need a Space that exists. Its name can always change.
  const spaceNames = new Map(props.spaces.map((s) => [s.space.id, s.space.name]));
  const isSpaceDeleted =
    spaceChoice !== ALL_SPACES && spaceChoice !== NO_SPACE && !spaceNames.has(spaceChoice);
  const labels = props.labels.filter(
    (label) =>
      label.spaceId === null || spaceChoice === ALL_SPACES || label.spaceId === spaceChoice,
  );

  const save = useMutation({
    mutationFn: async () => {
      const input = {
        name: name.trim(),
        filter: { ...filter, spaceId: toSpaceId(spaceChoice) },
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
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
      offerUndo(`${view ? "Updated" : "Created"} view "${smartView.name}"`, batchId);
      props.onSaved(smartView);
    },
  });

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

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Field label="View name">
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
        </Field>
        <Field label="Space">
          <select
            value={spaceChoice}
            onChange={(e) => {
              setSpaceChoice(e.target.value);
              // A label of another Space would leave the view empty
              change({ labelId: undefined });
            }}
            className={FIELD}
          >
            {isSpaceDeleted && <option value={spaceChoice}>Deleted Space</option>}
            <option value={ALL_SPACES}>All Spaces</option>
            <option value={NO_SPACE}>No Space</option>
            {pickableSpaces(props.spaces, spaceChoice).map(({ space }) => (
              <option key={space.id} value={space.id}>
                {space.archivedAt ? `${space.name} (archived)` : space.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Waiting on">
          <select
            disabled={isSpaceDeleted}
            value={filter.waitingOn ?? ""}
            onChange={(e) =>
              change({ waitingOn: (e.target.value || undefined) as SmartViewFilter["waitingOn"] })
            }
            className={FIELD}
          >
            <option value="">Any</option>
            {waitingOnChoices(props.agentsEnabled || filter.waitingOn === "agent").map((who) => (
              <option key={who.value} value={who.value}>
                {who.label}
              </option>
            ))}
            {filter.waitingOn === "any" && <option value="any">Anyone, or a later date</option>}
          </select>
        </Field>
        <Field label="Due">
          <select
            disabled={isSpaceDeleted}
            value={filter.dueWindow}
            onChange={(e) => change({ dueWindow: e.target.value as SmartViewDueWindow })}
            className={FIELD}
          >
            <option value="any">Any</option>
            {DUE_WINDOWS.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Blocked by other items">
          <select
            disabled={isSpaceDeleted}
            value={filter.blockedState}
            onChange={(e) =>
              change({ blockedState: e.target.value as SmartViewFilter["blockedState"] })
            }
            className={FIELD}
          >
            <option value="all">Any</option>
            {BLOCKED_STATES.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Label">
          <select
            disabled={isSpaceDeleted}
            value={filter.labelId ?? ""}
            onChange={(e) => change({ labelId: e.target.value || undefined })}
            className={FIELD}
          >
            <option value="">Any</option>
            {labels.map((label) => (
              <option key={label.id} value={label.id}>
                {label.name}
                {label.spaceId && spaceChoice === ALL_SPACES
                  ? ` (${spaceNames.get(label.spaceId)})`
                  : isDuplicateGlobalLabel(label, labels)
                    ? " (In all Spaces)"
                    : ""}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Not changed for">
          <select
            disabled={isSpaceDeleted}
            value={filter.untouchedDays === undefined ? "" : String(filter.untouchedDays)}
            onChange={(e) =>
              change({ untouchedDays: e.target.value ? Number(e.target.value) : undefined })
            }
            className={FIELD}
          >
            <option value="">Any</option>
            {UNTOUCHED_DAY_CHOICES.map(({ value, label }) => (
              <option key={value} value={String(value)}>
                {label}
              </option>
            ))}
            {filter.untouchedDays !== undefined &&
              !UNTOUCHED_DAY_CHOICES.some(({ value }) => value === filter.untouchedDays) && (
                <option value={String(filter.untouchedDays)}>{filter.untouchedDays} days</option>
              )}
          </select>
        </Field>
      </div>
      {isSpaceDeleted && (
        <p className="text-warning">
          The Space of this view was deleted. You can rename the view, or pick another Space to
          change its filters.
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <fieldset disabled={isSpaceDeleted} className="flex flex-wrap items-center gap-1.5">
          <legend className="float-left mr-1.5 text-ink-secondary">Priority</legend>
          {PRIORITIES.map(({ value, label }) => {
            const chosen = filter.priorities ?? [];
            const isChosen = chosen.includes(value);
            return (
              <Pill
                key={value}
                pressed={isChosen}
                disabled={isSpaceDeleted}
                onClick={() => {
                  const next = isChosen ? chosen.filter((p) => p !== value) : [...chosen, value];
                  change({ priorities: next.length > 0 ? next : undefined });
                }}
              >
                {label}
              </Pill>
            );
          })}
        </fieldset>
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
      </div>

      <div className="flex justify-end gap-2">
        <button type="button" onClick={props.onClose} className={SECONDARY_BUTTON}>
          Cancel
        </button>
        <button type="submit" disabled={!name.trim() || save.isPending} className={PRIMARY_BUTTON}>
          {view ? "Save changes" : "Save view"}
        </button>
      </div>
    </form>
  );
}

function Field(props: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is the child
    <label className="grid gap-1 text-ink-secondary">
      <span>{props.label}</span>
      {props.children}
    </label>
  );
}
