import type { BackupInfo, BackupSource, BackupVerifyResult, LastRestore } from "@b4work/contracts";
import { describeCounts } from "@b4work/contracts/words";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { PRIMARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { backupLocationKey } from "./BrowseBackupsPanel.tsx";

/** Says what is in a backup before everything goes back to it. */
export function RestoreBackupDialog(props: {
  backup: BackupInfo;
  moment?: string;
  browseDir?: string;
  onRestored?: (restore: LastRestore) => void;
  onClose: () => void;
}) {
  const { filename, createdAt, computerName, source } = props.backup;
  const label = props.moment ?? formatMoment(createdAt);
  const effectiveSource: BackupSource | undefined = props.browseDir ? "folder" : source;
  const hasLocator = Boolean(
    effectiveSource !== undefined || computerName !== undefined || props.browseDir,
  );
  const explicitComputerName =
    computerName !== undefined
      ? computerName
      : effectiveSource === "offsite" || effectiveSource === "folder"
        ? null
        : undefined;
  const locator = hasLocator
    ? {
        ...(effectiveSource ? { source: effectiveSource } : {}),
        ...(explicitComputerName !== undefined ? { computerName: explicitComputerName } : {}),
        ...(props.browseDir ? { dir: props.browseDir } : {}),
      }
    : undefined;
  const checkKey = backupLocationKey(props.backup, props.browseDir);

  const check = useQuery({
    queryKey: queryKeys.backupCheck(checkKey),
    queryFn: () => (locator ? api.verifyBackup(filename, locator) : api.verifyBackup(filename)),
  });
  const restore = useMutation({
    mutationFn: () =>
      locator ? api.restoreBackup(filename, locator) : api.restoreBackup(filename),
    meta: { showsOwnError: true },
    // Everything on the page is about the old data
    onSuccess: ({ restore: restored }) => {
      if (props.onRestored) props.onRestored(restored);
      else window.location.reload();
    },
  });
  const verification = check.data?.verification;
  const busy = restore.isPending || restore.isSuccess;

  return (
    <Dialog
      title={`Go back to ${label}?`}
      busy={busy}
      onClose={props.onClose}
      actions={
        <button
          type="button"
          disabled={!verification?.ok || busy}
          onClick={() => restore.mutate()}
          className={PRIMARY_BUTTON}
        >
          {busy ? "Restoring…" : "Restore this backup"}
        </button>
      }
    >
      {check.isPending ? (
        <p>Checking the backup…</p>
      ) : !verification?.ok ? (
        <p role="alert" className="text-danger">
          This backup can't be used:{" "}
          {verification?.errors.join("; ") ?? check.error?.message ?? "it could not be checked"}
        </p>
      ) : (
        <>
          <p>
            {computerName ? `From ${computerName}. ` : ""}
            This backup has {describeContents(verification.counts)}.
          </p>
          <p>
            Everything goes back to how it was then, also for your agents. What you have now is
            saved first, so you can come back to it.
          </p>
        </>
      )}
      {restore.error && (
        <p role="alert" className="text-danger">
          {restore.error.message}
        </p>
      )}
    </Dialog>
  );
}

function describeContents(counts: BackupVerifyResult["counts"]): string {
  return (
    describeCounts([
      [counts.spaces, "Space"],
      [counts.items, "item"],
      [counts.pages, "page"],
      [counts.habits, "habit"],
    ]) || "nothing in it"
  );
}
