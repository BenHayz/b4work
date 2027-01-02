import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { formatMonthDay } from "../lib/date.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { StuckItems } from "../modules/review/StuckItems.tsx";
import { createAppRouter } from "../router.tsx";
import { DueBadge } from "../ui/DueBadge.tsx";
import { makeItem, show, TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";

describe("due date and stuck item years (#127)", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows the year in DueBadge whenever the due year differs from todayKey", () => {
    render(
      <div>
        <DueBadge dueAt="2031-03-03T23:59:59.000Z" todayKey={TODAY} />
        <DueBadge dueAt="2027-03-03T23:59:59.000Z" todayKey={TODAY} />
        <DueBadge dueAt="2026-03-03T23:59:59.000Z" todayKey={TODAY} />
        <DueBadge dueAt="2025-03-03T23:59:59.000Z" todayKey={TODAY} />
      </div>,
    );
    expect(screen.getByText("Due Mar 3, 2031")).toBeTruthy();
    expect(screen.getByText("Due Mar 3, 2027")).toBeTruthy();
    expect(screen.getByText("Overdue · Mar 3")).toBeTruthy();
    expect(screen.getByText("Overdue · Mar 3, 2025")).toBeTruthy();
  });

  it("shows the year in formatMonthDay and StuckItems when from another year", async () => {
    expect(formatMonthDay("2026-03-03", TODAY)).toBe("Mar 3");
    expect(formatMonthDay("2025-03-03", TODAY)).toBe("Mar 3, 2025");

    const server = await startServer();
    try {
      await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
      const bootstrap = await api.getBootstrap(TODAY);
      const oldItem = makeItem("Ask for deposit", { id: "stuck-old" });
      const sameYearItem = makeItem("Return ladder", { id: "stuck-same" });
      show(
        <StuckItems
          stuck={{
            total: 2,
            items: [
              { item: oldItem, lastChange: "2025-03-03T12:00:00.000Z" },
              { item: sameYearItem, lastChange: "2026-12-10T12:00:00.000Z" },
            ],
          }}
          blockerCounts={{}}
          bootstrap={bootstrap}
          onOpenItem={vi.fn()}
        />,
      );
      expect(screen.getByText("Nothing new since Mar 3, 2025")).toBeTruthy();
      expect(screen.getByText("Nothing new since Dec 10")).toBeTruthy();
    } finally {
      cleanup();
      await server.stop();
    }
  });
});

describe("direct /pages/<id>, /items/<id>, and unknown routes (#127)", () => {
  let server: RealServer;
  let houseId: string;

  beforeEach(async () => {
    server = await startServer();
    await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
    houseId = (await api.createSpace({ name: "House", template: "project" })).space.id;
    vi.stubGlobal(
      "EventSource",
      class {
        addEventListener() {}
        removeEventListener() {}
        close() {}
      },
    );
  });

  afterEach(async () => {
    cleanup();
    window.history.replaceState(null, "", "/");
    localStorage.clear();
    vi.unstubAllGlobals();
    await server.stop();
  });

  function openAppAt(address: string) {
    window.history.replaceState(null, "", address);
    const client = createQueryClient();
    client.setDefaultOptions({ queries: { retry: false } });
    const router = createAppRouter();
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <RouterProvider router={router} />
        </ToastProvider>
      </QueryClientProvider>,
    );
    return { router };
  }

  it("opens /pages/<id> and /pages/<prefix>, and shows Not Found for missing pages", async () => {
    const { page } = await api.createPage({
      spaceId: houseId,
      title: "Roof notes",
      contentMd: "Check shingles",
    });

    openAppAt(`/pages/${page.id.slice(0, 8)}`);
    await waitFor(() => {
      expect(window.location.pathname).toBe("/pages");
      expect(new URLSearchParams(window.location.search).get("page")).toBe(page.id);
    });

    cleanup();
    openAppAt("/pages/does-not-exist");
    await screen.findByRole("heading", { name: "This page isn't here" });
    expect(window.location.pathname).toBe("/pages/does-not-exist");

    // Deleted page shows Trash notice with Restore button
    await api.deletePage(page.id);
    cleanup();
    openAppAt(`/pages/${page.id}`);
    await screen.findByRole("heading", { name: "This page isn't here" });
    await screen.findByText(/Roof notes/);
    expect(screen.getByRole("button", { name: "Restore" })).toBeTruthy();
  });

  it("opens /items/<id> and /items/<prefix>, and shows Not Found for missing items", async () => {
    const { item } = await api.createItem({
      spaceId: houseId,
      title: "Fix the gutter",
    });

    openAppAt(`/items/${item.id.slice(0, 8)}`);
    await waitFor(() => {
      expect(window.location.pathname).toBe("/s/house");
      expect(new URLSearchParams(window.location.search).get("item")).toBe(item.id);
    });

    cleanup();
    openAppAt("/items/123");
    await screen.findByRole("heading", { name: "This item isn't here" });
    expect(window.location.pathname).toBe("/items/123");

    // Deleted item shows Trash notice with Restore button
    await api.deleteItem(item.id);
    cleanup();
    openAppAt(`/items/${item.id}`);
    await screen.findByRole("heading", { name: "This item isn't here" });
    await screen.findByText(/Fix the gutter/);
    expect(screen.getByRole("button", { name: "Restore" })).toBeTruthy();
  });

  it("shows a clear Not Found screen on unknown addresses instead of silently opening Today", async () => {
    openAppAt("/not-a-real-screen");
    await screen.findByRole("heading", { name: "This page isn't here" });
    expect(screen.getByText("That address doesn't match anything in B4Work.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to Today" })).toBeTruthy();
    expect(window.location.pathname).toBe("/not-a-real-screen");
  });
});
