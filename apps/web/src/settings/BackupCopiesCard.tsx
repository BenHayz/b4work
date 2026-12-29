import type {
  BackupEncryptionMigrationResult,
  BackupExistingCopiesAction,
  BackupOffsiteCopyProgress,
  BackupOffsiteStatus,
} from "@b4work/contracts";
import { countOf, describeCounts, formatByteSize } from "@b4work/contracts/words";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderOpen, Lock } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useToast } from "../lib/toast.tsx";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { LoadError } from "../ui/LoadError.tsx";
import { SettingsCard } from "./SettingsCard.tsx";

const MIN_PASSWORD_LENGTH = 8;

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

function describeEncryptionSuccess(
  migration: BackupEncryptionMigrationResult | null,
  copiedBackups: number,
  copiedFiles: number,
): string {
  const parts: string[] = ["Encryption is on."];
  if (migration) {
    const encrypted = describeAmount(migration.encryptedBackups, migration.encryptedFiles);
    const deleted = describeAmount(migration.deletedBackups, migration.deletedFiles);
    if (encrypted) parts.push(`Encrypted ${encrypted}.`);
    if (deleted) parts.push(`Deleted ${deleted} that weren't encrypted.`);
  }
  const newlyCopied = describeAmount(copiedBackups, copiedFiles);
  if (newlyCopied) parts.push(`Copied ${newlyCopied}.`);
  return parts.join(" ");
}

function useCopyNow() {
  const queryClient = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: async (input?: {
      dir: string;
      computerName?: string;
      disableEncryption?: boolean;
    }) => {
      if (input?.disableEncryption) {
        const { offsite } = await api.disableBackupEncryption();
        queryClient.setQueryData(queryKeys.backupOffsite(), { offsite });
      }
      const syncInput = input
        ? {
            dir: input.dir,
            ...(input.computerName ? { computerName: input.computerName } : {}),
          }
        : undefined;
      return api.syncBackupOffsite(syncInput);
    },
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
  const encryptEnabled = Boolean(config.encrypt);
  const keyMissing = encryptEnabled && offsite.encryptionKeyPresent === false;
  const queryClient = useQueryClient();
  const toast = useToast();
  const copyNow = useCopyNow();
  const nameId = useId();
  const [computerName, setComputerName] = useState(config.computerName ?? "");
  const [encryptionDialog, setEncryptionDialog] = useState<"enable" | "disable" | null>(null);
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
        {keyMissing ? (
          <p className="mt-1 text-warning">
            Encryption is on, but the encryption key on this computer is missing. Set a password
            again or turn encryption off.
          </p>
        ) : encryptEnabled ? (
          <p className="mt-1 flex items-center gap-1.5 text-ink-secondary">
            <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>
              Copies in this folder are encrypted. Backups on this computer stay unencrypted.
            </span>
          </p>
        ) : (
          <p className="mt-1 text-ink-secondary">
            Copies in this folder aren't encrypted, so use a folder that only you can open.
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
      <div className="space-y-2">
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
        <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-primary">
          <input
            type="checkbox"
            checked={encryptEnabled}
            disabled={busy}
            onChange={(e) => setEncryptionDialog(e.target.checked ? "enable" : "disable")}
            className="h-3.5 w-3.5 accent-accent"
          />
          Encrypt the copies
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => copyNow.mutate(undefined)}
          className={SECONDARY_BUTTON}
        >
          {isCopying ? "Copying…" : "Copy now"}
        </button>
        {keyMissing && (
          <button
            type="button"
            disabled={busy}
            onClick={() => setEncryptionDialog("enable")}
            className={PRIMARY_BUTTON}
          >
            Set password again…
          </button>
        )}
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

      {encryptionDialog === "enable" && (
        <EnableEncryptionDialog onClose={() => setEncryptionDialog(null)} />
      )}
      {encryptionDialog === "disable" && (
        <DisableEncryptionDialog onClose={() => setEncryptionDialog(null)} />
      )}
    </>
  );
}

