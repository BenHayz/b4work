import { QueryClientProvider, useMutation, useQuery } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode, Suspense, startTransition, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  api,
  explainError,
  fitsKeepaliveJson,
  isDaemonOffline,
  isUnreachableError,
  MAX_KEEPALIVE_BYTES,
  RESTART_WAIT_MS,
  resetDaemonReachabilityForTests,
} from "../lib/api.ts";
import { registerUnloadBlocker } from "../lib/beforeUnload.ts";
import { lazyRetry } from "../lib/lazyRetry.tsx";
import { createQueryClient } from "../lib/queryClient.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { ToastProvider } from "../lib/toast.tsx";
import {
  configureAppUpdateForTests,
  getPendingReloadVersion,
  useAppUpdate,
} from "../lib/useAppUpdate.ts";
import { invalidateWorkspaceItemQueries } from "../lib/useItemMutations.ts";
import {
  holdRestoreReload,
  reconnectLiveSync,
  resetLiveSyncStateForTests,
  useLiveSync,
} from "../lib/useLiveSync.ts";
import { createAppRouter } from "../router.tsx";
import { SyncStatus } from "../shell/SyncStatus.tsx";
import { ErrorBoundary } from "../ui/ErrorBoundary.tsx";
import { makeBootstrap } from "./fixtures.tsx";

const unauthorized = () =>
  Response.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, { status: 401 });

