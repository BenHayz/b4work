import type {
  BackupInfo,
  BootstrapPayload,
  DetectedBackupDestination,
  LastRestore,
} from "@b4work/contracts";
import { countOf, formatByteSize } from "@b4work/contracts/words";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderSearch } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useToast } from "../lib/toast.tsx";
import { useBackupNow } from "../lib/useBackupNow.ts";
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { LoadError } from "../ui/LoadError.tsx";
import { Switch } from "../ui/Switch.tsx";
import { BackupCopiesCard } from "./BackupCopiesCard.tsx";
import { BrowseBackupsPanel, backupLocationKey } from "./BrowseBackupsPanel.tsx";
import { FilesStorageCard } from "./FilesStorageCard.tsx";
import { RestoreBackupDialog } from "./RestoreBackupDialog.tsx";
import { RestoreNotBroughtAlongNotice } from "./RestoreNotice.tsx";
import { SettingsCard } from "./SettingsCard.tsx";
import { useRoutine } from "./useRoutine.ts";

const ROWS_AT_FIRST = 8;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const isFromBeforeRestore = (backup: BackupInfo) =>
  backup.filename.startsWith("b4work-pre-restore-");
const isFromBeforeUpgrade = (backup: BackupInfo) =>
  backup.filename.startsWith("b4work-before-upgrade-");
/** The files of a database that could not be read any more, kept as they were. */
const isDamaged = (backup: BackupInfo) => backup.filename.startsWith("b4work-pre-restore-corrupt-");
const invalidReasonOf = (backup: BackupInfo) => {
  if (isDamaged(backup)) return undefined;
  return backup.invalidReason ?? (backup.sizeBytes === 0 ? "empty" : undefined);
};

