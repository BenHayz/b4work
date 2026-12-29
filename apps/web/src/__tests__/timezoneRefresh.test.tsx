import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, resetDaemonReachabilityForTests } from "../lib/api.ts";
import { getBrowserTimeZone } from "../lib/date.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { resetLiveSyncStateForTests, useLiveSync } from "../lib/useLiveSync.ts";
import MetricsView from "../modules/metrics/MetricsView.tsx";
import { TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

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

  removeEventListener(type: string) {
    this.listeners.delete(type);
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }

  emit(type: string, payload: Record<string, unknown>) {
    act(() => this.listeners.get(type)?.({ data: JSON.stringify(payload) }));
  }
}

describe("Web time zone hint and live SSE refresh", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetDaemonReachabilityForTests();
    resetLiveSyncStateForTests();
  });

  it("sends the browser IANA time zone on /api/bootstrap", async () => {
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      requested.push(url);
      return Response.json({ todayDateKey: TODAY });
    });

    const tz = getBrowserTimeZone();
    expect(tz).toBeTruthy();

    await api.getBootstrap(TODAY);
    expect(requested).toHaveLength(1);
    const parsed = new URL(requested[0] ?? "", "http://127.0.0.1");
    expect(parsed.pathname).toBe("/api/bootstrap");
    expect(parsed.searchParams.get("date")).toBe(TODAY);
    expect(parsed.searchParams.get("tz")).toBe(tz);
  });

  it("invalidates Metrics, Today, Weekly review, Space overview, and Bootstrap when SSE emits a timezone event", async () => {
    FakeEventSource.opened = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = createQueryClient();

    const loadBootstrap = vi.fn(async () => ({ todayDateKey: TODAY }));
    const loadMetrics = vi.fn(async () => ({ metrics: { total: { itemsDone: 0 } } }));
    const loadToday = vi.fn(async () => ({ summary: { dateKey: TODAY } }));
    const loadWeekly = vi.fn(async () => ({ review: { from: TODAY, to: TODAY } }));
    const loadOverview = vi.fn(async () => ({ overview: { dateKey: TODAY } }));

    renderHook(
      () => {
        useQuery({ queryKey: queryKeys.bootstrap(TODAY), queryFn: loadBootstrap });
        useQuery({ queryKey: queryKeys.metrics(14, TODAY), queryFn: loadMetrics });
        useQuery({ queryKey: queryKeys.todaySummary(TODAY), queryFn: loadToday });
        useQuery({ queryKey: queryKeys.weeklyReview(TODAY, "this"), queryFn: loadWeekly });
        useQuery({ queryKey: queryKeys.spaceOverview("sp1", TODAY), queryFn: loadOverview });
        return useLiveSync(() => {});
      },
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );

    await waitFor(() => {
      expect(loadBootstrap).toHaveBeenCalledTimes(1);
      expect(loadMetrics).toHaveBeenCalledTimes(1);
      expect(loadToday).toHaveBeenCalledTimes(1);
      expect(loadWeekly).toHaveBeenCalledTimes(1);
      expect(loadOverview).toHaveBeenCalledTimes(1);
    });

    const source = FakeEventSource.opened[0];
    source?.emit("connected", { restoredAt: null, timeZone: "Asia/Tokyo" });
    expect(loadMetrics).toHaveBeenCalledTimes(1);

    // Server detects a time zone change and broadcasts event: timezone
    source?.emit("timezone", { previous: "Asia/Tokyo", current: "America/New_York" });

    await waitFor(() => {
      expect(loadBootstrap).toHaveBeenCalledTimes(2);
      expect(loadMetrics).toHaveBeenCalledTimes(2);
      expect(loadToday).toHaveBeenCalledTimes(2);
      expect(loadWeekly).toHaveBeenCalledTimes(2);
      expect(loadOverview).toHaveBeenCalledTimes(2);
    });
  });

  it("catches up on first SSE connect when events committed after initial bootstrap, without redundant refetches when already current (#21)", async () => {
    FakeEventSource.opened = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = createQueryClient();

    const loadBootstrap = vi.fn(async () => ({
      todayDateKey: TODAY,
      recentEvents: [{ seq: 5 }],
    }));
    const loadProposals = vi.fn(async () => ({ proposals: [] }));

    renderHook(
      () => {
        useQuery({ queryKey: queryKeys.bootstrap(TODAY), queryFn: loadBootstrap });
        useQuery({ queryKey: queryKeys.proposals("pending"), queryFn: loadProposals });
        return useLiveSync(() => {});
      },
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );

    await waitFor(() => {
      expect(loadBootstrap).toHaveBeenCalledTimes(1);
      expect(loadProposals).toHaveBeenCalledTimes(1);
    });

    // Server already had 3 new proposals (seq 6..8) before EventSource finished subscribing
    FakeEventSource.opened[0]?.emit("connected", {
      latestSeq: 8,
      restoredAt: null,
      timeZone: "UTC",
    });

    await waitFor(() => {
      expect(loadBootstrap).toHaveBeenCalledTimes(2);
      expect(loadProposals).toHaveBeenCalledTimes(2);
    });

    // When latestSeq already matches bootstrap's latest event, no redundant refetch fires
    FakeEventSource.opened = [];
    const currentClient = createQueryClient();
    const loadCurrentBootstrap = vi.fn(async () => ({
      todayDateKey: TODAY,
      recentEvents: [{ seq: 8 }],
    }));
    const loadCurrentProposals = vi.fn(async () => ({ proposals: [] }));

    renderHook(
      () => {
        useQuery({ queryKey: queryKeys.bootstrap(TODAY), queryFn: loadCurrentBootstrap });
        useQuery({ queryKey: queryKeys.proposals("pending"), queryFn: loadCurrentProposals });
        return useLiveSync(() => {});
      },
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={currentClient}>{children}</QueryClientProvider>
        ),
      },
    );

    await waitFor(() => {
      expect(loadCurrentBootstrap).toHaveBeenCalledTimes(1);
      expect(loadCurrentProposals).toHaveBeenCalledTimes(1);
    });

    FakeEventSource.opened[0]?.emit("connected", {
      latestSeq: 8,
      restoredAt: null,
      timeZone: "UTC",
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(loadCurrentBootstrap).toHaveBeenCalledTimes(1);
    expect(loadCurrentProposals).toHaveBeenCalledTimes(1);
  });

  it("refetches bootstrap and day queries when an already-open tab wakes in a new browser time zone", async () => {
    FakeEventSource.opened = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = createQueryClient();

    let browserTz = "Asia/Tokyo";
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    function MockDateTimeFormat(...args: ConstructorParameters<typeof Intl.DateTimeFormat>) {
      const fmt = new OriginalDateTimeFormat(...args);
      const originalResolved = fmt.resolvedOptions.bind(fmt);
      fmt.resolvedOptions = () => ({ ...originalResolved(), timeZone: browserTz });
      return fmt;
    }
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(
      MockDateTimeFormat as unknown as typeof Intl.DateTimeFormat,
    );

    const loadBootstrap = vi.fn(async () => ({ todayDateKey: TODAY }));
    const loadMetrics = vi.fn(async () => ({ metrics: { total: { itemsDone: 0 } } }));

    renderHook(
      () => {
        useQuery({ queryKey: queryKeys.bootstrap(TODAY), queryFn: loadBootstrap });
        useQuery({ queryKey: queryKeys.metrics(14, TODAY), queryFn: loadMetrics });
        return useLiveSync(() => {});
      },
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );

    await waitFor(() => {
      expect(loadBootstrap).toHaveBeenCalledTimes(1);
      expect(loadMetrics).toHaveBeenCalledTimes(1);
    });

    browserTz = "America/New_York";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await waitFor(() => {
      expect(loadBootstrap).toHaveBeenCalledTimes(2);
      expect(loadMetrics).toHaveBeenCalledTimes(2);
    });
  });

  it("reloads an open Metrics view from 'Nothing was finished' to today's completion once the server syncs its time zone", async () => {
    const nodeEnv = (
      globalThis as unknown as { process: { env: Record<string, string | undefined> } }
    ).process.env;
    const originalTz = nodeEnv.TZ;
    const server: RealServer = await startServer();
    try {
      FakeEventSource.opened = [];
      vi.stubGlobal("EventSource", FakeEventSource);

      // Friday Dec 25, 2026 9:00 PM in New York = Saturday Dec 26 11:00 AM in Tokyo
      const instantIso = "2026-12-26T02:00:00.000Z";
      nodeEnv.TZ = "Asia/Tokyo";

      const { item } = await api.createItem({ title: "Stretch", scheduledFor: "2026-12-25" });
      await api.updateItem(item.id, { completedAt: instantIso });

      // Simulate a browser whose local day is Friday Dec 25 (New York) while the server is still in Tokyo
      const realGetMetrics = api.getMetrics.bind(api);
      vi.spyOn(api, "getMetrics").mockImplementation((days) => realGetMetrics(days, "2026-12-25"));

      const bootstrap = await api.getBootstrap("2026-12-25");
      const moduleState = bootstrap.modules.find(({ manifest }) => manifest.id === "metrics");
      if (!moduleState) throw new Error("Metrics module missing");
      const metricsModule = moduleState;

      function OpenMetricsWithLiveSync() {
        useLiveSync(() => {});
        return (
          <MetricsView bootstrap={bootstrap} moduleState={metricsModule} onOpenItem={() => {}} />
        );
      }

      showAt("/metrics", <OpenMetricsWithLiveSync />);
      await screen.findByText(/^Nothing was finished in the last 2 weeks\./);

      // Server detects New York time zone and broadcasts SSE event: timezone
      nodeEnv.TZ = "America/New_York";
      FakeEventSource.opened[0]?.emit("timezone", {
        previous: "Asia/Tokyo",
        current: "America/New_York",
      });

      // Open Metrics view automatically refetches and shows "Stretch" finished today
      await screen.findByRole("button", { name: "Stretch" });
      expect(screen.queryByText(/^Nothing was finished in the last 2 weeks\./)).toBeNull();
    } finally {
      await server.stop();
      if (originalTz === undefined) {
        Reflect.deleteProperty(nodeEnv, "TZ");
      } else {
        nodeEnv.TZ = originalTz;
      }
    }
  });

  it("invalidates events, batches, itemTimeline, trash, focus, proposals, fileStorage, search, and bootstrap on workspace.purged and event.redacted SSE events", async () => {
    FakeEventSource.opened = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = createQueryClient();

    const loadBootstrap = vi.fn(async () => ({ todayDateKey: TODAY }));
    const loadEvents = vi.fn(async () => ({ events: [] }));
    const loadBatches = vi.fn(async () => ({ batches: [] }));
    const loadTimeline = vi.fn(async () => ({ entries: [] }));
    const loadTrash = vi.fn(async () => ({ entries: [] }));
    const loadFocus = vi.fn(async () => ({ sessions: [] }));
    const loadProposals = vi.fn(async () => ({ proposals: [] }));
    const loadFileStorage = vi.fn(async () => ({ storage: { files: [] } }));
    const loadSearch = vi.fn(async () => ({ results: [] }));

    renderHook(
      () => {
        useQuery({ queryKey: queryKeys.bootstrap(TODAY), queryFn: loadBootstrap });
        useQuery({ queryKey: queryKeys.history("all", "all", ""), queryFn: loadEvents });
        useQuery({ queryKey: queryKeys.batches("agent"), queryFn: loadBatches });
        useQuery({ queryKey: queryKeys.itemTimeline("item-1"), queryFn: loadTimeline });
        useQuery({ queryKey: queryKeys.trash("all", ""), queryFn: loadTrash });
        useQuery({ queryKey: queryKeys.focus(TODAY), queryFn: loadFocus });
        useQuery({ queryKey: queryKeys.proposals("pending"), queryFn: loadProposals });
        useQuery({ queryKey: queryKeys.fileStorage(), queryFn: loadFileStorage });
        useQuery({ queryKey: queryKeys.search("secret", {}), queryFn: loadSearch });
        return useLiveSync(() => {});
      },
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );

    const allLoaders = [
      loadBootstrap,
      loadEvents,
      loadBatches,
      loadTimeline,
      loadTrash,
      loadFocus,
      loadProposals,
      loadFileStorage,
      loadSearch,
    ];

    await waitFor(() => {
      for (const fn of allLoaders) expect(fn).toHaveBeenCalledTimes(1);
    });

    const source = FakeEventSource.opened[0];
    source?.emit("connected", { restoredAt: null, latestSeq: 0 });

    source?.emit("change", {
      seq: 0,
      id: "redact:1",
      action: "event.redacted",
      entityType: "*",
      entityId: "*",
      summary: "",
      actorType: "user",
      createdAt: "2026-12-26T12:00:00.000Z",
    });

    await waitFor(() => {
      for (const fn of allLoaders) expect(fn).toHaveBeenCalledTimes(2);
    });

    source?.emit("change", {
      seq: 0,
      id: "purge:1",
      action: "workspace.purged",
      entityType: "*",
      entityId: "*",
      summary: "",
      actorType: "user",
      createdAt: "2026-12-26T12:01:00.000Z",
    });

    await waitFor(() => {
      for (const fn of allLoaders) expect(fn).toHaveBeenCalledTimes(3);
    });
  });

  it("invalidates bootstrap, spaces, habits, metrics, and space overview on plural spaces and habits SSE reorder events", async () => {
    FakeEventSource.opened = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    const client = createQueryClient();

    const loadBootstrap = vi.fn(async () => ({ todayDateKey: TODAY }));
    const loadSpaces = vi.fn(async () => ({ spaces: [] }));
    const loadOverview = vi.fn(async () => ({ overview: { dateKey: TODAY } }));
    const loadHabits = vi.fn(async () => ({ habits: [] }));
    const loadMetrics = vi.fn(async () => ({ metrics: { total: { itemsDone: 0 } } }));

    renderHook(
      () => {
        useQuery({ queryKey: queryKeys.bootstrap(TODAY), queryFn: loadBootstrap });
        useQuery({ queryKey: queryKeys.spacesPrefix, queryFn: loadSpaces });
        useQuery({ queryKey: queryKeys.spaceOverview("sp1", TODAY), queryFn: loadOverview });
        useQuery({ queryKey: queryKeys.habitsList(TODAY), queryFn: loadHabits });
        useQuery({ queryKey: queryKeys.metrics(14, TODAY), queryFn: loadMetrics });
        return useLiveSync(() => {});
      },
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );

    await waitFor(() => {
      expect(loadBootstrap).toHaveBeenCalledTimes(1);
      expect(loadSpaces).toHaveBeenCalledTimes(1);
      expect(loadOverview).toHaveBeenCalledTimes(1);
      expect(loadHabits).toHaveBeenCalledTimes(1);
      expect(loadMetrics).toHaveBeenCalledTimes(1);
    });

    const source = FakeEventSource.opened[0];
    source?.emit("connected", { restoredAt: null, latestSeq: 0 });

    // Reordering Spaces emits plural entityType: "spaces"
    source?.emit("change", {
      seq: 1,
      id: "ev-spaces-reorder",
      action: "spaces.reordered",
      entityType: "spaces",
      entityId: "order",
      summary: "Reordered Spaces",
      actorType: "user",
      createdAt: "2026-12-26T12:00:00.000Z",
    });

    await waitFor(() => {
      expect(loadBootstrap).toHaveBeenCalledTimes(2);
      expect(loadSpaces).toHaveBeenCalledTimes(2);
      expect(loadOverview).toHaveBeenCalledTimes(2);
    });

    const bootstrapAfterSpaces = loadBootstrap.mock.calls.length;
    const habitsAfterSpaces = loadHabits.mock.calls.length;
    const metricsAfterSpaces = loadMetrics.mock.calls.length;
    const overviewAfterSpaces = loadOverview.mock.calls.length;

    // Reordering Habits emits plural entityType: "habits"
    source?.emit("change", {
      seq: 2,
      id: "ev-habits-reorder",
      action: "habits.reordered",
      entityType: "habits",
      entityId: "sp1",
      summary: "Reordered habits",
      actorType: "user",
      createdAt: "2026-12-26T12:01:00.000Z",
    });

    await waitFor(() => {
      expect(loadHabits).toHaveBeenCalledTimes(habitsAfterSpaces + 1);
      expect(loadMetrics).toHaveBeenCalledTimes(metricsAfterSpaces + 1);
      expect(loadOverview).toHaveBeenCalledTimes(overviewAfterSpaces + 1);
    });
    expect(loadBootstrap).toHaveBeenCalledTimes(bootstrapAfterSpaces);
  });
});
