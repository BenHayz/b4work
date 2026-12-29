import type { BackupInfo, BackupSource, BackupVerifyResult, LastRestore } from "@b4work/contracts";
import { describeCounts } from "@b4work/contracts/words";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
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
  const passwordInputId = useId();
  const [password, setPassword] = useState("");
  const [unlockedPassword, setUnlockedPassword] = useState<string | null>(null);
  const [unlockedVerification, setUnlockedVerification] = useState<BackupVerifyResult | null>(null);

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

  const unlock = useMutation({
    mutationFn: (pw: string) => api.verifyBackup(filename, { ...(locator ?? {}), password: pw }),
    meta: { showsOwnError: true },
    onSuccess: ({ verification }, pw) => {
      setUnlockedVerification(verification);
      if (verification.ok) {
        setUnlockedPassword(pw);
      } else {
        setUnlockedPassword(null);
      }
    },
  });

  const restore = useMutation({
    mutationFn: () => {
      if (unlockedPassword !== null) {
        return api.restoreBackup(filename, { ...(locator ?? {}), password: unlockedPassword });
      }
      return locator ? api.restoreBackup(filename, locator) : api.restoreBackup(filename);
    },
    meta: { showsOwnError: true },
    // Everything on the page is about the old data
    onSuccess: ({ restore: restored }) => {
      if (props.onRestored) props.onRestored(restored);
      else window.location.reload();
    },
  });

  const verification = unlockedVerification ?? check.data?.verification;
  const needsPassword = Boolean(verification && !verification.ok && verification.passwordRequired);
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
      ) : needsPassword ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (password && !unlock.isPending) unlock.mutate(password);
          }}
          className="space-y-3"
        >
          <p>
            {computerName ? `From ${computerName}. ` : ""}
            This backup is encrypted. Enter the password you chose for it to check and restore it.
          </p>
          <div className="flex flex-wrap gap-2">
            <input
              id={passwordInputId}
              type="password"
              aria-label="Backup password"
              autoComplete="current-password"
              value={password}
              disabled={unlock.isPending}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Backup password"
              className="min-w-0 flex-1 basis-48 rounded-md border border-border-subtle bg-surface-base px-3 py-1.5 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent"
            />
            <button
              type="submit"
              disabled={!password || unlock.isPending}
              className={SECONDARY_BUTTON}
            >
              {unlock.isPending ? "Checking…" : "Unlock backup"}
            </button>
          </div>
          {verification?.wrongPassword && (
            <p role="alert" className="text-danger">
              {verification.errors.join("; ") || "Wrong password."}
            </p>
          )}
          {unlock.error && (
            <p role="alert" className="text-danger">
              {unlock.error.message}
            </p>
          )}
        </form>
      ) : !verification?.ok ? (
        <p role="alert" className="text-danger">
          This backup can't be used:{" "}
          {verification?.errors.join("; ") ?? check.error?.message ?? "it could not be checked"}
        </p>
      ) : (
        <>
          <p>
            {computerName ? `From ${computerName}. ` : ""}
            {verification.encrypted ? "Encrypted backup. " : ""}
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
