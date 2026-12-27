import type { BackupInfo, DetectedBackupDestination, LastRestore } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ApiError, api } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { holdRestoreReload } from "../lib/useLiveSync.ts";
import { BrowseBackupsPanel, backupLocationKey } from "../settings/BrowseBackupsPanel.tsx";
import { RestoreBackupDialog } from "../settings/RestoreBackupDialog.tsx";
import { RestoreNotBroughtAlongNotice } from "../settings/RestoreNotice.tsx";
import { BrandMark } from "../ui/BrandMark.tsx";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";

export interface CorruptDatabaseDetails {
  corrupt: true;
  lastGoodBackup: {
    filename: string;
    createdAt: string;
  } | null;
}

export function readCorruptDatabaseError(error: unknown): CorruptDatabaseDetails | null {
  if (!(error instanceof ApiError) || error.code !== "DATABASE_CORRUPT") return null;
  const raw = error.details?.lastGoodBackup;
  if (
    raw &&
    typeof raw === "object" &&
    typeof (raw as { filename?: unknown }).filename === "string" &&
    typeof (raw as { createdAt?: unknown }).createdAt === "string"
  ) {
    return {
      corrupt: true,
      lastGoodBackup: {
        filename: (raw as { filename: string }).filename,
        createdAt: (raw as { createdAt: string }).createdAt,
      },
    };
  }
  return { corrupt: true, lastGoodBackup: null };
}

function isDamagedCopy(backup: BackupInfo): boolean {
  return backup.filename.startsWith("b4work-pre-restore-corrupt-");
}

function isRestorableBackup(backup: BackupInfo): boolean {
  return !isDamagedCopy(backup) && !backup.invalidReason && backup.sizeBytes > 0;
}

function formatSize(bytes: number): string {
  const megabytes = bytes / (1024 * 1024);
  return megabytes < 1 ? `${Math.ceil(bytes / 1024)} KB` : `${megabytes.toFixed(1)} MB`;
}