describe("A tab left open while the app restarts", () => {
  /** Requests in the order the daemon saw them, such as "PATCH /api/pages/p1". */
  let requests: string[];
  let fetchInits: Array<{ path: string; init?: RequestInit }>;
  let answer: (path: string, init?: RequestInit) => Response;

  beforeEach(() => {
    requests = [];
    fetchInits = [];
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      requests.push(`${init?.method ?? "GET"} ${path}`);
      fetchInits.push({ path, init });
      return answer(path, init);
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetDaemonReachabilityForTests();
  });

  it("gets one new session for every request the restarted daemon turned away", async () => {
    let hasSession = false;
    answer = (path) => {
      if (path === "/") {
        hasSession = true;
        return new Response("<!doctype html>");
      }
      return hasSession ? Response.json({ answered: path }) : unauthorized();
    };

    expect(await Promise.all([api.listSmartViews(), api.listRoutines()])).toEqual([
      { answered: "/api/smart-views" },
      { answered: "/api/routines" },
    ]);
    expect(requests.filter((request) => request === "GET /")).toHaveLength(1);
    expect(requests).toHaveLength(5);
  });

  it("still reports an ended session when the daemon is remote, and never resends a login", async () => {
    answer = (path) => (path === "/" ? new Response("<!doctype html>") : unauthorized());

    await expect(api.listRoutines()).rejects.toMatchObject({ status: 401 });
    expect(requests).toEqual(["GET /api/routines", "GET /", "GET /api/routines"]);

    requests = [];
    await expect(api.loginSession("wrong token")).rejects.toMatchObject({ status: 401 });
    expect(requests).toEqual(["POST /api/auth/session"]);
  });

  it("holds reads, texts and changes of items until the daemon is back", async () => {
    vi.useFakeTimers();
    let isDown = true;
    answer = (path) => {
      if (isDown) throw new TypeError("Failed to fetch");
      return Response.json({ answered: path });
    };
    const held = Promise.all([
      api.updatePage("p1", { contentMd: "Typed meanwhile", expectedVersion: 3 }),
      api.upsertDailyLog({ dateKey: "2026-12-22", contentMd: "Typed meanwhile" }),
      api.updateItem("i1", { description: "Typed meanwhile", expectedVersion: 7 }),
      api.updateItem("i2", { completedAt: "2026-12-22T12:00:00.000Z" }),
      api.listRoutines(),
    ]);

    await vi.advanceTimersByTimeAsync(15_000);
    isDown = false;
    requests = [];
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await held).toHaveLength(5);
    expect(requests).toEqual([
      "PATCH /api/pages/p1",
      "POST /api/pages/daily",
      "PATCH /api/items/i1",
      "PATCH /api/items/i2",
      "GET /api/routines",
    ]);
  });

  it("gives up after the update window when the daemon stays away, then fails fast until it returns", async () => {
    vi.useFakeTimers();
    let isDown = true;
    answer = (path) => {
      if (isDown) throw new TypeError("Failed to fetch");
      return Response.json({ answered: path });
    };
    const outcome = vi.fn();
    api.updatePage("p1", { contentMd: "Typed meanwhile" }).catch(outcome);

    await vi.advanceTimersByTimeAsync(RESTART_WAIT_MS - 2_000);
    expect(outcome).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(outcome).toHaveBeenCalledOnce();

    // Once known to be stopped, subsequent GETs don't hang for another 20s
    requests = [];
    await expect(api.listRoutines()).rejects.toThrow("Failed to fetch");
    expect(requests).toEqual(["GET /api/routines"]);

    // Once the daemon responds again, reachability resets automatically
    isDown = false;
    expect(await api.listRoutines()).toEqual({ answered: "/api/routines" });
  });

  it("does not double-wait on failed GETs and toasts plain language instead of raw fetch errors", async () => {
    vi.useFakeTimers();
    answer = () => {
      throw new TypeError("Failed to fetch");
    };
    const client = createQueryClient();
    const calls = vi.fn(async () => api.listRoutines());
    const save = vi.fn(async () => api.createPage({ title: "New" }));

    const { result } = renderHook(
      () => ({
        query: useQuery({ queryKey: queryKeys.routines(), queryFn: calls }),
        mutation: useMutation({ mutationFn: save }),
      }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>
            <ToastProvider>{children}</ToastProvider>
          </QueryClientProvider>
        ),
      },
    );

    await act(() => vi.advanceTimersByTimeAsync(RESTART_WAIT_MS + 1_000));
    expect(result.current.query.isError).toBe(true);
    // Retried inside api.ts, NOT a second full restart-wait retry in TanStack Query
    expect(calls).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.mutation.mutate();
    });
    expect(explainError(new TypeError("Failed to fetch"))).toBe("B4Work isn't running right now.");
    expect(explainError(new TypeError("Load failed"))).toBe("B4Work isn't running right now.");
    expect(explainError(new TypeError("NetworkError when attempting to fetch resource"))).toBe(
      "B4Work isn't running right now.",
    );
    expect(screen.getByText("B4Work isn't running right now.")).toBeTruthy();
    expect(screen.queryByText("Failed to fetch")).toBeNull();

    // Ordinary JS TypeErrors must NOT be misclassified as daemon-down errors
    const jsCrash = new TypeError("Cannot read properties of undefined (reading 'foo')");
    expect(isUnreachableError(jsCrash)).toBe(false);
    expect(explainError(jsCrash)).toBe("Cannot read properties of undefined (reading 'foo')");
  });

  it("fails at once when sending again could do something twice, or no text is at stake", async () => {
    answer = () => {
      throw new TypeError("Failed to fetch");
    };
    const attempts = {
      append: () => api.updatePage("p1", { contentMd: "More", mode: "append" }),
      patchPage: () => api.updatePage("p1", { mode: "patch", find: "old", replaceWith: "new" }),
      findPage: () => api.updatePage("p1", { find: "old", replaceWith: "new" }),
      findItem: () => api.updateItem("i1", { find: "old", replaceWith: "new" }),
      findLog: () =>
        api.upsertDailyLog({
          dateKey: "2026-12-22",
          contentMd: "Body",
          find: "old",
          replaceWith: "new",
        }),
      appendToLog: () =>
        api.upsertDailyLog({ dateKey: "2026-12-22", contentMd: "More", mode: "append" }),
      openLog: () => api.upsertDailyLog({ dateKey: "2026-12-22" }),
      comment: () => api.addItemComment("i1", { kind: "note", body: "Done" }),
      create: () => api.createPage({ title: "New" }),
    };
    for (const [name, attempt] of Object.entries(attempts)) {
      requests = [];
      await expect(attempt(), name).rejects.toThrow("Failed to fetch");
      expect(requests, name).toHaveLength(1);
    }
  });

  it("measures full serialized UTF-8 JSON bytes for keepalive across all update endpoints", async () => {
    // Escaped control chars or multibyte UTF-8 with < 20,000 UTF-16 code units still exceed 60 KB
    const escapedOverLimit = "\u0001".repeat(10_500);
    expect(escapedOverLimit.length).toBeLessThan(20_000);
    expect(fitsKeepaliveJson({ contentMd: escapedOverLimit })).toBe(false);

    const multibyteOverLimit = "あ".repeat(20_001);
    expect(
      new TextEncoder().encode(JSON.stringify({ contentMd: multibyteOverLimit })).byteLength,
    ).toBeGreaterThan(MAX_KEEPALIVE_BYTES);
    expect(fitsKeepaliveJson({ contentMd: multibyteOverLimit })).toBe(false);
    expect(fitsKeepaliveJson({ contentMd: "Short note" })).toBe(true);

    answer = () => Response.json({ ok: true });
    const hugeField = "x".repeat(61_000);

    await api.updateItem("i1", { fields: { notes: hugeField } });
    await api.updateItem("i2", { description: "Short" });
    await api.updatePage("p1", { contentMd: multibyteOverLimit });
    await api.updatePage("p2", { find: "x".repeat(31_000), replaceWith: "y".repeat(31_000) });
    await api.updatePage("p3", { contentMd: "Short" });
    await api.upsertDailyLog({ dateKey: "2026-12-22", contentMd: multibyteOverLimit });
    await api.upsertDailyLog({ dateKey: "2026-12-22", contentMd: "Short" });
    await api.updateSpace("s1", { settings: { agentInstructions: multibyteOverLimit } });
    await api.updateSpace("s2", { name: "Workshop" });

    expect(fetchInits.map(({ path, init }) => [path, init?.keepalive])).toEqual([
      ["/api/items/i1", false],
      ["/api/items/i2", true],
      ["/api/pages/p1", false],
      ["/api/pages/p2", false],
      ["/api/pages/p3", true],
      ["/api/pages/daily", false],
      ["/api/pages/daily", true],
      ["/api/spaces/s1", false],
      ["/api/spaces/s2", true],
    ]);
  });

  it("does not retry or mark the daemon offline on AbortError or client-side TypeError", async () => {
    vi.useFakeTimers();

    // Non-network client TypeError (e.g. keepalive body > 64 KiB or invalid header) fails once
    answer = () => {
      throw new TypeError("Request body is too large");
    };
    await expect(api.updateItem("i1", { title: "Edit" })).rejects.toThrow(
      "Request body is too large",
    );
    expect(requests).toEqual(["PATCH /api/items/i1"]);
    expect(isDaemonOffline()).toBe(false);

    // AbortError also fails immediately without retrying or flipping daemonOffline
    requests = [];
    answer = () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    };
    await expect(api.listRoutines()).rejects.toMatchObject({ name: "AbortError" });
    expect(requests).toEqual(["GET /api/routines"]);
    expect(isDaemonOffline()).toBe(false);

    // Because daemonOffline stayed false, a genuine restart network outage still waits and recovers
    let isDown = true;
    requests = [];
    answer = (path) => {
      if (isDown) throw new TypeError("Failed to fetch");
      return Response.json({ answered: path });
    };
    const pending = api.listRoutines();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(requests.length).toBeGreaterThan(1);
    isDown = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toEqual({ answered: "/api/routines" });
  });

  describe("live updates", () => {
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
      emit(
        type: "connected" | "error",
        readyState: number,
        restoredAt: string | null = null,
        extra: Record<string, unknown> = {},
      ) {
        this.readyState = readyState;
        act(() => this.listeners.get(type)?.({ data: JSON.stringify({ restoredAt, ...extra }) }));
      }
      /** Tells about a change of an item. */
      tellOfChange() {
        const change = { entityType: "item", action: "item.updated", entityId: "i1", seq: 1 };
        act(() => this.listeners.get("change")?.({ data: JSON.stringify(change) }));
      }
    }

    /** A page with items on it, which counts how often it loads them. */
    function renderLiveSync() {
      FakeEventSource.opened = [];
      vi.stubGlobal("EventSource", FakeEventSource);
      const client = createQueryClient();
      const loadItems = vi.fn(async () => ({ items: [] }));
      const hook = renderHook(
        () => {
          useQuery({ queryKey: queryKeys.itemsPrefix, queryFn: loadItems });
          return useLiveSync(() => {});
        },
        {
          wrapper: ({ children }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
          ),
        },
      );
      return { ...hook, client, loadItems, opened: FakeEventSource.opened };
    }

    it("reconnects with a new session after the browser gives up, and catches up", async () => {
      answer = () => new Response("<!doctype html>");
      const { result, loadItems, opened } = renderLiveSync();
      opened[0]?.emit("connected", 1);
      expect(result.current).toBe("connected");
      expect(loadItems).toHaveBeenCalledTimes(1);

      opened[0]?.emit("error", FakeEventSource.CLOSED);
      expect(result.current).toBe("reconnecting");
      await waitFor(() => expect(opened).toHaveLength(2));
      expect(requests).toEqual(["GET /"]);

      opened[1]?.emit("connected", 1);
      expect(result.current).toBe("connected");
      expect(loadItems).toHaveBeenCalledTimes(2);
    });

    it("loads everything once after a change, whoever made it", async () => {
      vi.useFakeTimers();
      const { client, loadItems, opened } = renderLiveSync();
      const [connection] = opened;
      const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      /** What a change made here does, once it is saved. */
      const loadAgain = () => act(() => invalidateWorkspaceItemQueries(client));
      connection?.emit("connected", 1);
      await wait(200);
      expect(loadItems).toHaveBeenCalledTimes(1);

      connection?.tellOfChange(); // By an agent, for example
      await wait(200);
      expect(loadItems).toHaveBeenCalledTimes(2);

      // The page hears of its own change just before it learns that it is saved
      connection?.tellOfChange();
      loadAgain();
      await wait(200);
      expect(loadItems).toHaveBeenCalledTimes(3);

      // What was loaded before the second of two changes doesn't have it yet
      connection?.tellOfChange();
      loadAgain();
      await wait(50);
      connection?.tellOfChange();
      await wait(200);
      expect(loadItems).toHaveBeenCalledTimes(5);

      connection?.tellOfChange();
      loadItems.mockRejectedValueOnce(new ApiError("Not now", 400, "NOT_NOW"));
      loadAgain();
      await wait(50);
      expect(loadItems).toHaveBeenCalledTimes(6);
      await wait(200);
      expect(loadItems).toHaveBeenCalledTimes(7);
    });

    it("lets a change made here go first, but doesn't wait for it forever", async () => {
      vi.useFakeTimers();
      const { client, loadItems, opened } = renderLiveSync();
      const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      const save = () => {
        let finish = () => {};
        const saving = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const mutation = client.getMutationCache().build(client, {
          mutationFn: () => saving,
          onSettled: () => invalidateWorkspaceItemQueries(client),
        });
        void mutation.execute(undefined);
        return finish;
      };
      opened[0]?.emit("connected", 1);
      await wait(200);
      expect(loadItems).toHaveBeenCalledTimes(1);

      const finish = save();
      opened[0]?.tellOfChange();
      await wait(500);
      expect(loadItems).toHaveBeenCalledTimes(1);
      finish();
      await wait(500);
      expect(loadItems).toHaveBeenCalledTimes(2);

      save(); // It never ends
      opened[0]?.tellOfChange();
      await wait(900);
      expect(loadItems).toHaveBeenCalledTimes(2);
      await wait(200);
      expect(loadItems).toHaveBeenCalledTimes(3);
    });

    it("starts again once a backup has replaced the data, and only then", () => {
      const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
      const { opened } = renderLiveSync();
      opened[0]?.emit("connected", 1);
      opened[0]?.emit("connected", 1);
      expect(reload).not.toHaveBeenCalled();

      opened[0]?.emit("connected", 1, "2026-12-22T17:00:00.000Z");
      expect(reload).toHaveBeenCalledOnce();
    });

    it("leaves a dropped connection to the browser, and escalates to offline after 15 seconds", async () => {
      vi.useFakeTimers();
      const { result, opened } = renderLiveSync();
      opened[0]?.emit("error", 0);
      expect(result.current).toBe("reconnecting");
      expect(opened).toHaveLength(1);
      expect(requests).toEqual([]);

      await act(() => vi.advanceTimersByTimeAsync(14_000));
      expect(result.current).toBe("reconnecting");
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(result.current).toBe("offline");

      // Repeated CONNECTING errors must not bounce back to "reconnecting"
      opened[0]?.emit("error", 0);
      expect(result.current).toBe("offline");

      // Clicking "Try again" triggers an immediate reconnect attempt
      answer = () => new Response("<!doctype html>");
      act(() => reconnectLiveSync());
      expect(result.current).toBe("reconnecting");
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(opened).toHaveLength(2);

      opened[1]?.emit("connected", 1);
      expect(result.current).toBe("connected");
    });

    it("waits longer after each refusal, shows Offline meanwhile, and stops with the tab", async () => {
      vi.useFakeTimers();
      answer = () => new Response("<!doctype html>");
      const { result, opened, unmount } = renderLiveSync();
      opened[0]?.emit("error", FakeEventSource.CLOSED);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(opened).toHaveLength(2);

      opened[1]?.emit("error", FakeEventSource.CLOSED);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(result.current).toBe("offline");
      await act(() => vi.advanceTimersByTimeAsync(1_900));
      expect(opened).toHaveLength(2);
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(opened).toHaveLength(3);

      opened[2]?.emit("error", FakeEventSource.CLOSED);
      unmount();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(opened).toHaveLength(3);
    });

    it("catches up when SSE connected arrives before initial bootstrap resolves (and skips when already current)", async () => {
      FakeEventSource.opened = [];
      vi.stubGlobal("EventSource", FakeEventSource);
      const client = createQueryClient();

      let resolveBootstrap!: (value: {
        todayDateKey: string;
        recentEvents: Array<{ seq: number }>;
      }) => void;
      const loadBootstrap = vi.fn(
        () =>
          new Promise<{ todayDateKey: string; recentEvents: Array<{ seq: number }> }>((resolve) => {
            resolveBootstrap = resolve;
          }),
      );
      const loadProposals = vi.fn(async () => ({ proposals: [] }));

      renderHook(
        () => {
          useQuery({ queryKey: queryKeys.bootstrap("2026-12-22"), queryFn: loadBootstrap });
          useQuery({ queryKey: queryKeys.proposals("pending"), queryFn: loadProposals });
          return useLiveSync(() => {});
        },
        {
          wrapper: ({ children }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
          ),
        },
      );

      // SSE connected arrives BEFORE bootstrap resolves
      FakeEventSource.opened[0]?.emit("connected", 1, null, { latestSeq: 12 });
      expect(loadBootstrap).toHaveBeenCalledTimes(1);

      // Initial bootstrap resolves behind latestSeq (8 < 12) -> one-shot catch-up invalidation fires
      const nextResolve = vi.fn(async () => ({
        todayDateKey: "2026-12-22",
        recentEvents: [{ seq: 12 }],
      }));
      loadBootstrap.mockImplementationOnce(nextResolve);
      await act(async () => {
        resolveBootstrap({ todayDateKey: "2026-12-22", recentEvents: [{ seq: 8 }] });
      });

      await waitFor(() => {
        expect(loadBootstrap).toHaveBeenCalledTimes(2);
        expect(loadProposals).toHaveBeenCalledTimes(2);
      });

      // When initial bootstrap resolves already at latestSeq (12 === 12), no extra catch-up fires
      resetLiveSyncStateForTests();
      FakeEventSource.opened = [];
      const freshClient = createQueryClient();
      let resolveCurrent!: (value: {
        todayDateKey: string;
        recentEvents: Array<{ seq: number }>;
      }) => void;
      const loadCurrentBootstrap = vi.fn(
        () =>
          new Promise<{ todayDateKey: string; recentEvents: Array<{ seq: number }> }>((resolve) => {
            resolveCurrent = resolve;
          }),
      );
      renderHook(
        () => {
          useQuery({ queryKey: queryKeys.bootstrap("2026-12-22"), queryFn: loadCurrentBootstrap });
          return useLiveSync(() => {});
        },
        {
          wrapper: ({ children }) => (
            <QueryClientProvider client={freshClient}>{children}</QueryClientProvider>
          ),
        },
      );
      FakeEventSource.opened[0]?.emit("connected", 1, null, { latestSeq: 12 });
      await act(async () => {
        resolveCurrent({ todayDateKey: "2026-12-22", recentEvents: [{ seq: 12 }] });
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(loadCurrentBootstrap).toHaveBeenCalledTimes(1);
    });

    it("handles knownServerVersion upgrades with and without unload blockers and respects holdRestoreReload", () => {
      const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
      const { opened } = renderLiveSync();

      // 1. holdRestoreReload pauses reload during post-restore confirmation, and releasing re-arms it
      opened[0]?.emit("connected", 1, null, { version: "1.7.0" });
      const release = holdRestoreReload();
      opened[0]?.emit("connected", 1, "2026-12-22T17:00:00.000Z", { version: "1.7.0" });
      expect(reload).not.toHaveBeenCalled();
      release();
      release(); // idempotent
      opened[0]?.emit("connected", 1, "2026-12-22T17:00:00.000Z", { version: "1.7.0" });
      expect(reload).toHaveBeenCalledTimes(1);

      // An unreleased hold is cleanly cleared by resetLiveSyncStateForTests
      reload.mockClear();
      holdRestoreReload();
      resetLiveSyncStateForTests();
      opened[0]?.emit("connected", 1, null, { version: "1.7.0" });
      opened[0]?.emit("connected", 1, "2026-12-22T18:00:00.000Z", { version: "1.7.0" });
      expect(reload).toHaveBeenCalledTimes(1);

      // 2. Version upgrade with an active unload blocker defers reload and surfaces Reload banner
      reload.mockClear();
      resetLiveSyncStateForTests();
      configureAppUpdateForTests({ onReload: reload });
      const removeBlocker = registerUnloadBlocker(() => true);
      opened[0]?.emit("connected", 1, null, { version: "1.7.0" });
      opened[0]?.emit("connected", 1, null, { version: "1.8.0" });
      expect(reload).not.toHaveBeenCalled();
      expect(getPendingReloadVersion()).toBe("1.8.0");

      // Reconnecting again after clearing the blocker does not swallow the banner or surprise-reload
      removeBlocker();
      opened[0]?.emit("connected", 1, null, { version: "1.8.0" });
      expect(reload).not.toHaveBeenCalled();
      expect(getPendingReloadVersion()).toBe("1.8.0");

      // Fresh useAppUpdate mount sees pendingReloadVersion without triggering a surprise reload
      const aboutClient = createQueryClient();
      aboutClient.setQueryData(queryKeys.about(), {
        version: "1.8.0",
        dataDir: "/tmp/b4work",
        changelog: [],
        update: { install: { phase: "idle" } },
      });
      const { result: appUpdateResult } = renderHook(() => useAppUpdate(), {
        wrapper: ({ children }) => (
          <QueryClientProvider client={aboutClient}>{children}</QueryClientProvider>
        ),
      });
      expect(appUpdateResult.current.pendingReloadVersion).toBe("1.8.0");
      expect(reload).not.toHaveBeenCalled();

      // 3. Version upgrade without an unload blocker reloads immediately
      resetLiveSyncStateForTests();
      configureAppUpdateForTests({ onReload: reload });
      opened[0]?.emit("connected", 1, null, { version: "1.8.0" });
      opened[0]?.emit("connected", 1, null, { version: "1.9.0" });
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it("detects 401 session expiry without marking daemon offline, invalidates bootstrap, and pauses when disabled", async () => {
      vi.useFakeTimers();
      answer = (path) => (path === "/" ? new Response("<!doctype html>") : unauthorized());
      FakeEventSource.opened = [];
      vi.stubGlobal("EventSource", FakeEventSource);
      const client = createQueryClient();
      const loadBootstrap = vi.fn(async () => ({ todayDateKey: "2026-12-22" }));

      const { result, rerender } = renderHook(
        ({ enabled }: { enabled: boolean }) => {
          useQuery({ queryKey: queryKeys.bootstrap("2026-12-22"), queryFn: loadBootstrap });
          return useLiveSync(() => {}, { enabled });
        },
        {
          initialProps: { enabled: true },
          wrapper: ({ children }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
          ),
        },
      );

      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(loadBootstrap).toHaveBeenCalledTimes(1);
      FakeEventSource.opened[0]?.emit("connected", 1);

      // 1st CLOSED tries renewSession() and reconnects once
      FakeEventSource.opened[0]?.emit("error", FakeEventSource.CLOSED);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(FakeEventSource.opened).toHaveLength(2);

      // 2nd CLOSED probes HEAD /api/stream -> gets 401 -> stays reachable, stops SSE retries, invalidates bootstrap
      FakeEventSource.opened[1]?.emit("error", FakeEventSource.CLOSED);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(requests).toContain("HEAD /api/stream");
      expect(isDaemonOffline()).toBe(false);
      expect(result.current).not.toBe("offline");
      expect(loadBootstrap).toHaveBeenCalledTimes(2);

      // No indefinite 401 polling
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(FakeEventSource.opened).toHaveLength(2);

      // Disabling while unlock screen is shown keeps SSE closed; re-enabling after unlock reconnects
      rerender({ enabled: false });
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(FakeEventSource.opened).toHaveLength(2);

      rerender({ enabled: true });
      expect(FakeEventSource.opened).toHaveLength(3);
    });

    it("honors Retry-After backoff on 429 stream cap without switching to offline", async () => {
      vi.useFakeTimers();
      answer = (path, init) => {
        if (path === "/") return new Response("<!doctype html>");
        if (path === "/api/stream" && init?.method === "HEAD") {
          return new Response(null, { status: 429, headers: { "Retry-After": "5" } });
        }
        return new Response(null, { status: 200 });
      };
      const { result, opened } = renderLiveSync();

      opened[0]?.emit("error", FakeEventSource.CLOSED);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(opened).toHaveLength(2);

      opened[1]?.emit("error", FakeEventSource.CLOSED);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(isDaemonOffline()).toBe(false);
      expect(result.current).toBe("reconnecting");

      // Does not reconnect before Retry-After (5s)
      await act(() => vi.advanceTimersByTimeAsync(4_900));
      expect(opened).toHaveLength(2);
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(opened).toHaveLength(3);
    });

    it("transitions a live workspace straight to RemoteUnlockScreen on token-protected daemon restart without offline flash or 401 polling", async () => {
      FakeEventSource.opened = [];
      vi.stubGlobal("EventSource", FakeEventSource);
      let authed = true;
      const boot = makeBootstrap({ isFirstRun: false });
      answer = (path, init) => {
        if (path === "/") return new Response("<!doctype html>");
        if (path === "/api/auth/session" && init?.method === "POST") {
          authed = true;
          return Response.json({ ok: true });
        }
        if (!authed) return unauthorized();
        if (path.startsWith("/api/bootstrap")) return Response.json(boot);
        if (path === "/api/about") {
          return Response.json({
            version: "1.8.0",
            dataDir: "/tmp/b4work",
            changelog: [],
            update: {
              state: "up_to_date",
              currentVersion: "1.8.0",
              repository: "example/b4work",
              repositorySource: "package",
              autoCheck: false,
              checkedAt: null,
              latestVersion: null,
              tag: null,
              releaseUrl: null,
              publishedAt: null,
              notesMd: null,
              installCommand: null,
              message: null,
              install: {
                supported: true,
                unsupportedReason: null,
                phase: "idle",
                targetVersion: null,
                progressPercent: null,
                error: null,
                updatedAt: null,
              },
            },
          });
        }
        if (path === "/api/stream" && init?.method === "HEAD") {
          return new Response(null, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return Response.json({ ok: true, items: [], summary: null, pages: [], spaces: [] });
      };

      window.history.replaceState(null, "", "/today");
      const client = createQueryClient();
      client.setDefaultOptions({ queries: { retry: false } });
      render(
        <QueryClientProvider client={client}>
          <ToastProvider>
            <RouterProvider router={createAppRouter()} />
          </ToastProvider>
        </QueryClientProvider>,
      );

      await screen.findByRole("navigation", { name: "Workspace navigation" });
      FakeEventSource.opened[0]?.emit("connected", 1);

      // Daemon restarts with a new session token -> session expires
      authed = false;
      FakeEventSource.opened[0]?.emit("error", FakeEventSource.CLOSED);
      await waitFor(() => expect(FakeEventSource.opened).toHaveLength(2));
      FakeEventSource.opened[1]?.emit("error", FakeEventSource.CLOSED);

      // Transitions straight to RemoteUnlockScreen without showing "B4Work isn't running"
      await screen.findByRole("heading", { name: "Open B4Work" });
      expect(screen.queryByText(/B4Work isn't running/)).toBeNull();
      expect(isDaemonOffline()).toBe(false);
      const countWhileLocked = FakeEventSource.opened.length;

      // Unlocking restores the workspace and opens a fresh SSE stream
      fireEvent.change(screen.getByLabelText("Token"), { target: { value: "valid-daemon-token" } });
      fireEvent.click(screen.getByRole("button", { name: "Open" }));
      await screen.findByRole("navigation", { name: "Workspace navigation" });
      await waitFor(() => expect(FakeEventSource.opened.length).toBeGreaterThan(countWhileLocked));
      window.history.replaceState(null, "", "/");
    });

    describe("with other tabs open", () => {
      let visibility: DocumentVisibilityState;
      /** Whether another tab in the background listens already. */
      let isTaken: boolean;
      let giveLock: () => void;

      beforeEach(() => {
        vi.useFakeTimers();
        visibility = "visible";
        isTaken = true;
        vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
        const request = (_name: string, options: LockOptions, run: () => unknown) =>
          new Promise((done, fail) => {
            options.signal?.addEventListener("abort", () => fail(new Error("Not needed")));
            giveLock = () => done(run());
            if (!isTaken) giveLock();
          });
        vi.stubGlobal("navigator", { ...navigator, locks: { request } });
      });

      const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      const look = (state: DocumentVisibilityState) => {
        visibility = state;
        act(() => void document.dispatchEvent(new Event("visibilitychange")));
      };
      const listening = () =>
        FakeEventSource.opened.filter(({ readyState }) => readyState !== FakeEventSource.CLOSED);

      it("goes on listening in the background when no other tab does", async () => {
        isTaken = false;
        const { opened } = renderLiveSync();
        look("hidden");
        await wait(60_000);
        expect(listening()).toHaveLength(1);
        look("visible");
        expect(opened).toHaveLength(1);
      });

      it("lets go in the background, and catches up when someone looks at it again", async () => {
        const { result, loadItems, opened } = renderLiveSync();
        opened[0]?.emit("connected", 1);
        look("hidden");
        await wait(1_000);
        look("visible");
        await wait(60_000);
        expect(opened, "Only a moment away").toHaveLength(1);

        look("hidden");
        await wait(3_000);
        expect(listening()).toHaveLength(0);
        expect(result.current).toBe("connected");
        expect(loadItems).toHaveBeenCalledTimes(1);

        look("visible");
        expect(listening()).toHaveLength(1);
        opened[1]?.emit("connected", 1);
        await wait(200);
        expect(loadItems).toHaveBeenCalledTimes(2);
      });

      it("takes over when the tab that listened is closed", async () => {
        renderLiveSync();
        look("hidden");
        await wait(3_000);
        expect(listening()).toHaveLength(0);
        giveLock();
        await wait(0);
        expect(listening()).toHaveLength(1);
      });

      it("waits until someone looks at it when it was opened in the background", async () => {
        visibility = "hidden";
        const { loadItems, opened } = renderLiveSync();
        await wait(60_000);
        expect(opened).toHaveLength(0);
        expect(loadItems).toHaveBeenCalledTimes(1);
        look("visible");
        opened[0]?.emit("connected", 1);
        await wait(200);
        expect(loadItems).toHaveBeenCalledTimes(2);
      });

      it("doesn't try to connect again in the background", async () => {
        answer = () => new Response("<!doctype html>");
        const { opened } = renderLiveSync();
        opened[0]?.emit("error", FakeEventSource.CLOSED);
        await wait(0);
        opened[1]?.emit("error", FakeEventSource.CLOSED);
        look("hidden");
        await wait(60_000);
        const tries = opened.length;
        await wait(60_000);
        expect(opened).toHaveLength(tries);
        look("visible");
        expect(opened).toHaveLength(tries + 1);
      });
    });
  });

  describe("a screen that can't be shown", () => {
    function renderBroken(error: Error) {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const Broken = () => {
        throw error;
      };
      render(
        <ErrorBoundary label="Habits">
          <Broken />
        </ErrorBoundary>,
      );
    }

    it("offers a reload when an update replaced the screen's file while B4Work is running", async () => {
      answer = () => Response.json({ ok: true });
      const error = new TypeError("Failed to fetch dynamically imported module");
      window.dispatchEvent(Object.assign(new Event("vite:preloadError"), { payload: error }));
      const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
      renderBroken(error);

      expect(await screen.findByRole("heading", { name: "Reload to open Habits" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Reload" }));
      expect(reload).toHaveBeenCalledOnce();
    });

    it("surfaces a failed lazyRetry chunk inside startTransition without an infinite Suspense loop", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      answer = () => Response.json({ ok: true });
      let loadAttempts = 0;
      const LazyHabits = lazyRetry(async () => {
        loadAttempts += 1;
        const error = new TypeError("Failed to fetch dynamically imported module");
        window.dispatchEvent(Object.assign(new Event("vite:preloadError"), { payload: error }));
        throw error;
      });
      function Harness() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <button type="button" onClick={() => startTransition(() => setOpen(true))}>
              Open Habits
            </button>
            <ErrorBoundary label="Habits">
              <Suspense fallback={<p>Loading…</p>}>{open ? <LazyHabits /> : <p>Home</p>}</Suspense>
            </ErrorBoundary>
          </>
        );
      }

      render(<Harness />);
      fireEvent.click(screen.getByRole("button", { name: "Open Habits" }));
      expect(await screen.findByRole("heading", { name: "Reload to open Habits" })).toBeTruthy();
      expect(loadAttempts).toBe(1);
    });

    it("does not offer a destructive reload when B4Work is stopped, and opens automatically once back", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      let isDown = true;
      answer = () => {
        if (isDown) throw new TypeError("Failed to fetch");
        return Response.json({ ok: true });
      };
      const loadError = new TypeError("Failed to fetch dynamically imported module");
      const LazyScreen = lazyRetry(async () => {
        if (isDown) {
          window.dispatchEvent(
            Object.assign(new Event("vite:preloadError"), { payload: loadError }),
          );
          throw loadError;
        }
        return { default: () => <h1>Intake is open</h1> };
      });

      render(
        <StrictMode>
          <ErrorBoundary label="Intake" pollMs={25}>
            <Suspense fallback={null}>
              <LazyScreen />
            </Suspense>
          </ErrorBoundary>
        </StrictMode>,
      );

      expect(await screen.findByRole("heading", { name: "B4Work isn't running" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
      expect(screen.getByText(/Any unsaved text stays safe here/)).toBeTruthy();

      // Once B4Work returns, the screen opens by itself without a page reload
      isDown = false;
      expect(await screen.findByRole("heading", { name: "Intake is open" })).toBeTruthy();
    });

    it("offers another try with plain-language copy for any other error", () => {
      renderBroken(
        new RangeError(
          "Maximum call stack size exceeded. Please report this to https://github.com/markedjs/marked.",
        ),
      );
      expect(screen.getByRole("heading", { name: "Could not show Habits" })).toBeTruthy();
      expect(screen.getByText("Something went wrong while showing Habits.")).toBeTruthy();
      expect(screen.queryByText(/Maximum call stack|markedjs|github\.com/i)).toBeNull();
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    });

    it("labels offline sync status clearly as B4Work isn't running", () => {
      const { rerender } = render(<SyncStatus status="reconnecting" />);
      expect(screen.getByText("Reconnecting…")).toBeTruthy();
      rerender(<SyncStatus status="offline" />);
      expect(screen.getByText("B4Work isn't running")).toBeTruthy();
    });
  });
});

describe("A computer without internet", () => {
  afterEach(() => {
    fireEvent.online(window);
    cleanup();
  });

  it("loads and saves as always, because B4Work is on it", async () => {
    const client = createQueryClient();
    const load = vi.fn(async () => "loaded");
    const save = vi.fn(async () => "saved");
    const { result } = renderHook(
      () => ({
        page: useQuery({ queryKey: queryKeys.itemsPrefix, queryFn: load }),
        change: useMutation({ mutationFn: save }),
      }),
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    await waitFor(() => expect(result.current.page.data).toBe("loaded"));

    fireEvent.offline(window);
    act(() => {
      result.current.change.mutate();
      void result.current.page.refetch();
    });
    await waitFor(() => expect(result.current.change.data).toBe("saved"));
    expect(load).toHaveBeenCalledTimes(2);
  });
});
