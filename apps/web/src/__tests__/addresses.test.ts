import { describe, expect, it } from "vitest";
import { completeAddress } from "../lib/addresses.ts";

describe("an address as someone types it", () => {
  it.each([
    [" example.com/menu ", "https://example.com/menu"],
    ["Shop.Example.co.uk?page=2", "https://Shop.Example.co.uk?page=2"],
    ["example.com:8080", "https://example.com:8080"],
    ["alex@example.com", "mailto:alex@example.com"],
    // Hardly any site on this computer or in the home network has a certificate
    ["localhost:5173/today", "http://localhost:5173/today"],
    ["192.168.1.20", "http://192.168.1.20"],
  ])("%s", (typed, address) => {
    expect(completeAddress(typed)).toBe(address);
  });

  it("stays as it is when it is complete, or no address of a site", () => {
    for (const address of [
      "http://example.com",
      "mailto:alex@example.com",
      "vscode://file/plan.md",
      "/menu",
      "#menu",
      "ovens",
      "Buy ovens. Then sell them",
      "",
    ]) {
      expect(completeAddress(address)).toBe(address);
    }
  });
});
