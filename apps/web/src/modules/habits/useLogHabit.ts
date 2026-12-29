import type { HabitDayCell, LogHabitInput } from "@b4work/contracts";
import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.ts";
import { queryKeys } from "../../lib/queryKeys.ts";

const MUTATION_KEY = ["log-habit"];

/** What shows how habits are going. */
const SHOWN_IN = [
  queryKeys.habitsPrefix,
  queryKeys.metricsPrefix,
  queryKeys.spaceOverviewPrefix,
  queryKeys.todayPrefix,
  queryKeys.searchPrefix,
];

/** Checks habits off or logs daily amounts, and shows it before the server has answered. */
export function useLogHabit() {
  const queryClient = useQueryClient();
  const { mutate: log } = useMutation({
    mutationKey: MUTATION_KEY,
    // One after the other, so that the last click is what counts
    scope: { id: "log-habit" },
    mutationFn: (input: LogHabitInput) => api.logHabit(input),
    // Until the new numbers are here, the change is still under way
    onSettled: () =>
      Promise.all(SHOWN_IN.map((queryKey) => queryClient.invalidateQueries({ queryKey }))),
  });
  const underWay = useMutationState({
    filters: { mutationKey: MUTATION_KEY, status: "pending" },
    select: (mutation) => mutation.state.variables as LogHabitInput,
  });

  return {
    log,
    /** The day with what is changing about it. */
    latest: (habitId: string, day: HabitDayCell, dailyTarget?: number | null): HabitDayCell => {
      const change = underWay.findLast(
        (input) => input.habitId === habitId && input.dateKey === day.dateKey,
      );
      if (!change) return day;
      let completed = day.completed;
      let value = day.value;
      if (change.value !== undefined) {
        value = change.value === null || change.value <= 0 ? undefined : change.value;
        completed =
          change.completed !== undefined
            ? change.completed
            : dailyTarget != null
              ? (value ?? 0) >= dailyTarget
              : day.completed;
      } else if (change.completed !== undefined) {
        completed = change.completed;
        if (dailyTarget != null && completed !== day.completed) {
          value = completed
            ? (day.value ?? 0) >= dailyTarget
              ? day.value
              : dailyTarget
            : undefined;
        }
      }
      return {
        ...day,
        completed,
        value,
        note: change.note ?? day.note,
      };
    },
  };
}
