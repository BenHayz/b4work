import type { CreateItemInput, Item, SpaceWithMeta } from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.ts";
import { createClientBatchId } from "../../lib/batchId.ts";
import { useTodayDateKey } from "../../lib/date.ts";
import { useToast } from "../../lib/toast.tsx";
import { invalidateWorkspaceItemQueries } from "../../lib/useItemMutations.ts";
import { useOfferUndo } from "../../lib/useUndoableChange.ts";
import { matchesFilters, NO_FILTERS, newItemDefaults } from "./spaceFilters.ts";
import type { SpaceFiltersController } from "./useSpaceFilters.ts";

/**
 * Adds an item to a Space, or to none. It gets what the page is filtered by, or says that the filters
 * hide it.
 */
export function useAddItem(
  entry: SpaceWithMeta | null,
  options: {
    filtering?: SpaceFiltersController;
    /** Says so when it worked, for a page that doesn't show all items. */
    confirms?: boolean;
    /** Says where it went, such as "for tomorrow", when that isn't the list that it was added in. */
    describeOtherPlace?: (item: Item) => string | null;
  } = {},
) {
  const { filtering, confirms, describeOtherPlace } = options;
  const queryClient = useQueryClient();
  const toast = useToast();
  const offerUndo = useOfferUndo();
  const todayKey = useTodayDateKey();
  const filters = filtering?.filters ?? NO_FILTERS;
  const statuses = entry?.statuses ?? [];
  const homeId = entry?.space.id ?? null;
  const closedStatusIds = new Set(
    statuses.filter((st) => st.group === "done" || st.group === "canceled").map((st) => st.id),
  );
  const statusGroupById = new Map(statuses.map((st) => [st.id, st.group]));
  const cycles = filtering?.cycles ?? [];
  const activeCycleIds = new Set(
    cycles.filter(({ cycle }) => cycle.status === "active").map(({ cycle }) => cycle.id),
  );
  const validCycleIds = new Set(cycles.map(({ cycle }) => cycle.id));
  return useMutation({
    mutationFn: async (input: { title: string } & Partial<CreateItemInput>) => {
      const spaceId = input.spaceId === undefined ? homeId : input.spaceId;
      // The statuses and labels of this Space mean nothing in another one
      const defaults =
        spaceId === homeId
          ? newItemDefaults(filters, statuses, filtering?.labels, cycles, filtering?.projects)
          : {};
      const labelIds = new Set([...(defaults.labelIds ?? []), ...(input.labelIds ?? [])]);
      const batchId = createClientBatchId();
      const { item } = await api.createItem(
        {
          type: "task",
          ...input,
          spaceId,
          statusId: input.statusId !== undefined ? input.statusId : defaults.statusId,
          priority: input.priority ?? defaults.priority,
          waitingOn: input.waitingOn !== undefined ? input.waitingOn : defaults.waitingOn,
          projectId: input.projectId !== undefined ? input.projectId : defaults.projectId,
          cycleId: input.cycleId !== undefined ? input.cycleId : defaults.cycleId,
          labelIds: labelIds.size > 0 ? [...labelIds] : undefined,
        },
        { batchId },
      );
      return { item, batchId };
    },
    onSuccess: ({ item, batchId }) => {
      invalidateWorkspaceItemQueries(queryClient);
      const place = describeOtherPlace?.(item);
      if (place) offerUndo(`Added "${item.title}" ${place}`, batchId);
      else if (confirms) offerUndo(`Added "${item.title}"`, batchId);
      const isHere = item.spaceId === homeId;
      if (
        filtering &&
        isHere &&
        !matchesFilters(item, filters, {
          todayKey,
          statusGroupById,
          closedStatusIds,
          activeCycleIds,
          validCycleIds,
        })
      ) {
        toast.push({
          tone: "info",
          message: `Added "${item.title}", but the filters hide it`,
          actionLabel: "Clear filters",
          onAction: filtering.showEverything,
        });
      }
    },
  });
}
