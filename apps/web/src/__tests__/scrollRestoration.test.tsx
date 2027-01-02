import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { isCanceledItem, isItemOpen } from "../lib/items.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { scrollIntoHorizontalView } from "../lib/scroll.ts";
import { resetShortcutStateForTests } from "../lib/shortcutState.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { createAppRouter } from "../router.tsx";
import { makeItem, makeSpace } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";

describe("isItemOpen and isCanceledItem helpers (#42)", () => {
  const space = makeSpace("shop", "Shop");
  const todoId = space.statuses.find((s) => s.group === "todo")?.id ?? "todo";
  const doneId = space.statuses.find((s) => s.group === "done")?.id ?? "done";
  const canceledId = space.statuses.find((s) => s.group === "canceled")?.id ?? "canceled";

  it("recognizes open, completed, archived, done-status, and canceled items across context shapes", () => {
    const open = makeItem("Open", { spaceId: space.space.id, statusId: todoId });
    const doneByTimestamp = makeItem("Done", {
      spaceId: space.space.id,
      statusId: todoId,
      completedAt: "2026-12-22T10:00:00.000Z",
    });
    const doneByStatus = makeItem("Done status", { spaceId: space.space.id, statusId: doneId });
    const canceled = makeItem("Dropped", { spaceId: space.space.id, statusId: canceledId });
    const archived = makeItem("Archived", {
      spaceId: space.space.id,
      statusId: todoId,
      archivedAt: "2026-12-22T10:00:00.000Z",
    });

    for (const ctx of [space.statuses, space, [space]] as const) {
      expect(isItemOpen(open, ctx)).toBe(true);
      expect(isItemOpen(doneByTimestamp, ctx)).toBe(false);
      expect(isItemOpen(doneByStatus, ctx)).toBe(false);
      expect(isItemOpen(canceled, ctx)).toBe(false);
      expect(isItemOpen(archived, ctx)).toBe(false);
      expect(isCanceledItem(canceled, ctx)).toBe(true);
      expect(isCanceledItem(open, ctx)).toBe(false);
    }
    expect(isItemOpen(open, null)).toBe(true);
    expect(isItemOpen(doneByTimestamp, undefined)).toBe(false);
    expect(isItemOpen(archived, undefined)).toBe(false);
  });
});

describe("scrollIntoHorizontalView (#130)", () => {
  it("only adjusts the immediate horizontal scroll container without touching vertical scroll", () => {
    const main = document.createElement("main");
    main.scrollTop = 2100;
    const tabs = document.createElement("div");
    const tab = document.createElement("button");
    tabs.appendChild(tab);
    main.appendChild(tabs);
    document.body.appendChild(main);

    Object.defineProperty(tabs, "scrollWidth", { value: 600, configurable: true });
    Object.defineProperty(tabs, "clientWidth", { value: 200, configurable: true });
    tabs.scrollLeft = 0;
    tabs.getBoundingClientRect = () => new DOMRect(0, 0, 200, 40);
    tab.getBoundingClientRect = () => new DOMRect(280, 0, 80, 40);

    scrollIntoHorizontalView(tab);
    expect(tabs.scrollLeft).toBe(220);
    expect(main.scrollTop).toBe(2100);
    main.remove();
  });
});

