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

describe("parseSearchQuery multi-label #name resolution (#103)", () => {
  const HOME = { id: "sp-home", slug: "home", name: "Home" };
  const SHOP = { id: "sp-shop", slug: "shop", name: "Shop" };
  const HOME_PHONE = { id: "lbl-home-phone", name: "phone", spaceId: HOME.id };
  const SHOP_PHONE = { id: "lbl-shop-phone", name: "Phone", spaceId: SHOP.id };
  const GLOBAL_PHONE = { id: "lbl-global-phone", name: "phone", spaceId: null };

  it("matches every active label with that normalized name when no Space filter is given", () => {
    const withThree = parseSearchQuery(
      "#phone",
      [HOME, SHOP],
      [HOME_PHONE, SHOP_PHONE, GLOBAL_PHONE],
    );
    expect(withThree.labelIds).toEqual([HOME_PHONE.id, SHOP_PHONE.id, GLOBAL_PHONE.id]);
    expect(withThree.chips).toEqual([
      { key: "label", label: "#phone", rawToken: "#phone", rawTokens: ["#phone"] },
    ]);

    const withTwoSpaces = parseSearchQuery("#PHONE", [HOME, SHOP], [HOME_PHONE, SHOP_PHONE]);
    expect(withTwoSpaces.labelIds).toEqual([HOME_PHONE.id, SHOP_PHONE.id]);
  });

  it("scopes #phone to the chosen Space plus any global label when in:<space> is given", () => {
    const inHome = parseSearchQuery(
      "in:home #phone",
      [HOME, SHOP],
      [HOME_PHONE, SHOP_PHONE, GLOBAL_PHONE],
    );
    expect(inHome.spaceId).toBe(HOME.id);
    expect(inHome.labelIds).toEqual([HOME_PHONE.id, GLOBAL_PHONE.id]);
    expect(inHome.labelId).toBe(HOME_PHONE.id);

    const inNone = parseSearchQuery(
      "in:none #phone",
      [HOME, SHOP],
      [HOME_PHONE, SHOP_PHONE, GLOBAL_PHONE],
    );
    expect(inNone.spaceId).toBeNull();
    expect(inNone.labelIds).toEqual([GLOBAL_PHONE.id]);
  });
});

describe("parseSearchQuery everyday filters (#98)", () => {
  const KITCHEN = { id: "sp-kitchen", slug: "kitchen", name: "Kitchen" };
  const GARDEN = { id: "sp-garden", slug: "garden", name: "Garden" };
  const PHONE = { id: "lbl-phone", name: "phone", spaceId: null };

  it("parses everyday filter tokens and multi-value combinations", () => {
    const parsed = parseSearchQuery(
      "is:started planned:none due:overdue due:week estimate:15m added:week changed:stale finished:today label:none #phone in:kitchen in:garden paint",
      [KITCHEN, GARDEN],
      [PHONE],
    );
    expect(parsed.textQuery).toBe("paint");
    expect(parsed.statusGroups).toEqual(["in_progress"]);
    expect(parsed.planned).toEqual(["none"]);
    expect(parsed.dueWindows).toEqual(["overdue", "next_7d"]);
    expect(parsed.estimates).toEqual(["up_to_15m"]);
    expect(parsed.createdWindow).toBe("last_7d");
    expect(parsed.updatedWindow).toBe("not_30d");
    expect(parsed.completedWindow).toBe("today");
    expect(parsed.noLabel).toBe(true);
    expect(parsed.labelIds).toEqual([PHONE.id]);
    expect(parsed.spaceIds).toEqual([KITCHEN.id, GARDEN.id]);
    expect(parsed.hasFilters).toBe(true);
  });

  it("supports shorthand aliases like is:unscheduled, is:quick, is:blocked, and no:due", () => {
    const parsed = parseSearchQuery("is:unscheduled is:quick is:blocked no:due", [], []);
    expect(parsed.planned).toEqual(["none"]);
    expect(parsed.estimates).toEqual(["up_to_15m"]);
    expect(parsed.blockedState).toBe("blocked");
    expect(parsed.dueWindows).toEqual(["none"]);
    expect(parsed.textQuery).toBe("");
  });
});
