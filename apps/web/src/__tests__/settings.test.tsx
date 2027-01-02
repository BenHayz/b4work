import type {
  BackupOffsiteStatus,
  BackupVerifyResult,
  BootstrapPayload,
  BrowserAccessSettings,
  FileStorageSummary,
  ModuleConfigRecord,
  ModuleId,
  ScheduledRoutine,
  WorkspaceImportPreview,
} from "@b4work/contracts";
import { ONBOARDING_PRESETS, resolveEffectiveModules } from "@b4work/modules";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { SettingsView } from "../settings/SettingsView.tsx";
import type { SettingsSectionId } from "../settings/sections.ts";
import { connectionIdForT3Model } from "../settings/T3Card.tsx";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  Link: (props: {
    children: ReactNode;
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string | undefined>;
  }) => {
    const pathname = props.to.replace(/\$(\w+)/g, (_match, name) => props.params?.[name] ?? "");
    const entries = Object.entries(props.search ?? {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    );
    const qs = entries.length > 0 ? `?${new URLSearchParams(entries).toString()}` : "";
    return <a href={`${pathname}${qs}`}>{props.children}</a>;
  },
}));

const DRIVE = "/Users/alex/Library/CloudStorage/GoogleDrive/My Drive/B4Work Backups";
const at = (day: number, hour: number) => new Date(2026, 11, day, hour).toISOString();

const routine = (overrides: Partial<ScheduledRoutine>): ScheduledRoutine => ({
  id: "routine-daily-backup",
  kind: "daily_backup",
  name: "Daily backup",
  description: "Saves everything, and keeps the last 14 days.",
  enabled: true,
  cadence: "daily",
  config: {},
  lastRunAt: null,
  lastStatus: null,
  lastSummary: null,
  createdAt: at(1, 9),
  updatedAt: at(1, 9),
  ...overrides,
});

const offsite = (overrides: Partial<BackupOffsiteStatus> = {}): BackupOffsiteStatus => ({
  config: { dir: null, autoCopy: true, lastSyncedAt: null, lastError: null },
  destinations: [
    { id: "drive", kind: "google_drive", label: "Google Drive", path: DRIVE, available: true },
  ],
  syncedFilenames: [],
  onlyOffsite: [],
  totalLocalCount: 2,
  syncedCount: 0,
  totalFiles: 0,
  syncedFiles: 0,
  destinationAccessible: false,
  canPickFolder: false,
  ...overrides,
});

const verified = (overrides: Partial<BackupVerifyResult> = {}): BackupVerifyResult => ({
  ok: true,
  filePath: "/backups/b4work-2026-12-21-080000.sqlite",
  sizeBytes: 480_000,
  integrityOk: true,
  foreignKeysOk: true,
  fts5Ok: true,
  schemaValid: true,
  counts: {
    spaces: 1,
    items: 14,
    pages: 5,
    habits: 0,
    cycles: 1,
    standingOrders: 0,
    focusSessions: 2,
    events: 40,
  },
  errors: [],
  ...overrides,
});

const fileStorage = (overrides: Partial<FileStorageSummary> = {}): FileStorageSummary => ({
  databaseSizeBytes: 12 * 1024 * 1024,
  fileCount: 0,
  totalBytes: 0,
  unusedCount: 0,
  unusedBytes: 0,
  recentUnusedCount: 0,
  recentUnusedBytes: 0,
  unusedMinAgeDays: 30,
  offsiteBackupDir: null,
  files: [],
  ...overrides,
});

