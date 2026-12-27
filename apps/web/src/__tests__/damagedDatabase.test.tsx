import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api, resetDaemonReachabilityForTests } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { createAppRouter } from "../router.tsx";
import { DamagedDatabaseScreen } from "../shell/DamagedDatabaseScreen.tsx";
import { show } from "./fixtures.tsx";
import { openFrame } from "./openFrame.tsx";
import { type RealServer, startServer } from "./realServer.ts";

function renderAppAt(path = "/") {
  window.history.replaceState(null, "", path);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <RouterProvider router={createAppRouter()} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("Damaged database recovery UI (#173) & start screen states (#77)", () => {
  const reload = vi.fn();

  beforeEach(() => {
    reload.mockReset();
    vi.stubGlobal("location", { ...window.location, reload });
    vi.stubGlobal(
      "EventSource",
      class {
        addEventListener() {}
        removeEventListener() {}
        close() {}
      },
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetDaemonReachabilityForTests();
    window.history.replaceState(null, "", "/");
  });

  it("shows the last good backup date and restores directly from DamagedDatabaseScreen", async () => {
    const goodAt = "2026-12-21T08:00:00.000Z";
    const earlierAt = "2026-12-20T08:00:00.000Z";
    vi.spyOn(api, "listBackups").mockResolvedValue({
      backups: [
        {
          filename: "b4work-2026-12-22-090000.sqlite",
          sizeBytes: 0,
          createdAt: "2026-12-22T09:00:00.000Z",
          invalidReason: "empty",
        },
        {
          filename: "b4work-2026-12-21-080000.sqlite",
          sizeBytes: 420_000,
          createdAt: goodAt,
        },
        {
          filename: "b4work-2026-12-20-080000.sqlite",
          sizeBytes: 410_000,
          createdAt: earlierAt,
        },
      ],
      lastRestore: null,
    });
    vi.spyOn(api, "verifyBackup").mockResolvedValue({
      verification: {
        ok: true,
        filePath: "b4work-2026-12-21-080000.sqlite",
        sizeBytes: 420_000,
        integrityOk: true,
        foreignKeysOk: true,
        fts5Ok: true,
        schemaValid: true,
        counts: {
          spaces: 1,
          items: 8,
          pages: 2,
          habits: 0,
          cycles: 0,
          standingOrders: 0,
          focusSessions: 0,
          events: 20,
        },
        errors: [],
      },
    });
    const restore = vi.spyOn(api, "restoreBackup").mockResolvedValue({
      restore: {
        at: "2026-12-22T09:10:00.000Z",
        backupFilename: "b4work-2026-12-21-080000.sqlite",
        safetyCopyFilename: "b4work-pre-restore-corrupt-2026-12-22-091000.sqlite",
      },
      counts: {
        spaces: 1,
        items: 8,
        pages: 2,
        habits: 0,
        cycles: 0,
        standingOrders: 0,
        focusSessions: 0,
        events: 20,
      },
    });

    show(
      <DamagedDatabaseScreen
        details={{
          corrupt: true,
          lastGoodBackup: {
            filename: "b4work-2026-12-21-080000.sqlite",
            createdAt: goodAt,
          },
        }}
        onRetry={vi.fn()}
      />,
    );

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Your B4Work database is damaged");
    expect(alert.textContent).toContain("damaged file is kept as a copy");
    expect(alert.textContent).toContain(formatMoment(goodAt));
    expect(await screen.findByText(formatMoment(earlierAt))).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Restore last good backup" }));
    const dialog = await screen.findByRole("dialog", {
      name: `Go back to ${formatMoment(goodAt)}?`,
    });
    await within(dialog).findByText("This backup has 1 Space, 8 items, and 2 pages.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore this backup" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(restore).toHaveBeenCalledWith("b4work-2026-12-21-080000.sqlite");
  });

  it("opens the 'Go back to a backup' dialog to browse local or folder backups and restore (#77)", async () => {
    const goodAt = "2026-12-21T08:00:00.000Z";
    const emptyAt = "2026-12-22T09:00:00.000Z";
    vi.spyOn(api, "listBackups").mockResolvedValue({
      backups: [
        {
          filename: "b4work-2026-12-22-090000.sqlite",
          sizeBytes: 0,
          createdAt: emptyAt,
          invalidReason: "empty",
        },
        {
          filename: "b4work-2026-12-21-080000.sqlite",
          sizeBytes: 420_000,
          createdAt: goodAt,
        },
      ],
      lastRestore: null,
    });
    vi.spyOn(api, "getBackupOffsite").mockResolvedValue({
      offsite: {
        config: {
          dir: null,
          autoCopy: false,
          computerName: "Alex-Mac",
          lastSyncedAt: null,
          lastError: null,
          firstErrorAt: null,
          hasCopies: false,
        },
        destinations: [
          {
            id: "icloud",
            kind: "icloud",
            label: "iCloud Drive",
            path: "/Users/alex/iCloud/B4Work",
            available: true,
          },
        ],
        syncedFilenames: [],
        onlyOffsite: [],
        totalLocalCount: 1,
        syncedCount: 0,
        totalFiles: 0,
        syncedFiles: 0,
        destinationAccessible: false,
        canPickFolder: false,
      },
    });
    vi.spyOn(api, "verifyBackup").mockResolvedValue({
      verification: {
        ok: true,
        filePath: "b4work-2026-12-21-080000.sqlite",
        sizeBytes: 420_000,
        integrityOk: true,
        foreignKeysOk: true,
        fts5Ok: true,
        schemaValid: true,
        counts: {
          spaces: 2,
          items: 5,
          pages: 1,
          habits: 0,
          cycles: 0,
          standingOrders: 0,
          focusSessions: 0,
          events: 10,
        },
        errors: [],
      },
    });
    const restore = vi.spyOn(api, "restoreBackup").mockResolvedValue({
      restore: {
        at: "2026-12-22T09:10:00.000Z",
        backupFilename: "b4work-2026-12-21-080000.sqlite",
        safetyCopyFilename: "b4work-pre-restore-corrupt-2026-12-22-091000.sqlite",
      },
      counts: {
        spaces: 2,
        items: 5,
        pages: 1,
        habits: 0,
        cycles: 0,
        standingOrders: 0,
        focusSessions: 0,
        events: 10,
      },
    });

    show(
      <DamagedDatabaseScreen details={{ corrupt: true, lastGoodBackup: null }} onRetry={vi.fn()} />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Go back to a backup" }));
    const picker = await screen.findByRole("dialog", { name: "Go back to a backup" });
    expect(within(picker).getByText("Empty file, not a backup")).toBeTruthy();
    expect(await within(picker).findByRole("button", { name: "iCloud Drive" })).toBeTruthy();

    fireEvent.click(
      within(picker).getByRole("button", {
        name: `Restore the backup from ${formatMoment(goodAt)}`,
      }),
    );
    const confirm = await screen.findByRole("dialog", {
      name: `Go back to ${formatMoment(goodAt)}?`,
    });
    await within(confirm).findByText("This backup has 2 Spaces, 5 items, and 1 page.");
    fireEvent.click(within(confirm).getByRole("button", { name: "Restore this backup" }));

    await waitFor(() => expect(restore).toHaveBeenCalledWith("b4work-2026-12-21-080000.sqlite"));
    await screen.findByRole("heading", { name: "Backup restored" });
    fireEvent.click(screen.getByRole("button", { name: "Open B4Work" }));
    expect(reload).toHaveBeenCalledOnce();
  });

  it("distinguishes start screen states: not running vs server error vs damaged database (#77)", async () => {
    const server: RealServer = await startServer();
    try {
      await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });

      // 1. No answer (network failure) -> "B4Work is not running"
      const getBootstrapSpy = vi
        .spyOn(api, "getBootstrap")
        .mockRejectedValueOnce(new TypeError("Failed to fetch"));
      renderAppAt("/today");
      expect(await screen.findByText("B4Work is not running")).toBeTruthy();
      expect(screen.getByText(/b4work start/)).toBeTruthy();
      cleanup();

      // 2. Server answered with an error (e.g. disk full 507) -> displays server error, NOT "B4Work is not running"
      const diskFullMessage =
        "The disk of this computer is full, so nothing can be saved. Make some room, then try again.";
      getBootstrapSpy.mockRejectedValueOnce(
        new ApiError(diskFullMessage, 507, "DISK_FULL", { kind: "disk_full" }),
      );
      renderAppAt("/today");
      expect(await screen.findByRole("heading", { name: "B4Work couldn't open" })).toBeTruthy();
      expect(screen.getByText(diskFullMessage)).toBeTruthy();
      expect(screen.queryByText("B4Work is not running")).toBeNull();
      // Clicking "Try again" retries and opens the workspace once the server recovers
      getBootstrapSpy.mockRestore();
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await screen.findByRole("navigation", { name: "Workspace navigation" });
      cleanup();

      // 3. Damaged database (DATABASE_CORRUPT) -> shows DamagedDatabaseScreen with "Go back to a backup"
      vi.spyOn(api, "getBootstrap").mockRejectedValueOnce(
        new ApiError("Your B4Work database is damaged.", 500, "DATABASE_CORRUPT", {
          corrupt: true,
          lastGoodBackup: null,
        }),
      );
      vi.spyOn(api, "listBackups").mockResolvedValue({ backups: [], lastRestore: null });
      renderAppAt("/today");
      expect(
        await screen.findByRole("heading", { name: "Your B4Work database is damaged" }),
      ).toBeTruthy();
      expect(screen.queryByText("B4Work is not running")).toBeNull();
      expect(screen.getByRole("button", { name: "Go back to a backup" })).toBeTruthy();
    } finally {
      localStorage.clear();
      await server.stop();
    }
  });

  it("shows a damaged-database banner with direct restore in AppShell when bootstrap refetch fails with DATABASE_CORRUPT", async () => {
    const server: RealServer = await startServer();
    try {
      await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
      const goodAt = "2026-12-21T08:00:00.000Z";
      const err = new ApiError("Your B4Work database is damaged.", 500, "DATABASE_CORRUPT", {
        corrupt: true,
        lastGoodBackup: {
          filename: "b4work-2026-12-21-080000.sqlite",
          createdAt: goodAt,
        },
      });
      await openFrame("/today", { refetchError: err });
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("Your B4Work database is damaged.");
      expect(alert.textContent).toContain(formatMoment(goodAt));
      expect(within(alert).getByRole("button", { name: "Restore last good backup" })).toBeTruthy();
      expect(within(alert).getByRole("link", { name: "Open Backups" })).toBeTruthy();
    } finally {
      localStorage.clear();
      await server.stop();
    }
  });
});
