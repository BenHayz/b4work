import { readItemLinks } from "@b4work/contracts/itemLinks";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { buildBrowserBookmarklet } from "../lib/bookmarklet.ts";
import { readDroppedUrl } from "../lib/droppedLink.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { createAppRouter, parseAppSearch, stringifyAppSearch } from "../router.tsx";
import { type RealServer, startServer } from "./realServer.ts";

let server: RealServer;

beforeEach(async () => {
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
});

afterEach(async () => {
  cleanup();
  window.b4workDesktop = undefined;
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  await server.stop();
  resetItemMutationStateForTests();
});

function open(address: string) {
  window.history.replaceState(null, "", address);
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

function fakeDropTransfer(entries: Record<string, string>, files: File[] = []): DataTransfer {
  const types = [...Object.keys(entries), ...(files.length > 0 ? ["Files"] : [])];
  return {
    types,
    files,
    dropEffect: "none",
    getData: (type: string) => entries[type] ?? "",
  } as unknown as DataTransfer;
}

describe("URL capture, title links, bookmarklet, and link drops (#108)", () => {
  it("shows a link chip in Intake quick add and saves the URL as an item link instead of title text", async () => {
    open("/intake");
    const input = await screen.findByRole<HTMLInputElement>("textbox", {
      name: "Add something to Intake",
    });

    fireEvent.change(input, {
      target: {
        value:
          "How to oil a teak table https://example.com/garden/teak-table?utm_source=newsletter",
      },
    });
    expect(screen.getByText("example.com/garden/teak-table")).toBeTruthy();

    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await waitFor(async () => {
      const { items } = await api.listItems();
      expect(items).toHaveLength(1);
      expect(items[0]?.title).toBe("How to oil a teak table");
      expect(readItemLinks(items[0]?.meta)).toEqual([
        expect.objectContaining({
          url: "https://example.com/garden/teak-table",
          title: "example.com/garden/teak-table",
        }),
      ]);
    });
  });

  it("opens /?capture=…&url=…&notes=… prefilled without saving until Enter", async () => {
    open(
      "/?capture=Teak%20care%20guide&url=https%3A%2F%2Fexample.com%2Fgarden%2Fteak%3Ffbclid%3D123&notes=Apply%20thin%20coats",
    );
    const dialog = await screen.findByRole("dialog", { name: "Add an item" });
    const field = within(dialog).getByRole<HTMLInputElement>("combobox", { name: "Add an item" });
    expect(field.value).toBe("Teak care guide");
    expect(within(dialog).getByRole("link", { name: "example.com/garden/teak" })).toBeTruthy();
    expect(within(dialog).getByLabelText<HTMLTextAreaElement>("Notes").value).toBe(
      "Apply thin coats",
    );

    // Nothing is saved before Enter
    expect((await api.listItems()).items).toHaveLength(0);

    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(async () => {
      const { items } = await api.listItems();
      expect(items).toHaveLength(1);
      expect(items[0]?.title).toBe("Teak care guide");
      expect(items[0]?.description).toBe("Apply thin coats");
      expect(readItemLinks(items[0]?.meta)).toEqual([
        expect.objectContaining({
          url: "https://example.com/garden/teak",
          title: "example.com/garden/teak",
        }),
      ]);
    });
  });

  it("preserves JSON-shaped, quoted, and leading-zero capture titles and notes verbatim", async () => {
    // Pure parser/serializer preserves raw string values and blocks prototype keys
    expect(
      parseAppSearch(
        "?capture=%7B%22port%22%3A4310%7D&notes=%5B1%2C2%2C3%5D&__proto__=bad&constructor=bad",
      ),
    ).toEqual({
      capture: '{"port":4310}',
      notes: "[1,2,3]",
    });
    expect(parseAppSearch("?capture=%22Ship%20by%20Friday%22&notes=0042")).toEqual({
      capture: '"Ship by Friday"',
      notes: "0042",
    });
    expect(stringifyAppSearch({ view: "builtin:untouched", find: "42", empty: undefined })).toBe(
      "?view=builtin%3Auntouched&find=42",
    );

    const cases = [
      { title: '{"port":4310}', notes: '{"port":4310}' },
      { title: "[1,2,3]", notes: "[1,2,3]" },
      { title: '"Ship by Friday"', notes: '"Ship by Friday"' },
      { title: "0042", notes: "0042" },
    ];

    for (const { title, notes } of cases) {
      open(
        `/?capture=${encodeURIComponent(title)}&url=${encodeURIComponent("https://example.com/ref")}&notes=${encodeURIComponent(notes)}`,
      );
      const dialog = await screen.findByRole("dialog", { name: "Add an item" });
      const field = within(dialog).getByRole<HTMLInputElement>("combobox", { name: "Add an item" });
      expect(field.value, `capture title for ${title}`).toBe(title);
      expect(
        within(dialog).getByLabelText<HTMLTextAreaElement>("Notes").value,
        `capture notes for ${notes}`,
      ).toBe(notes);

      fireEvent.keyDown(field, { key: "Enter" });
      await waitFor(async () => {
        const { items } = await api.listItems();
        expect(items.some((item) => item.title === title && item.description === notes)).toBe(true);
      });
      cleanup();
    }
  });

  it("renders clickable links for web addresses already inside an open item's title", async () => {
    const { item } = await api.createItem({
      title: "Check https://example.com/recipes/bread before baking",
    });
    open(`/today?item=${item.id}`);
    const panel = await screen.findByRole("complementary", { name: "Item" });
    const link = await within(panel).findByRole<HTMLAnchorElement>("link", {
      name: "example.com/recipes/bread",
    });
    expect(link.href).toBe("https://example.com/recipes/bread");
  });

  it("offers draggable browser and Mac app bookmarklets in Settings -> Connections", async () => {
    expect(buildBrowserBookmarklet({ kind: "web", origin: "http://127.0.0.1:4310" })).toContain(
      "http://127.0.0.1:4310/?capture=",
    );
    expect(buildBrowserBookmarklet({ kind: "desktop" })).toContain("b4work://add?text=");

    open("/settings/connections");
    await screen.findByText("Browser bookmark");
    const bookmark = screen.getByRole<HTMLAnchorElement>("link", { name: "Add to B4Work" });
    expect(bookmark.getAttribute("href")).toMatch(/^javascript:/);
    expect(bookmark.getAttribute("href")).toContain("/?capture=");

    // Clicking inside B4Work prevents navigation and explains how to drag or copy
    fireEvent.click(bookmark);
    expect(screen.getByText(/Drag “Add to B4Work” onto your browser's bookmarks bar/)).toBeTruthy();

    // Switching to Mac app changes the bookmarklet to b4work://add
    fireEvent.click(screen.getByRole("radio", { name: "Mac app" }));
    await waitFor(() => expect(bookmark.getAttribute("href")).toContain("b4work://add?text="));
  });

  it("creates an item when an external web link is dropped on Intake, while ignoring same-origin and unsafe links", async () => {
    // Pure helper rejects same-origin and unsafe schemes
    expect(
      readDroppedUrl(
        fakeDropTransfer({ "text/uri-list": "http://127.0.0.1:4310/today" }),
        "http://127.0.0.1:4310",
      ),
    ).toBeNull();
    expect(
      readDroppedUrl(
        fakeDropTransfer({ "text/uri-list": "javascript:alert(1)" }),
        "http://127.0.0.1:4310",
      ),
    ).toBeNull();
    expect(
      readDroppedUrl(
        fakeDropTransfer({
          "text/uri-list": "https://example.com/garden/teak?utm_source=web",
          "text/html": '<a href="https://example.com/garden/teak?utm_source=web">Teak guide</a>',
        }),
        "http://127.0.0.1:4310",
      ),
    ).toEqual({
      url: "https://example.com/garden/teak",
      title: "Teak guide",
    });

    open("/intake");
    const heading = await screen.findByRole("heading", { name: "Intake & Later" });
    const dropZone = heading.closest("div")?.parentElement as HTMLElement;
    const dataTransfer = fakeDropTransfer({
      "text/uri-list": "https://example.com/recipes/bread?gclid=99",
      "text/html": '<a href="https://example.com/recipes/bread?gclid=99">Sourdough bread</a>',
    });

    fireEvent.dragOver(dropZone, { dataTransfer });
    fireEvent.drop(dropZone, { dataTransfer });

    await waitFor(async () => {
      const { items } = await api.listItems();
      expect(items).toHaveLength(1);
      expect(items[0]?.title).toBe("Sourdough bread");
      expect(readItemLinks(items[0]?.meta)).toEqual([
        expect.objectContaining({
          url: "https://example.com/recipes/bread",
          title: "example.com/recipes/bread",
        }),
      ]);
    });
  });
});