describe("scroll restoration and Search items across Back navigation (#130)", () => {
  let server: RealServer;
  let originalScrollTo: typeof Element.prototype.scrollTo;

  beforeEach(async () => {
    server = await startServer();
    await api.completeOnboarding({ presetId: "builder_pm", seedStarterSpaces: false });
    vi.stubGlobal(
      "EventSource",
      class {
        addEventListener() {}
        removeEventListener() {}
        close() {}
      },
    );
    originalScrollTo = Element.prototype.scrollTo;
    Element.prototype.scrollTo = function (
      this: Element,
      optionsOrX?: ScrollToOptions | number,
      y?: number,
    ) {
      if (typeof optionsOrX === "number") {
        this.scrollLeft = optionsOrX;
        this.scrollTop = y ?? 0;
      } else if (optionsOrX && typeof optionsOrX === "object") {
        if (optionsOrX.left !== undefined) this.scrollLeft = optionsOrX.left;
        if (optionsOrX.top !== undefined) this.scrollTop = optionsOrX.top;
      }
    };
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState(null, "", "/");
    Element.prototype.scrollTo = originalScrollTo;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await server.stop();
    resetItemMutationStateForTests();
    resetShortcutStateForTests();
  });

  function openApp(address: string) {
    window.history.replaceState(null, "", address);
    const router = createAppRouter();
    const client = createQueryClient();
    client.setDefaultOptions({ queries: { retry: false } });
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <RouterProvider router={router} />
        </ToastProvider>
      </QueryClientProvider>,
    );
    return { router, client };
  }

  function getMain(): HTMLElement {
    const main = document.querySelector<HTMLElement>('main[data-scroll-restoration-id="main"]');
    if (!main) throw new Error('Expected <main data-scroll-restoration-id="main">');
    return main;
  }

  function scrollMainTo(top: number): void {
    const main = getMain();
    main.scrollTop = top;
    fireEvent.scroll(main);
  }

  it("configures scrollRestoration and restores <main> scroll across Today, Board, Table, and open items", async () => {
    const { space } = await api.createSpace({ name: "Warehouse", template: "project" });
    await api.createItem({ spaceId: space.id, title: "Crate 001", type: "task" });
    await api.createItem({ spaceId: space.id, title: "Crate 002", type: "task" });

    const { router } = openApp(`/s/${space.slug}?view=list`);
    expect(router.options.scrollRestoration).toBe(true);
    expect(router.options.scrollToTopSelectors).toContain('[data-scroll-restoration-id="main"]');

    await screen.findByRole("button", { name: "Crate 001" });
    const main = getMain();

    // 1. Opening and closing an item beside the list does not move <main>
    scrollMainTo(2100);
    fireEvent.click(screen.getByRole("button", { name: "Crate 001" }));
    await screen.findByRole("complementary", { name: "Item" });
    expect(main.scrollTop).toBe(2100);

    fireEvent.click(screen.getByRole("button", { name: "Close the item" }));
    await waitFor(() => expect(screen.queryByRole("complementary", { name: "Item" })).toBeNull());
    expect(main.scrollTop).toBe(2100);

    // 2. Navigate to Today (starts at top 0), press Back -> restores 2100, Forward -> 0
    fireEvent.click(screen.getByRole("link", { name: "Today" }));
    await screen.findByRole("heading", { name: /^Today/ });
    await waitFor(() => expect(main.scrollTop).toBe(0));

    act(() => {
      router.history.back();
    });
    await screen.findByRole("button", { name: "Crate 001" });
    await waitFor(() => expect(main.scrollTop).toBe(2100));

    act(() => {
      router.history.forward();
    });
    await screen.findByRole("heading", { name: /^Today/ });
    await waitFor(() => expect(main.scrollTop).toBe(0));

    act(() => {
      router.history.back();
    });
    await screen.findByRole("button", { name: "Crate 001" });
    await waitFor(() => expect(main.scrollTop).toBe(2100));

    // 3. Switch to Board -> starts at 0, press Back -> restores 2100 on List
    fireEvent.click(screen.getByRole("button", { name: "Board" }));
    await screen.findByRole("region", { name: "Todo column" });
    await waitFor(() => expect(main.scrollTop).toBe(0));

    act(() => {
      router.history.back();
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "List" }).getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
    await waitFor(() => expect(main.scrollTop).toBe(2100));

    // 4. Switch to Table -> starts at 0, press Back -> restores 2100 on List
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    await screen.findByRole("table");
    await waitFor(() => expect(main.scrollTop).toBe(0));

    act(() => {
      router.history.back();
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "List" }).getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
    await waitFor(() => expect(main.scrollTop).toBe(2100));
  });

  it("keeps Search items text across Back navigation without sticking on a fresh sidebar open", async () => {
    const { space } = await api.createSpace({ name: "Warehouse", template: "project" });
    await api.createItem({ spaceId: space.id, title: "Crate 044", type: "task" });
    await api.createItem({ spaceId: space.id, title: "Pallet 001", type: "task" });

    const { router } = openApp(`/s/${space.slug}?view=list`);
    await screen.findByRole("button", { name: "Crate 044" });

    const searchInput = screen.getByLabelText<HTMLInputElement>("Search items");
    fireEvent.change(searchInput, { target: { value: "Crate" } });
    await waitFor(() => expect(window.location.search).toContain("q=Crate"));
    expect(screen.queryByRole("button", { name: "Pallet 001" })).toBeNull();

    // Navigate away to Today, then press Back -> search text and filtered list return
    fireEvent.click(screen.getByRole("link", { name: "Today" }));
    await screen.findByRole("heading", { name: /^Today/ });

    act(() => {
      router.history.back();
    });
    await screen.findByRole("button", { name: "Crate 044" });
    expect(screen.getByLabelText<HTMLInputElement>("Search items").value).toBe("Crate");
    expect(screen.queryByRole("button", { name: "Pallet 001" })).toBeNull();

    // Opening the Space fresh from the sidebar clears an unsaved search
    fireEvent.click(screen.getByRole("link", { name: "Today" }));
    await screen.findByRole("heading", { name: /^Today/ });
    fireEvent.click(screen.getByRole("link", { name: /^Warehouse/ }));
    await screen.findByRole("button", { name: "Pallet 001" });
    expect(screen.getByLabelText<HTMLInputElement>("Search items").value).toBe("");
  });

  it("restores saved <main> scroll once async content grows tall enough after Back or reload", async () => {
    const { space } = await api.createSpace({ name: "Archive", template: "project" });
    await api.createItem({ spaceId: space.id, title: "Crate 001", type: "task" });

    const { router } = openApp(`/s/${space.slug}?view=list`);
    await screen.findByRole("button", { name: "Crate 001" });
    const main = getMain();

    // Simulate a clamped scroll container during loading that later grows to full height
    let maxScroll = 3000;
    let currentTop = 0;
    Object.defineProperty(main, "scrollTop", {
      configurable: true,
      get: () => currentTop,
      set: (value: number) => {
        currentTop = Math.max(0, Math.min(maxScroll, Number(value) || 0));
      },
    });

    scrollMainTo(2100);
    expect(main.scrollTop).toBe(2100);

    fireEvent.click(screen.getByRole("link", { name: "Today" }));
    await screen.findByRole("heading", { name: /^Today/ });
    await waitFor(() => expect(main.scrollTop).toBe(0));

    // Clamp maxScroll to 0 while the target view is still "loading"
    maxScroll = 0;
    act(() => {
      router.history.back();
    });
    await screen.findByRole("button", { name: "Crate 001" });
    expect(main.scrollTop).toBe(0);

    // Once async items finish mounting, DOM mutation lets MainScrollRestorer finish restoring 2100
    maxScroll = 3000;
    act(() => {
      const marker = document.createElement("div");
      main.appendChild(marker);
      marker.remove();
    });
    await waitFor(() => expect(main.scrollTop).toBe(2100));
  });

  it("restores saved <main> scroll on a full page reload when <main> mounts after bootstrap", async () => {
    const { space } = await api.createSpace({ name: "ReloadSpace", template: "project" });
    await api.createItem({ spaceId: space.id, title: "Crate 001", type: "task" });

    const { router } = openApp(`/s/${space.slug}?view=list`);
    await screen.findByRole("button", { name: "Crate 001" });
    scrollMainTo(2100);

    // Navigate away and back so the entry is in TanStack's scroll cache, then simulate pagehide
    fireEvent.click(screen.getByRole("link", { name: "Today" }));
    await screen.findByRole("heading", { name: /^Today/ });
    act(() => {
      router.history.back();
    });
    await screen.findByRole("button", { name: "Crate 001" });
    await waitFor(() => expect(getMain().scrollTop).toBe(2100));

    window.dispatchEvent(new Event("pagehide"));
    const savedKey = (window.history.state as { __TSR_key?: string } | null)?.__TSR_key;
    expect(savedKey).toBeTruthy();
    const persisted = sessionStorage.getItem("tsr-scroll-restoration-v1_3");
    expect(persisted).toContain(String(savedKey));

    // Simulate a fresh page reload: unmount the app completely while preserving history.state & sessionStorage
    cleanup();
    const reloadedRouter = createAppRouter();
    const reloadedClient = createQueryClient();
    reloadedClient.setDefaultOptions({ queries: { retry: false } });
    render(
      <QueryClientProvider client={reloadedClient}>
        <ToastProvider>
          <RouterProvider router={reloadedRouter} />
        </ToastProvider>
      </QueryClientProvider>,
    );

    await screen.findByRole("button", { name: "Crate 001" });
    await waitFor(() => expect(getMain().scrollTop).toBe(2100));
  });

  it("starts a newly opened Page at the top and restores scroll on Back without PagePane resetting it", async () => {
    window.localStorage.setItem("b4-edit-markdown", "true");
    const { page: first } = await api.createPage({
      title: "First notes",
      contentMd: "Body of the first page.",
      spaceId: null,
    });
    await api.createPage({
      title: "Second notes",
      contentMd: "Body of the second page.",
      spaceId: null,
    });

    const { router } = openApp(`/pages?page=${first.id}`);
    await waitFor(() =>
      expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Page title" }).value).toBe(
        "First notes",
      ),
    );
    const main = getMain();

    scrollMainTo(900);
    fireEvent.click(screen.getByRole("link", { name: /Second notes/ }));
    await waitFor(() =>
      expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Page title" }).value).toBe(
        "Second notes",
      ),
    );
    await waitFor(() => expect(main.scrollTop).toBe(0));

    act(() => {
      router.history.back();
    });
    await waitFor(() =>
      expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Page title" }).value).toBe(
        "First notes",
      ),
    );
    await waitFor(() => expect(main.scrollTop).toBe(900));
  });
});