function minuteKeyOf(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}-${d.getMinutes()}`;
}

export function BackupsSettings(props?: {
  bootstrap?: BootstrapPayload;
  onOpenItem?: (itemId: string) => void;
  onOpenPage?: (pageId: string, spaceId?: string | null) => void;
}) {
  const backupsQuery = useQuery({
    queryKey: queryKeys.backups(),
    queryFn: () => api.listBackups(),
  });
  const offsiteQuery = useQuery({
    queryKey: queryKeys.backupOffsite(),
    queryFn: () => api.getBackupOffsite(),
    refetchInterval: (query) => (query.state.data?.offsite.copyProgress ? 1000 : false),
  });
  const storageQuery = useQuery({
    queryKey: queryKeys.fileStorage(),
    queryFn: () => api.getFileStorage(),
  });
  const offsite = offsiteQuery.data?.offsite;
  const storage = storageQuery.data?.storage;

  if (backupsQuery.isError) {
    return (
      <LoadError
        message="Could not load your backups."
        onRetry={() => void backupsQuery.refetch()}
      />
    );
  }
  if (!backupsQuery.data) return null;
  const { backups, lastRestore } = backupsQuery.data;

  return (
    <>
      <DailyBackupCard
        newest={backups.find(
          (backup) =>
            !isFromBeforeRestore(backup) &&
            !isFromBeforeUpgrade(backup) &&
            !invalidReasonOf(backup),
        )}
        backupProblem={props?.bootstrap?.backupProblem ?? null}
      />
      {storage && (
        <FilesStorageCard
          storage={storage}
          bootstrap={props?.bootstrap}
          onOpenItem={props?.onOpenItem}
          onOpenPage={props?.onOpenPage}
        />
      )}
      {offsite && (
        <BackupCopiesCard
          offsite={offsite}
          totalFilesBytes={storage?.totalBytes ?? offsite.totalFilesBytes}
        />
      )}
      <BackupListCard
        backups={backups}
        onlyInOtherFolder={offsite?.onlyOffsite ?? []}
        currentComputerName={offsite?.config.computerName ?? null}
        destinations={offsite?.destinations ?? []}
        canPickFolder={offsite?.canPickFolder ?? false}
        copied={offsite?.syncedFilenames ?? []}
        lastRestore={lastRestore}
      />
    </>
  );
}

function DailyBackupCard(props: {
  newest: BackupInfo | undefined;
  backupProblem: BootstrapPayload["backupProblem"];
}) {
  const { routine, update } = useRoutine("daily_backup");
  const backUp = useBackupNow();
  if (!routine) return null;
  const problem = props.backupProblem;
  return (
    <SettingsCard
      title={routine.name}
      description={routine.description}
      action={
        <Switch
          checked={routine.enabled}
          label="Back up every day"
          onChange={(enabled) => update.mutate({ id: routine.id, enabled })}
        />
      }
    >
      {problem?.corrupt ? (
        <p role="alert" className="text-xs text-danger">
          Your B4Work database is damaged, so backups can't be saved. Restore a good backup below.
        </p>
      ) : routine.lastStatus === "error" ? (
        <p className="text-xs text-danger">The last daily backup failed: {routine.lastSummary}</p>
      ) : (
        problem && (
          <p className="text-xs text-danger">
            The last backup failed: {problem.message.replace(/\.+$/, "")}.
          </p>
        )
      )}
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-ink-secondary">
        <p>
          {props.newest
            ? `Last backup: ${formatMoment(props.newest.createdAt)}`
            : "There is no backup yet."}
        </p>
        <button
          type="button"
          disabled={backUp.isPending}
          onClick={(event) => {
            if (event.detail > 1 || backUp.isPending) return;
            backUp.mutate();
          }}
          className={PRIMARY_BUTTON}
        >
          {backUp.isPending ? "Backing up…" : "Back up now"}
        </button>
      </div>
    </SettingsCard>
  );
}

function BackupListCard(props: {
  backups: BackupInfo[];
  onlyInOtherFolder: BackupInfo[];
  currentComputerName: string | null;
  destinations: DetectedBackupDestination[];
  canPickFolder: boolean;
  /** Names of the backups that are in the other folder as well. */
  copied: string[];
  lastRestore: LastRestore | null;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [showAll, setShowAll] = useState(false);
  const [browsingFolder, setBrowsingFolder] = useState(false);
  const [restoring, setRestoring] = useState<{
    backup: BackupInfo;
    moment: string;
    browseDir?: string;
  } | null>(null);
  const [deleting, setDeleting] = useState<{ backup: BackupInfo; moment: string } | null>(null);

  const remove = useMutation({
    mutationFn: (filename: string) => api.deleteBackup(filename),
    meta: { showsOwnError: true },
    onSuccess: (_res, _filename) => {
      const label = deleting?.moment;
      setDeleting(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.backupOffsite() });
      toast.push({
        tone: "success",
        message: label ? `Deleted the backup from ${label}` : "Deleted the backup",
      });
    },
  });

  const all = [...props.backups, ...props.onlyInOtherFolder].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  const shown = showAll ? all : all.slice(0, ROWS_AT_FIRST);
  const { lastRestore } = props;
  const restoredFrom =
    (lastRestore?.backupComputerName
      ? all.find(
          (b) =>
            b.filename === lastRestore.backupFilename &&
            b.computerName === lastRestore.backupComputerName,
        )
      : undefined) ?? all.find((b) => b.filename === lastRestore?.backupFilename);

  const countsByMinute = new Map<string, number>();
  for (const backup of all) {
    const key = minuteKeyOf(backup.createdAt);
    countsByMinute.set(key, (countsByMinute.get(key) ?? 0) + 1);
  }

  function momentFor(backup: BackupInfo): string {
    const showSeconds = (countsByMinute.get(minuteKeyOf(backup.createdAt)) ?? 0) > 1;
    return formatMoment(backup.createdAt, { seconds: showSeconds });
  }

  function isFromOtherComputer(backup: BackupInfo): boolean {
    return Boolean(backup.computerName && backup.computerName !== props.currentComputerName);
  }

  function describe(backup: BackupInfo): string {
    const fromOther = isFromOtherComputer(backup) ? `From ${backup.computerName}` : null;
    if (isDamaged(backup)) {
      return [
        fromOther,
        "Damaged data from before a restore",
        formatByteSize(backup.sizeBytes),
        props.onlyInOtherFolder.includes(backup)
          ? "Only in your other folder"
          : props.copied.includes(backup.filename) && "Copied to your other folder",
      ]
        .filter(Boolean)
        .join(" · ");
    }
    const invalid = invalidReasonOf(backup);
    if (invalid === "empty") {
      return [fromOther, "Empty file, not a backup"].filter(Boolean).join(" · ");
    }
    if (invalid === "invalid") {
      return [fromOther, "Invalid file, not a backup", formatByteSize(backup.sizeBytes)]
        .filter(Boolean)
        .join(" · ");
    }
    return [
      fromOther,
      backup.encrypted && "Encrypted",
      isFromBeforeRestore(backup)
        ? "Before a restore"
        : isFromBeforeUpgrade(backup) && "Before an upgrade",
      formatByteSize(backup.sizeBytes),
      props.onlyInOtherFolder.includes(backup)
        ? "Only in your other folder"
        : props.copied.includes(backup.filename) && "Copied to your other folder",
    ]
      .filter(Boolean)
      .join(" · ");
  }

  return (
    <SettingsCard
      title="Go back to a backup"
      description="Puts everything back to how it was then. What you have now is saved first. Those copies are kept for 14 days, however many there are."
    >
      {lastRestore && Date.now() - Date.parse(lastRestore.at) < WEEK_MS && (
        <div className="space-y-1.5 rounded-md bg-surface-card px-3 py-2 text-xs leading-relaxed text-ink-secondary">
          <p>
            Last restore: {formatMoment(lastRestore.at)}, to{" "}
            {restoredFrom
              ? `the backup from ${momentFor(restoredFrom)}`
              : lastRestore.backupComputerName
                ? `an earlier backup from ${lastRestore.backupComputerName}`
                : "an earlier backup"}
            .
            {lastRestore.safetyCopyFilename &&
              " What you had until then is in this list, marked “Before a restore”."}
            {Boolean(lastRestore.failedFiles) &&
              ` ${countOf(lastRestore.failedFiles ?? 0, "file")} could not be read from your other folder. Restore the same backup again to get them.`}
          </p>
          <p>
            <RestoreNotBroughtAlongNotice notBroughtAlong={lastRestore.notBroughtAlong} />
          </p>
        </div>
      )}
      {all.length > 0 && (
        <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle">
          {shown.map((backup) => {
            const moment = momentFor(backup);
            const isLocal = !props.onlyInOtherFolder.includes(backup);
            const fromOther = isFromOtherComputer(backup);
            const restoreLabel = fromOther
              ? `Restore the backup from ${moment} (${backup.computerName})`
              : `Restore the backup from ${moment}`;
            return (
              <li
                key={backupLocationKey(backup)}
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
                    className={`mt-0.5 text-xs ${invalidReasonOf(backup) ? "text-warning" : "text-ink-secondary"}`}
                  >
                    {describe(backup)}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {!isDamaged(backup) && !invalidReasonOf(backup) && (
                    <button
                      type="button"
                      aria-label={restoreLabel}
                      onClick={() => setRestoring({ backup, moment })}
                      className={SECONDARY_BUTTON}
                    >
                      Restore…
                    </button>
                  )}
                  {isLocal && (
                    <button
                      type="button"
                      aria-label={`Delete the backup from ${moment}`}
                      onClick={() => {
                        remove.reset();
                        setDeleting({ backup, moment });
                      }}
                      className={`${QUIET_BUTTON} text-danger hover:text-danger`}
                    >
                      Delete
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {all.length > shown.length && (
          <button type="button" onClick={() => setShowAll(true)} className={SECONDARY_BUTTON}>
            Show all {all.length}
          </button>
        )}
        {!browsingFolder && (
          <button
            type="button"
            onClick={() => setBrowsingFolder(true)}
            className={SECONDARY_BUTTON}
          >
            <FolderSearch className="h-3.5 w-3.5" />
            Find backups in a folder…
          </button>
        )}
      </div>
      {browsingFolder && (
        <BrowseBackupsPanel
          destinations={props.destinations}
          canPickFolder={props.canPickFolder}
          onRestore={(backup, moment, browseDir) => setRestoring({ backup, moment, browseDir })}
          onClose={() => setBrowsingFolder(false)}
        />
      )}
      {restoring && (
        <RestoreBackupDialog
          backup={restoring.backup}
          moment={restoring.moment}
          browseDir={restoring.browseDir}
          onClose={() => setRestoring(null)}
        />
      )}
      {deleting && (
        <Dialog
          title={`Delete the backup from ${deleting.moment}?`}
          busy={remove.isPending}
          onClose={() => setDeleting(null)}
          actions={
            <button
              type="button"
              disabled={remove.isPending}
              onClick={() => remove.mutate(deleting.backup.filename)}
              className={`${SECONDARY_BUTTON} text-danger`}
            >
              {remove.isPending ? "Deleting…" : "Delete backup"}
            </button>
          }
        >
          <p>This removes the backup file from this computer. It can't be undone.</p>
          {props.copied.includes(deleting.backup.filename) && (
            <p>The copy in your other folder stays there.</p>
          )}
          {remove.error && (
            <p role="alert" className="text-danger">
              {remove.error.message}
            </p>
          )}
        </Dialog>
      )}
    </SettingsCard>
  );
}
