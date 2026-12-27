import type { BootstrapPayload } from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { api } from "./api.ts";
import { queryKeys } from "./queryKeys.ts";

export function useUpdateFirstSteps() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: api.updateFirstSteps,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix }),
  });
}

/** Ticks one of the first steps on Today as soon as the page it is about is open. */
export function useFirstStepOpened(
  bootstrap: BootstrapPayload,
  step: "open_space" | "open_settings",
  isOpen: boolean,
): void {
  const { mutate } = useUpdateFirstSteps();
  const isToDo = bootstrap.firstSteps?.steps.some(({ id, done }) => id === step && !done) ?? false;
  useEffect(() => {
    if (isOpen && isToDo) mutate({ opened: step });
  }, [isOpen, isToDo, mutate, step]);
}
