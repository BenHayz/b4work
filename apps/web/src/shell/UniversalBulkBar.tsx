import type {
  BulkUpdateItemPatch,
  EffectiveModuleState,
  Item,
  ItemPriority,
  Label,
  SpaceWithMeta,
  WaitingOn,
} from "@b4work/contracts";
import { shiftDateKey } from "@b4work/contracts/date";
import { appendSentence, formatBulkEndedRepeatNote } from "@b4work/contracts/recurrence";
import { subtaskStatusChoices, usesSpaceStatusesForSubtasks } from "@b4work/contracts/statuses";
import { countOf, describeCounts } from "@b4work/contracts/words";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ArchiveRestore, Trash2, X } from "lucide-react";
import { useMemo, useState } from "react";
import { api } from "../lib/api.ts";
import { createClientBatchId } from "../lib/batchId.ts";
import { describeBatchUndoOutcome, normalizeUndoBatchResponse } from "../lib/batchUndoText.ts";
import { dayInWords, useTodayDateKey } from "../lib/date.ts";
import { isDuplicateGlobalLabel } from "../lib/labels.ts";
import { formatDetachedFromParents, formatStayedBehind } from "../lib/moveToast.ts";
import { PRIORITIES } from "../lib/priority.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { activeSpaces } from "../lib/spaces.ts";
import { TIMES_OF_DAY, type TimeOfDay, timeInWords, toDaySlot } from "../lib/timeOfDay.ts";
import { useToast } from "../lib/toast.tsx";
import { useCompleteOpenSubtasks } from "../lib/useCompleteOpenSubtasks.ts";
import { invalidateWorkspaceItemQueries, useSafeUndo } from "../lib/useItemMutations.ts";
import { waitingOnChoices, waitingOnLabel } from "../lib/waitingOn.ts";
import { ActionPicker } from "../ui/ActionPicker.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { DateField } from "../ui/DateField.tsx";

const NO_SPACE = "__personal__";

export interface UniversalBulkBarProps {
  selectedItems: readonly Item[];
  spaces: readonly SpaceWithMeta[];
  labels?: readonly Label[];
  contextSpace?: SpaceWithMeta;
  agentsEnabled?: boolean;
  globalAgentsMode?: EffectiveModuleState["globalMode"];
  todayEnabled?: boolean;
  isArchivedContext?: boolean;
  /** How many can be selected, for a button that selects all of them. */
  selectableCount?: number;
  onSelectAll?: () => void;
  onClear: () => void;
}

