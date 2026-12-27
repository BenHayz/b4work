import { afterEach, describe, expect, it, vi } from "vitest";
import { isApplePlatform, shortcutLabel } from "../lib/platform.ts";

const MAC = { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/537.36" };
const WINDOWS = {
  platform: "Win32",
  userAgent: "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36",
};
const LINUX = {
  platform: "Linux x86_64",
  userAgent: "Mozilla/5.0 (X11; Linux) AppleWebKit/537.36",
};
const IPHONE = { platform: "iPhone", userAgent: "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15" };

describe("shortcut labels", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("tells Apple devices from the rest, which also say AppleWebKit", () => {
    expect([MAC, IPHONE].map(isApplePlatform)).toEqual([true, true]);
    expect([WINDOWS, LINUX].map(isApplePlatform)).toEqual([false, false]);
  });

  it("names the keys on the keyboard in front of you", () => {
    vi.stubGlobal("navigator", MAC);
    expect(shortcutLabel("K")).toBe("⌘K");
    expect(shortcutLabel("Z", { shift: true })).toBe("⌘⇧Z");
    vi.stubGlobal("navigator", WINDOWS);
    expect(shortcutLabel("K")).toBe("Ctrl+K");
    expect(shortcutLabel("Z", { shift: true })).toBe("Ctrl+Shift+Z");
  });
});
