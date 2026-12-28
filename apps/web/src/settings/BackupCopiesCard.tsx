import type { BackupOffsiteCopyProgress, BackupOffsiteStatus } from "@b4work/contracts";
import { countOf, describeCounts, formatByteSize } from "@b4work/contracts/words";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FolderOpen } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useToast } from "../lib/toast.tsx";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { SettingsCard } from "./SettingsCard.tsx";

/** Copies of the backups on another disk or in a cloud drive. */
export function BackupCopiesCard(props: {
  offsite: BackupOffsiteStatus;
  totalFilesBytes?: number;
}) {
  const { config } = props.offsite;
  const filesBytes = props.totalFilesBytes ?? props.offsite.totalFilesBytes;
  const [choosing, setChoosing] = useState(false);
  return (
    <SettingsCard
      id="backup-copies"
      title="Copies in another folder"
      description="Keeps your backups in a cloud drive or on another disk as well, in case something happens to this computer. The pictures and files in your texts are copied too. Copies there are kept until you delete them."
    >
      {config.dir === null || choosing ? (
        <ChooseFolder
          offsite={props.offsite}
          totalFilesBytes={filesBytes}
          onDone={() => setChoosing(false)}
        />
      ) : (
        <ChosenFolder
          offsite={props.offsite}
          totalFilesBytes={filesBytes}
          dir={config.dir}
          onChange={() => setChoosing(true)}
        />
      )}
    </SettingsCard>
  );
}

const describeAmount = (backups: number, files: number) =>
  describeCounts([
    [backups, "backup"],
    [files, "file"],
  ]);

function describeCopyProgress(progress: BackupOffsiteCopyProgress): string {
  if (progress.phase === "files" && progress.totalFiles > 0) {
    return `Copying files: ${progress.copiedFiles} of ${progress.totalFiles} copied`;
  }
  if (progress.phase === "backups" && progress.totalBackups > 0) {
    return `Copying backups: ${progress.copiedBackups} of ${progress.totalBackups} copied`;
  }
  return "Copying to this folder…";
}

function useCopyNow() {
  const queryClient = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (input?: { dir: string; computerName?: string }) => api.syncBackupOffsite(input),
    onSuccess: ({ result, offsite }) => {
      queryClient.setQueryData(queryKeys.backupOffsite(), { offsite });
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
      const [problem] = result.failed;
      if (result.filesInProgress && !problem) {
        const backupsAmount = describeCounts([[result.copied.length, "backup"]]);
        toast.push({
          tone: "success",
          message: result.createdFolder
            ? backupsAmount
              ? `Created the folder and copied ${backupsAmount}. Copying your files…`
              : "Created the folder. Copying your files…"
            : backupsAmount
              ? `Copied ${backupsAmount}. Copying your files…`
              : "Copying your files…",
        });
        return;
      }
      const amount = describeAmount(result.copied.length, result.copiedFiles);
      toast.push(
        problem
          ? { tone: "error", message: `Copied ${amount || "nothing"}. Failed: ${problem.error}` }
          : result.createdFolder
            ? {
                tone: "success",
                message: amount ? `Created the folder and copied ${amount}` : "Created the folder",
              }
            : {
                tone: "success",
                message: amount ? `Copied ${amount}` : "Everything was already there",
              },
      );
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.backupOffsite() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    },
  });
}