function openSettings(
  sectionId: SettingsSectionId,
  modules = resolveEffectiveModules([]),
  overrides: Partial<BootstrapPayload> = {},
  handlers: {
    onOpenItem?: (itemId: string) => void;
    onOpenPage?: (pageId: string, spaceId?: string | null) => void;
  } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const bootstrap = {
    modules,
    presets: ONBOARDING_PRESETS,
    spaces: [{ space: { id: "garden", name: "Garden" } }],
    ...overrides,
  } as unknown as BootstrapPayload;
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <SettingsView
          bootstrap={bootstrap}
          sectionId={sectionId}
          onOpenItem={handlers.onOpenItem}
          onOpenPage={handlers.onOpenPage}
        />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("Settings", () => {
  let reload: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    vi.spyOn(api, "listRoutines").mockResolvedValue({ routines: [routine({})], runs: [] });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("Backups", () => {
    beforeEach(() => {
      vi.spyOn(api, "getBackupOffsite").mockResolvedValue({ offsite: offsite() });
      vi.spyOn(api, "getFileStorage").mockResolvedValue({ storage: fileStorage() });
      vi.spyOn(api, "listBackups").mockResolvedValue({
        backups: [
          { filename: "today.sqlite", sizeBytes: 480_000, createdAt: at(22, 8) },
          { filename: "yesterday.sqlite", sizeBytes: 3_145_728, createdAt: at(21, 8) },
        ],
        lastRestore: null,
      });
    });

    it("says what is in a backup before going back to it, and then shows the restored data", async () => {
      vi.spyOn(api, "verifyBackup").mockResolvedValue({ verification: verified() });
      const restore = vi.spyOn(api, "restoreBackup").mockResolvedValue({
        restore: { at: at(22, 12), backupFilename: "yesterday.sqlite", safetyCopyFilename: null },
        counts: verified().counts,
      });
      openSettings("backups");

      const moment = formatMoment(at(21, 8));
      fireEvent.click(
        await screen.findByRole("button", { name: `Restore the backup from ${moment}` }),
      );
      const dialog = within(screen.getByRole("dialog", { name: `Go back to ${moment}?` }));
      await dialog.findByText("This backup has 1 Space, 14 items, and 5 pages.");
      expect(restore).not.toHaveBeenCalled();
      fireEvent.click(dialog.getByRole("button", { name: "Restore this backup" }));
      await waitFor(() => expect(reload).toHaveBeenCalledOnce());
      expect(restore).toHaveBeenCalledWith("yesterday.sqlite");
    });

    it("does not go back to a damaged backup, and stays open when it goes wrong", async () => {
      const verify = vi.spyOn(api, "verifyBackup").mockResolvedValue({
        verification: verified({ ok: false, errors: ["file is not a database"] }),
      });
      vi.spyOn(api, "restoreBackup").mockRejectedValue(new Error("There is not enough space"));
      openSettings("backups");
      const buttonFor = (day: string) =>
        screen.findByRole("button", { name: new RegExp(`^Restore the backup from ${day}`) });

      fireEvent.click(await buttonFor("Today"));
      expect((await screen.findByRole("alert")).textContent).toContain("file is not a database");
      const confirm = () =>
        screen.getByRole<HTMLButtonElement>("button", { name: "Restore this backup" });
      expect(confirm().disabled).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      verify.mockResolvedValue({ verification: verified() });
      fireEvent.click(await buttonFor("Yesterday"));
      await waitFor(() => expect(confirm().disabled).toBe(false));
      fireEvent.click(confirm());
      await screen.findByText("There is not enough space");
      expect(confirm().disabled).toBe(false);
      expect(reload).not.toHaveBeenCalled();
    });

    it("copies the backups to a cloud drive found on this computer", async () => {
      const copy = vi.spyOn(api, "syncBackupOffsite").mockResolvedValue({
        result: {
          targetDir: DRIVE,
          copied: ["today.sqlite", "yesterday.sqlite"],
          skipped: [],
          copiedFiles: 1,
          failed: [],
          syncedAt: at(22, 12),
        },
        offsite: offsite({
          config: { dir: DRIVE, autoCopy: true, lastSyncedAt: at(22, 12), lastError: null },
          syncedFilenames: ["today.sqlite", "yesterday.sqlite"],
          syncedCount: 2,
          totalFiles: 13,
          syncedFiles: 13,
          destinationAccessible: true,
        }),
      });
      openSettings("backups");

      fireEvent.click(await screen.findByRole("button", { name: "Google Drive" }));
      expect(screen.getByLabelText<HTMLInputElement>("Folder for copies").value).toBe(DRIVE);
      fireEvent.click(screen.getByRole("button", { name: "Save and copy now" }));
      await screen.findByText("Copied 2 backups and 1 file");
      expect(copy).toHaveBeenCalledWith({ dir: DRIVE });
      expect(screen.getByText(/^2 backups and 13 files copied · last copied: Today/)).toBeTruthy();
      expect(screen.getAllByText(/Copied to your other folder/)).toHaveLength(2);
    });

    it("also lists backups that only the other folder has, such as those of an old computer", async () => {
      vi.mocked(api.listBackups).mockResolvedValue({
        backups: [],
        lastRestore: {
          at: at(22, 10),
          backupFilename: "old.sqlite",
          safetyCopyFilename: "b4work-pre-restore-1.sqlite",
          failedFiles: 3,
        },
      });
      vi.mocked(api.getBackupOffsite).mockResolvedValue({
        offsite: offsite({
          config: { dir: DRIVE, autoCopy: true, lastSyncedAt: null, lastError: null },
          onlyOffsite: [{ filename: "old.sqlite", sizeBytes: 480_000, createdAt: at(3, 8) }],
          destinationAccessible: true,
        }),
      });
      openSettings("backups");

      await screen.findByText(/Only in your other folder/);
      const { textContent } = screen.getByText(/^Last restore: Today/);
      expect(textContent).toContain(`to the backup from ${formatMoment(at(3, 8))}.`);
      expect(textContent).toContain("3 files could not be read from your other folder.");
    });

    it("says when a new folder was created, and shows the real error when a folder is gone", async () => {
      vi.spyOn(api, "syncBackupOffsite").mockResolvedValue({
        result: {
          targetDir: DRIVE,
          copied: ["today.sqlite"],
          skipped: [],
          copiedFiles: 0,
          failed: [],
          syncedAt: at(22, 12),
          createdFolder: true,
        },
        offsite: offsite({
          config: {
            dir: DRIVE,
            autoCopy: true,
            lastSyncedAt: at(22, 12),
            lastError: "The folder for backup copies is gone.",
          },
          destinationAccessible: false,
        }),
      });
      openSettings("backups");

      fireEvent.click(await screen.findByRole("button", { name: "Google Drive" }));
      fireEvent.click(screen.getByRole("button", { name: "Save and copy now" }));
      await screen.findByText("Created the folder and copied 1 backup");
      await screen.findByText("The folder for backup copies is gone.");
    });

    it("shows seconds when two backups share a minute, and deletes a local backup after confirmation", async () => {
      const t1 = new Date(2026, 11, 22, 15, 59, 10).toISOString();
      const t2 = new Date(2026, 11, 22, 15, 59, 45).toISOString();
      const offsiteOnly = new Date(2026, 11, 20, 8, 0, 0).toISOString();
      vi.mocked(api.listBackups).mockResolvedValue({
        backups: [
          { filename: "b4work-2026-12-22-155945.sqlite", sizeBytes: 600_000, createdAt: t2 },
          { filename: "b4work-2026-12-22-155910.sqlite", sizeBytes: 600_000, createdAt: t1 },
        ],
        lastRestore: {
          at: at(22, 16),
          backupFilename: "b4work-2026-12-22-155910.sqlite",
          safetyCopyFilename: null,
        },
      });
      vi.mocked(api.getBackupOffsite).mockResolvedValue({
        offsite: offsite({
          config: { dir: DRIVE, autoCopy: true, lastSyncedAt: t2, lastError: null },
          syncedFilenames: ["b4work-2026-12-22-155945.sqlite"],
          onlyOffsite: [
            {
              filename: "b4work-2026-12-20-080000.sqlite",
              sizeBytes: 500_000,
              createdAt: offsiteOnly,
            },
          ],
          destinationAccessible: true,
        }),
      });
      const del = vi
        .spyOn(api, "deleteBackup")
        .mockResolvedValue({ deleted: true, filename: "b4work-2026-12-22-155945.sqlite" });
      openSettings("backups");

      const m1 = formatMoment(t1, { seconds: true });
      const m2 = formatMoment(t2, { seconds: true });
      expect(await screen.findByText(m1)).toBeTruthy();
      expect(screen.getByText(m2)).toBeTruthy();
      expect(screen.getByText(/^Last restore:/).textContent).toContain(`to the backup from ${m1}.`);

      // Off-site-only backup has no Delete button
      expect(
        screen.queryByRole("button", {
          name: `Delete the backup from ${formatMoment(offsiteOnly)}`,
        }),
      ).toBeNull();

      // Deleting a local backup asks for confirmation first, notes off-site copy stays, then calls API
      fireEvent.click(screen.getByRole("button", { name: `Delete the backup from ${m2}` }));
      const dialog = within(screen.getByRole("dialog", { name: `Delete the backup from ${m2}?` }));
      expect(dialog.getByText("The copy in your other folder stays there.")).toBeTruthy();
      expect(del).not.toHaveBeenCalled();
      fireEvent.click(dialog.getByRole("button", { name: "Delete backup" }));
      await waitFor(() => expect(del).toHaveBeenCalledWith("b4work-2026-12-22-155945.sqlite"));
      await screen.findByText(`Deleted the backup from ${m2}`);
    });

    it("marks empty and invalid files as not a backup with Delete only, skips them for Last backup, and explains 14-day pre-restore retention", async () => {
      const emptyAt = at(22, 9);
      const invalidAt = at(22, 8);
      const validAt = at(21, 8);
      vi.mocked(api.listBackups).mockResolvedValue({
        backups: [
          {
            filename: "b4work-2026-12-22-090000.sqlite",
            sizeBytes: 0,
            createdAt: emptyAt,
            invalidReason: "empty",
          },
          {
            filename: "b4work-2026-12-22-080000.sqlite",
            sizeBytes: 2048,
            createdAt: invalidAt,
            invalidReason: "invalid",
          },
          {
            filename: "b4work-2026-12-21-080000.sqlite",
            sizeBytes: 480_000,
            createdAt: validAt,
          },
        ],
        lastRestore: null,
      });
      openSettings("backups");

      // Last backup MUST point to the valid backup (Yesterday), NOT today's empty or invalid file!
      expect(await screen.findByText(`Last backup: ${formatMoment(validAt)}`)).toBeTruthy();
      expect(
        screen.getByText(/Those copies are kept for 14 days, however many there are\./),
      ).toBeTruthy();

      expect(screen.getByText("Empty file, not a backup")).toBeTruthy();
      expect(screen.getByText(/Invalid file, not a backup/)).toBeTruthy();

      // Empty and invalid files MUST have Delete only (no Restore button)
      expect(
        screen.queryByRole("button", { name: `Restore the backup from ${formatMoment(emptyAt)}` }),
      ).toBeNull();
      expect(
        screen.queryByRole("button", {
          name: `Restore the backup from ${formatMoment(invalidAt)}`,
        }),
      ).toBeNull();
      expect(
        screen.getByRole("button", { name: `Delete the backup from ${formatMoment(emptyAt)}` }),
      ).toBeTruthy();
      expect(
        screen.getByRole("button", { name: `Delete the backup from ${formatMoment(invalidAt)}` }),
      ).toBeTruthy();
      expect(
        screen.getByRole("button", { name: `Restore the backup from ${formatMoment(validAt)}` }),
      ).toBeTruthy();
    });

    it("surfaces plain-language error messages when Back up now fails", async () => {
      vi.spyOn(api, "createBackup").mockRejectedValue(
        new Error("Could not save the backup: the disk is full."),
      );
      openSettings("backups");
      fireEvent.click(await screen.findByRole("button", { name: "Back up now" }));
      expect(await screen.findByText("Could not save the backup: the disk is full.")).toBeTruthy();
    });

    it("states that copies are kept until deleted, lets you rename this computer, and labels remote computer rows without filename collision", async () => {
      const sameTime = new Date(2026, 11, 25, 21, 29, 35).toISOString();
      const sharedFilename = "b4work-2026-12-25-212935.sqlite";
      vi.mocked(api.listBackups).mockResolvedValue({
        backups: [
          {
            filename: sharedFilename,
            sizeBytes: 504_000,
            createdAt: sameTime,
            source: "local",
            locationKey: `local:${sharedFilename}`,
          },
        ],
        lastRestore: null,
      });
      vi.mocked(api.getBackupOffsite).mockResolvedValue({
        offsite: offsite({
          config: {
            dir: DRIVE,
            autoCopy: true,
            computerName: "Alex's new laptop",
            lastSyncedAt: sameTime,
            lastError: null,
          },
          syncedFilenames: [sharedFilename],
          onlyOffsite: [
            {
              filename: sharedFilename,
              sizeBytes: 872_000,
              createdAt: sameTime,
              computerName: "Alex's old laptop",
              source: "offsite",
              locationKey: `offsite:Alex's old laptop/${sharedFilename}`,
            },
          ],
          destinationAccessible: true,
        }),
      });
      const updateOffsite = vi.spyOn(api, "updateBackupOffsite").mockResolvedValue({
        offsite: offsite({
          config: {
            dir: DRIVE,
            autoCopy: true,
            computerName: "Alex's studio Mac",
            lastSyncedAt: sameTime,
            lastError: null,
          },
          onlyOffsite: [
            {
              filename: sharedFilename,
              sizeBytes: 872_000,
              createdAt: sameTime,
              computerName: "Alex's old laptop",
              source: "offsite",
              locationKey: `offsite:Alex's old laptop/${sharedFilename}`,
            },
          ],
          destinationAccessible: true,
        }),
      });
      const verify = vi.spyOn(api, "verifyBackup").mockResolvedValue({ verification: verified() });
      const restore = vi.spyOn(api, "restoreBackup").mockResolvedValue({
        restore: {
          at: at(25, 22),
          backupFilename: sharedFilename,
          backupComputerName: "Alex's old laptop",
          safetyCopyFilename: null,
        },
        counts: verified().counts,
      });

      openSettings("backups");

      // Retention notice on BackupCopiesCard
      expect(await screen.findByText(/Copies there are kept until you delete them\./)).toBeTruthy();
      expect(screen.getByText("Alex's new laptop")).toBeTruthy();

      // Rename computer name
      const nameInput = screen.getByRole("textbox", { name: "Name for this computer" });
      fireEvent.change(nameInput, { target: { value: "Alex's studio Mac" } });
      fireEvent.click(screen.getByRole("button", { name: "Save name" }));
      await waitFor(() =>
        expect(updateOffsite).toHaveBeenCalledWith({ computerName: "Alex's studio Mac" }),
      );

      // Remote computer row is clearly labeled and restores with its computerName locator
      expect(screen.getByText(/From Alex's old laptop/)).toBeTruthy();
      const moment = formatMoment(sameTime, { seconds: true });
      fireEvent.click(
        screen.getByRole("button", {
          name: `Restore the backup from ${moment} (Alex's old laptop)`,
        }),
      );
      const dialog = within(screen.getByRole("dialog", { name: `Go back to ${moment}?` }));
      await dialog.findByText(/From Alex's old laptop\./);
      expect(verify).toHaveBeenCalledWith(sharedFilename, {
        source: "offsite",
        computerName: "Alex's old laptop",
      });
      fireEvent.click(dialog.getByRole("button", { name: "Restore this backup" }));
      await waitFor(() =>
        expect(restore).toHaveBeenCalledWith(sharedFilename, {
          source: "offsite",
          computerName: "Alex's old laptop",
        }),
      );
    });

    it("browses backups in any folder without copying to it, and shows post-restore links for features not brought along", async () => {
      const usbDir = "/Volumes/USB/B4Work Backups";
      const remoteAt = at(20, 9);
      vi.mocked(api.listBackups).mockResolvedValue({
        backups: [],
        lastRestore: {
          at: at(22, 10),
          backupFilename: "b4work-2026-12-20-090000.sqlite",
          backupComputerName: "Alex's old laptop",
          safetyCopyFilename: null,
          notBroughtAlong: ["email", "t3", "mirror", "backup_copies"],
        },
      });
      const browse = vi.spyOn(api, "browseBackups").mockResolvedValue({
        dir: usbDir,
        backups: [
          {
            filename: "b4work-2026-12-20-090000.sqlite",
            sizeBytes: 900_000,
            createdAt: remoteAt,
            computerName: "Alex's old laptop",
            source: "folder",
            locationKey: "folder:Alex's old laptop/b4work-2026-12-20-090000.sqlite",
          },
        ],
      });
      const syncOffsite = vi.spyOn(api, "syncBackupOffsite");
      const updateOffsite = vi.spyOn(api, "updateBackupOffsite");
      const verify = vi.spyOn(api, "verifyBackup").mockResolvedValue({ verification: verified() });
      const restore = vi.spyOn(api, "restoreBackup").mockResolvedValue({
        restore: {
          at: at(22, 11),
          backupFilename: "b4work-2026-12-20-090000.sqlite",
          backupComputerName: "Alex's old laptop",
          safetyCopyFilename: null,
          notBroughtAlong: ["email", "t3", "mirror"],
        },
        counts: verified().counts,
      });

      openSettings("backups");

      // Post-restore notice lists all missing features with direct links + always "Connect your agents here too."
      const notice = await screen.findByText(/were set up on the other computer\./);
      expect(notice.textContent).toContain(
        "Email, T3 Code, the Markdown folder and the folder for copies were set up on the other computer. Set them up here. Connect your agents here too.",
      );
      expect(screen.getByRole("link", { name: "Email" }).getAttribute("href")).toBe(
        "/settings/connections",
      );
      expect(screen.getByRole("link", { name: "T3 Code" }).getAttribute("href")).toBe(
        "/settings/connections",
      );
      expect(screen.getByRole("link", { name: "the Markdown folder" }).getAttribute("href")).toBe(
        "/settings/data",
      );
      expect(screen.getByRole("link", { name: "the folder for copies" }).getAttribute("href")).toBe(
        "#backup-copies",
      );
      expect(screen.getByRole("link", { name: "Connect your agents" }).getAttribute("href")).toBe(
        "/settings/connections",
      );

      // Click "Find backups in a folder…" and browse read-only
      fireEvent.click(screen.getByRole("button", { name: "Find backups in a folder…" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Folder to look in" }), {
        target: { value: usbDir },
      });
      fireEvent.click(screen.getByRole("button", { name: "Look in folder" }));
      await waitFor(() => expect(browse).toHaveBeenCalledWith(usbDir));
      expect(syncOffsite).not.toHaveBeenCalled();
      expect(updateOffsite).not.toHaveBeenCalled();

      expect(await screen.findByText(/From Alex's old laptop/)).toBeTruthy();
      const moment = formatMoment(remoteAt);
      fireEvent.click(
        screen.getByRole("button", {
          name: `Restore the backup from ${moment} (Alex's old laptop)`,
        }),
      );
      const dialog = within(screen.getByRole("dialog", { name: `Go back to ${moment}?` }));
      await dialog.findByText(/From Alex's old laptop\./);
      expect(verify).toHaveBeenCalledWith("b4work-2026-12-20-090000.sqlite", {
        source: "folder",
        computerName: "Alex's old laptop",
        dir: usbDir,
      });
      fireEvent.click(dialog.getByRole("button", { name: "Restore this backup" }));
      await waitFor(() =>
        expect(restore).toHaveBeenCalledWith("b4work-2026-12-20-090000.sqlite", {
          source: "folder",
          computerName: "Alex's old laptop",
          dir: usbDir,
        }),
      );
      expect(syncOffsite).not.toHaveBeenCalled();
    });

    it("shows live file copy progress, disables duplicate copy clicks, and never shows bogus missing-file counts when a folder doesn't answer", async () => {
      vi.mocked(api.getBackupOffsite).mockResolvedValue({
        offsite: offsite({
          config: { dir: DRIVE, autoCopy: true, lastSyncedAt: at(22, 12), lastError: null },
          totalLocalCount: 2,
          syncedCount: 2,
          totalFiles: 40,
          syncedFiles: 12,
          destinationAccessible: true,
          copyProgress: {
            phase: "files",
            copiedBackups: 2,
            totalBackups: 2,
            copiedFiles: 12,
            totalFiles: 40,
          },
        }),
      });
      openSettings("backups");

      expect(await screen.findByText("Copying files: 12 of 40 copied")).toBeTruthy();
      const copyBtn = screen.getByRole<HTMLButtonElement>("button", { name: "Copying…" });
      expect(copyBtn.disabled).toBe(true);
      expect(screen.queryByText(/not copied yet/i)).toBeNull();

      cleanup();

      // When the folder isn't answering, show the live statusError and NEVER claim "41 files not copied yet".
      vi.mocked(api.getBackupOffsite).mockResolvedValue({
        offsite: offsite({
          config: { dir: DRIVE, autoCopy: true, lastSyncedAt: at(22, 12), lastError: null },
          totalLocalCount: 2,
          syncedCount: 0,
          totalFiles: 41,
          syncedFiles: 0,
          destinationAccessible: false,
          filesCountUnknown: true,
          statusError:
            "The folder for backup copies isn't answering right now. Check that the disk or cloud drive is connected.",
        }),
      });
      openSettings("backups");

      expect(
        await screen.findByText(/The folder for backup copies isn't answering right now/i),
      ).toBeTruthy();
      expect(screen.queryByText(/41 files not copied yet/i)).toBeNull();
    });

    it("shows data and file sizes, lists files largest-first with clickable items/pages, and cleans up unused files after confirmation", async () => {
      const onOpenItem = vi.fn();
      const onOpenPage = vi.fn();
      const initialStorage = fileStorage({
        databaseSizeBytes: 12 * 1024 * 1024,
        fileCount: 3,
        totalBytes: 1_932_735_283, // ~1.8 GB
        unusedCount: 1,
        unusedBytes: 629_145_600, // 600.0 MB
        recentUnusedCount: 1,
        recentUnusedBytes: 2_097_152, // 2.0 MB
        offsiteBackupDir: DRIVE,
        files: [
          {
            storedName: `${"1".repeat(32)}.pdf`,
            name: "lease-contract.pdf",
            address: `/files/${"1".repeat(32)}/lease-contract.pdf`,
            sizeBytes: 1_301_492_531,
            addedAt: "2026-03-14T10:00:00.000Z",
            status: "used",
            usages: [
              {
                kind: "item",
                id: "item-lease",
                title: "Sign apartment lease",
                spaceId: "home",
                spaceName: "Home",
              },
              {
                kind: "page",
                id: "page-lease",
                title: "Apartment notes",
                spaceId: "home",
                spaceName: "Home",
              },
            ],
          },
          {
            storedName: `${"2".repeat(32)}.png`,
            name: "old-screenshot.png",
            address: `/files/${"2".repeat(32)}/old-screenshot.png`,
            sizeBytes: 629_145_600,
            addedAt: "2026-02-01T10:00:00.000Z",
            status: "unused",
            usages: [],
          },
          {
            storedName: `${"3".repeat(32)}.png`,
            name: null,
            address: `/files/${"3".repeat(32)}/file.png`,
            sizeBytes: 2_097_152,
            addedAt: at(21, 10),
            status: "recent_unused",
            usages: [],
          },
        ],
      });
      vi.mocked(api.getBackupOffsite).mockResolvedValue({
        offsite: offsite({ totalFiles: 3, totalFilesBytes: 1_932_735_283 }),
      });
      vi.mocked(api.getFileStorage).mockResolvedValue({ storage: initialStorage });
      const cleanup = vi.spyOn(api, "cleanupUnusedFiles").mockResolvedValue({
        deletedCount: 1,
        freedBytes: 629_145_600,
        storage: fileStorage({
          databaseSizeBytes: 12 * 1024 * 1024,
          fileCount: 2,
          totalBytes: 1_303_589_683,
          unusedCount: 0,
          unusedBytes: 0,
          recentUnusedCount: 1,
          recentUnusedBytes: 2_097_152,
          offsiteBackupDir: DRIVE,
          files: initialStorage.files.filter((f) => f.status !== "unused"),
        }),
      });

      openSettings("backups", undefined, {}, { onOpenItem, onOpenPage });

      // Both sizes appear in Space used, and pictures/files size appears in Copies in another folder
      const sizeSummary = await screen.findByText(/Your items and pages:/);
      expect(sizeSummary.textContent).toBe(
        "Your items and pages: 12.0 MB. Pictures and files: 1.8 GB, 3 files.",
      );
      expect(
        screen.getByText(
          /Pictures and files: 1\.8 GB, 3 files\. They are copied into this folder too\./,
        ),
      ).toBeTruthy();

      // Clicking item and page usages opens them directly
      fireEvent.click(screen.getByRole("button", { name: "Sign apartment lease (Home)" }));
      expect(onOpenItem).toHaveBeenCalledWith("item-lease");
      fireEvent.click(screen.getByRole("button", { name: "Apartment notes (Home)" }));
      expect(onOpenPage).toHaveBeenCalledWith("page-lease", "home");

      // Filtering by month ("March") finds the March attachment
      fireEvent.change(screen.getByRole("searchbox", { name: "Filter files" }), {
        target: { value: "March" },
      });
      expect(screen.getByText("lease-contract.pdf")).toBeTruthy();
      expect(screen.queryByText("old-screenshot.png")).toBeNull();
      fireEvent.change(screen.getByRole("searchbox", { name: "Filter files" }), {
        target: { value: "" },
      });

      // Quiet notice for recently added (<30d) unreferenced file
      expect(
        screen.getByText(/1 other unused file \(2\.0 MB\) was added in the last 30 days/),
      ).toBeTruthy();

      // Unused cleanup banner + confirmation dialog warning about older backups
      expect(screen.getByText(/Not used any more: 1 file, 600\.0 MB/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Delete unused files…" }));
      const dialog = within(screen.getByRole("dialog", { name: "Delete 1 unused file?" }));
      expect(
        dialog.getByText(/restoring an older backup will miss these pictures and files\./),
      ).toBeTruthy();
      expect(
        dialog.getByText(/Copies already in your other backup folder stay there\./),
      ).toBeTruthy();
      expect(cleanup).not.toHaveBeenCalled();

      fireEvent.click(dialog.getByRole("button", { name: "Delete 1 file" }));
      await waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
      await screen.findByText("Deleted 1 unused file (600.0 MB)");
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByText("old-screenshot.png")).toBeNull();
    });

    it("enables encryption with password confirmation, handles existing unencrypted copies with cloud-trash warning, and turns encryption off cleanly", async () => {
      vi.mocked(api.getBackupOffsite).mockResolvedValue({
        offsite: offsite({
          config: {
            dir: DRIVE,
            autoCopy: true,
            computerName: "Alex's laptop",
            encrypt: false,
            lastSyncedAt: at(22, 12),
            lastError: null,
          },
          syncedFilenames: ["today.sqlite"],
          syncedCount: 1,
          totalLocalCount: 1,
          totalFiles: 2,
          syncedFiles: 2,
          destinationAccessible: true,
          encryptionKeyPresent: false,
        }),
      });
      const inspect = vi
        .spyOn(api, "inspectUnencryptedOffsite")
        .mockResolvedValue({ unencryptedBackups: 2, unencryptedFiles: 3 });
      const enable = vi.spyOn(api, "enableBackupEncryption").mockResolvedValue({
        offsite: offsite({
          config: {
            dir: DRIVE,
            autoCopy: true,
            computerName: "Alex's laptop",
            encrypt: true,
            lastSyncedAt: at(22, 13),
            lastError: null,
          },
          syncedFilenames: ["today.sqlite"],
          syncedCount: 1,
          totalLocalCount: 1,
          totalFiles: 2,
          syncedFiles: 2,
          destinationAccessible: true,
          encryptionKeyPresent: true,
        }),
        migration: {
          encryptedBackups: 2,
          encryptedFiles: 3,
          deletedBackups: 0,
          deletedFiles: 0,
          failed: [],
        },
        result: {
          targetDir: DRIVE,
          copied: [],
          skipped: ["today.sqlite.enc"],
          copiedFiles: 0,
          failed: [],
          syncedAt: at(22, 13),
        },
      });
      const disable = vi.spyOn(api, "disableBackupEncryption").mockResolvedValue({
        offsite: offsite({
          config: {
            dir: DRIVE,
            autoCopy: true,
            computerName: "Alex's laptop",
            encrypt: false,
            lastSyncedAt: at(22, 13),
            lastError: null,
          },
          destinationAccessible: true,
          encryptionKeyPresent: false,
        }),
      });

      openSettings("backups");

      const toggle = await screen.findByRole<HTMLInputElement>("checkbox", {
        name: "Encrypt the copies",
      });
      expect(toggle.checked).toBe(false);
      fireEvent.click(toggle);

      const dialog = within(await screen.findByRole("dialog", { name: "Encrypt the copies" }));
      await waitFor(() => expect(inspect).toHaveBeenCalledOnce());
      expect(dialog.getByText(/Without this password, there is no way back\./)).toBeTruthy();
      expect(dialog.getByText(/write it down or save it in a password manager/i)).toBeTruthy();
      expect(
        dialog.getByText(/Existing unencrypted copies \(2 backups and 3 files\)/),
      ).toBeTruthy();
      expect(
        dialog.getByText(/deleted files often stay in the drive's trash for a few weeks/i),
      ).toBeTruthy();

      const submitBtn = dialog.getByRole<HTMLButtonElement>("button", { name: "Encrypt copies" });
      expect(submitBtn.disabled).toBe(true);

      const pwInput = dialog.getByLabelText("Password");
      const confirmInput = dialog.getByLabelText("Confirm password");
      fireEvent.change(pwInput, { target: { value: "correct-horse-battery" } });
      fireEvent.change(confirmInput, { target: { value: "different-password" } });
      expect(dialog.getByText("The two passwords don't match.")).toBeTruthy();
      expect(submitBtn.disabled).toBe(true);

      fireEvent.change(confirmInput, { target: { value: "correct-horse-battery" } });
      fireEvent.click(dialog.getByRole("radio", { name: /Delete the unencrypted copies/ }));
      fireEvent.click(dialog.getByRole("radio", { name: /Encrypt the existing copies too/ }));
      expect(submitBtn.disabled).toBe(false);

      fireEvent.click(submitBtn);
      await waitFor(() =>
        expect(enable).toHaveBeenCalledWith({
          password: "correct-horse-battery",
          existingCopies: "encrypt",
        }),
      );
      await screen.findByText(/Encryption is on\. Encrypted 2 backups and 3 files\./);
      expect(screen.getByText(/Copies in this folder are encrypted\./)).toBeTruthy();

      // Turn encryption off cleanly -> warns about existing encrypted copies staying password-protected
      fireEvent.click(screen.getByRole("checkbox", { name: "Encrypt the copies" }));
      const offDialog = within(
        await screen.findByRole("dialog", { name: "Turn off backup encryption?" }),
      );
      expect(
        offDialog.getByText(/You will still need your password to restore them\./),
      ).toBeTruthy();
      fireEvent.click(offDialog.getByRole("button", { name: "Turn off encryption" }));
      await waitFor(() => expect(disable).toHaveBeenCalledOnce());
    });

    it("identifies encrypted backups clearly and prompts for the password before restoring", async () => {
      const encTime = at(20, 9);
      const encFilename = "b4work-2026-12-20-090000.sqlite.enc";
      vi.mocked(api.listBackups).mockResolvedValue({ backups: [], lastRestore: null });
      vi.mocked(api.getBackupOffsite).mockResolvedValue({
        offsite: offsite({
          config: { dir: DRIVE, autoCopy: true, lastSyncedAt: encTime, lastError: null },
          onlyOffsite: [
            {
              filename: encFilename,
              sizeBytes: 512_000,
              createdAt: encTime,
              encrypted: true,
              computerName: "Alex's old laptop",
              source: "offsite",
              locationKey: `offsite:Alex's old laptop/${encFilename}`,
            },
          ],
          destinationAccessible: true,
        }),
      });
      const verify = vi.spyOn(api, "verifyBackup").mockImplementation(async (_name, locator) => {
        if (!locator?.password) {
          return {
            verification: verified({
              ok: false,
              encrypted: true,
              passwordRequired: true,
              errors: ["This backup is encrypted. Enter the password to check or restore it."],
            }),
          };
        }
        if (locator.password !== "right-password-123") {
          return {
            verification: verified({
              ok: false,
              encrypted: true,
              passwordRequired: true,
              wrongPassword: true,
              errors: ["Wrong password."],
            }),
          };
        }
        return { verification: verified({ ok: true, encrypted: true }) };
      });
      const restore = vi.spyOn(api, "restoreBackup").mockResolvedValue({
        restore: {
          at: at(22, 12),
          backupFilename: encFilename,
          backupComputerName: "Alex's old laptop",
          safetyCopyFilename: null,
        },
        counts: verified().counts,
      });

      openSettings("backups");

      // Row shows Encrypted (not Invalid!) and offers Restore…
      expect(await screen.findByText(/From Alex's old laptop · Encrypted ·/)).toBeTruthy();
      expect(screen.queryByText(/Invalid file/i)).toBeNull();

      const moment = formatMoment(encTime);
      fireEvent.click(
        screen.getByRole("button", {
          name: `Restore the backup from ${moment} (Alex's old laptop)`,
        }),
      );
      const dialog = within(screen.getByRole("dialog", { name: `Go back to ${moment}?` }));
      const pwInput = await dialog.findByLabelText("Backup password");
      const restoreBtn = dialog.getByRole<HTMLButtonElement>("button", {
        name: "Restore this backup",
      });
      expect(restoreBtn.disabled).toBe(true);

      // Wrong password shows clear error
      fireEvent.change(pwInput, { target: { value: "wrong-password" } });
      fireEvent.click(dialog.getByRole("button", { name: "Unlock backup" }));
      expect((await dialog.findByRole("alert")).textContent).toContain("Wrong password.");
      expect(restoreBtn.disabled).toBe(true);

      // Right password unlocks and shows summary, then restores with password
      fireEvent.change(pwInput, { target: { value: "right-password-123" } });
      fireEvent.click(dialog.getByRole("button", { name: "Unlock backup" }));
      await dialog.findByText(
        /Encrypted backup\. This backup has 1 Space, 14 items, and 5 pages\./,
      );
      expect(restoreBtn.disabled).toBe(false);

      fireEvent.click(restoreBtn);
      await waitFor(() =>
        expect(restore).toHaveBeenCalledWith(encFilename, {
          source: "offsite",
          computerName: "Alex's old laptop",
          password: "right-password-123",
        }),
      );
      expect(verify).toHaveBeenCalledWith(encFilename, {
        source: "offsite",
        computerName: "Alex's old laptop",
        password: "right-password-123",
      });
    });

    it("disables encryption before syncing when unchecking Encrypt the copies with a missing local key", async () => {
      vi.mocked(api.getBackupOffsite).mockResolvedValue({
        offsite: offsite({
          config: {
            dir: DRIVE,
            autoCopy: true,
            computerName: "Alex's laptop",
            encrypt: true,
            lastSyncedAt: at(22, 12),
            lastError: null,
          },
          destinationAccessible: true,
          encryptionKeyPresent: false,
        }),
      });
      const order: string[] = [];
      const disable = vi.spyOn(api, "disableBackupEncryption").mockImplementation(async () => {
        order.push("disable");
        return {
          offsite: offsite({
            config: {
              dir: DRIVE,
              autoCopy: true,
              computerName: "Alex's laptop",
              encrypt: false,
              lastSyncedAt: at(22, 12),
              lastError: null,
            },
            destinationAccessible: true,
            encryptionKeyPresent: false,
          }),
        };
      });
      const sync = vi.spyOn(api, "syncBackupOffsite").mockImplementation(async () => {
        order.push("sync");
        return {
          result: {
            targetDir: DRIVE,
            copied: ["today.sqlite"],
            skipped: [],
            copiedFiles: 0,
            failed: [],
            syncedAt: at(22, 13),
          },
          offsite: offsite({
            config: {
              dir: DRIVE,
              autoCopy: true,
              computerName: "Alex's laptop",
              encrypt: false,
              lastSyncedAt: at(22, 13),
              lastError: null,
            },
            syncedFilenames: ["today.sqlite"],
            syncedCount: 1,
            destinationAccessible: true,
            encryptionKeyPresent: false,
          }),
        };
      });

      openSettings("backups");

      fireEvent.click(await screen.findByRole("button", { name: "Change folder" }));
      const checkbox = screen.getByRole<HTMLInputElement>("checkbox", {
        name: "Encrypt the copies",
      });
      expect(checkbox.checked).toBe(true);
      expect(checkbox.disabled).toBe(false);

      fireEvent.click(checkbox);
      expect(checkbox.checked).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "Save and copy now" }));

      await screen.findByText("Copied 1 backup");
      expect(order).toEqual(["disable", "sync"]);
      expect(disable).toHaveBeenCalledOnce();
      expect(sync).toHaveBeenCalledWith({ dir: DRIVE });
      expect(screen.getByText(/Copies in this folder aren't encrypted/)).toBeTruthy();

      // If disabling encryption fails, syncing never runs and ChooseFolder stays open
      cleanup();
      disable.mockReset().mockRejectedValue(new Error("Could not turn off encryption"));
      sync.mockReset();

      openSettings("backups");
      fireEvent.click(await screen.findByRole("button", { name: "Change folder" }));
      fireEvent.click(screen.getByRole("checkbox", { name: "Encrypt the copies" }));
      fireEvent.click(screen.getByRole("button", { name: "Save and copy now" }));

      await waitFor(() => expect(disable).toHaveBeenCalledOnce());
      expect(sync).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Save and copy now" })).toBeTruthy();
    });

    it("blocks enabling encryption with a retryable error when inspecting existing copies fails", async () => {
      vi.mocked(api.getBackupOffsite).mockResolvedValue({
        offsite: offsite({
          config: {
            dir: DRIVE,
            autoCopy: true,
            computerName: "Alex's laptop",
            encrypt: false,
            lastSyncedAt: at(22, 12),
            lastError: null,
          },
          destinationAccessible: true,
          encryptionKeyPresent: false,
        }),
      });
      const inspect = vi
        .spyOn(api, "inspectUnencryptedOffsite")
        .mockRejectedValueOnce(new Error("Drive unavailable"))
        .mockResolvedValueOnce({ unencryptedBackups: 1, unencryptedFiles: 2 });
      const enable = vi.spyOn(api, "enableBackupEncryption").mockResolvedValue({
        offsite: offsite({
          config: {
            dir: DRIVE,
            autoCopy: true,
            computerName: "Alex's laptop",
            encrypt: true,
            lastSyncedAt: at(22, 13),
            lastError: null,
          },
          destinationAccessible: true,
          encryptionKeyPresent: true,
        }),
        migration: {
          encryptedBackups: 1,
          encryptedFiles: 2,
          deletedBackups: 0,
          deletedFiles: 0,
          failed: [],
        },
        result: {
          targetDir: DRIVE,
          copied: [],
          skipped: [],
          copiedFiles: 0,
          failed: [],
          syncedAt: at(22, 13),
        },
      });

      openSettings("backups");

      fireEvent.click(await screen.findByRole("checkbox", { name: "Encrypt the copies" }));
      const dialog = within(await screen.findByRole("dialog", { name: "Encrypt the copies" }));

      await dialog.findByText("Could not check existing copies in this folder.");
      fireEvent.change(dialog.getByLabelText("Password"), {
        target: { value: "correct-horse-battery" },
      });
      fireEvent.change(dialog.getByLabelText("Confirm password"), {
        target: { value: "correct-horse-battery" },
      });

      const submitBtn = dialog.getByRole<HTMLButtonElement>("button", { name: "Encrypt copies" });
      expect(submitBtn.disabled).toBe(true);
      expect(enable).not.toHaveBeenCalled();

      // Retrying succeeds, reveals the existing copies options, and enables submission
      fireEvent.click(dialog.getByRole("button", { name: "Try again" }));
      await dialog.findByText(/Existing unencrypted copies \(1 backup and 2 files\)/);
      expect(inspect).toHaveBeenCalledTimes(2);
      expect(submitBtn.disabled).toBe(false);

      fireEvent.click(submitBtn);
      await waitFor(() =>
        expect(enable).toHaveBeenCalledWith({
          password: "correct-horse-battery",
          existingCopies: "encrypt",
        }),
      );
    });

    it("routes Space used links for habits, approvals, cycles, item templates, and page templates in global and per-Space modes", async () => {
      const storageWithUsages = fileStorage({
        fileCount: 1,
        totalBytes: 2048,
        files: [
          {
            storedName: `${"a".repeat(32)}.pdf`,
            name: "spec.pdf",
            address: `/files/${"a".repeat(32)}/spec.pdf`,
            sizeBytes: 2048,
            addedAt: at(22, 10),
            status: "used",
            usages: [
              {
                kind: "habit",
                id: "habit-work",
                title: "Daily review",
                spaceId: "work",
                spaceName: "Work",
                spaceSlug: "work",
              },
              {
                kind: "habit",
                id: "habit-personal",
                title: "Stretch",
                spaceId: "personal",
                spaceName: "Personal",
                spaceSlug: "personal",
              },
              {
                kind: "habit",
                id: "habit-global",
                title: "Walk",
                spaceId: null,
                spaceName: null,
                spaceSlug: null,
              },
              {
                kind: "proposal",
                id: "prop-work",
                title: "Add checklist",
                spaceId: "work",
                spaceName: "Work",
                spaceSlug: "work",
              },
              {
                kind: "proposal",
                id: "prop-personal",
                title: "Draft budget",
                spaceId: "personal",
                spaceName: "Personal",
                spaceSlug: "personal",
              },
              {
                kind: "proposal",
                id: "prop-global",
                title: "Sort inbox",
                spaceId: null,
                spaceName: null,
                spaceSlug: null,
              },
              {
                kind: "cycle",
                id: "cycle-1",
                title: "Sprint 1",
                spaceId: "work",
                spaceName: "Work",
                spaceSlug: "work",
              },
              {
                kind: "cycle",
                id: "cycle-2",
                title: "Q1 Goals",
                spaceId: "personal",
                spaceName: "Personal",
                spaceSlug: "personal",
              },
              {
                kind: "item_template",
                id: "tpl-1",
                title: "Release checklist",
                spaceId: "work",
                spaceName: "Work",
                spaceSlug: "work",
              },
              {
                kind: "page_template",
                id: "ptpl-1",
                title: "Meeting notes",
                spaceId: null,
                spaceName: null,
                spaceSlug: null,
              },
            ],
          },
        ],
      });
      vi.mocked(api.getFileStorage).mockResolvedValue({ storage: storageWithUsages });

      // Global mode: all global routes enabled
      const globalModules = resolveEffectiveModules([]);
      const globalSpaces = [
        {
          space: { id: "work", slug: "work", name: "Work" },
          modules: resolveEffectiveModules([], { spaceTemplate: "project" }),
        },
        {
          space: { id: "personal", slug: "personal", name: "Personal" },
          modules: resolveEffectiveModules([], { spaceTemplate: "project" }),
        },
      ] as unknown as BootstrapPayload["spaces"];

      openSettings("backups", globalModules, { spaces: globalSpaces });

      await screen.findByText("spec.pdf");
      expect(
        screen.getByRole("link", { name: "Habit: Daily review (Work)" }).getAttribute("href"),
      ).toBe("/habits?habit=habit-work");
      expect(screen.getByRole("link", { name: "Habit: Walk" }).getAttribute("href")).toBe(
        "/habits?habit=habit-global",
      );
      expect(
        screen.getByRole("link", { name: "Approval: Add checklist (Work)" }).getAttribute("href"),
      ).toBe("/agents");
      expect(screen.getByRole("link", { name: "Approval: Sort inbox" }).getAttribute("href")).toBe(
        "/agents",
      );
      expect(
        screen.getByRole("link", { name: "Cycle: Sprint 1 (Work)" }).getAttribute("href"),
      ).toBe("/s/work?view=cycles&cycle=cycle-1");
      expect(
        screen
          .getByRole("link", { name: "Template: Release checklist (Work)" })
          .getAttribute("href"),
      ).toBe("/s/work/settings/templates");
      expect(
        screen.getByRole("link", { name: "Page template: Meeting notes" }).getAttribute("href"),
      ).toBe("/pages");

      // Per-Space mode: enabled in Work, disabled in Personal
      cleanup();
      const makeGlobalCfg = (moduleId: ModuleId): ModuleConfigRecord => ({
        moduleId,
        spaceId: null,
        globalMode: "per_space",
        spaceEnabled: null,
        settings: {},
        updatedAt: at(22, 10),
      });
      const makeSpaceCfg = (
        moduleId: ModuleId,
        spaceId: string,
        spaceEnabled: boolean,
      ): ModuleConfigRecord => ({
        moduleId,
        spaceId,
        globalMode: null,
        spaceEnabled,
        settings: {},
        updatedAt: at(22, 10),
      });
      const perSpaceGlobalConfigs: ModuleConfigRecord[] = [
        makeGlobalCfg("habits"),
        makeGlobalCfg("agents"),
        makeGlobalCfg("pages"),
        makeGlobalCfg("cycles"),
      ];
      const workSpaceConfigs: ModuleConfigRecord[] = [
        makeSpaceCfg("habits", "work", true),
        makeSpaceCfg("agents", "work", true),
        makeSpaceCfg("cycles", "work", true),
      ];
      const personalSpaceConfigs: ModuleConfigRecord[] = [
        makeSpaceCfg("habits", "personal", false),
        makeSpaceCfg("agents", "personal", false),
        makeSpaceCfg("cycles", "personal", false),
      ];
      const perSpaceModules = resolveEffectiveModules(perSpaceGlobalConfigs);
      const perSpaceSpaces = [
        {
          space: { id: "work", slug: "work", name: "Work" },
          modules: resolveEffectiveModules(perSpaceGlobalConfigs, {
            spaceTemplate: "project",
            spaceConfigs: workSpaceConfigs,
          }),
        },
        {
          space: { id: "personal", slug: "personal", name: "Personal" },
          modules: resolveEffectiveModules(perSpaceGlobalConfigs, {
            spaceTemplate: "project",
            spaceConfigs: personalSpaceConfigs,
          }),
        },
      ] as unknown as BootstrapPayload["spaces"];

      openSettings("backups", perSpaceModules, { spaces: perSpaceSpaces });

      await screen.findByText("spec.pdf");
      expect(
        screen.getByRole("link", { name: "Habit: Daily review (Work)" }).getAttribute("href"),
      ).toBe("/s/work?view=habits&habit=habit-work");
      expect(screen.queryByRole("link", { name: "Habit: Stretch (Personal)" })).toBeNull();
      expect(screen.getByText("Habit: Stretch (Personal)")).toBeTruthy();
      expect(screen.queryByRole("link", { name: "Habit: Walk" })).toBeNull();
      expect(screen.getByText("Habit: Walk")).toBeTruthy();

      expect(
        screen.getByRole("link", { name: "Approval: Add checklist (Work)" }).getAttribute("href"),
      ).toBe("/s/work?view=agents");
      expect(screen.queryByRole("link", { name: "Approval: Draft budget (Personal)" })).toBeNull();
      expect(screen.getByText("Approval: Draft budget (Personal)")).toBeTruthy();
      expect(screen.queryByRole("link", { name: "Approval: Sort inbox" })).toBeNull();
      expect(screen.getByText("Approval: Sort inbox")).toBeTruthy();

      expect(
        screen.getByRole("link", { name: "Cycle: Sprint 1 (Work)" }).getAttribute("href"),
      ).toBe("/s/work?view=cycles&cycle=cycle-1");
      expect(screen.queryByRole("link", { name: "Cycle: Q1 Goals (Personal)" })).toBeNull();
      expect(screen.getByText("Cycle: Q1 Goals (Personal)")).toBeTruthy();

      expect(
        screen
          .getByRole("link", { name: "Template: Release checklist (Work)" })
          .getAttribute("href"),
      ).toBe("/s/work/settings/templates");

      // Page templates have no global /pages route in per_space mode -> plain text, no broken link
      expect(screen.queryByRole("link", { name: "Page template: Meeting notes" })).toBeNull();
      expect(screen.getByText("Page template: Meeting notes")).toBeTruthy();
    });
  });

  it("turns a module on in some Spaces only, which you can undo", async () => {
    const setModule = vi
      .spyOn(api, "setModule")
      .mockResolvedValue({ module: resolveEffectiveModules([])[0] as never });
    const undo = vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });
    openSettings("modules");

    const habits = within(screen.getByRole("group", { name: "Habits" }));
    fireEvent.click(habits.getByRole("radio", { name: "Per Space" }));
    await screen.findByText("Set Habits to “Per Space”");
    const batch = { batchId: expect.any(String) };
    expect(setModule).toHaveBeenCalledWith("habits", { globalMode: "per_space" }, batch);
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(undo).toHaveBeenCalledWith(setModule.mock.calls[0]?.[2]?.batchId));
  });

  it("asks before a set of modules replaces your choices", async () => {
    const apply = vi
      .spyOn(api, "applyPreset")
      .mockResolvedValue({ presetId: "life_os", modules: [] });
    openSettings("modules");
    const preset = ONBOARDING_PRESETS.find(({ id }) => id === "life_os");

    fireEvent.click(screen.getByRole("button", { name: `Use ${preset?.name}` }));
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Change my modules" }));
    await screen.findByText(`Now using “${preset?.name}”`);
    expect(apply).toHaveBeenCalledWith(preset?.id, { batchId: expect.any(String) });
  });

  it("shows what an import would add, and adds it to the Space you pick", async () => {
    const preview: WorkspaceImportPreview = {
      detectedFormat: "todoist_csv",
      requestedFormat: "auto",
      columns: [],
      warnings: ["Row 3 has no title"],
      counts: {
        items: 2,
        subtasks: 1,
        spacesToCreate: 0,
        labelsToCreate: 1,
        skipped: 1,
      },
      sampleItems: [
        {
          title: "Buy wood",
          isSubtask: false,
          priority: "high",
          statusHint: null,
          labels: [],
          spaceName: null,
          scheduledFor: null,
          dueDate: null,
        },
      ],
    } as unknown as WorkspaceImportPreview;
    const check = vi.spyOn(api, "previewImport").mockResolvedValue({ preview });
    const commit = vi.spyOn(api, "commitImport").mockResolvedValue({
      result: { batchId: "import", created: { items: 2, subtasks: 1, labels: 1 } },
    } as unknown as Awaited<ReturnType<typeof api.commitImport>>);
    const undo = vi.spyOn(api, "undoBatch").mockResolvedValue({ events: [] });
    vi.spyOn(api, "getVaultMirrorConfig").mockResolvedValue({ dir: null });
    openSettings("data");

    const card = within(screen.getByRole("region", { name: "Import tasks" }));
    fireEvent.click(card.getByRole("button", { name: "Paste text" }));
    const csv = "TYPE,CONTENT\ntask,Buy wood";
    fireEvent.change(card.getByLabelText("Text to import"), { target: { value: csv } });
    const found = within(await card.findByRole("region", { name: "What would be added" }));
    expect(
      found.getByText("Would add 2 items, 1 subtask, and 1 new label, and skip 1 row"),
    ).toBeTruthy();
    expect(found.getByText("Row 3 has no title")).toBeTruthy();

    fireEvent.change(card.getByLabelText("Add to"), { target: { value: "garden" } });
    await waitFor(() =>
      expect(check).toHaveBeenLastCalledWith({
        format: "auto",
        content: csv,
        targetSpaceId: "garden",
      }),
    );
    fireEvent.click(await card.findByRole("button", { name: "Import" }));
    await screen.findByText("Imported 3 items and 1 label");
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({ targetSpaceId: "garden" }));
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(undo).toHaveBeenCalledWith("import"));
  });

  it("previews the Markdown folder without changing it, and lets you settle files changed in both", async () => {
    vi.spyOn(api, "getVaultMirrorConfig").mockResolvedValue({ dir: "~/Notes" });
    const readFolder = vi.spyOn(api, "importVaultMirror").mockImplementation(
      async (_dir, options) =>
        ({
          result: {
            dryRun: options?.dryRun ?? false,
            pagesUpdated: 1,
            itemsUpdated: 0,
            pagesCreated: 0,
            conflicts: options?.force ? [] : [{ file: "Pages/Shed.md", reason: "Changed twice" }],
            warnings: [],
            batchId: options?.dryRun ? null : "folder",
          },
        }) as unknown as Awaited<ReturnType<typeof api.importVaultMirror>>,
    );
    openSettings("data");

    const card = within(await screen.findByRole("region", { name: "Markdown folder" }));
    expect(
      card.getByText("These are plain files. Everyone who can open the folder can read them."),
    ).toBeTruthy();
    fireEvent.click(await card.findByRole("button", { name: "Preview bringing in changes" }));
    await card.findByText("Nothing has changed yet. Would update 1 page. Would skip 1 file.");
    expect(card.queryByText("Pages/Shed.md")).toBeNull();

    fireEvent.click(card.getByRole("button", { name: "Bring in changes" }));
    await card.findByText("Pages/Shed.md");
    fireEvent.click(card.getByRole("button", { name: "Use the file: Pages/Shed.md" }));
    await waitFor(() => expect(card.queryByText("Pages/Shed.md")).toBeNull());
    expect(readFolder).toHaveBeenLastCalledWith("~/Notes", {
      force: true,
      onlyFiles: ["Pages/Shed.md"],
      importNewPages: false,
    });
  });

  it("shows persistent unknown files on the Markdown folder card with Add the pages, supports Overwrite all, and does not count renames as removed", async () => {
    vi.spyOn(api, "getVaultMirrorConfig").mockResolvedValue({ dir: "~/Notes" });
    const writeFolder = vi.spyOn(api, "exportVaultMirror").mockImplementation(
      async (_dir, options) =>
        ({
          result: {
            targetDir: "~/Notes",
            dryRun: options?.dryRun ?? false,
            pagesWritten: options?.overwriteDirty ? 2 : 1,
            itemsWritten: 0,
            filesCopied: 0,
            totalFiles: 2,
            preservedDirtyFiles: options?.overwriteDirty
              ? []
              : ["Pages/Plan-11111111.md", "Pages/Notes-22222222.md"],
            skippedForeignFiles: [],
            removedStaleFiles: [],
            renamedFiles: ["Pages/Old-Name-33333333.md"],
            unknownPageFiles: ["Pages/From-Other-44444444.md", "Pages/Second-55555555.md"],
            unknownItemFiles: ["No Space/Task-66666666.md"],
          },
        }) as unknown as Awaited<ReturnType<typeof api.exportVaultMirror>>,
    );
    const readFolder = vi.spyOn(api, "importVaultMirror").mockImplementation(
      async (_dir, options) =>
        ({
          result: {
            sourceDir: "~/Notes",
            dryRun: options?.dryRun ?? false,
            pagesUpdated: 0,
            pagesCreated: options?.importNewPages ? 2 : 0,
            itemsUpdated: 0,
            filesAdded: 0,
            unchanged: 0,
            skipped: 1,
            conflicts: [],
            unknownPageFiles: [],
            unknownItemFiles: ["No Space/Task-66666666.md"],
            warnings: [],
            batchId: options?.dryRun ? null : "add-pages-batch",
          },
        }) as unknown as Awaited<ReturnType<typeof api.importVaultMirror>>,
    );

    openSettings("data");
    const card = within(await screen.findByRole("region", { name: "Markdown folder" }));

    // Preview does NOT call a renamed file "removed of what you deleted or archived"
    fireEvent.click(await card.findByRole("button", { name: "Preview writing files" }));
    const previewOut = await card.findByText(/Nothing has changed yet\./);
    expect(previewOut.textContent).not.toContain("deleted or archived");
    expect(previewOut.textContent).toContain(
      "3 files belong to pages and items that this B4Work doesn't have (2 pages and 1 item).",
    );

    // Real Write files shows persistent unknown-files notice + Add the pages + Overwrite all
    fireEvent.click(card.getByRole("button", { name: "Write files" }));
    await card.findByText(
      "3 files belong to pages and items that this B4Work doesn't have (2 pages and 1 item).",
    );
    expect(card.getByText("1 item stays in the folder.")).toBeTruthy();

    // Clicking Add the pages imports the foreign pages and keeps the remaining item notice on the card
    fireEvent.click(card.getByRole("button", { name: "Add the pages" }));
    await waitFor(() =>
      expect(readFolder).toHaveBeenCalledWith("~/Notes", {
        importNewPages: true,
        onlyFiles: ["Pages/From-Other-44444444.md", "Pages/Second-55555555.md"],
      }),
    );
    await card.findByText("1 file belongs to an item that this B4Work doesn't have.");
    expect(card.queryByRole("button", { name: "Add the pages" })).toBeNull();

    // Multiple diverged files show Overwrite all scoped strictly to changedFiles and clear the list in one click
    const overwriteAll = card.getByRole("button", { name: "Overwrite all" });
    fireEvent.click(overwriteAll);
    await waitFor(() =>
      expect(writeFolder).toHaveBeenLastCalledWith("~/Notes", {
        overwriteDirty: true,
        onlyFiles: ["Pages/Plan-11111111.md", "Pages/Notes-22222222.md"],
      }),
    );
    await waitFor(() => expect(card.queryByText("Pages/Plan-11111111.md")).toBeNull());
  });

  it("scopes Overwrite all on dirty Markdown folder files to onlyFiles without clearing unresolved conflicts", async () => {
    vi.spyOn(api, "getVaultMirrorConfig").mockResolvedValue({ dir: "~/Notes" });
    const writeFolder = vi.spyOn(api, "exportVaultMirror").mockImplementation(
      async (_dir, options) =>
        ({
          result: {
            targetDir: "~/Notes",
            dryRun: options?.dryRun ?? false,
            pagesWritten: options?.onlyFiles?.length ?? 1,
            itemsWritten: 0,
            filesCopied: 0,
            totalFiles: options?.onlyFiles?.length ?? 1,
            preservedDirtyFiles: options?.overwriteDirty
              ? []
              : ["Pages/Dirty-A.md", "Pages/Dirty-B.md", "Pages/Conflict-C.md"],
            skippedForeignFiles: [],
            removedStaleFiles: [],
            renamedFiles: [],
            unknownPageFiles: [],
            unknownItemFiles: [],
          },
        }) as unknown as Awaited<ReturnType<typeof api.exportVaultMirror>>,
    );
    vi.spyOn(api, "importVaultMirror").mockImplementation(
      async (_dir, options) =>
        ({
          result: {
            sourceDir: "~/Notes",
            dryRun: options?.dryRun ?? false,
            pagesUpdated: 0,
            pagesCreated: 0,
            itemsUpdated: 0,
            filesAdded: 0,
            unchanged: 0,
            skipped: 0,
            conflicts: [{ file: "Pages/Conflict-C.md", reason: "Changed twice" }],
            unknownPageFiles: [],
            unknownItemFiles: [],
            warnings: [],
            batchId: null,
          },
        }) as unknown as Awaited<ReturnType<typeof api.importVaultMirror>>,
    );

    openSettings("data");
    const card = within(await screen.findByRole("region", { name: "Markdown folder" }));

    // 1. Write files surfaces 3 dirty files
    fireEvent.click(await card.findByRole("button", { name: "Write files" }));
    await card.findByText("Pages/Dirty-A.md");
    expect(card.getByText("Pages/Dirty-B.md")).toBeTruthy();
    expect(card.getByText("Pages/Conflict-C.md")).toBeTruthy();

    // 2. Bringing in Pages/Conflict-C.md moves it into the unresolved conflicts list,
    // leaving 2 dirty files (Dirty-A, Dirty-B) alongside 1 unresolved conflict (Conflict-C)
    fireEvent.click(card.getByRole("button", { name: "Bring in: Pages/Conflict-C.md" }));
    await card.findByText("Changed twice");
    expect(card.getByText("Pages/Dirty-A.md")).toBeTruthy();
    expect(card.getByText("Pages/Dirty-B.md")).toBeTruthy();

    // 3. Clicking Overwrite all on the dirty list MUST pass onlyFiles: [Dirty-A, Dirty-B]
    // and MUST preserve the unresolved conflict (Conflict-C) untouched
    fireEvent.click(card.getByRole("button", { name: "Overwrite all" }));
    await waitFor(() =>
      expect(writeFolder).toHaveBeenLastCalledWith("~/Notes", {
        overwriteDirty: true,
        onlyFiles: ["Pages/Dirty-A.md", "Pages/Dirty-B.md"],
      }),
    );
    await waitFor(() => expect(card.queryByText("Pages/Dirty-A.md")).toBeNull());
    expect(card.queryByText("Pages/Dirty-B.md")).toBeNull();
    expect(card.getByText("Pages/Conflict-C.md")).toBeTruthy();
    expect(card.getByText("Changed twice")).toBeTruthy();
  });

  it("writes a page about every week for those who want it", async () => {
    const weekly = routine({
      id: "routine-weekly-review",
      kind: "weekly_review_page",
      name: "Weekly review page",
      cadence: "weekly",
      enabled: false,
    });
    vi.mocked(api.listRoutines).mockResolvedValue({ routines: [weekly], runs: [] });
    const update = vi.spyOn(api, "updateRoutine").mockImplementation(async () => {
      const switchedOn = { ...weekly, enabled: true };
      vi.mocked(api.listRoutines).mockResolvedValue({ routines: [switchedOn], runs: [] });
      return { routine: switchedOn };
    });
    openSettings("general");
    const card = within(await screen.findByRole("region", { name: "Weekly review page" }));
    card.getByText("No page yet.");
    card.getByRole("link", { name: "Open the weekly review" });
    fireEvent.click(card.getByRole("switch", { name: "Write a page about every week" }));
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0]).toEqual([weekly.id, { enabled: true }]);
    await card.findByText(/^The first page comes on .*Dec.* 28.*\.$/);
  });

  it("syncs with GitHub once its command line tool is signed in", async () => {
    const github = routine({
      id: "routine-github-sync",
      kind: "github_sync",
      name: "GitHub",
      enabled: false,
      cadence: "hourly",
    });
    vi.mocked(api.listRoutines).mockResolvedValue({ routines: [github], runs: [] });
    const status = vi.spyOn(api, "getConnectorsStatus").mockResolvedValue({
      github: { available: true, authenticated: false },
    } as unknown as Awaited<ReturnType<typeof api.getConnectorsStatus>>);
    const run = vi.spyOn(api, "runRoutine").mockResolvedValue({
      routine: github,
      run: { status: "ok", summary: "2 new, 0 updated, 1 unchanged" },
      batchId: "github",
    } as unknown as Awaited<ReturnType<typeof api.runRoutine>>);
    const update = vi.spyOn(api, "updateRoutine").mockResolvedValue({ routine: github });
    openSettings("connections");

    const card = within(await screen.findByRole("region", { name: "GitHub" }));
    expect(card.getByText(/isn't signed in/)).toBeTruthy();
    const ghSwitch = card.getByRole<HTMLButtonElement>("switch", {
      name: "Sync with GitHub every hour",
    });
    expect(ghSwitch.disabled).toBe(true);
    status.mockResolvedValue({
      github: { available: true, authenticated: true },
    } as unknown as Awaited<ReturnType<typeof api.getConnectorsStatus>>);
    fireEvent.click(card.getByRole("button", { name: "Check again" }));

    await waitFor(() => expect(ghSwitch.disabled).toBe(false));
    fireEvent.click(ghSwitch);
    fireEvent.change(card.getByLabelText("Add to"), { target: { value: "garden" } });
    await waitFor(() =>
      expect(update.mock.calls).toEqual([
        ["routine-github-sync", { enabled: true }],
        ["routine-github-sync", { config: { spaceId: "garden" } }],
      ]),
    );
    fireEvent.click(card.getByRole("button", { name: "Sync now" }));
    await screen.findByText("GitHub: 2 new, 0 updated, 1 unchanged");
    expect(run).toHaveBeenCalledWith("routine-github-sync");
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();

    // When gh is signed out while hourly sync is already enabled, the switch stays interactive so it can be turned off
    cleanup();
    const enabledGithub = routine({
      id: "routine-github-sync",
      kind: "github_sync",
      name: "GitHub",
      enabled: true,
      cadence: "hourly",
      lastRunAt: "2026-12-22T10:00:00.000Z",
      lastStatus: "error",
      lastSummary: "The GitHub command line tool isn't signed in. Run gh auth login in a terminal.",
    });
    vi.mocked(api.listRoutines).mockResolvedValue({ routines: [enabledGithub], runs: [] });
    status.mockResolvedValue({
      github: { available: true, authenticated: false },
    } as unknown as Awaited<ReturnType<typeof api.getConnectorsStatus>>);
    update.mockClear();
    openSettings("connections");
    const signedOutCard = within(await screen.findByRole("region", { name: "GitHub" }));
    const offSwitch = signedOutCard.getByRole<HTMLButtonElement>("switch", {
      name: "Sync with GitHub every hour",
    });
    expect(offSwitch.getAttribute("aria-checked")).toBe("true");
    expect(offSwitch.disabled).toBe(false);
    expect(signedOutCard.getByText(/Run gh auth login in a terminal\./)).toBeTruthy();
    fireEvent.click(offSwitch);
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith("routine-github-sync", { enabled: false }),
    );
  });

  it("keeps agent connections and T3 Code reachable in Per Space mode, and keeps Disconnect visible when Agents is off", async () => {
    const server = { command: "/usr/local/bin/node", args: ["/Users/alex/.b4work/app", "mcp"] };
    let agents = [
      {
        id: "claude-code",
        name: "Claude Code",
        isInstalled: true,
        status: "connected" as const,
      },
      { id: "cursor", name: "Cursor", isInstalled: true, status: "none" as const },
    ];
    vi.spyOn(api, "getAgentConnections").mockImplementation(async () => ({ agents, server }));
    const disconnect = vi.spyOn(api, "disconnectAgent").mockImplementation(async (id) => {
      agents = agents.map((a) => (a.id === id ? { ...a, status: "none" as const } : a));
      return { agent: agents.find((a) => a.id === id) as never };
    });
    vi.spyOn(api, "getT3").mockResolvedValue({
      t3: {
        isInstalled: true,
        settings: {
          enabled: false,
          model: null,
          maxPerHour: 10,
          since: null,
          syncThreads: false,
        },
      },
    });
    vi.spyOn(api, "getConnectorsStatus").mockResolvedValue({
      github: { available: false, authenticated: false },
    } as never);
    vi.spyOn(api, "getEmail").mockResolvedValue({ email: undefined } as never);

    // Per Space: Connect, Disconnect, and T3 Code are all reachable
    const perSpaceModules = resolveEffectiveModules([]).map((m) =>
      m.manifest.id === "agents"
        ? { ...m, globalMode: "per_space" as const, effectiveEnabled: false }
        : m,
    );
    openSettings("connections", perSpaceModules);
    expect(await screen.findByRole("button", { name: "Connect Cursor" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect Claude Code" })).toBeTruthy();
    expect(await screen.findByRole("region", { name: "T3 Code" })).toBeTruthy();

    // Off (disabled): shows turn-on prompt AND still lists connected agents with Disconnect only
    cleanup();
    const disabledModules = resolveEffectiveModules([]).map((m) =>
      m.manifest.id === "agents"
        ? { ...m, globalMode: "disabled" as const, effectiveEnabled: false }
        : m,
    );
    openSettings("connections", disabledModules);
    expect(screen.getByText(/To use this, turn on Agents/)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "T3 Code" })).toBeNull();
    expect(await screen.findByText("Claude Code")).toBeTruthy();
    expect(screen.queryByText("Cursor")).toBeNull();
    expect(screen.queryByRole("button", { name: /Connect/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Disconnect Claude Code" }));
    await screen.findByText(
      "After restarting Claude Code, B4Work won't be available there anymore.",
    );
    expect(disconnect).toHaveBeenCalledWith("claude-code", { replace: undefined });
  });

  it("shows four Agents permission levels under Settings → Modules with clear descriptions (#117, #62)", async () => {
    const defaultMod = resolveEffectiveModules([])[0];
    if (!defaultMod) throw new Error("Expected a module");
    const setModule = vi.spyOn(api, "setModule").mockResolvedValue({ module: defaultMod });
    openSettings("modules");

    const agentsGroup = screen.getByRole("group", { name: "Agents" });
    expect(
      within(agentsGroup).getByRole<HTMLInputElement>("radio", { name: "Change things" }).checked,
    ).toBe(true);
    expect(
      screen.getByText(/Per Space: only chosen Spaces, and nothing outside of Spaces/),
    ).toBeTruthy();
    expect(
      screen.getByText(
        /To restrict only one Space, keep Agents on here and change that Space's settings\./,
      ),
    ).toBeTruthy();

    fireEvent.click(
      within(agentsGroup).getByRole("radio", { name: "Look, and ask before changing" }),
    );
    await waitFor(() =>
      expect(setModule).toHaveBeenCalledWith(
        "agents",
        { globalMode: "enabled", settings: { access: "ask" } },
        expect.anything(),
      ),
    );

    fireEvent.click(within(agentsGroup).getByRole("radio", { name: "Nothing" }));
    await waitFor(() =>
      expect(setModule).toHaveBeenCalledWith(
        "agents",
        { globalMode: "disabled" },
        expect.anything(),
      ),
    );
  });

  it("toggles Ask for the key in a new browser under Connections, updates the notice, and shows the key file path", async () => {
    const keyPath = "/Users/alex/.b4work/daemon.token";
    let settingsState: BrowserAccessSettings = {
      requireBrowserToken: false,
      tokenPath: keyPath,
      tokenFromEnv: false,
      autoCookieAllowed: true,
    };
    vi.spyOn(api, "getAuthSettings").mockImplementation(async () => settingsState);
    const updateAuth = vi
      .spyOn(api, "updateAuthSettings")
      .mockImplementation(async ({ requireBrowserToken }) => {
        settingsState = { ...settingsState, requireBrowserToken };
        return settingsState;
      });
    vi.spyOn(api, "getConnectorsStatus").mockResolvedValue({
      github: { available: false, authenticated: false },
    } as never);
    vi.spyOn(api, "getEmail").mockResolvedValue({ email: undefined } as never);
    vi.spyOn(api, "getT3").mockResolvedValue({
      t3: {
        isInstalled: false,
        settings: {
          enabled: false,
          model: null,
          maxPerHour: 10,
          since: null,
          syncThreads: false,
        },
      },
    });
    vi.spyOn(api, "getAgentConnections").mockResolvedValue({
      agents: [],
      server: { command: "/usr/local/bin/node", args: ["/Users/alex/.b4work/app", "mcp"] },
    });

    openSettings("connections");
    const card = within(await screen.findByRole("region", { name: "Browser access" }));
    expect(
      card.getByText("Anyone who uses this computer can open B4Work, from other accounts too."),
    ).toBeTruthy();
    expect(card.getByText(keyPath)).toBeTruthy();

    const toggle = card.getByRole<HTMLButtonElement>("switch", {
      name: "Ask for the key in a new browser",
    });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.disabled).toBe(false);

    // Turning ON persists and updates copy
    fireEvent.click(toggle);
    await waitFor(() => expect(updateAuth).toHaveBeenLastCalledWith({ requireBrowserToken: true }));
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(
      card.getByText(
        "New browsers on this computer have to enter your key once. B4Work on this computer and b4work open still sign you in.",
      ),
    ).toBeTruthy();

    // Turning OFF persists and restores the default warning
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(updateAuth).toHaveBeenLastCalledWith({ requireBrowserToken: false }),
    );
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    expect(
      card.getByText("Anyone who uses this computer can open B4Work, from other accounts too."),
    ).toBeTruthy();

    // Non-loopback network bind keeps the switch locked on
    cleanup();
    settingsState = {
      requireBrowserToken: false,
      tokenPath: null,
      tokenFromEnv: true,
      autoCookieAllowed: false,
    };
    openSettings("connections");
    const networkCard = within(await screen.findByRole("region", { name: "Browser access" }));
    const networkToggle = networkCard.getByRole<HTMLButtonElement>("switch", {
      name: "Ask for the key in a new browser",
    });
    expect(networkToggle.getAttribute("aria-checked")).toBe("true");
    expect(networkToggle.disabled).toBe(true);
    expect(networkCard.getByText(/listening on the network/)).toBeTruthy();
    expect(networkCard.getByText("B4WORK_TOKEN")).toBeTruthy();
  });

  it("changes the theme and color preset at once", () => {
    openSettings("general");
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Default" }).checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "Light" }));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Light" }).checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "Grove" }));
    expect(document.documentElement.dataset.palette).toBe("grove");
    expect(window.localStorage.getItem("b4work-palette")).toBe("grove");
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Grove" }).checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "Default" }));
    expect(document.documentElement.dataset.palette).toBe("default");
    fireEvent.click(screen.getByRole("radio", { name: "Dark" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("maps T3 model providers accurately including antigravity without misattributing unknown harnesses", () => {
    expect(
      connectionIdForT3Model({ provider: "antigravity", model: "gemini-3", options: [] }),
    ).toBe("antigravity");
    expect(
      connectionIdForT3Model({ provider: "claudeAgent", model: "claude-opus-5-5", options: [] }),
    ).toBe("claude-code");
    expect(connectionIdForT3Model({ provider: "codex", model: "gpt-6-codex", options: [] })).toBe(
      "codex",
    );
    expect(
      connectionIdForT3Model({ provider: "customHarness", model: "claude-opus-5-5", options: [] }),
    ).toBeNull();
    expect(
      connectionIdForT3Model({ provider: "otherApp", model: "gpt-6-codex", options: [] }),
    ).toBeNull();
    expect(connectionIdForT3Model(null)).toBeNull();
  });

  it("shows export history caveat, allows >2 MB B4Work JSON while blocking >2 MB CSV/Trello, renders Space routing, in-file/Trash summary, and all grouped warnings without truncating at 5", async () => {
    const newDestinations = Array.from({ length: 86 }, (_, idx) => ({
      sourceName: `New Space ${idx + 1}`,
      targetSpaceId: null,
      targetName: `New Space ${idx + 1}`,
      status: "new" as const,
      itemCount: idx === 0 ? 583 - 85 : 1,
    }));
    const preview: WorkspaceImportPreview = {
      detectedFormat: "b4work_json",
      counts: {
        items: 500,
        subtasks: 0,
        spacesToCreate: 86,
        labelsToCreate: 0,
        pages: 0,
        habits: 0,
        skipped: 996,
      },
      inFile: {
        spaces: 87,
        labels: 0,
        items: 1496,
        pages: 0,
        habits: 0,
      },
      inTrash: {
        items: 3,
        pages: 0,
        habits: 0,
      },
      spaceDestinations: [
        {
          sourceName: "Работа",
          targetSpaceId: "sp-rabota",
          targetName: "Работа",
          status: "existing",
          matchedBy: "name",
          itemCount: 1,
        },
        ...newDestinations,
      ],
      truncated: true,
      spaceNames: newDestinations.map((d) => d.targetName),
      labelNames: [],
      sampleItems: [],
      warnings: [
        "996 items were left out (limit is 500 per import).",
        "Warning two",
        "Warning three",
        "Warning four",
        "Warning five",
        "Warning six — must still be shown",
      ],
    };
    const check = vi.spyOn(api, "previewImport").mockResolvedValue({ preview });
    vi.spyOn(api, "getVaultMirrorConfig").mockResolvedValue({ dir: null });
    openSettings("data");

    // Export everything card notes History & old page versions stay in backups
    const exportCard = within(screen.getByRole("region", { name: "Export everything" }));
    expect(exportCard.getByText(/A backup has those too\./)).toBeTruthy();

    const importCard = within(screen.getByRole("region", { name: "Import tasks" }));
    const fileInput = document.querySelector<HTMLInputElement>(
      'input[type="file"][accept*=".json"]',
    );
    expect(fileInput).toBeTruthy();

    // 3 MB CSV is refused immediately
    const bigCsv = new File(["x".repeat(3 * 1024 * 1024)], "big.csv", { type: "text/csv" });
    fireEvent.change(fileInput as HTMLInputElement, { target: { files: [bigCsv] } });
    await importCard.findByText("big.csv is larger than 2 MB.");

    // 3 MB Trello JSON is refused because only B4Work JSON exports can be > 2 MB
    const bigTrello = new File(
      [JSON.stringify({ cards: [], lists: [], pad: "t".repeat(3 * 1024 * 1024) })],
      "board.json",
      { type: "application/json" },
    );
    fireEvent.change(fileInput as HTMLInputElement, { target: { files: [bigTrello] } });
    await importCard.findByText(/board\.json is larger than 2 MB\./);

    // 3 MB B4Work JSON export IS accepted and previewed!
    const bigB4WorkText = JSON.stringify({
      schemaVersion: 2,
      items: [],
      pad: "b".repeat(3 * 1024 * 1024),
    });
    const bigB4Work = new File([bigB4WorkText], "b4work-export.json", {
      type: "application/json",
    });
    fireEvent.change(fileInput as HTMLInputElement, { target: { files: [bigB4Work] } });
    await waitFor(() => expect(check).toHaveBeenCalled());

    const found = within(await importCard.findByRole("region", { name: "What would be added" }));
    expect(
      found.getByText("1,496 items in the file, 500 would be added (3 are in the Trash here)"),
    ).toBeTruthy();
    expect(found.getByText("1 item into Работа, which is already here")).toBeTruthy();
    expect(found.getByText("583 items into 86 new Spaces")).toBeTruthy();
    // Expandable list includes the 86th Space name
    expect(found.getByText(/New Space 86/)).toBeTruthy();
    // All 6 warnings are shown (not silently cut off at 5!)
    expect(found.getByText("Warning six — must still be shown")).toBeTruthy();
  });

  it("shows a quiet informational note when imported due dates had a time of day (#31)", async () => {
    const preview: WorkspaceImportPreview = {
      detectedFormat: "trello_json",
      counts: {
        items: 3,
        subtasks: 0,
        spacesToCreate: 1,
        labelsToCreate: 0,
        pages: 0,
        habits: 0,
        skipped: 0,
      },
      dueTimesNormalized: 3,
      spaceNames: ["Board"],
      labelNames: [],
      sampleItems: [],
      warnings: [],
    };
    vi.spyOn(api, "previewImport").mockResolvedValue({ preview });
    vi.spyOn(api, "getVaultMirrorConfig").mockResolvedValue({ dir: null });
    openSettings("data");

    const card = within(screen.getByRole("region", { name: "Import tasks" }));
    fireEvent.click(card.getByRole("button", { name: "Paste text" }));
    fireEvent.change(card.getByLabelText("Text to import"), {
      target: { value: '{"name":"Board","lists":[],"cards":[]}' },
    });

    const found = within(await card.findByRole("region", { name: "What would be added" }));
    const note = found.getByText("3 due dates had a time of day; B4Work keeps the day.");
    expect(note.className).toContain("text-ink-secondary");
    expect(note.className).not.toContain("text-warning");
  });

  it("offers a new Space named after the file or Linear team, keeps warnings readable after import, and shows removed/unsupported calendar events (#53, #54, #60, #40)", async () => {
    const linearPreview: WorkspaceImportPreview = {
      detectedFormat: "linear_csv",
      counts: {
        items: 3,
        subtasks: 0,
        spacesToCreate: 1,
        labelsToCreate: 1,
        pages: 0,
        habits: 0,
        skipped: 2,
      },
      skippedSummary: "2 archived cards",
      undatedCompletedCount: 2,
      suggestedSpaceName: "Website",
      spaceNames: ["Website"],
      labelNames: ["Relaunch"],
      sampleItems: [],
      warnings: [
        '"Water the plants" gets no day, because "every 3rd Friday" isn\'t a date.',
        "Left out from the file: Created dates (3 items).",
      ],
    };
    const check = vi.spyOn(api, "previewImport").mockResolvedValue({ preview: linearPreview });
    const commit = vi.spyOn(api, "commitImport").mockResolvedValue({
      result: {
        detectedFormat: "linear_csv",
        batchId: "imp-lin",
        created: { spaces: 1, labels: 1, items: 3, subtasks: 0, pages: 0, habits: 0 },
        skipped: 0,
        warnings: linearPreview.warnings,
      },
    });
    const syncIcs = vi.spyOn(api, "syncIcs").mockResolvedValue({
      result: {
        connector: "ics",
        created: 0,
        updated: 1,
        skipped: 2,
        removed: 2,
        unsupportedEvents: ["Hourly ping"],
        totalProcessed: 3,
        batchId: "ics-batch",
      },
    });
    vi.spyOn(api, "getVaultMirrorConfig").mockResolvedValue({ dir: null });
    openSettings("data");

    // 1. Task import card: auto-selects New Space: Website for Linear CSV, shows warning count,
    //    skippedSummary, undatedCompletedCount, and keeps warnings visible after import!
    const importCard = within(screen.getByRole("region", { name: "Import tasks" }));
    const fileInput = document.querySelector<HTMLInputElement>(
      'input[type="file"][accept*=".csv"]',
    );
    const linearFile = new File(["ID,Team,Title,Status\nWEB-1,Website,Test,Todo"], "Moving.csv", {
      type: "text/csv",
    });
    fireEvent.change(fileInput as HTMLInputElement, { target: { files: [linearFile] } });

    const previewRegion = within(
      await importCard.findByRole("region", { name: "What would be added" }),
    );
    expect(previewRegion.getByText(/and skip 2 archived cards/)).toBeTruthy();
    expect(
      previewRegion.getByText("2 finished items have no date, so they aren't counted in Metrics."),
    ).toBeTruthy();
    expect(previewRegion.getByText("2 warnings")).toBeTruthy();

    // Auto-switched Add to -> New Space: Website and re-checked with createSpaceName
    await waitFor(() =>
      expect(check).toHaveBeenLastCalledWith(
        expect.objectContaining({ createSpaceName: "Website" }),
      ),
    );
    expect((importCard.getByLabelText("New Space name") as HTMLInputElement).value).toBe("Website");

    fireEvent.click(importCard.getByRole("button", { name: "Import" }));
    await screen.findByText("Imported 3 items, 1 Space, and 1 label");
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({ createSpaceName: "Website" }));

    // Warnings stay readable AFTER the import completes!
    const afterWarnings = within(
      await importCard.findByRole("region", { name: "Last import warnings" }),
    );
    expect(afterWarnings.getByText("2 warnings")).toBeTruthy();
    expect(
      afterWarnings.getByText(
        '"Water the plants" gets no day, because "every 3rd Friday" isn\'t a date.',
      ),
    ).toBeTruthy();

    // 2. Calendar import card: shows ", 2 removed" in toast and keeps unsupported RRULE notice visible!
    const calCard = within(screen.getByRole("region", { name: "Import calendar events" }));
    fireEvent.click(calCard.getByRole("button", { name: "Paste text" }));
    fireEvent.change(calCard.getByLabelText("Text to import"), {
      target: { value: "BEGIN:VCALENDAR\nEND:VCALENDAR" },
    });
    fireEvent.click(calCard.getByRole("button", { name: "Import events" }));
    await screen.findByText("Calendar: 0 new, 1 updated, 2 unchanged, 2 removed");
    expect(syncIcs).toHaveBeenCalled();
    expect(
      calCard.getByText(
        "Left out 1 event that repeats in a way B4Work can't read yet: Hourly ping",
      ),
    ).toBeTruthy();
  });

  it("configures Hours for a day under General using a text input with decimal validation and clear", async () => {
    const updateCapacity = vi
      .spyOn(api, "updateDailyCapacity")
      .mockImplementation(async (dailyCapacityMinutes) => ({ dailyCapacityMinutes }));

    openSettings("general", undefined, { dailyCapacityMinutes: null });
    const card = within(screen.getByRole("region", { name: "Hours for a day" }));
    const input = card.getByLabelText<HTMLInputElement>("Hours for a day");
    expect(input.type).toBe("text");
    expect(input.inputMode).toBe("decimal");
    expect(input.value).toBe("");

    // Rejects invalid text and out-of-range numbers without calling the API
    fireEvent.change(input, { target: { value: "30" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(card.getByRole("alert").textContent).toContain("up to 24");
    expect(updateCapacity).not.toHaveBeenCalled();

    // Escape reverts the invalid draft and clears the error
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
    expect(card.queryByRole("alert")).toBeNull();

    // Valid decimal saves in minutes (6.5 hours -> 390 minutes)
    fireEvent.change(input, { target: { value: "6.5" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(updateCapacity).toHaveBeenLastCalledWith(390));

    // When configured, displays saved hours and lets users clear back to null
    cleanup();
    openSettings("general", undefined, { dailyCapacityMinutes: 360 });
    const configured = within(screen.getByRole("region", { name: "Hours for a day" }));
    expect(configured.getByLabelText<HTMLInputElement>("Hours for a day").value).toBe("6");
    fireEvent.click(configured.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(updateCapacity).toHaveBeenLastCalledWith(null));
  });

  it("does not loop preview or disable Import on single-team Linear CSVs when clearing the Space name or switching destination", async () => {
    const linearPreview: WorkspaceImportPreview = {
      detectedFormat: "linear_csv",
      counts: {
        items: 2,
        subtasks: 0,
        spacesToCreate: 1,
        labelsToCreate: 0,
        pages: 0,
        habits: 0,
        skipped: 0,
      },
      suggestedSpaceName: "Platform",
      spaceNames: ["Platform"],
      labelNames: [],
      sampleItems: [],
      warnings: [],
    };
    const check = vi.spyOn(api, "previewImport").mockResolvedValue({ preview: linearPreview });
    vi.spyOn(api, "getVaultMirrorConfig").mockResolvedValue({ dir: null });
    openSettings("data");

    const importCard = within(screen.getByRole("region", { name: "Import tasks" }));
    fireEvent.click(importCard.getByRole("button", { name: "Paste text" }));
    fireEvent.change(importCard.getByLabelText("Text to import"), {
      target: { value: "ID,Team,Title,Status\nPLT-1,Platform,Ship API,Todo" },
    });

    // Auto-select switches to New Space: Platform and settles with Import enabled
    const importBtn = () => importCard.getByRole<HTMLButtonElement>("button", { name: "Import" });
    await waitFor(() => expect(importBtn().disabled).toBe(false));
    await waitFor(() =>
      expect(check).toHaveBeenLastCalledWith(
        expect.objectContaining({ createSpaceName: "Platform" }),
      ),
    );
    expect(importCard.getByLabelText<HTMLInputElement>("New Space name").value).toBe("Platform");

    // 1. Clearing New Space name fires preview ONCE with fallback "Imported tasks" and re-enables Import (no loop!)
    check.mockClear();
    fireEvent.change(importCard.getByLabelText("New Space name"), { target: { value: "" } });
    await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    expect(check).toHaveBeenLastCalledWith(
      expect.objectContaining({ createSpaceName: "Imported tasks" }),
    );
    await waitFor(() => expect(importBtn().disabled).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(check).toHaveBeenCalledTimes(1);
    expect(importBtn().disabled).toBe(false);

    // 2. Switching destination to an existing Space fires preview ONCE and keeps Import enabled (no loop!)
    check.mockClear();
    fireEvent.change(importCard.getByLabelText("Add to"), { target: { value: "garden" } });
    await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    expect(check).toHaveBeenLastCalledWith(expect.objectContaining({ targetSpaceId: "garden" }));
    expect(check.mock.calls[0]?.[0]).not.toHaveProperty("createSpaceName");
    await waitFor(() => expect(importBtn().disabled).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(check).toHaveBeenCalledTimes(1);
    expect(importBtn().disabled).toBe(false);

    // 3. Switching destination to Intake (no Space) fires preview ONCE and keeps Import enabled (no loop!)
    check.mockClear();
    fireEvent.change(importCard.getByLabelText("Add to"), { target: { value: "" } });
    await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    expect(check).toHaveBeenLastCalledWith(expect.objectContaining({ targetSpaceId: null }));
    expect(check.mock.calls[0]?.[0]).not.toHaveProperty("createSpaceName");
    await waitFor(() => expect(importBtn().disabled).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(check).toHaveBeenCalledTimes(1);
    expect(importBtn().disabled).toBe(false);
  });
});
