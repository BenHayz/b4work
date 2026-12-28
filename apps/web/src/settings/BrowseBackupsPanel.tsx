import type { BackupInfo, DetectedBackupDestination } from "@b4work/contracts";
import { useMutation } from "@tanstack/react-query";
import { FolderOpen } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";

const isFromBeforeRestore = (backup: BackupInfo) =>
  backup.filename.startsWith("b4work-pre-restore-");
const isFromBeforeUpgrade = (backup: BackupInfo) =>
  backup.filename.startsWith("b4work-before-upgrade-");
const isDamaged = (backup: BackupInfo) => backup.filename.startsWith("b4work-pre-restore-corrupt-");
const invalidReasonOf = (backup: BackupInfo) => {
  if (isDamaged(backup)) return undefined;
  return backup.invalidReason ?? (backup.sizeBytes === 0 ? "empty" : undefined);
};

function minuteKeyOf(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}-${d.getMinutes()}`;
}

function formatSize(bytes: number): string {
  const megabytes = bytes / (1024 * 1024);
  return megabytes < 1 ? `${Math.ceil(bytes / 1024)} KB` : `${megabytes.toFixed(1)} MB`;
}

export function backupLocationKey(backup: BackupInfo, browseDir?: string): string {
  if (backup.locationKey)
    return browseDir ? `${browseDir}::${backup.locationKey}` : backup.locationKey;
  const prefix = browseDir ? `folder:${browseDir}:` : `${backup.source ?? "local"}:`;
  return backup.computerName
    ? `${prefix}${backup.computerName}/${backup.filename}`
    : `${prefix}${backup.filename}`;
}

/**
 * Strictly read-only folder browser ("Find backups in a folder…").
 * Lets someone inspect and restore backups from a cloud drive, another disk, or a USB stick
 * without saving it as the copies destination and without copying anything into it.
 */
export function BrowseBackupsPanel(props: {
  destinations: readonly DetectedBackupDestination[];
  canPickFolder: boolean;
  onRestore: (backup: BackupInfo, moment: string, browseDir: string) => void;
  onClose?: () => void;
}) {
  const [dir, setDir] = useState("");
  const browse = useMutation({
    mutationFn: (targetDir: string) => api.browseBackups(targetDir),
    meta: { showsOwnError: true },
  });
  const canPick = typeof window.b4workDesktop?.pickFolder === "function" || props.canPickFolder;
  const pickFolder = useMutation({
    mutationFn: async () => {
      if (window.b4workDesktop?.pickFolder) {
        const picked = await window.b4workDesktop.pickFolder("browse");
        return { canceled: !picked, dir: picked };
      }
      return api.pickBackupOffsiteFolder("browse");
    },
    meta: { showsOwnError: true },
    onSuccess: (picked) => {
      if (picked.dir) {
        setDir(picked.dir);
        browse.mutate(picked.dir);
      }
    },
  });

  const found = browse.data;
  const countsByMinute = new Map<string, number>();
  for (const backup of found?.backups ?? []) {
    const key = minuteKeyOf(backup.createdAt);
    countsByMinute.set(key, (countsByMinute.get(key) ?? 0) + 1);
  }

  function momentFor(backup: BackupInfo): string {
    const showSeconds = (countsByMinute.get(minuteKeyOf(backup.createdAt)) ?? 0) > 1;
    return formatMoment(backup.createdAt, { seconds: showSeconds });
  }

  function describe(backup: BackupInfo): string {
    if (isDamaged(backup)) {
      return [
        backup.computerName && `From ${backup.computerName}`,
        "Damaged data from before a restore",
        formatSize(backup.sizeBytes),
      ]
        .filter(Boolean)
        .join(" · ");
    }
    const invalid = invalidReasonOf(backup);
    if (invalid === "empty") {
      return [backup.computerName && `From ${backup.computerName}`, "Empty file, not a backup"]
        .filter(Boolean)
        .join(" · ");
    }
    if (invalid === "invalid") {
      return [
        backup.computerName && `From ${backup.computerName}`,
        "Invalid file, not a backup",
        formatSize(backup.sizeBytes),
      ]
        .filter(Boolean)
        .join(" · ");
    }
    return [
      backup.computerName && `From ${backup.computerName}`,
      backup.encrypted && "Encrypted",
      isFromBeforeRestore(backup)
        ? "Before a restore"
        : isFromBeforeUpgrade(backup) && "Before an upgrade",
      formatSize(backup.sizeBytes),
    ]
      .filter(Boolean)
      .join(" · ");
  }

  return (
    <div className="space-y-3 rounded-md border border-border-subtle bg-surface-card p-3.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-xs font-medium text-ink-primary">Find backups in a folder</p>
          <p className="mt-0.5 text-xs text-ink-secondary">
            Look in a cloud drive, another disk, or a USB stick without copying anything into it.
          </p>
        </div>
        {props.onClose && (
          <button type="button" onClick={props.onClose} className={SECONDARY_BUTTON}>
            Close
          </button>
        )}
      </div>

      {props.destinations.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
          Found on this computer:
          {props.destinations.map((drive) => (
            <button
              key={drive.id}
              type="button"
              onClick={() => {
                setDir(drive.path);
                browse.mutate(drive.path);
              }}
              className={SECONDARY_BUTTON}
            >
              {drive.label}
            </button>
          ))}
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = dir.trim();
          if (trimmed) browse.mutate(trimmed);
        }}
        className="flex flex-wrap gap-2"
      >
        <input
          type="text"
          aria-label="Folder to look in"
          value={dir}
          onChange={(e) => setDir(e.target.value)}
          placeholder="Path to a folder"
          className="min-w-0 flex-1 basis-56 rounded-md border border-border-subtle bg-surface-base px-3 py-1.5 font-mono text-xs text-ink-primary placeholder:font-sans placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent"
        />
        {canPick && (
          <button
            type="button"
            disabled={pickFolder.isPending || browse.isPending}
            onClick={() => pickFolder.mutate()}
            className={SECONDARY_BUTTON}
          >
            <FolderOpen className="h-3.5 w-3.5" />
            Choose…
          </button>
        )}
        <button type="submit" disabled={!dir.trim() || browse.isPending} className={PRIMARY_BUTTON}>
          {browse.isPending ? "Looking…" : "Look in folder"}
        </button>
      </form>

      {(browse.error || pickFolder.error) && (
        <p role="alert" className="text-xs text-danger">
          {(browse.error ?? pickFolder.error)?.message}
        </p>
      )}

      {found && (
        <div className="space-y-2">
          <p className="break-all font-mono text-2xs text-ink-secondary">{found.dir}</p>
          {found.backups.length === 0 ? (
            <p className="text-xs text-ink-secondary">No backups found in that folder.</p>
          ) : (
            <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle bg-surface-elevated">
              {found.backups.map((backup) => {
                const moment = momentFor(backup);
                const invalid = invalidReasonOf(backup);
                const restoreLabel = backup.computerName
                  ? `Restore the backup from ${moment} (${backup.computerName})`
                  : `Restore the backup from ${moment}`;
                return (
                  <li
                    key={backupLocationKey(backup, found.dir)}
                    title={
                      backup.computerName
                        ? `${backup.computerName}/${backup.filename}`
                        : backup.filename
                    }
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                  >
                    <div className="min-w-0">
                      <div className="text-sm text-ink-primary">{moment}</div>
                      <div
                        className={`mt-0.5 text-xs ${invalid ? "text-warning" : "text-ink-secondary"}`}
                      >
                        {describe(backup)}
                      </div>
                    </div>
                    {!isDamaged(backup) && !invalid && (
                      <button
                        type="button"
                        aria-label={restoreLabel}
                        onClick={() => props.onRestore(backup, moment, found.dir)}
                        className={SECONDARY_BUTTON}
                      >
                        Restore…
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
