import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { resetItemMutationStateForTests } from "../lib/useItemMutations.ts";
import { mostPanelWidth, SidePanel, shouldOverlayPanel } from "../shell/SidePanel.tsx";
import { openFrame } from "./openFrame.tsx";
import { type RealServer, startServer } from "./realServer.ts";

function setWindowWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { value: width, writable: true, configurable: true });
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => {
      const match = /\(min-width:\s*(\d+)px\)/.exec(query);
      const min = match ? Number(match[1]) : 0;
      return {
        matches: width >= min,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      };
    },
  });
  act(() => {
    window.dispatchEvent(new Event("resize"));
  });
}

describe("SidePanel responsive overlay & keyboard resizing (#73)", () => {
  beforeEach(() => {
    localStorage.clear();
    setWindowWidth(1280);
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("overlays whenever room beside the sidebar drops below 768px", () => {
    expect(shouldOverlayPanel(768)).toBe(false);
    expect(shouldOverlayPanel(767)).toBe(true);
    expect(shouldOverlayPanel(644)).toBe(true); // 900px window with 256px sidebar
    expect(shouldOverlayPanel(800)).toBe(false); // 800px window with collapsed sidebar
    expect(mostPanelWidth(1024)).toBe(640); // 1280px window with 256px sidebar
    expect(mostPanelWidth(844)).toBe(460); // 1100px window with 256px sidebar
  });

  it("computes aria-valuemax from room beside the sidebar and updates dynamically on resize", () => {
    setWindowWidth(1280);
    render(
      <SidePanel hasSidebar={true}>
        {(isOverlay) => <aside data-overlay={String(isOverlay)}>Panel</aside>}
      </SidePanel>,
    );

    const edge = screen.getByRole("separator", { name: "Width of the item" });
    expect(edge.getAttribute("aria-valuemin")).toBe("320");
    expect(edge.getAttribute("aria-valuemax")).toBe("640");
    expect(edge.getAttribute("aria-valuenow")).toBe("384");
    expect(screen.getByText("Panel").getAttribute("data-overlay")).toBe("false");

    // Widen with ArrowLeft until hitting max (640), then shrink window to 1100
    for (let i = 0; i < 10; i += 1) fireEvent.keyDown(edge, { key: "ArrowLeft" });
    expect(edge.getAttribute("aria-valuenow")).toBe("640");

    setWindowWidth(1100);
    expect(edge.getAttribute("aria-valuemax")).toBe("460");
    expect(edge.getAttribute("aria-valuenow")).toBe("460");

    // Half-screen 900px with sidebar open switches to overlay mode and hides resize handle
    setWindowWidth(900);
    expect(screen.getByText("Panel").getAttribute("data-overlay")).toBe("true");
    expect(screen.queryByRole("separator", { name: "Width of the item" })).toBeNull();
  });

  it("switches to split mode at 800px when the sidebar is collapsed", () => {
    setWindowWidth(800);
    const { rerender } = render(
      <SidePanel hasSidebar={true}>
        {(isOverlay) => <aside data-overlay={String(isOverlay)}>Panel</aside>}
      </SidePanel>,
    );
    expect(screen.getByText("Panel").getAttribute("data-overlay")).toBe("true");
    expect(screen.queryByRole("separator", { name: "Width of the item" })).toBeNull();

    rerender(
      <SidePanel hasSidebar={false}>
        {(isOverlay) => <aside data-overlay={String(isOverlay)}>Panel</aside>}
      </SidePanel>,
    );
    expect(screen.getByText("Panel").getAttribute("data-overlay")).toBe("false");
    const edge = screen.getByRole("separator", { name: "Width of the item" });
    expect(edge.getAttribute("aria-valuemax")).toBe("416");
    expect(edge.getAttribute("aria-valuenow")).toBe("384");
  });

  it("resets width back to usual (384) on Enter and Home keys", () => {
    setWindowWidth(1280);
    render(
      <SidePanel hasSidebar={true}>
        <aside>Panel</aside>
      </SidePanel>,
    );
    const edge = screen.getByRole("separator", { name: "Width of the item" });
    fireEvent.keyDown(edge, { key: "ArrowLeft" });
    fireEvent.keyDown(edge, { key: "ArrowLeft" });
    expect(edge.getAttribute("aria-valuenow")).toBe("448");

    fireEvent.keyDown(edge, { key: "Enter" });
    expect(edge.getAttribute("aria-valuenow")).toBe("384");

    fireEvent.keyDown(edge, { key: "ArrowRight" });
    expect(edge.getAttribute("aria-valuenow")).toBe("352");

    fireEvent.keyDown(edge, { key: "Home" });
    expect(edge.getAttribute("aria-valuenow")).toBe("384");
  });
});

describe("AppShell open item in a half-screen window (#73)", () => {
  let server: RealServer;

  beforeEach(async () => {
    localStorage.clear();
    server = await startServer();
    await api.completeOnboarding({ presetId: "life_os", seedStarterSpaces: false });
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    await server.stop();
    resetItemMutationStateForTests();
  });

  it("overlays an open item at 900px with sidebar open, and splits when sidebar collapses", async () => {
    const { item } = await api.createItem({ title: "Review layout", type: "task" });
    setWindowWidth(900);
    await openFrame("/today", { selectedItemId: item.id });
    const panel = await screen.findByRole("complementary", { name: "Item" });
    expect(panel.getAttribute("data-overlay")).toBe("true");
    expect(screen.queryByRole("separator", { name: "Width of the item" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(panel.getAttribute("data-overlay")).toBeNull();
    const edge = screen.getByRole("separator", { name: "Width of the item" });
    expect(edge.getAttribute("aria-valuemax")).toBe("516");
    expect(edge.getAttribute("aria-valuenow")).toBe("384");
  });
});