function EnableEncryptionDialog(props: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const passwordId = useId();
  const confirmId = useId();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [existingCopies, setExistingCopies] = useState<BackupExistingCopiesAction>("encrypt");

  const inspect = useQuery({
    queryKey: ["backups", "offsite", "unencrypted-inspect"],
    queryFn: () => api.inspectUnencryptedOffsite(),
    gcTime: 0,
    staleTime: 0,
  });

  const enable = useMutation({
    mutationFn: () =>
      api.enableBackupEncryption({
        password,
        existingCopies: hasUnencrypted ? existingCopies : undefined,
      }),
    meta: { showsOwnError: true },
    onSuccess: ({ offsite, migration, result }) => {
      queryClient.setQueryData(queryKeys.backupOffsite(), { offsite });
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups(), exact: true });
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
      const problem = result?.failed[0] ?? migration?.failed[0];
      toast.push(
        problem
          ? {
              tone: "error",
              message: `Encryption is on, but some files failed: ${problem.error}`,
            }
          : {
              tone: "success",
              message: describeEncryptionSuccess(
                migration,
                result?.copied.length ?? 0,
                result?.copiedFiles ?? 0,
              ),
            },
      );
      props.onClose();
    },
  });

  const unencryptedBackups = inspect.data?.unencryptedBackups ?? 0;
  const unencryptedFiles = inspect.data?.unencryptedFiles ?? 0;
  const hasUnencrypted = unencryptedBackups > 0 || unencryptedFiles > 0;
  const tooShort = password.length > 0 && password.length < MIN_PASSWORD_LENGTH;
  const mismatch = confirm.length > 0 && password !== confirm;
  const canSubmit =
    password.length >= MIN_PASSWORD_LENGTH &&
    password === confirm &&
    inspect.isSuccess &&
    !enable.isPending;

  return (
    <Dialog
      title="Encrypt the copies"
      busy={enable.isPending}
      onClose={props.onClose}
      actions={
        <button
          type="button"
          disabled={!canSubmit}
          onClick={() => enable.mutate()}
          className={PRIMARY_BUTTON}
        >
          {enable.isPending ? "Encrypting…" : "Encrypt copies"}
        </button>
      }
    >
      <p>
        Without this password, there is no way back. B4Work doesn't save your password and can't
        recover it — write it down or save it in a password manager.
      </p>
      <p>
        Only the copies in your other folder are encrypted (including pictures, files, and their
        names). Backups on this computer stay as they are, so going back to one here never asks for
        a password.
      </p>

      <div className="space-y-2.5 pt-1">
        <div>
          <label htmlFor={passwordId} className="block text-xs text-ink-secondary">
            Password
          </label>
          <input
            id={passwordId}
            type="password"
            autoComplete="new-password"
            value={password}
            disabled={enable.isPending}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
            className="mt-1 block w-full rounded-md border border-border-subtle bg-surface-base px-3 py-1.5 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent"
          />
          {tooShort && (
            <p className="mt-1 text-xs text-warning">
              Use at least {MIN_PASSWORD_LENGTH} characters.
            </p>
          )}
        </div>
        <div>
          <label htmlFor={confirmId} className="block text-xs text-ink-secondary">
            Confirm password
          </label>
          <input
            id={confirmId}
            type="password"
            autoComplete="new-password"
            value={confirm}
            disabled={enable.isPending}
            onChange={(e) => setConfirm(e.target.value)}
            className="mt-1 block w-full rounded-md border border-border-subtle bg-surface-base px-3 py-1.5 text-xs text-ink-primary focus-visible:outline-hidden focus-visible:border-accent"
          />
          {mismatch && <p className="mt-1 text-xs text-warning">The two passwords don't match.</p>}
        </div>
      </div>

      {inspect.isPending && (
        <p className="text-xs text-ink-secondary">Checking existing copies in this folder…</p>
      )}

      {inspect.isError && (
        <LoadError
          message="Could not check existing copies in this folder."
          onRetry={() => void inspect.refetch()}
        />
      )}

      {inspect.isSuccess && hasUnencrypted && (
        <fieldset className="space-y-2 rounded-md border border-border-subtle bg-surface-card p-3">
          <legend className="px-1 text-xs font-medium text-ink-primary">
            Existing unencrypted copies ({describeAmount(unencryptedBackups, unencryptedFiles)})
          </legend>
          <label className="flex cursor-pointer items-start gap-2 text-xs text-ink-primary">
            <input
              type="radio"
              name="existing-copies"
              value="encrypt"
              checked={existingCopies === "encrypt"}
              disabled={enable.isPending}
              onChange={() => setExistingCopies("encrypt")}
              className="mt-0.5 h-3.5 w-3.5 accent-accent"
            />
            <span>
              <span className="block font-medium">Encrypt the existing copies too</span>
              <span className="block text-ink-secondary">
                Replaces each unencrypted backup and file with an encrypted one.
              </span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-2 text-xs text-ink-primary">
            <input
              type="radio"
              name="existing-copies"
              value="delete"
              checked={existingCopies === "delete"}
              disabled={enable.isPending}
              onChange={() => setExistingCopies("delete")}
              className="mt-0.5 h-3.5 w-3.5 accent-accent"
            />
            <span>
              <span className="block font-medium">Delete the unencrypted copies</span>
              <span className="block text-ink-secondary">
                Removes the unencrypted copies and saves fresh encrypted copies of what is on this
                computer.
              </span>
            </span>
          </label>
          <p className="pt-1 text-xs text-ink-secondary">
            In a cloud drive, deleted files often stay in the drive's trash for a few weeks. Empty
            the drive's trash if you want them gone right away.
          </p>
        </fieldset>
      )}

      {enable.error && (
        <p role="alert" className="text-xs text-danger">
          {enable.error.message}
        </p>
      )}
    </Dialog>
  );
}