function describeLocalBackup(backup: BackupInfo): string {
  if (isDamagedCopy(backup)) {
    return ["Damaged data from before a restore", formatSize(backup.sizeBytes)].join(" · ");
  }
  const invalid = backup.invalidReason ?? (backup.sizeBytes === 0 ? "empty" : undefined);
  if (invalid === "empty") return "Empty file, not a backup";
  if (invalid === "invalid") {
    return ["Invalid file, not a backup", formatSize(backup.sizeBytes)].join(" · ");
  }
  return [
    backup.filename.startsWith("b4work-pre-restore-")
      ? "Before a restore"
      : backup.filename.startsWith("b4work-before-upgrade-") && "Before an upgrade",
    formatSize(backup.sizeBytes),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Recovery screen shown when the daemon is running but the SQLite database is damaged. */
export function DamagedDatabaseScreen(props: {
  details: CorruptDatabaseDetails;
  retrying?: boolean;
  onRetry: () => void;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [restoring, setRestoring] = useState<{
    backup: BackupInfo;
    moment: string;
    browseDir?: string;
    fromPicker?: boolean;
  } | null>(null);
  const [restored, setRestored] = useState<LastRestore | null>(null);

  const backupsQuery = useQuery({
    queryKey: queryKeys.backups(),
    queryFn: () => api.listBackups(),
  });
  const offsiteQuery = useQuery({
    queryKey: queryKeys.backupOffsite(),
    queryFn: () => api.getBackupOffsite(),
    enabled: pickerOpen,
  });

  const holdReload = restoring?.fromPicker === true || restored !== null;
  useEffect(() => {
    if (!holdReload) return;
    return holdRestoreReload();
  }, [holdReload]);

  const allLocalBackups = backupsQuery.data?.backups ?? [];
  const validBackups = allLocalBackups.filter(isRestorableBackup);
  const regularBackups = validBackups.filter(
    (backup) =>
      !backup.filename.startsWith("b4work-pre-restore-") &&
      !backup.filename.startsWith("b4work-before-upgrade-"),
  );
  const fallbackLastGood: BackupInfo | null = props.details.lastGoodBackup
    ? {
        filename: props.details.lastGoodBackup.filename,
        createdAt: props.details.lastGoodBackup.createdAt,
        sizeBytes: 0,
      }
    : null;
  const lastGood = regularBackups[0] ?? validBackups[0] ?? fallbackLastGood;
  const otherBackups = validBackups
    .filter((backup) => backup.filename !== lastGood?.filename)
    .slice(0, 5);
  const offsite = offsiteQuery.data?.offsite;

  return (
    <div className="b4-moves-window flex min-h-dvh items-center justify-center bg-surface-base p-6 text-ink-primary">
      <div
        role="alert"
        className="w-full max-w-lg space-y-4 rounded-xl border border-danger/40 bg-surface-elevated p-6 text-left shadow-xl"
      >
        <div className="space-y-1.5">
          <h1 className="text-base font-semibold text-ink-primary">
            Your B4Work database is damaged
          </h1>
          <p className="text-sm leading-relaxed text-ink-secondary">
            B4Work can't open your database file right now. You can go back to a backup — the
            damaged file is kept as a copy.{" "}
            {lastGood ? (
              <>
                Your last good backup is from{" "}
                <strong className="font-medium text-ink-primary">
                  {formatMoment(lastGood.createdAt)}
                </strong>
                .
              </>
            ) : backupsQuery.isPending ? (
              "Checking your backups folder…"
            ) : (
              <>
                No valid backup was found in this computer's backups folder. You can look in another
                folder, or stop B4Work and run <code>b4work doctor</code> or{" "}
                <code>b4work backup restore &lt;file&gt;</code>.
              </>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {lastGood && (
            <button
              type="button"
              onClick={() =>
                setRestoring({ backup: lastGood, moment: formatMoment(lastGood.createdAt) })
              }
              className={PRIMARY_BUTTON}
            >
              Restore last good backup
            </button>
          )}
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            className={lastGood ? SECONDARY_BUTTON : PRIMARY_BUTTON}
          >
            Go back to a backup
          </button>
          <button
            type="button"
            disabled={props.retrying}
            onClick={props.onRetry}
            className={SECONDARY_BUTTON}
          >
            Try again
          </button>
        </div>

        {otherBackups.length > 0 && (
          <div className="space-y-2 border-t border-border-subtle pt-4">
            <p className="text-xs font-medium text-ink-secondary">Earlier backups</p>
            <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle">
              {otherBackups.map((backup) => {
                const moment = formatMoment(backup.createdAt);
                return (
                  <li
                    key={backup.filename}
                    className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                  >
                    <span className="text-ink-primary">{moment}</span>
                    <button
                      type="button"
                      onClick={() => setRestoring({ backup, moment })}
                      className={SECONDARY_BUTTON}
                    >
                      Restore…
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>

      {pickerOpen && (
        <RecoveryBackupPickerDialog
          backups={allLocalBackups}
          isLoadingBackups={backupsQuery.isPending}
          destinations={offsite?.destinations ?? []}
          canPickFolder={offsite?.canPickFolder ?? false}
          restored={restored}
          onSelectBackup={(backup, moment, browseDir) =>
            setRestoring({ backup, moment, browseDir, fromPicker: true })
          }
          onClose={() => {
            setRestored(null);
            setPickerOpen(false);
          }}
        />
      )}

      {restoring && (
        <RestoreBackupDialog
          backup={restoring.backup}
          moment={restoring.moment}
          browseDir={restoring.browseDir}
          onRestored={
            restoring.fromPicker
              ? (nextRestore) => {
                  setRestoring(null);
                  setRestored(nextRestore);
                }
              : undefined
          }
          onClose={() => setRestoring(null)}
        />
      )}
    </div>
  );
}

function RecoveryBackupPickerDialog(props: {
  backups: readonly BackupInfo[];
  isLoadingBackups: boolean;
  destinations: readonly DetectedBackupDestination[];
  canPickFolder: boolean;
  restored: LastRestore | null;
  onSelectBackup: (backup: BackupInfo, moment: string, browseDir?: string) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (el && !el.open) el.showModal();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby="damaged-backup-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!props.restored) props.onClose();
      }}
      className="m-auto max-h-[92dvh] w-[calc(100vw-2rem)] max-w-2xl overflow-y-auto rounded-xl border border-border-strong bg-surface-elevated p-6 text-ink-primary shadow-2xl backdrop:bg-black/60"
    >
      {props.restored ? (
        <div className="space-y-4">
          <div className="flex items-center gap-3">
            <BrandMark className="h-9 w-9 shrink-0" />
            <div>
              <h2 id="damaged-backup-dialog-title" className="text-lg font-semibold">
                Backup restored
              </h2>
              <p className="text-sm text-ink-secondary">
                Your Spaces, items, pages, and files are here. The damaged database file was kept as
                a copy.
              </p>
            </div>
          </div>
          <p className="rounded-md bg-surface-card px-3.5 py-3 text-xs leading-relaxed text-ink-secondary">
            <RestoreNotBroughtAlongNotice
              notBroughtAlong={props.restored.notBroughtAlong}
              reloadLinks
            />
          </p>
          <div className="flex justify-end border-t border-border-subtle pt-4">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className={PRIMARY_BUTTON}
            >
              Open B4Work
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex items-center gap-3">
            <BrandMark className="h-9 w-9 shrink-0" />
            <div>
              <h2 id="damaged-backup-dialog-title" className="text-lg font-semibold">
                Go back to a backup
              </h2>
              <p className="text-sm text-ink-secondary">
                Choose a backup to restore. The damaged database file is kept as a copy.
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <p className="text-xs font-medium text-ink-secondary">Backups on this computer</p>
            {props.isLoadingBackups ? (
              <p className="text-xs text-ink-secondary">Checking your backups folder…</p>
            ) : props.backups.length === 0 ? (
              <p className="text-xs text-ink-secondary">
                No backups were found in this computer's backups folder.
              </p>
            ) : (
              <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle bg-surface-card">
                {props.backups.map((backup) => {
                  const moment = formatMoment(backup.createdAt);
                  const canRestore = isRestorableBackup(backup);
                  return (
                    <li
                      key={backupLocationKey(backup)}
                      title={backup.filename}
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="text-sm text-ink-primary">{moment}</div>
                        <div
                          className={`mt-0.5 text-xs ${!canRestore && !isDamagedCopy(backup) ? "text-warning" : "text-ink-secondary"}`}
                        >
                          {describeLocalBackup(backup)}
                        </div>
                      </div>
                      {canRestore && (
                        <button
                          type="button"
                          aria-label={`Restore the backup from ${moment}`}
                          onClick={() => props.onSelectBackup(backup, moment)}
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

          <BrowseBackupsPanel
            destinations={props.destinations}
            canPickFolder={props.canPickFolder}
            onRestore={(backup, moment, browseDir) =>
              props.onSelectBackup(backup, moment, browseDir)
            }
          />

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-4">
            <p className="text-xs text-ink-secondary">
              In a terminal: <code>b4work doctor</code> or{" "}
              <code>b4work backup restore &lt;file&gt;</code>
            </p>
            <button type="button" onClick={props.onClose} className={SECONDARY_BUTTON}>
              Close
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
