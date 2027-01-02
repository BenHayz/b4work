import type { BackupInfo, LastRestore } from "@b4work/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef } from "react";
import { api, explainError } from "./api.ts";
import { queryKeys } from "./queryKeys.ts";
import { useToast } from "./toast.tsx";

/** Saves a backup, and copies it to the other folder if there is one. */
export function useBackupNow() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const inFlightRef = useRef(false);
  const mutation = useMutation({
    mutationFn: () => api.createBackup(),
    meta: { showsOwnError: true },
    onSuccess: ({ backup, offsiteSync, offsiteError }) => {
      if (backup) {
        queryClient.setQueryData<{ backups: BackupInfo[]; lastRestore: LastRestore | null }>(
          queryKeys.backups(),
          (prev) => {
            if (!prev) return prev;
            const entry: BackupInfo = {
              source: "local",
              locationKey: `local:${backup.filename}`,
              ...backup,
            };
            const rest = prev.backups.filter(
              (existing) =>
                (existing.locationKey ?? `${existing.source ?? "local"}:${existing.filename}`) !==
                entry.locationKey,
            );
            return { ...prev, backups: [entry, ...rest] };
          },
        );
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.backupOffsite() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.routines() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
      const copyProblem = offsiteError ?? offsiteSync?.failed[0]?.error;
      if (copyProblem) {
        toast.push({
          tone: "error",
          message: `Backup saved, but it could not be copied to your other folder: ${copyProblem}`,
        });
        return;
      }
      if (offsiteSync?.filesInProgress) {
        toast.push({
          tone: "success",
          message: "Backup saved. Copying your files to your other folder…",
        });
        return;
      }
      toast.push({
        tone: "success",
        message: offsiteSync ? "Backup saved, and copied to your other folder" : "Backup saved",
      });
    },
    onError: (error) => {
      toast.push({ tone: "error", message: explainError(error) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    },
    onSettled: () => {
      inFlightRef.current = false;
    },
  });

  const mutate = useCallback(
    (...args: Parameters<typeof mutation.mutate>) => {
      if (inFlightRef.current || mutation.isPending) return;
      inFlightRef.current = true;
      mutation.mutate(...args);
    },
    [mutation],
  );

  return { ...mutation, mutate };
}