/** Appears once items are selected, and does something with all of them. */
export function UniversalBulkBar(props: UniversalBulkBarProps) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const safeUndo = useSafeUndo();
  const completeSubtasks = useCompleteOpenSubtasks();
  const todayKey = useTodayDateKey();
  const [isPickingDate, setIsPickingDate] = useState(false);

  const { selectedItems } = props;
  const count = selectedItems.length;

  /** Statuses, cycles and most labels belong to one Space. */
  const sharedSpace = useMemo<SpaceWithMeta | null>(() => {
    const spaceIds = new Set(selectedItems.map((i) => i.spaceId));
    if (spaceIds.size !== 1) return null;
    const [spaceId] = spaceIds;
    if (spaceId === props.contextSpace?.space.id) return props.contextSpace ?? null;
    return props.spaces.find((s) => s.space.id === spaceId) ?? null;
  }, [props.contextSpace, props.spaces, selectedItems]);
  const allWithoutSpace = selectedItems.every((i) => i.spaceId === null);

  const allArchived =
    Boolean(props.isArchivedContext) || selectedItems.every((i) => i.archivedAt !== null);

  const cyclesEnabled = Boolean(
    sharedSpace?.modules.some((m) => m.manifest.id === "cycles" && m.effectiveEnabled),
  );

  const globalAgentsMode = useMemo(() => {
    if (props.globalAgentsMode) return props.globalAgentsMode;
    const known = [...(props.contextSpace ? [props.contextSpace] : []), ...props.spaces];
    return known.flatMap((s) => s.modules).find((m) => m.manifest.id === "agents")?.globalMode;
  }, [props.globalAgentsMode, props.contextSpace, props.spaces]);

  const canAssignAgent = useMemo(() => {
    if (props.agentsEnabled === false) return false;
    const spaceById = new Map(props.spaces.map((s) => [s.space.id, s]));
    if (props.contextSpace) spaceById.set(props.contextSpace.space.id, props.contextSpace);
    return selectedItems.every((item) =>
      item.spaceId === null
        ? globalAgentsMode === undefined || globalAgentsMode === "enabled"
        : spaceById
            .get(item.spaceId)
            ?.modules.some((m) => m.manifest.id === "agents" && m.effectiveEnabled),
    );
  }, [props.agentsEnabled, props.spaces, props.contextSpace, selectedItems, globalAgentsMode]);

  const cyclesQuery = useQuery({
    queryKey: queryKeys.spaceCycles(sharedSpace?.space.id ?? "__none__"),
    queryFn: () => api.listCycles(sharedSpace?.space.id ?? ""),
    enabled: Boolean(sharedSpace) && cyclesEnabled && count > 0 && !allArchived,
  });

  const scope = props.contextSpace ? { spaceId: props.contextSpace.space.id } : {};

  function finish(
    message: string,
    batchId: string,
    next?: { label: string; run: () => void },
  ): void {
    props.onClear();
    setIsPickingDate(false);
    invalidateWorkspaceItemQueries(queryClient);
    void queryClient.invalidateQueries({ queryKey: queryKeys.batchesPrefix });
    void queryClient.invalidateQueries({ queryKey: queryKeys.events() });
    toast.push({
      tone: "success",
      message,
      actionLabel: batchId ? "Undo" : undefined,
      onAction: batchId
        ? () =>
            safeUndo.undoBatch(batchId, {
              onSuccess: (res) => {
                const norm = normalizeUndoBatchResponse(res);
                toast.push({
                  tone: "info",
                  message: norm.isPartial ? describeBatchUndoOutcome(res) : `Reverted: ${message}`,
                  actionLabel: norm.undoBatchId ? "Redo" : undefined,
                  onAction: norm.undoBatchId
                    ? () => safeUndo.redoUndoBatch(norm.undoBatchId as string)
                    : undefined,
                });
              },
            })
        : undefined,
      secondaryActionLabel: next?.label,
      onSecondaryAction: next?.run,
    });
  }

  const update = useMutation({
    mutationFn: async (vars: { patch: BulkUpdateItemPatch; message: string }) => {
      const batchId = createClientBatchId();
      const ids = selectedItems.map((i) => i.id);
      const res = await api.bulkUpdateItems({ ids, patch: vars.patch, ...scope }, { batchId });
      return {
        batchId,
        updatedCount: res.updatedCount,
        affectedSubtasks: res.affectedSubtasks ?? 0,
        movedPagesCount: res.movedPagesCount ?? 0,
        droppedLabels: res.droppedLabels ?? [],
        droppedCycles: res.droppedCycles ?? [],
        droppedProjects: res.droppedProjects ?? [],
        detachedParents: res.detachedParents ?? [],
        sourceSpaceName: sharedSpace?.space.name ?? null,
        multipleSpaces: !sharedSpace,
        archivedCanceledCount: res.archivedCanceledCount ?? 0,
        endedRepeatCount: res.endedRepeatCount ?? 0,
        openSubtaskIds: res.openSubtaskIds ?? [],
      };
    },
    onSuccess: (
      {
        batchId,
        updatedCount,
        affectedSubtasks,
        movedPagesCount,
        droppedLabels,
        droppedCycles,
        droppedProjects,
        detachedParents,
        sourceSpaceName,
        multipleSpaces,
        archivedCanceledCount,
        endedRepeatCount,
        openSubtaskIds,
      },
      { message },
    ) => {
      if (updatedCount > 0 || affectedSubtasks > 0) {
        if (movedPagesCount > 0) {
          void queryClient.invalidateQueries({ queryKey: queryKeys.pagesPrefix });
        }
        const counts = describeCounts([
          [updatedCount, "item"],
          [affectedSubtasks, "subtask"],
          [movedPagesCount, "page"],
        ]);
        let fullMessage = `${message} (${counts})`;
        fullMessage = appendSentence(
          fullMessage,
          formatDetachedFromParents(detachedParents, updatedCount),
        );
        if (archivedCanceledCount > 0) {
          fullMessage = appendSentence(
            fullMessage,
            `Archived ${countOf(archivedCanceledCount, "canceled item")} because the destination has no canceled status.`,
          );
        }
        fullMessage = appendSentence(
          fullMessage,
          formatBulkEndedRepeatNote(endedRepeatCount, updatedCount + affectedSubtasks),
        );
        fullMessage = appendSentence(
          fullMessage,
          formatStayedBehind(droppedLabels, droppedCycles, sourceSpaceName, {
            multipleSpaces,
            droppedProjects,
          }),
        );
        let next: { label: string; run: () => void } | undefined;
        if (openSubtaskIds.length > 0) {
          const n = openSubtaskIds.length;
          fullMessage = appendSentence(
            fullMessage,
            `${countOf(n, "subtask")} ${n === 1 ? "is" : "are"} still open`,
          );
          next = {
            label: "Complete them",
            run: () => completeSubtasks.mutate(openSubtaskIds),
          };
        }
        finish(fullMessage, batchId, next);
        return;
      }
      props.onClear();
      toast.push({ tone: "info", message: "Nothing to change: the items already are like that" });
    },
  });

  const remove = useMutation({
    mutationFn: () => api.bulkDeleteItems({ ids: selectedItems.map((i) => i.id), ...scope }),
    onSuccess: ({ batchId, deletedCount }) =>
      finish(`Deleted ${countOf(deletedCount, "item")}`, batchId),
  });

  if (count === 0) return null;

  const busy = update.isPending || remove.isPending;
  const change = (patch: BulkUpdateItemPatch, message: string) => update.mutate({ patch, message });
  const schedule = (dateKey: string) =>
    change({ scheduledFor: dateKey }, `Scheduled for ${dayInWords(dateKey, todayKey)}`);
  const otherSpaces = activeSpaces(props.spaces).filter(
    (s) => s.space.id !== sharedSpace?.space.id,
  );
  const cycles = (cyclesQuery.data?.cycles ?? []).filter(
    ({ cycle }) => cycle.status !== "completed",
  );
  const spaceProjects = (sharedSpace?.projects ?? []).filter(
    (project) => project.archivedAt === null,
  );
  const allAreSubtasks = selectedItems.every((item) => item.parentId !== null);
  const visibleLabels = (props.labels ?? []).filter(
    (label) => label.spaceId === null || label.spaceId === sharedSpace?.space.id,
  );
  const labelOptions = visibleLabels.map((label) => ({
    value: label.id,
    label: isDuplicateGlobalLabel(label, visibleLabels)
      ? `${label.name} (In all Spaces)`
      : label.name,
    color: label.color,
  }));
  const sharedStatusChoices = sharedSpace
    ? selectedItems.every((item) => item.parentId !== null) &&
      !usesSpaceStatusesForSubtasks(sharedSpace.space)
      ? subtaskStatusChoices(sharedSpace.statuses)
      : sharedSpace.statuses
    : [];
  const nameOf = (options: ReadonlyArray<{ value: string; label: string }>, value: string) =>
    options.find((option) => option.value === value)?.label ?? value;

  return (
    <section
      aria-label="Bulk actions"
      data-bulk-bar
      className="fixed inset-x-3 bottom-3 z-20 flex items-center gap-2 rounded-xl border border-border-strong bg-surface-elevated/95 px-3 py-2 text-xs shadow-2xl backdrop-blur sm:inset-x-auto sm:bottom-4 sm:left-1/2 sm:w-max sm:max-w-[calc(100vw-2rem)] sm:-translate-x-1/2 md:z-30"
    >
      <button
        type="button"
        aria-label="Clear selection"
        title="Clear selection (Esc)"
        onClick={props.onClear}
        className="shrink-0 rounded p-1 text-ink-secondary hover:bg-surface-hover hover:text-ink-primary"
      >
        <X className="h-3.5 w-3.5" />
      </button>
      <span className="shrink-0 font-semibold text-ink-primary">{count} selected</span>
      {/* One line to swipe through on a phone, so that the items stay in sight */}
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto sm:flex-wrap">
        {props.onSelectAll && count < (props.selectableCount ?? 0) && (
          <button type="button" onClick={props.onSelectAll} className={QUIET_BUTTON}>
            Select all {props.selectableCount}
          </button>
        )}

        {allArchived ? (
          <button
            type="button"
            aria-label={`Restore ${count} selected items`}
            disabled={busy}
            onClick={() => change({ archivedAt: null }, "Restored")}
            className={SECONDARY_BUTTON}
          >
            <ArchiveRestore className="h-3.5 w-3.5" />
            Restore ({count})
          </button>
        ) : (
          <>
            {sharedSpace && sharedStatusChoices.length > 0 && (
              <BulkSelect
                label="Bulk set status"
                placeholder="Status…"
                disabled={busy}
                options={sharedStatusChoices.map((st) => ({
                  value: st.id,
                  label: st.name,
                  color: st.color,
                }))}
                onPick={(statusId) => {
                  const status = sharedStatusChoices.find((st) => st.id === statusId);
                  change({ statusId }, `Set status to ${status?.name}`);
                }}
              />
            )}

            <BulkSelect
              label="Bulk set priority"
              placeholder="Priority…"
              disabled={busy}
              options={PRIORITIES}
              onPick={(priority) =>
                change({ priority: priority as ItemPriority }, `Set priority to ${priority}`)
              }
            />

            {props.todayEnabled !== false && (
              <>
                <BulkSelect
                  label="Bulk set schedule"
                  placeholder="Schedule…"
                  disabled={busy}
                  options={[
                    { value: todayKey, label: "Today" },
                    { value: shiftDateKey(todayKey, 1), label: "Tomorrow" },
                    { value: shiftDateKey(todayKey, 7), label: "Next week" },
                    { value: "custom", label: "Pick a date…" },
                    { value: "clear", label: "Clear schedule" },
                  ]}
                  onPick={(value) => {
                    setIsPickingDate(value === "custom");
                    if (value === "clear") change({ scheduledFor: null }, "Cleared schedule");
                    else if (value !== "custom") schedule(value);
                  }}
                />

                {isPickingDate && (
                  <DateField
                    aria-label="Bulk schedule date"
                    value=""
                    onCommit={(date) => {
                      setIsPickingDate(false);
                      if (date) schedule(date);
                    }}
                    className="rounded border border-accent bg-surface-card px-1.5 py-0.5 text-xs text-ink-primary"
                  />
                )}

                <BulkSelect
                  label="Bulk set time of day"
                  placeholder="Time of day…"
                  disabled={busy}
                  options={TIMES_OF_DAY}
                  onPick={(value) => {
                    const time = value as TimeOfDay;
                    change({ daySlot: toDaySlot(time) }, `Planned for ${timeInWords(time)}`);
                  }}
                />
              </>
            )}

            <BulkSelect
              label="Bulk set waiting on"
              placeholder="Waiting on…"
              disabled={busy}
              options={waitingOnChoices(canAssignAgent)}
              onPick={(value) => {
                const who = value === "none" ? null : (value as WaitingOn);
                change(
                  { waitingOn: who, ...(who ? {} : { waitingNote: null }) },
                  `Waiting on ${waitingOnLabel(who).toLowerCase()}`,
                );
              }}
            />

            {labelOptions.length > 0 && (
              <>
                <BulkSelect
                  label="Bulk add label"
                  placeholder="+ Label…"
                  disabled={busy}
                  options={labelOptions}
                  onPick={(id) =>
                    change({ addLabelIds: [id] }, `Added label "${nameOf(labelOptions, id)}"`)
                  }
                />
                <BulkSelect
                  label="Bulk remove label"
                  placeholder="− Label…"
                  disabled={busy}
                  options={labelOptions}
                  onPick={(id) =>
                    change({ removeLabelIds: [id] }, `Removed label "${nameOf(labelOptions, id)}"`)
                  }
                />
              </>
            )}

            {sharedSpace && spaceProjects.length > 0 && (
              <BulkSelect
                label="Bulk set project"
                placeholder="Project…"
                disabled={busy}
                options={[
                  ...spaceProjects.map((project) => ({
                    value: project.id,
                    label: project.name,
                    color: project.color,
                  })),
                  { value: "clear", label: "No project" },
                ]}
                onPick={(projectId) => {
                  const project = spaceProjects.find((p) => p.id === projectId);
                  if (project) {
                    change(
                      allAreSubtasks
                        ? { parentId: null, projectId: project.id }
                        : { projectId: project.id },
                      allAreSubtasks
                        ? `Promoted to project "${project.name}"`
                        : `Added to project "${project.name}"`,
                    );
                  } else {
                    change({ projectId: null }, "Removed from project");
                  }
                }}
              />
            )}

            {sharedSpace && cyclesEnabled && (
              <BulkSelect
                label="Bulk set cycle"
                placeholder="Cycle…"
                disabled={busy}
                options={[
                  ...cycles.map(({ cycle }) => ({ value: cycle.id, label: cycle.name })),
                  { value: "clear", label: "No cycle" },
                ]}
                onPick={(cycleId) => {
                  const cycle = cycles.find((c) => c.cycle.id === cycleId)?.cycle;
                  if (cycle) change({ cycleId }, `Added to ${cycle.name}`);
                  else change({ cycleId: null }, "Removed from cycle");
                }}
              />
            )}

            {(otherSpaces.length > 0 || !allWithoutSpace) && (
              <BulkSelect
                label="Bulk move to space"
                placeholder="Move to…"
                disabled={busy}
                options={[
                  ...otherSpaces.map((s) => ({
                    value: s.space.id,
                    label: s.space.name,
                    color: s.space.color,
                  })),
                  ...(allWithoutSpace ? [] : [{ value: NO_SPACE, label: "No Space" }]),
                ]}
                onPick={(spaceId) => {
                  const target = otherSpaces.find((s) => s.space.id === spaceId)?.space;
                  change({ spaceId: target?.id ?? null }, `Moved to ${target?.name ?? "no Space"}`);
                }}
              />
            )}

            <button
              type="button"
              aria-label="Bulk archive selected items"
              disabled={busy}
              onClick={() =>
                change(
                  { archivedAt: new Date().toISOString(), waitingOn: null, waitingNote: null },
                  "Archived",
                )
              }
              className={SECONDARY_BUTTON}
            >
              <Archive className="h-3.5 w-3.5" />
              Archive
            </button>
          </>
        )}

        <button
          type="button"
          aria-label="Bulk delete selected items"
          disabled={busy}
          onClick={() => remove.mutate()}
          className={`${SECONDARY_BUTTON} text-danger`}
        >
          <Trash2 className="h-3.5 w-3.5" />
          Delete
        </button>
      </div>
    </section>
  );
}

/** Opens a searchable list and only acts on Enter or click. */
function BulkSelect(props: {
  label: string;
  placeholder: string;
  options: ReadonlyArray<{ value: string; label: string; color?: string }>;
  disabled: boolean;
  onPick: (value: string) => void;
}) {
  return (
    <ActionPicker
      label={props.label}
      placeholder={props.placeholder}
      variant="compact"
      disabled={props.disabled}
      options={props.options}
      onSelect={props.onPick}
    />
  );
}
