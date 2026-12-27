import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

describe("First steps", () => {
  let core: B4WorkCore;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
  });

  afterEach(() => core.close());

  const steps = () => core.getBootstrap().firstSteps?.steps ?? [];
  const done = () => steps().flatMap((step) => (step.done ? [step.id] : []));

  it("are all still to do in a new workspace, also with the sample project in it", () => {
    core.completeOnboarding({ presetId: "life_os", seedStarterSpaces: true, addSample: true });
    expect(steps().map((step) => step.id)).toEqual([
      "add_item",
      "complete_item",
      "open_space",
      "write_page",
      "connect_agent",
      "open_settings",
    ]);
    expect(done()).toEqual([]);
  });

  it("are ticked by what you do, and stay ticked when you undo or delete it", () => {
    core.completeOnboarding({ presetId: "life_os", addSample: true });

    const item = core.createItem({ title: "Buy milk" });
    expect(done()).toEqual(["add_item"]);
    core.updateItem(item.id, { title: "Buy oat milk", scheduledFor: core.todayDateKey() });
    expect(done()).toEqual(["add_item"]);
    core.updateItem(item.id, { completedAt: core.nowIso() });
    expect(done()).toEqual(["add_item", "complete_item"]);
    core.updateItem(item.id, { completedAt: null });
    core.deleteItem(item.id);
    expect(done()).toEqual(["add_item", "complete_item"]);

    core.createPage({ title: "Shopping" });
    core.updateFirstSteps({ opened: "open_space" });
    core.updateFirstSteps({ opened: "open_settings" });
    expect(done()).toEqual([
      "add_item",
      "complete_item",
      "open_space",
      "write_page",
      "open_settings",
    ]);
  });

  it("count work on the sample project as a try", () => {
    core.completeOnboarding({ presetId: "custom", addSample: true });
    const [item] = core.listItems();
    core.updateItem(item?.id ?? "", { completedAt: core.nowIso() });
    expect(done()).toEqual(["complete_item"]);
  });

  it("are not ticked by an agent, which only shows that one is connected", () => {
    core.completeOnboarding({ presetId: "life_os" });
    const asAgent = { actor: { type: "agent" as const, id: "helper" } };
    const item = core.createItem({ title: "Found a bug" }, asAgent);
    core.updateItem(item.id, { completedAt: core.nowIso() }, asAgent);
    core.createPage({ title: "Notes" }, asAgent);
    expect(done()).toEqual(["connect_agent"]);
    expect(() => core.updateFirstSteps({ hidden: true }, asAgent)).toThrow(/Only a human user/);
  });

  it("leave out what this workspace doesn't have", () => {
    core.completeOnboarding({ presetId: "custom" });
    expect(steps().map((step) => step.id)).toEqual(["add_item", "complete_item", "open_settings"]);

    core.createSpace({ name: "Garden" });
    core.setModuleConfig("pages", { globalMode: "per_space" });
    core.setModuleConfig("agents", { globalMode: "per_space" });
    expect(steps().map((step) => step.id)).toEqual([
      "add_item",
      "complete_item",
      "open_space",
      "open_settings",
    ]);
  });

  it("can be hidden and shown again", () => {
    core.completeOnboarding({ presetId: "custom" });
    core.createItem({ title: "Buy milk" });
    expect(core.updateFirstSteps({ hidden: true })).toEqual({ hidden: true, steps: [] });
    core.updateFirstSteps({ hidden: false });
    expect(done()).toEqual(["add_item"]);
  });

  it("don't show up in a workspace from before there were any, until someone asks", () => {
    core.createSpace({ name: "Garden" });
    core.createItem({ title: "Plant tomatoes" });
    expect(core.getBootstrap().firstSteps).toBeNull();

    core.updateFirstSteps({ opened: "open_space" });
    expect(core.getBootstrap().firstSteps?.hidden).toBe(true);
    core.updateFirstSteps({ hidden: false });
    expect(done()).toEqual(["add_item", "open_space"]);
  });
});
