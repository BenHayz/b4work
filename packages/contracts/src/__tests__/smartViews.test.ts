import { describe, expect, it } from "vitest";
import { BUILTIN_SMART_VIEWS } from "../smartViews.ts";
import { OPEN_ITEM_FACTS } from "../spaceOverview.ts";

describe("the views everyone has", () => {
  it("are called the same as the numbers on the overview of a Space", () => {
    const names = BUILTIN_SMART_VIEWS.map(({ name }) => name);
    for (const { key, label } of OPEN_ITEM_FACTS) {
      // What is put off until later has a list of its own, in the Intake
      if (key !== "later") expect(names).toContain(label);
    }
  });
});
