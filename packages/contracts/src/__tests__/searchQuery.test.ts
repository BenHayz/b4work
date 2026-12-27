import { describe, expect, it } from "vitest";
import { parseSearchQuery } from "../searchQuery.ts";

describe("parseSearchQuery Space resolution", () => {
  const PERSONAL = { id: "sp-personal", slug: "personal", name: "Personal" };
  const WORK = { id: "sp-work", slug: "work", name: "Work" };

  it("resolves in:personal and space:personal to a Space named Personal when one exists", () => {
    const byIn = parseSearchQuery("in:personal milk", [PERSONAL, WORK]);
    expect(byIn.spaceId).toBe(PERSONAL.id);
    expect(byIn.textQuery).toBe("milk");
    expect(byIn.chips).toEqual([
      { key: "space", label: "In Personal", rawToken: "in:personal", rawTokens: ["in:personal"] },
    ]);

    const bySpace = parseSearchQuery("space:personal milk", [PERSONAL, WORK]);
    expect(bySpace.spaceId).toBe(PERSONAL.id);
    expect(bySpace.chips[0]?.label).toBe("In Personal");
  });

  it("resolves in:none and in:intake to unspaced items even when a Personal Space exists", () => {
    for (const token of ["in:none", "space:none", "in:intake", "space:intake"]) {
      const parsed = parseSearchQuery(`${token} loose`, [PERSONAL, WORK]);
      expect(parsed.spaceId, token).toBeNull();
      expect(parsed.textQuery, token).toBe("loose");
      expect(parsed.chips[0]?.label, token).toBe("In no Space");
    }
  });

  it("falls back to unspaced items for in:personal when no Space named Personal exists", () => {
    const parsed = parseSearchQuery("in:personal loose", [WORK]);
    expect(parsed.spaceId).toBeNull();
    expect(parsed.textQuery).toBe("loose");
    expect(parsed.chips[0]?.label).toBe("In no Space");
  });
});
