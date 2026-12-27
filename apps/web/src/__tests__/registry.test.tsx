import { BUILTIN_MODULES } from "@b4work/modules";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { WEB_MODULES } from "../modules/registry.ts";
import { ErrorBoundary } from "../ui/ErrorBoundary.tsx";
import { Switch } from "../ui/Switch.tsx";

describe("B4Work web module registry & shell UI", () => {
  it("registers a web nav, lazy route, and space views matching BUILTIN_MODULES", () => {
    for (const manifest of BUILTIN_MODULES) {
      const webMod = WEB_MODULES[manifest.id];
      expect(webMod).toBeDefined();
      expect(webMod.id).toBe(manifest.id);
      if (manifest.globalNavLabel !== null) {
        expect(webMod.nav?.path).toMatch(/^\//);
        expect(webMod.routeComponent).toBeDefined();
      }
      if (manifest.spaceViews.length > 0) {
        expect(webMod.spaceViews?.map((v) => v.id)).toEqual(manifest.spaceViews);
      }
      if (manifest.id === "habits") {
        expect(webMod.todaySection?.id).toBe("today_habits");
      }
      if (manifest.id === "pages") {
        expect(webMod.todaySection?.id).toBe("today_daily_log");
      }
    }
  });

  it("renders accessible Switch with aria-checked and aria-label", () => {
    const onChange = vi.fn();
    render(<Switch checked={true} label="Toggle Habits" onChange={onChange} />);

    const sw = screen.getByRole("switch", { name: "Toggle Habits" });
    expect(sw.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(sw);
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it("catches slot errors cleanly in ErrorBoundary", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    function BrokenSlot(): never {
      throw new Error("Slot exploded");
    }

    render(
      <ErrorBoundary label="Habits">
        <BrokenSlot />
      </ErrorBoundary>,
    );

    expect(screen.getByRole("heading", { name: "Could not show Habits" })).toBeDefined();
    expect(screen.getByText("Something went wrong while showing Habits.")).toBeDefined();
    expect(screen.queryByText("Slot exploded")).toBeNull();
    spy.mockRestore();
  });
});
