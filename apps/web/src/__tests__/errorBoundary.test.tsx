import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { AppShell } from "../shell/AppShell.tsx";
import { ErrorBoundary } from "../ui/ErrorBoundary.tsx";
import { TODAY } from "./fixtures.tsx";
import { type RealServer, startServer } from "./realServer.ts";
import { showAt } from "./showAt.tsx";

const brokenItemIds = new Set<string>();
const brokenPageIds = new Set<string>();

vi.mock("../item/ItemPanel.tsx", () => ({
  ItemPanel: ({ itemId, onClose }: { itemId: string; onClose: () => void }) => {
    if (brokenItemIds.has(itemId)) {
      throw new RangeError(
        "Maximum call stack size exceeded. Please report this to https://github.com/markedjs/marked.",
      );
    }
    return (
      <aside aria-label="Item" data-item-panel data-item-panel-id={itemId}>
        <p>Loaded item {itemId}</p>
        <button type="button" onClick={onClose}>
          Close the item
        </button>
      </aside>
    );
  },
}));

vi.mock("../modules/pages/PagePane.tsx", () => ({
  PagePane: ({ id }: { id: string }) => {
    if (brokenPageIds.has(id)) {
      throw new RangeError(
        "Maximum call stack size exceeded. Please report this to https://github.com/markedjs/marked.",
      );
    }
    return <article>Loaded page {id}</article>;
  },
}));

import { PagesScreen } from "../modules/pages/PagesView.tsx";

let server: RealServer;

beforeEach(async () => {
  brokenItemIds.clear();
  brokenPageIds.clear();
  server = await startServer();
  await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await server.stop();
  vi.restoreAllMocks();
});