function DisableEncryptionDialog(props: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const disable = useMutation({
    mutationFn: () => api.disableBackupEncryption(),
    meta: { showsOwnError: true },
    onSuccess: ({ offsite }) => {
      queryClient.setQueryData(queryKeys.backupOffsite(), { offsite });
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
      toast.push({
        tone: "info",
        message:
          "Turned off encryption for new copies. Existing encrypted copies stay as they are.",
      });
      props.onClose();
    },
  });

  return (
    <Dialog
      title="Turn off backup encryption?"
      busy={disable.isPending}
      onClose={props.onClose}
      actions={
        <button
          type="button"
          disabled={disable.isPending}
          onClick={() => disable.mutate()}
          className={PRIMARY_BUTTON}
        >
          {disable.isPending ? "Turning off…" : "Turn off encryption"}
        </button>
      }
    >
      <p>
        New copies in your other folder won't be encrypted, so anyone who can open that folder can
        read them.
      </p>
      <p>
        Copies that are already encrypted stay in the folder. You will still need your password to
        restore them.
      </p>
      {disable.error && (
        <p role="alert" className="text-xs text-danger">
          {disable.error.message}
        </p>
      )}
    </Dialog>
  );
}

function ChooseFolder(props: {
  offsite: BackupOffsiteStatus;
  totalFilesBytes?: number;
  onDone: () => void;
}) {
  const { config, destinations, canPickFolder } = props.offsite;
  const queryClient = useQueryClient();
  const toast = useToast();
  const passwordId = useId();
  const confirmId = useId();
  const [dir, setDir] = useState(config.dir ?? "");
  const [computerName, setComputerName] = useState(config.computerName ?? "");
  const [encrypt, setEncrypt] = useState(Boolean(config.encrypt));
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const alreadyHasKey = Boolean(config.encrypt && props.offsite.encryptionKeyPresent);
  const needsNewPassword = encrypt && !alreadyHasKey;

  const copyNow = useCopyNow();
  const enableAndCopy = useMutation({
    mutationFn: (input: { password: string; dir: string; computerName?: string }) =>
      api.enableBackupEncryption(input),
    onSuccess: ({ offsite, result }) => {
      queryClient.setQueryData(queryKeys.backupOffsite(), { offsite });
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
      const problem = result?.failed[0];
      const amount = describeAmount(result?.copied.length ?? 0, result?.copiedFiles ?? 0);
      toast.push(
        problem
          ? { tone: "error", message: `Copied ${amount || "nothing"}. Failed: ${problem.error}` }
          : result?.createdFolder
            ? {
                tone: "success",
                message: amount
                  ? `Created the folder and copied ${amount} (encrypted)`
                  : "Created the folder with encryption on",
              }
            : {
                tone: "success",
                message: amount
                  ? `Copied ${amount} (encrypted)`
                  : "Encryption is on. Everything was already there",
              },
      );
      props.onDone();
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.backupOffsite() });
    },
  });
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

  const busy = copyNow.isPending || enableAndCopy.isPending;
  const tooShort = needsNewPassword && password.length > 0 && password.length < MIN_PASSWORD_LENGTH;
  const mismatch = needsNewPassword && confirm.length > 0 && password !== confirm;
  const passwordReady =
    !needsNewPassword || (password.length >= MIN_PASSWORD_LENGTH && password === confirm);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const trimmedName = computerName.trim();
        const initialName = (config.computerName ?? "").trim();
        const nextName = trimmedName && trimmedName !== initialName ? trimmedName : undefined;
        if (needsNewPassword) {
          enableAndCopy.mutate({
            password,
            dir: dir.trim(),
            ...(nextName ? { computerName: nextName } : {}),
          });
          return;
        }
        const payload: { dir: string; computerName?: string; disableEncryption?: boolean } = {
          dir: dir.trim(),
        };
        if (nextName) {
          payload.computerName = nextName;
        }
        if (config.encrypt && !encrypt) {
          payload.disableEncryption = true;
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
      <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-primary">
        <input
          type="checkbox"
          checked={encrypt}
          disabled={busy || alreadyHasKey}
          onChange={(e) => setEncrypt(e.target.checked)}
          className="h-3.5 w-3.5 accent-accent"
        />
        Encrypt the copies
      </label>
      {needsNewPassword ? (
        <div className="space-y-2.5 rounded-md border border-border-subtle bg-surface-card p-3">
          <p className="text-xs text-ink-secondary">
            Without this password, there is no way back. Write it down or save it in a password
            manager. Local backups on this computer stay unencrypted.
          </p>
          <div>
            <label htmlFor={passwordId} className="block text-xs text-ink-secondary">
              Password
            </label>
            <input
              id={passwordId}
              type="password"
              autoComplete="new-password"
              value={password}
              disabled={busy}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
              className="mt-1 block w-full rounded-md border border-border-subtle bg-surface-base px-3 py-1.5 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent"
            />
            {tooShort && (
              <p className="mt-1 text-xs text-warning">
                Use at least {MIN_PASSWORD_LENGTH} characters.
              </p>
            )}
          </div>
          <div>
            <label htmlFor={confirmId} className="block text-xs text-ink-secondary">
              Confirm password
            </label>
            <input
              id={confirmId}
              type="password"
              autoComplete="new-password"
              value={confirm}
              disabled={busy}
              onChange={(e) => setConfirm(e.target.value)}
              className="mt-1 block w-full rounded-md border border-border-subtle bg-surface-base px-3 py-1.5 text-xs text-ink-primary focus-visible:outline-hidden focus-visible:border-accent"
            />
            {mismatch && (
              <p className="mt-1 text-xs text-warning">The two passwords don't match.</p>
            )}
          </div>
        </div>
      ) : alreadyHasKey ? (
        <p className="text-xs text-ink-secondary">
          Copies in this folder will be encrypted with your saved backup key.
        </p>
      ) : (
        <p className="text-xs text-ink-secondary">
          Backups aren't encrypted, so use a folder that only you can open.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={!dir.trim() || !passwordReady || busy}
          className={PRIMARY_BUTTON}
        >
          {busy ? "Copying…" : "Save and copy now"}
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