function ChosenFolder(props: {
  offsite: BackupOffsiteStatus;
  totalFilesBytes?: number;
  dir: string;
  onChange: () => void;
}) {
  const { offsite } = props;
  const { config, destinations, destinationAccessible, syncedCount, syncedFiles } = offsite;
  const copyProgress = offsite.copyProgress ?? null;
  const queryClient = useQueryClient();
  const toast = useToast();
  const copyNow = useCopyNow();
  const nameId = useId();
  const [computerName, setComputerName] = useState(config.computerName ?? "");
  const wasCopying = useRef(false);
  useEffect(() => {
    setComputerName(config.computerName ?? "");
  }, [config.computerName]);
  useEffect(() => {
    if (copyProgress !== null) {
      wasCopying.current = true;
    } else if (wasCopying.current) {
      wasCopying.current = false;
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    }
  }, [copyProgress, queryClient]);

  const update = useMutation({
    mutationFn: (input: { dir?: null; autoCopy?: boolean; computerName?: string }) =>
      api.updateBackupOffsite(input),
    onSuccess: ({ offsite }, variables) => {
      queryClient.setQueryData(queryKeys.backupOffsite(), { offsite });
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
      if (offsite.config.dir === null) {
        toast.push({ tone: "info", message: "Stopped copying. The copies stay in that folder." });
      } else if (variables.computerName !== undefined) {
        toast.push({ tone: "success", message: "Saved this computer's name" });
      }
    },
  });
  const drive = destinations.find((d) => props.dir.toLowerCase().startsWith(d.path.toLowerCase()));
  const missingBackups = describeCounts([[offsite.totalLocalCount - syncedCount, "backup"]]);
  const missing = describeAmount(
    offsite.totalLocalCount - syncedCount,
    offsite.totalFiles - syncedFiles,
  );
  const isCopying = copyNow.isPending || copyProgress !== null;
  const busy = isCopying || update.isPending;
  const trimmedName = computerName.trim();
  const nameChanged = trimmedName.length > 0 && trimmedName !== (config.computerName ?? "");

  return (
    <>
      <div className="rounded-md border border-border-subtle px-3.5 py-3 text-xs">
        {drive && <p className="text-sm font-medium text-ink-primary">{drive.label}</p>}
        <p className="break-all font-mono text-ink-secondary">{props.dir}</p>
        {config.computerName && (
          <p className="mt-1 text-ink-secondary">
            Subfolder for this computer:{" "}
            <span className="font-mono text-ink-primary">{config.computerName}</span>
          </p>
        )}
        {copyProgress ? (
          <p role="status" aria-live="polite" className="mt-1.5 text-ink-secondary">
            {describeCopyProgress(copyProgress)}
          </p>
        ) : !destinationAccessible ? (
          <p className="mt-1.5 text-warning">
            {offsite.statusError ??
              config.lastError ??
              "This folder can't be found right now. Reconnect the disk or cloud drive, or choose another folder."}
          </p>
        ) : offsite.filesCountUnknown ? (
          <p className="mt-1.5 text-ink-secondary">
            {missingBackups
              ? `${missingBackups} not copied yet`
              : `${describeCounts([[syncedCount, "backup"]]) || "Nothing"} copied`}
            {" · Couldn't check your files right now"}
            {config.lastSyncedAt && ` · last copied: ${formatMoment(config.lastSyncedAt)}`}
          </p>
        ) : (
          <p className="mt-1.5 text-ink-secondary">
            {missing
              ? `${missing} not copied yet`
              : `${describeAmount(syncedCount, syncedFiles) || "Nothing"} copied`}
            {config.lastSyncedAt && ` · last copied: ${formatMoment(config.lastSyncedAt)}`}
          </p>
        )}
        {offsite.totalFiles > 0 && props.totalFilesBytes !== undefined && (
          <p className="mt-1 text-ink-secondary">
            Pictures and files: {formatByteSize(props.totalFilesBytes)},{" "}
            {countOf(offsite.totalFiles, "file")}.
          </p>
        )}
        {config.lastError && destinationAccessible && !copyProgress && (
          <p className="mt-1 text-warning">Last time it failed: {config.lastError}</p>
        )}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (nameChanged) update.mutate({ computerName: trimmedName });
        }}
        className="space-y-1.5"
      >
        <label htmlFor={nameId} className="block text-xs text-ink-secondary">
          Name for this computer
        </label>
        <div className="flex flex-wrap gap-2">
          <input
            id={nameId}
            type="text"
            value={computerName}
            maxLength={64}
            disabled={busy}
            onChange={(e) => setComputerName(e.target.value)}
            placeholder="e.g. Alex's laptop"
            className="min-w-0 flex-1 basis-48 rounded-md border border-border-subtle bg-surface-base px-3 py-1.5 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent"
          />
          {nameChanged && (
            <button type="submit" disabled={busy} className={SECONDARY_BUTTON}>
              Save name
            </button>
          )}
        </div>
      </form>
      <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-primary">
        <input
          type="checkbox"
          checked={config.autoCopy}
          disabled={busy}
          onChange={(e) => update.mutate({ autoCopy: e.target.checked })}
          className="h-3.5 w-3.5 accent-accent"
        />
        Copy every new backup
      </label>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => copyNow.mutate(undefined)}
          className={SECONDARY_BUTTON}
        >
          {isCopying ? "Copying…" : "Copy now"}
        </button>
        <button type="button" disabled={busy} onClick={props.onChange} className={SECONDARY_BUTTON}>
          Change folder
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => update.mutate({ dir: null })}
          className={SECONDARY_BUTTON}
        >
          Stop copying
        </button>
      </div>
    </>
  );
}

