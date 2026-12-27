import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { DamagedDatabaseScreen } from "../shell/DamagedDatabaseScreen.tsx";
import { show } from "./fixtures.tsx";
import { openFrame } from "./openFrame.tsx";
import { type RealServer, startServer } from "./realServer.ts";

describe("Damaged database recovery UI (#173)", () => {
  const reload = vi.fn();

  beforeEach(() => {
    reload.mockReset();
    vi.stubGlobal("location", { ...window.location, reload });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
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
