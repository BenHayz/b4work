import type { BackupInfo } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError, api } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { RestoreBackupDialog } from "../settings/RestoreBackupDialog.tsx";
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

function isRestorableBackup(backup: BackupInfo): boolean {
  return (
    !backup.filename.startsWith("b4work-pre-restore-corrupt-") &&
    !backup.invalidReason &&
    backup.sizeBytes > 0
  );
}

/** Recovery screen shown when the daemon is running but the SQLite database is damaged. */
export function DamagedDatabaseScreen(props: {
  details: CorruptDatabaseDetails;
  retrying?: boolean;
  onRetry: () => void;
}) {
  const [restoring, setRestoring] = useState<{ backup: BackupInfo; moment: string } | null>(null);
  const backupsQuery = useQuery({
    queryKey: queryKeys.backups(),
    queryFn: () => api.listBackups(),
  });

  const validBackups = (backupsQuery.data?.backups ?? []).filter(isRestorableBackup);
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
            B4Work can't open your workspace right now.{" "}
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
                No valid backup was found in this computer's backups folder. If you kept copies in
                another folder, stop B4Work and run <code>b4work backup restore &lt;file&gt;</code>.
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

      {restoring && (
        <RestoreBackupDialog
          backup={restoring.backup}
          moment={restoring.moment}
          onClose={() => setRestoring(null)}
        />
      )}
    </div>
  );
}
