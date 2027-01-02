import type { AboutPayload, BackupInfo, Item } from "@b4work/contracts";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  api,
  getPendingRestartSaves,
  RESTART_WAIT_MS,
  resetDaemonReachabilityForTests,
} from "../lib/api.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { pushToast, ToastProvider } from "../lib/toast.tsx";
import { resetLiveSyncStateForTests, useLiveSync } from "../lib/useLiveSync.ts";
import BoardKanbanView from "../modules/board/BoardKanbanView.tsx";
import BoardListView from "../modules/board/BoardListView.tsx";
import { createAppRouter } from "../router.tsx";
import { AboutSettings } from "../settings/AboutSettings.tsx";
import { BackupsSettings } from "../settings/BackupsSettings.tsx";
import { AppShell } from "../shell/AppShell.tsx";
import { ItemRow } from "../ui/ItemRow.tsx";
import { makeBootstrap, makeItem, makeSpace, show } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";

describe("Issue #67 web UI fixes", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetDaemonReachabilityForTests();
    resetLiveSyncStateForTests();
  });

  it("Item 1: BoardKanbanView orders Done and Canceled columns newest-first while keeping open columns by position", () => {
    const spaceEntry = makeSpace("shop", "Shop");
    const items: Item[] = [
      makeItem("Open first", { spaceId: "shop", statusId: "todo", position: "a0" }),
      makeItem("Open second", { spaceId: "shop", statusId: "todo", position: "a1" }),
      makeItem("Done oldest", {
        spaceId: "shop",
        statusId: "done",
        position: "a0",
        completedAt: "2026-12-20T10:00:00.000Z",
        updatedAt: "2026-12-20T10:00:00.000Z",
      }),
      makeItem("Done newest", {
        spaceId: "shop",
        statusId: "done",
        position: "z9",
        completedAt: "2026-12-22T15:00:00.000Z",
        updatedAt: "2026-12-22T15:00:00.000Z",
      }),
      makeItem("Done middle", {
        spaceId: "shop",
        statusId: "done",
        position: "m5",
        completedAt: "2026-12-21T12:00:00.000Z",
        updatedAt: "2026-12-21T12:00:00.000Z",
      }),
      makeItem("Canceled old", {
        spaceId: "shop",
        statusId: "canceled",
        position: "a0",
        updatedAt: "2026-12-19T08:00:00.000Z",
      }),
      makeItem("Canceled new", {
        spaceId: "shop",
        statusId: "canceled",
        position: "z9",
        updatedAt: "2026-12-22T16:00:00.000Z",
      }),
    ];

    show(
      <BoardKanbanView
        space={spaceEntry}
        items={items}
        subtaskCounts={{}}
        customFieldsEnabled={false}
        onOpenItem={() => {}}
      />,
    );

    const cardTitles = (regionName: string) =>
      within(screen.getByRole("region", { name: regionName }))
        .getAllByRole("button")
        .filter((btn) => btn.hasAttribute("data-item-trigger"))
        .map((btn) => btn.textContent?.trim());

    expect(cardTitles("Todo column")).toEqual(["Open first", "Open second"]);
    expect(cardTitles("Done column")).toEqual(["Done newest", "Done middle", "Done oldest"]);

    // Expand Canceled column (collapsed by default) and verify newest updatedAt is first
    fireEvent.click(screen.getByRole("button", { name: "Expand Canceled column" }));
    expect(cardTitles("Canceled column")).toEqual(["Canceled new", "Canceled old"]);
  });

  it("Item 2: keeps an in-flight save waiting past the 15s offline bar and saves it when B4Work returns at 25s", async () => {
    vi.useFakeTimers();

    class FakeEventSource {
      static readonly CLOSED = 2;
      static opened: FakeEventSource[] = [];
      readyState = 1;
      private readonly listeners = new Map<string, (event: { data: string }) => void>();
      constructor() {
        FakeEventSource.opened.push(this);
      }
      addEventListener(type: string, listener: (event: { data: string }) => void) {
        this.listeners.set(type, listener);
      }
      removeEventListener(type: string, listener: (event: { data: string }) => void) {
        if (this.listeners.get(type) === listener) this.listeners.delete(type);
      }
      close() {
        this.readyState = FakeEventSource.CLOSED;
      }
      emitError() {
        this.readyState = 0;
        act(() => this.listeners.get("error")?.({ data: "{}" }));
      }
    }

    vi.stubGlobal("EventSource", FakeEventSource);
    let isDown = true;
    vi.stubGlobal("fetch", async (path: string) => {
      if (isDown) throw new TypeError("Failed to fetch");
      return Response.json({ item: makeItem("Saved", { id: "i1" }), path });
    });

    const client = createQueryClient();
    const { result } = renderHook(() => useLiveSync(() => {}), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });

    // t = 0s: daemon stops -> SSE drops
    FakeEventSource.opened[0]?.emitError();
    expect(result.current).toBe("reconnecting");

    // t = 1.5s: user ticks an item
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    const savePromise = api.updateItem("i1", { completedAt: "2026-12-22T12:00:00.000Z" });
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(getPendingRestartSaves()).toBe(1);

    // t = 15s: offline bar triggers (markDaemonOffline called), but the pending save MUST stay alive!
    await act(() => vi.advanceTimersByTimeAsync(14_000));
    expect(result.current).toBe("offline");
    expect(getPendingRestartSaves()).toBe(1);

    // Offline banner reflects the pending save
    const bootstrap = makeBootstrap();
    const router = createAppRouter();
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <RouterProvider
            router={router}
            InnerWrap={() => (
              <AppShell
                bootstrap={bootstrap}
                syncStatus="offline"
                onRetryBootstrap={() => {}}
                onOpenItem={() => {}}
                onCloseItem={() => {}}
                focusWindowOpen={false}
                onOpenFocusWindow={() => {}}
                onCloseFocusWindow={() => {}}
              >
                <div>Body</div>
              </AppShell>
            )}
          />
        </ToastProvider>
      </QueryClientProvider>,
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText(/Still trying to save your last change/)).toBeTruthy();

    // t = 25s: daemon comes back -> the tick succeeds instead of being lost!
    await act(() => vi.advanceTimersByTimeAsync(9_500));
    isDown = false;
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    const saved = await savePromise;
    expect(saved.item.id).toBe("i1");
    expect(getPendingRestartSaves()).toBe(0);
    expect(RESTART_WAIT_MS).toBe(60_000);
  });

  it("Item 3: Settings > About displays commit & date for dev builds while preserving semver changelog matching", async () => {
    const about: AboutPayload = {
      version: "1.9.0",
      build: { commit: "da8704c", date: "2026-12-25" },
      dataDir: "/Users/alex/.b4work",
      changelog: [{ version: "1.9.0", date: "2026-12-30", notesMd: "- Latest changes" }],
      update: {
        state: "up_to_date",
        currentVersion: "1.9.0",
        repository: "example/b4work",
        repositorySource: "package",
        autoCheck: false,
        checkedAt: null,
        latestVersion: "1.9.0",
        tag: "v1.9.0",
        releaseUrl: null,
        publishedAt: null,
        notesMd: null,
        installCommand: null,
        message: null,
        install: {
          supported: false,
          unsupportedReason: null,
          phase: "idle",
          targetVersion: null,
          progressPercent: null,
          error: null,
          updatedAt: null,
        },
      },
    };
    vi.spyOn(api, "getAbout").mockResolvedValue(about);

    const client = createQueryClient();
    client.setQueryData(queryKeys.about(), about);
    const router = createAppRouter();
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <RouterProvider router={router} InnerWrap={() => <AboutSettings />} />
        </ToastProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("v1.9.0 (da8704c, Dec 25)")).toBeTruthy();
    expect(screen.getByText("Current")).toBeTruthy();
  });

  it("Item 8: double-clicking New page creates only one Untitled page", async () => {
    let server: RealServer | null = null;
    try {
      server = await startServer();
      await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
      vi.stubGlobal(
        "EventSource",
        class {
          addEventListener() {}
          removeEventListener() {}
          close() {}
        },
      );
      window.history.replaceState(null, "", "/pages");
      const client = createQueryClient();
      render(
        <QueryClientProvider client={client}>
          <ToastProvider>
            <RouterProvider router={createAppRouter()} />
          </ToastProvider>
        </QueryClientProvider>,
      );

      const newPageBtn = await screen.findByRole("button", { name: "New page" });
      // Rapid double-click (click 1 detail=1, click 2 detail=2)
      fireEvent.click(newPageBtn, { detail: 1 });
      fireEvent.click(newPageBtn, { detail: 2 });

      await waitFor(async () => {
        const { pages } = await api.listPages();
        expect(pages).toHaveLength(1);
      });

      // Even a second synthetic click shortly after the first resolves does not make a duplicate empty Untitled page
      fireEvent.click(screen.getByRole("button", { name: "New page" }));
      await new Promise((r) => setTimeout(r, 50));
      const { pages } = await api.listPages();
      expect(pages).toHaveLength(1);
      expect(pages[0]?.title).toBe("Untitled");
    } finally {
      window.history.replaceState(null, "", "/");
      await server?.stop();
    }
  });

  it("Item 9: double-clicking Back up now only fires one backup request", async () => {
    const backup: BackupInfo = {
      filename: "b4work-2026-12-25-221715.sqlite",
      createdAt: "2026-12-25T22:17:15.000Z",
      sizeBytes: 4096,
    };
    const createBackup = vi
      .spyOn(api, "createBackup")
      .mockImplementation(async () => ({ backup, offsiteSync: null, offsiteError: null }));
    vi.spyOn(api, "listBackups").mockResolvedValue({ backups: [], lastRestore: null });
    vi.spyOn(api, "getBackupOffsite").mockResolvedValue({
      offsite: {
        config: { dir: null, autoCopy: true, computerName: "Laptop", encrypt: false },
        destinations: [],
        canPickFolder: false,
        syncedFilenames: [],
        onlyOffsite: [],
        totalFilesBytes: 0,
        copyProgress: null,
        encryption: {
          enabled: false,
          hasKeyFile: false,
          keyId: null,
          keyCreatedAt: null,
          encryptedBackupsCount: 0,
          unencryptedBackupsCount: 0,
        },
      },
    } as never);
    vi.spyOn(api, "getFileStorage").mockResolvedValue({
      storage: {
        databaseSizeBytes: 4096,
        fileCount: 0,
        totalBytes: 0,
        unusedCount: 0,
        unusedBytes: 0,
        recentUnusedCount: 0,
        recentUnusedBytes: 0,
        unusedMinAgeDays: 30,
        offsiteBackupDir: null,
        files: [],
      },
    });
    vi.spyOn(api, "listRoutines").mockResolvedValue({
      routines: [
        {
          id: "routine-daily-backup",
          kind: "daily_backup",
          name: "Daily backup",
          description: "Keeps a copy every day.",
          enabled: true,
          schedule: "daily",
          lastRunAt: null,
          lastStatus: null,
          lastSummary: null,
          config: {},
        },
      ],
    } as never);

    show(<BackupsSettings />);
    const btn = await screen.findByRole("button", { name: "Back up now" });
    fireEvent.click(btn, { detail: 1 });
    fireEvent.click(btn, { detail: 2 });

    await waitFor(() => expect(createBackup).toHaveBeenCalledTimes(1));
  });

  it("Item 10: Toast notifications pause countdown on pointer hover and keyboard focus (WCAG 2.2.1)", async () => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <button type="button">Outside</button>
      </ToastProvider>,
    );

    const onUndo = vi.fn();
    act(() => {
      pushToast({
        tone: "info",
        message: 'Archived "T 3"',
        actionLabel: "Undo",
        onAction: onUndo,
      });
    });

    const toastEl = screen.getByRole("status");
    const undoBtn = screen.getByRole("button", { name: "Undo" });
    const dismissBtn = screen.getByRole("button", { name: "Dismiss notification" });

    // Advance 3s (half of 6s), then hover -> stays visible even after 20 more seconds
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    fireEvent.mouseEnter(toastEl);
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(screen.getByRole("status")).toBeTruthy();

    // Move keyboard focus onto Undo, then leave pointer -> still paused because focus is inside
    fireEvent.focus(undoBtn);
    fireEvent.mouseLeave(toastEl);
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(screen.getByRole("status")).toBeTruthy();

    // Tabbing from Undo to Dismiss inside the same toast keeps it paused
    fireEvent.blur(undoBtn, { relatedTarget: dismissBtn });
    fireEvent.focus(dismissBtn);
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(screen.getByRole("status")).toBeTruthy();

    // Blurring outside the toast resumes the remaining 3s countdown and dismisses cleanly
    const outside = screen.getByRole("button", { name: "Outside" });
    fireEvent.blur(dismissBtn, { relatedTarget: outside });
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByRole("status")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("Item 11: in Select mode, clicking a row toggles selection while Enter and the explicit Open action open the item", async () => {
    const spaceEntry = makeSpace("work", "Work");
    const items: Item[] = [
      makeItem("First task", { spaceId: "work", statusId: "todo", position: "a0" }),
      makeItem("Second task", { spaceId: "work", statusId: "todo", position: "a1" }),
      makeItem("Third task", { spaceId: "work", statusId: "todo", position: "a2" }),
    ];
    const onOpen = vi.fn();

    // 1. Space List view (`BoardListView` / `ListTreeRow`)
    show(
      <BoardListView
        space={spaceEntry}
        items={items}
        subtaskCounts={{}}
        customFieldsEnabled={false}
        onOpenItem={onOpen}
      />,
    );

    // Normal mode: clicking title opens the item
    fireEvent.click(screen.getByRole("button", { name: "First task" }));
    expect(onOpen).toHaveBeenCalledWith(items[0]?.id);
    onOpen.mockClear();

    // Turn on Select mode
    fireEvent.click(screen.getByRole("button", { name: "Select" }));

    // Clicking title selects instead of opening
    fireEvent.click(screen.getByRole("button", { name: "First task" }));
    expect(onOpen).not.toHaveBeenCalled();
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", { name: 'Select "First task"' }).checked,
    ).toBe(true);

    // Shift+Click on Third task selects range First..Third without opening
    fireEvent.click(screen.getByRole("button", { name: "Third task" }), { shiftKey: true });
    expect(onOpen).not.toHaveBeenCalled();
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", { name: 'Select "Second task"' }).checked,
    ).toBe(true);
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", { name: 'Select "Third task"' }).checked,
    ).toBe(true);

    // Clicking an already-selected row unselects it instead of opening
    fireEvent.click(screen.getByRole("button", { name: "Second task" }));
    expect(onOpen).not.toHaveBeenCalled();
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", { name: 'Select "Second task"' }).checked,
    ).toBe(false);

    // Pressing Enter on the row opens it
    fireEvent.keyDown(screen.getByRole("button", { name: "First task" }), { key: "Enter" });
    expect(onOpen).toHaveBeenCalledWith(items[0]?.id);
    onOpen.mockClear();

    // Clicking the explicit Open button opens it without changing selection
    fireEvent.click(screen.getByRole("button", { name: 'Open "Third task"' }));
    expect(onOpen).toHaveBeenCalledWith(items[2]?.id);
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", { name: 'Select "Third task"' }).checked,
    ).toBe(true);

    // 2. Shared `ItemRow` (used by `SpaceItemRow`, `Intake`, `DayPlan`, `Views`)
    cleanup();
    onOpen.mockClear();
    const toggleItem = vi.fn();
    show(
      <ItemRow
        item={items[0] as Item}
        selection={{
          isSelected: () => false,
          isSelecting: true,
          toggleItem,
        }}
        onToggleDone={() => {}}
        onOpen={() => onOpen(items[0]?.id)}
        badges={null}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "First task" }), { shiftKey: true });
    expect(toggleItem).toHaveBeenCalledWith(items[0]?.id, true);
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole("button", { name: "First task" }), { key: "Enter" });
    expect(onOpen).toHaveBeenCalledWith(items[0]?.id);
    onOpen.mockClear();

    fireEvent.click(screen.getByRole("button", { name: 'Open "First task"' }));
    expect(onOpen).toHaveBeenCalledWith(items[0]?.id);

    // 3. Kanban Board (`BoardKanbanView` / `CardPlace`)
    cleanup();
    onOpen.mockClear();
    show(
      <BoardKanbanView
        space={spaceEntry}
        items={items}
        subtaskCounts={{}}
        customFieldsEnabled={false}
        onOpenItem={onOpen}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByRole("button", { name: "First task" }));
    expect(onOpen).not.toHaveBeenCalled();
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", { name: 'Select "First task"' }).checked,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: 'Open "First task"' }));
    expect(onOpen).toHaveBeenCalledWith(items[0]?.id);
  });
});
