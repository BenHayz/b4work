import type { BackupInfo, DeleteOlderBackupsResult } from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { BidiSentence } from "../ui/BidiText.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";

export interface BackupNoticeInfo {
  id: string;
  lead: string;
  localBackups: BackupInfo[];
  offsiteBackupDir: string | null;
}

/**
 * Shown after a permanent delete or history redaction to name what copies remain on disk
 * (earlier local backups and any off-site copies folder) and offer deleting earlier local backups.
 */
export function BackupNotice(props: { notice: BackupNoticeInfo; onDismiss: () => void }) {
  const { notice, onDismiss } = props;
  const queryClient = useQueryClient();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [createFreshBackup, setCreateFreshBackup] = useState(true);
  const [deletedResult, setDeletedResult] = useState<DeleteOlderBackupsResult | null>(null);

  const deleteOlder = useMutation({
    mutationFn: () =>
      api.deleteOlderBackups({
        filenames: notice.localBackups.map((b) => b.filename),
        createFreshBackup,
      }),
    meta: { showsOwnError: true },
    onSuccess: (result) => {
      setDeletedResult(result);
      setConfirmOpen(false);
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.backupOffsite() });
    },
  });

  const localCount = notice.localBackups.length;

  return (
    <output
      aria-label="Backup notice"
      className="block space-y-2 rounded-lg border border-border-subtle bg-surface-card p-3.5 text-xs leading-relaxed text-ink-secondary"
    >
      <div className="flex items-start justify-between gap-3">
        <p className="font-medium text-ink-primary">
          <BidiSentence text={notice.lead} />
        </p>
        <button
          type="button"
          aria-label="Dismiss notice"
          onClick={onDismiss}
          className="shrink-0 rounded p-0.5 text-ink-muted focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {deletedResult ? (
        <p>
          Deleted {countOf(deletedResult.deletedCount, "earlier local backup")}
          {deletedResult.freshBackup ? " and saved a fresh clean backup" : ""}.
        </p>
      ) : localCount > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p>
            {countOf(localCount, "earlier backup")} on this computer still{" "}
            {localCount === 1 ? "has" : "have"} it.
          </p>
          <button
            type="button"
            onClick={() => {
              deleteOlder.reset();
              setConfirmOpen(true);
            }}
            className={`${SECONDARY_BUTTON} text-danger`}
          >
            Delete earlier local backups
          </button>
        </div>
      ) : (
        !notice.offsiteBackupDir && <p>There are no earlier backups on this computer.</p>
      )}

      {notice.offsiteBackupDir && (
        <p>
          Copies in <span className="font-mono text-ink-primary">{notice.offsiteBackupDir}</span>{" "}
          aren't deleted by B4Work — remove those there.
        </p>
      )}

      {confirmOpen && (
        <Dialog
          title="Delete earlier local backups?"
          busy={deleteOlder.isPending}
          onClose={() => setConfirmOpen(false)}
          actions={
            <button
              type="button"
              disabled={deleteOlder.isPending}
              onClick={() => deleteOlder.mutate()}
              className={`${SECONDARY_BUTTON} text-danger`}
            >
              {deleteOlder.isPending ? "Deleting…" : "Delete earlier local backups"}
            </button>
          }
        >
          <p>
            This permanently deletes {countOf(localCount, "earlier backup")} on this computer. It
            can't be undone.
          </p>
          <label className="flex items-center gap-2 text-xs text-ink-primary">
            <input
              type="checkbox"
              checked={createFreshBackup}
              onChange={(e) => setCreateFreshBackup(e.target.checked)}
              className="rounded border-border-strong accent-accent"
            />
            Save a fresh clean backup first
          </label>
          {notice.offsiteBackupDir && (
            <p>
              Copies in{" "}
              <span className="font-mono text-ink-primary">{notice.offsiteBackupDir}</span> aren't
              deleted by B4Work — remove those there.
            </p>
          )}
          {deleteOlder.error && (
            <p role="alert" className="text-danger">
              {deleteOlder.error.message}
            </p>
          )}
        </Dialog>
      )}
    </output>
  );
}
