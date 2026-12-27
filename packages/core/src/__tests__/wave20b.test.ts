import { describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

describe("Wave 20B: Pinned Smart Views & Zero-Trace Gating", () => {
  it("pins built-in & custom Smart Views, enforces zero-trace agents gating, handles deleted Spaces/views, and always allows unpinning", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const work = core.createSpace({ name: "Work", template: "project" });
      const customView = core.createSmartView({
        name: "Work High Priority",
        filter: {
          spaceId: work.space.id,
          priorities: ["urgent", "high"],
          blockedState: "all",
          dueWindow: "any",
          includeCompleted: false,
        },
      });
      const agentView = core.createSmartView({
        name: "Agent Queue",
        filter: {
          waitingOn: "agent",
          blockedState: "all",
          dueWindow: "any",
          includeCompleted: false,
        },
      });

      // Pin built-in high priority, built-in with_agents, custom work view, custom agent view
      const p1 = core.togglePin({ entityType: "smart_view", id: "builtin:high_priority" });
      expect(p1.pinned).toBe(true);
      const p2 = core.togglePin({ entityType: "smart_view", id: "builtin:with_agents" });
      expect(p2.pinned).toBe(true);
      const p3 = core.togglePin({ entityType: "smart_view", id: customView.id });
      expect(p3.pinned).toBe(true);
      const p4 = core.togglePin({ entityType: "smart_view", id: agentView.id });
      expect(p4.pinned).toBe(true);

      const pinsAll = core.getBootstrap().pins;
      expect(pinsAll.map((p) => p.id)).toEqual([
        "builtin:high_priority",
        "builtin:with_agents",
        customView.id,
        agentView.id,
      ]);
      expect(pinsAll.find((p) => p.id === "builtin:high_priority")).toMatchObject({
        entityType: "smart_view",
        title: "High priority",
        isBuiltin: true,
      });
      expect(pinsAll.find((p) => p.id === customView.id)).toMatchObject({
        entityType: "smart_view",
        title: "Work High Priority",
        isBuiltin: false,
      });

      // Scoped agent actor cannot modify pins
      expect(() =>
        core.togglePin(
          { entityType: "smart_view", id: "builtin:blocked" },
          { actor: { type: "agent", id: "mcp" } },
        ),
      ).toThrow(/Only a human user/);

      // Disable Agents module -> both agent pins vanish from hydrated pins AND pinning them fails closed
      core.setModuleConfig("agents", { globalMode: "disabled" });
      const pinsNoAgents = core.getBootstrap().pins;
      expect(pinsNoAgents.map((p) => p.id)).toEqual(["builtin:high_priority", customView.id]);

      // Unpinning a currently hidden agent pin ALWAYS succeeds
      const unpinAgent = core.togglePin({ entityType: "smart_view", id: "builtin:with_agents" });
      expect(unpinAgent.pinned).toBe(false);
      // Re-pinning while disabled fails with MODULE_DISABLED
      expect(() => core.togglePin({ entityType: "smart_view", id: "builtin:with_agents" })).toThrow(
        /Agents is off/i,
      );

      // Re-enabling Agents restores the remaining custom agent view pin cleanly!
      core.setModuleConfig("agents", { globalMode: "enabled" });
      expect(core.getBootstrap().pins.map((p) => p.id)).toContain(agentView.id);

      // Deleting the Space hides its pinned custom view and refuses re-pinning while missingSpace
      core.deleteSpace(work.space.id);
      expect(core.getBootstrap().pins.map((p) => p.id)).not.toContain(customView.id);
      const unpinMissing = core.togglePin({ entityType: "smart_view", id: customView.id });
      expect(unpinMissing.pinned).toBe(false);
      expect(() => core.togglePin({ entityType: "smart_view", id: customView.id })).toThrow(
        /Space of this view was deleted/,
      );

      // Deleting a custom Smart View omits it cleanly from hydrated pins
      core.deleteSmartView(agentView.id);
      expect(core.getBootstrap().pins.map((p) => p.id)).toEqual(["builtin:high_priority"]);
    } finally {
      core.close();
    }
  });
});
