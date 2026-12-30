import type { BootstrapPayload, Space, UpdateSpaceInput } from "@b4work/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "./api.ts";
import { queryKeys } from "./queryKeys.ts";
import { useUndoableChange } from "./useUndoableChange.ts";

/** Changes a Space, shows that right away, and offers to undo it. */
export function useSaveSpace({ id }: Pick<Space, "id">, options: { showsOwnError?: boolean } = {}) {
  const queryClient = useQueryClient();
  const change = useUndoableChange(options);
  return {
    isPending: change.isPending,
    save: (patch: UpdateSpaceInput, message: string): Promise<void> =>
      change.mutateAsync({
        // Only the last change of the same thing can be undone
        topic: `space:${id}:${Object.keys({ ...patch, ...patch.settings }).join()}`,
        run: async (batch) => {
          const { space } = await api.updateSpace(id, patch, batch);
          queryClient.setQueriesData<BootstrapPayload>(
            { queryKey: queryKeys.bootstrapPrefix },
            (loaded) =>
              loaded && {
                ...loaded,
                spaces: loaded.spaces.map((entry) =>
                  entry.space.id === id ? { ...entry, space } : entry,
                ),
              },
          );
          void queryClient.invalidateQueries({ queryKey: queryKeys.spaceOverviewPrefix });
          void queryClient.invalidateQueries({ queryKey: queryKeys.spaceListsPrefix });
          void queryClient.invalidateQueries({ queryKey: queryKeys.todayPrefix });
          void queryClient.invalidateQueries({ queryKey: queryKeys.weeklyReviewPrefix });
          return message;
        },
      }),
  };
}
