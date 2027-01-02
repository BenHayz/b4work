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

function mockRootFontScale() {
  const originalGetComputedStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
    const real = originalGetComputedStyle(el, pseudo);
    if (el !== document.documentElement) return real;
    return new Proxy(real, {
      get(target, prop) {
        if (prop === "fontSize") {
          return document.documentElement.style.fontSize === "200%" ? "32px" : "16px";
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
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
    document.documentElement.style.fontSize = "";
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
    expect(edge.className).toContain("forced-colors:after:bg-[Highlight]");
  });

  it("scales split thresholds, ARIA bounds, steps, and rem persistence at 200% text scaling", () => {
    expect(shouldOverlayPanel(1024, 2)).toBe(true);
    expect(shouldOverlayPanel(1535, 2)).toBe(true);
    expect(shouldOverlayPanel(1536, 2)).toBe(false);
    expect(mostPanelWidth(2048, 2)).toBe(1280);

    mockRootFontScale();

    // 1440px with sidebar splits at 100%, but overlays at 200% instead of crushing main content
    setWindowWidth(1440);
    render(
      <SidePanel hasSidebar={true}>
        {(isOverlay) => <aside data-overlay={String(isOverlay)}>Panel</aside>}
      </SidePanel>,
    );
    expect(screen.getByText("Panel").getAttribute("data-overlay")).toBe("false");

    act(() => {
      document.documentElement.style.fontSize = "200%";
      window.dispatchEvent(new Event("resize"));
    });
    expect(screen.getByText("Panel").getAttribute("data-overlay")).toBe("true");
    expect(screen.queryByRole("separator", { name: "Width of the item" })).toBeNull();

    // At 2200px & 200% zoom, room beside 32px*16=512px sidebar is 1688px (>= 1536px -> split)
    setWindowWidth(2200);
    const edge = screen.getByRole("separator", { name: "Width of the item" });
    expect(edge.getAttribute("aria-valuemin")).toBe("640");
    expect(edge.getAttribute("aria-valuemax")).toBe("920");
    expect(edge.getAttribute("aria-valuenow")).toBe("768");

    // ArrowLeft steps by 2rem = 64px at 200% and persists width in rem
    fireEvent.keyDown(edge, { key: "ArrowLeft" });
    expect(edge.getAttribute("aria-valuenow")).toBe("832");
    expect(JSON.parse(localStorage.getItem("b4work-item-width") ?? "null")).toBe("26rem");

    // Returning to 100% zoom scales the stored 26rem width back to 416px
    act(() => {
      document.documentElement.style.fontSize = "";
      window.dispatchEvent(new Event("resize"));
    });
    expect(edge.getAttribute("aria-valuemin")).toBe("320");
    expect(edge.getAttribute("aria-valuenow")).toBe("416");
  });

  it("reads legacy stored pixel widths cleanly at both 100% and 200% text scaling", () => {
    localStorage.setItem("b4work-item-width", JSON.stringify(448));
    mockRootFontScale();

    setWindowWidth(2200);
    render(
      <SidePanel hasSidebar={true}>
        <aside>Panel</aside>
      </SidePanel>,
    );
    const edge = screen.getByRole("separator", { name: "Width of the item" });
    expect(edge.getAttribute("aria-valuenow")).toBe("448");

    act(() => {
      document.documentElement.style.fontSize = "200%";
      window.dispatchEvent(new Event("resize"));
    });
    expect(edge.getAttribute("aria-valuenow")).toBe("896");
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
    const panel = await screen.findByRole("dialog", { name: "Item" });
    expect(panel.getAttribute("aria-modal")).toBe("true");
    expect(panel.getAttribute("data-overlay")).toBe("true");
    expect(screen.queryByRole("separator", { name: "Width of the item" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar", hidden: true }));
    expect(panel.getAttribute("role")).toBeNull();
    expect(panel.getAttribute("aria-modal")).toBeNull();
    expect(panel.getAttribute("data-overlay")).toBeNull();
    expect(screen.getByRole("complementary", { name: "Item" })).toBe(panel);
    const edge = screen.getByRole("separator", { name: "Width of the item" });
    expect(edge.getAttribute("aria-valuemax")).toBe("516");
    expect(edge.getAttribute("aria-valuenow")).toBe("384");
  });

  it("drops ?item from OpenItem's Space link while overlaid at 900px and keeps it once split", async () => {
    const { space } = await api.createSpace({ name: "Garden", template: "project" });
    const { item } = await api.createItem({
      spaceId: space.id,
      title: "Prune roses",
      type: "task",
    });
    setWindowWidth(900);
    await openFrame("/today", { selectedItemId: item.id });

    // At 900px with sidebar open, isWide is true (900 >= 768) yet ItemPanel overlays the page
    const panel = await screen.findByRole("dialog", { name: "Item" });
    const spaceLink = await screen.findByRole("link", { name: "Garden" });
    expect(spaceLink.getAttribute("href")).toBe(`/s/${space.slug}`);

    // Collapsing the sidebar switches ItemPanel to split mode -> Space link preserves ?item=<id>
    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar", hidden: true }));
    expect(panel.getAttribute("data-overlay")).toBeNull();
    expect(screen.getByRole("link", { name: "Garden" }).getAttribute("href")).toBe(
      `/s/${space.slug}?item=${item.id}`,
    );
  });
});