function ChooseFolder(props: {
  offsite: BackupOffsiteStatus;
  totalFilesBytes?: number;
  onDone: () => void;
}) {
  const { config, destinations, canPickFolder } = props.offsite;
  const [dir, setDir] = useState(config.dir ?? "");
  const [computerName, setComputerName] = useState(config.computerName ?? "");
  const copyNow = useCopyNow();
  const canPick = typeof window.b4workDesktop?.pickFolder === "function" || canPickFolder;
  const pickFolder = useMutation({
    mutationFn: async () => {
      if (window.b4workDesktop?.pickFolder) {
        const picked = await window.b4workDesktop.pickFolder("copy");
        return { canceled: !picked, dir: picked };
      }
      return api.pickBackupOffsiteFolder("copy");
    },
    onSuccess: (picked) => {
      if (picked.dir) setDir(picked.dir);
    },
  });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const trimmedName = computerName.trim();
        const initialName = (config.computerName ?? "").trim();
        const payload: { dir: string; computerName?: string } = { dir: dir.trim() };
        if (trimmedName && trimmedName !== initialName) {
          payload.computerName = trimmedName;
        }
        copyNow.mutate(payload, { onSuccess: props.onDone });
      }}
      className="space-y-3"
    >
      {destinations.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
          Found on this computer:
          {destinations.map((drive) => (
            <button
              key={drive.id}
              type="button"
              aria-pressed={dir.trim() === drive.path}
              onClick={() => setDir(drive.path)}
              className={`${SECONDARY_BUTTON} aria-pressed:border-accent aria-pressed:bg-accent/15 forced-colors:aria-pressed:border-[Highlight] forced-colors:aria-pressed:bg-[Highlight] forced-colors:aria-pressed:text-[HighlightText]`}
            >
              {drive.label}
            </button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <input
          type="text"
          aria-label="Folder for copies"
          value={dir}
          onChange={(e) => setDir(e.target.value)}
          placeholder="Path to a folder"
          className="min-w-0 flex-1 basis-56 rounded-md border border-border-subtle bg-surface-base px-3 py-1.5 font-mono text-xs text-ink-primary placeholder:font-sans placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent"
        />
        {canPick && (
          <button
            type="button"
            disabled={pickFolder.isPending}
            onClick={() => pickFolder.mutate()}
            className={SECONDARY_BUTTON}
          >
            <FolderOpen className="h-3.5 w-3.5" />
            Choose…
          </button>
        )}
      </div>
      <div className="space-y-1">
        <label className="block text-xs text-ink-secondary">
          Name for this computer
          <input
            type="text"
            aria-label="Name for this computer"
            value={computerName}
            maxLength={64}
            onChange={(e) => setComputerName(e.target.value)}
            placeholder="e.g. Alex's laptop"
            className="mt-1 block w-full rounded-md border border-border-subtle bg-surface-base px-3 py-1.5 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent"
          />
        </label>
        <p className="text-xs text-ink-secondary">
          Copies from this computer go into a subfolder with this name.
        </p>
      </div>
      {props.offsite.totalFiles > 0 && props.totalFilesBytes !== undefined && (
        <p className="text-xs text-ink-secondary">
          Pictures and files: {formatByteSize(props.totalFilesBytes)},{" "}
          {countOf(props.offsite.totalFiles, "file")}. They are copied into this folder too.
        </p>
      )}
      <p className="text-xs text-ink-secondary">
        Backups aren't encrypted, so use a folder that only you can open.
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={!dir.trim() || copyNow.isPending}
          className={PRIMARY_BUTTON}
        >
          {copyNow.isPending ? "Copying…" : "Save and copy now"}
        </button>
        {config.dir !== null && (
          <button type="button" onClick={props.onDone} className={SECONDARY_BUTTON}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}