describe("ErrorBoundary reset, item panel closing, and page list isolation", () => {
  it("resets caught errors when resetKey changes and hides technical error messages", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    function Child({ broken }: { broken: boolean }) {
      if (broken) {
        throw new RangeError(
          "Maximum call stack size exceeded. Please report this to https://github.com/markedjs/marked.",
        );
      }
      return <p>Healthy view</p>;
    }

    const { rerender } = render(
      <ErrorBoundary resetKey="first" label="this screen">
        <Child broken />
      </ErrorBoundary>,
    );

    expect(screen.getByRole("heading", { name: "Could not show this screen" })).toBeTruthy();
    expect(screen.getByText("Something went wrong while showing this screen.")).toBeTruthy();
    expect(screen.queryByText(/Maximum call stack|markedjs|github\.com/i)).toBeNull();

    rerender(
      <ErrorBoundary resetKey="second" label="this screen">
        <Child broken={false} />
      </ErrorBoundary>,
    );

    expect(screen.getByText("Healthy view")).toBeTruthy();
  });

  it("closes a broken item panel with the Close button or Escape and resets when another item opens", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const bootstrap = await api.getBootstrap(TODAY);
    brokenItemIds.add("item-broken");

    function Harness() {
      const [selectedItemId, setSelectedItemId] = useState<string | undefined>("item-broken");
      return (
        <AppShell
          bootstrap={bootstrap}
          syncStatus="connected"
          onRetryBootstrap={() => {}}
          selectedItemId={selectedItemId}
          onOpenItem={(id) => setSelectedItemId(id)}
          onCloseItem={() => setSelectedItemId(undefined)}
          focusWindowOpen={false}
          onOpenFocusWindow={() => {}}
          onCloseFocusWindow={() => {}}
        >
          <button type="button" onClick={() => setSelectedItemId("item-good")}>
            Open good item
          </button>
          <button type="button" onClick={() => setSelectedItemId("item-broken")}>
            Open broken item
          </button>
        </AppShell>
      );
    }

    showAt("/today", <Harness />);

    // Plain-language error message with no raw JS stack or vendor URL
    expect(await screen.findByRole("heading", { name: "Could not show this item" })).toBeTruthy();
    expect(screen.getByText("Something went wrong while showing this item.")).toBeTruthy();
    expect(screen.queryByText(/Maximum call stack|markedjs|github\.com/i)).toBeNull();

    // Header Close button closes the broken panel cleanly
    fireEvent.click(screen.getByRole("button", { name: "Close the item" }));
    expect(screen.queryByRole("heading", { name: "Could not show this item" })).toBeNull();

    // Reopen broken item and verify Escape closes it cleanly
    fireEvent.click(screen.getByRole("button", { name: "Open broken item" }));
    expect(await screen.findByRole("heading", { name: "Could not show this item" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Could not show this item" })).toBeNull(),
    );

    // Reopen broken item and switch directly to a good item — error resets automatically!
    fireEvent.click(screen.getByRole("button", { name: "Open broken item" }));
    expect(await screen.findByRole("heading", { name: "Could not show this item" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open good item" }));
    expect(await screen.findByText("Loaded item item-good")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Could not show this item" })).toBeNull();
  });

  it("gives an overlay broken item panel modal dialog semantics, inert backdrop, Tab trapping, and focus restoration", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const originalInnerWidth = window.innerWidth;
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "innerWidth", {
      value: 900,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: (query: string) => ({
        matches: query.includes("48rem"),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }),
    });
    try {
      const bootstrap = await api.getBootstrap(TODAY);
      brokenItemIds.add("item-broken");

      function Harness() {
        const [selectedItemId, setSelectedItemId] = useState<string | undefined>(undefined);
        return (
          <AppShell
            bootstrap={bootstrap}
            syncStatus="connected"
            onRetryBootstrap={() => {}}
            selectedItemId={selectedItemId}
            onOpenItem={(id) => setSelectedItemId(id)}
            onCloseItem={() => setSelectedItemId(undefined)}
            focusWindowOpen={false}
            onOpenFocusWindow={() => {}}
            onCloseFocusWindow={() => {}}
          >
            <button
              type="button"
              data-item-trigger="item-broken"
              onClick={() => setSelectedItemId("item-broken")}
            >
              Open broken item
            </button>
          </AppShell>
        );
      }

      showAt("/today", <Harness />);
      const openBtn = await screen.findByRole("button", { name: "Open broken item" });
      openBtn.focus();
      fireEvent.click(openBtn);

      const dialog = await screen.findByRole("dialog", { name: "Item" });
      expect(dialog.getAttribute("aria-modal")).toBe("true");
      expect(dialog.getAttribute("data-overlay")).toBe("true");
      expect(dialog.className).toContain("focus-visible:outline-hidden");
      expect(document.activeElement).toBe(dialog);
      expect(document.querySelector("main")?.hasAttribute("inert")).toBe(true);

      // Tab and Shift+Tab wrap inside the broken overlay panel
      const closeBtn = within(dialog).getByRole("button", { name: "Close the item" });
      fireEvent.keyDown(dialog, { key: "Tab" });
      expect(document.activeElement).toBe(closeBtn);
      fireEvent.keyDown(closeBtn, { key: "Tab", shiftKey: true });
      expect(dialog.contains(document.activeElement)).toBe(true);

      // Escape closes it, clears inert, and returns focus to the opener button
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Item" })).toBeNull());
      expect(document.querySelector("main")?.hasAttribute("inert")).toBe(false);
      expect(document.activeElement).toBe(openBtn);
    } finally {
      Object.defineProperty(window, "innerWidth", {
        value: originalInnerWidth,
        writable: true,
        configurable: true,
      });
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("keeps the Pages list intact when PagePane itself throws and resets when another page is chosen", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { page: goodPage } = await api.createPage({ title: "Good page", contentMd: "Hello" });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const { page: brokenPage } = await api.createPage({
      title: "Broken page",
      contentMd: "Will throw",
    });
    brokenPageIds.add(brokenPage.id);

    const { modules, spaces, pins } = await api.getBootstrap(TODAY);
    showAt(
      `/pages?page=${brokenPage.id}`,
      <PagesScreen modules={modules} spaces={spaces} pins={pins ?? []} onOpenItem={() => {}} />,
    );

    const list = within(await screen.findByRole("region", { name: "List of pages" }));
    expect(await list.findByRole("link", { name: /^Broken page/ })).toBeTruthy();
    expect(list.getByRole("link", { name: /^Good page/ })).toBeTruthy();

    expect(await screen.findByRole("heading", { name: "Could not show this page" })).toBeTruthy();
    expect(
      screen.getByText(
        "Something went wrong while showing this page. You can try again or choose another page.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Maximum call stack|markedjs|github\.com/i)).toBeNull();

    // Choosing another page immediately clears the error boundary
    fireEvent.click(list.getByRole("link", { name: /^Good page/ }));
    expect(await screen.findByText(`Loaded page ${goodPage.id}`)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Could not show this page" })).toBeNull();
  });
});
