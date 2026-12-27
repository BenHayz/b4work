import type { RoutineKind, UpdateRoutineInput } from "@b4work/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";

/** Something B4Work does by itself, such as the daily backup, and a way to change it. */
export function useRoutine(kind: RoutineKind) {
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: queryKeys.routines(),
    queryFn: () => api.listRoutines(),
  });
  const routine = data?.routines.find((r) => r.kind === kind);
  const update = useMutation({
    mutationFn: ({ id, ...patch }: UpdateRoutineInput & { id: string }) =>
      api.updateRoutine(id, patch),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.routines() }),
  });
  return { routine, update };
}
