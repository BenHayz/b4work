import type { ModuleConfigRecord } from "@b4work/contracts";
import { agentAccessLevel } from "@b4work/contracts";
import { describe, expect, it } from "vitest";
import { resolveEffectiveModules } from "../index.ts";

function makeConfig(
  overrides: Partial<ModuleConfigRecord> & Pick<ModuleConfigRecord, "moduleId">,
): ModuleConfigRecord {
  return {
    spaceId: null,
    globalMode: null,
    spaceEnabled: null,
    settings: {},
    updatedAt: "2026-12-24T12:00:00.000Z",
    ...overrides,
  };
}

describe("resolveEffectiveModules", () => {
  it("ignores stale Space-level agents access when spaceOverride is null or false", () => {
    const globalConfigs: ModuleConfigRecord[] = [
      makeConfig({
        moduleId: "agents",
        globalMode: "enabled",
        settings: { access: "ask" },
      }),
    ];

    const resetSpaceMod = resolveEffectiveModules(globalConfigs, {
      spaceTemplate: "project",
      spaceConfigs: [
        makeConfig({
          moduleId: "agents",
          spaceId: "sp-1",
          spaceEnabled: null,
          settings: { access: "change", customHint: "keep-me" },
        }),
      ],
    }).find((m) => m.manifest.id === "agents");

    expect(resetSpaceMod?.effectiveEnabled).toBe(true);
    expect(resetSpaceMod?.settings).toEqual({ access: "ask", customHint: "keep-me" });
    expect(agentAccessLevel(resetSpaceMod)).toBe("ask");

    const disabledSpaceMod = resolveEffectiveModules(globalConfigs, {
      spaceTemplate: "project",
      spaceConfigs: [
        makeConfig({
          moduleId: "agents",
          spaceId: "sp-1",
          spaceEnabled: false,
          settings: { access: "change", customHint: "keep-me" },
        }),
      ],
    }).find((m) => m.manifest.id === "agents");

    expect(disabledSpaceMod?.effectiveEnabled).toBe(false);
    expect(disabledSpaceMod?.settings).toEqual({ access: "ask", customHint: "keep-me" });
    expect(agentAccessLevel(disabledSpaceMod)).toBe("none");
  });

  it("applies explicit Space-level agents access only when spaceOverride is true", () => {
    const globalConfigs: ModuleConfigRecord[] = [
      makeConfig({
        moduleId: "agents",
        globalMode: "enabled",
        settings: { access: "ask" },
      }),
    ];

    const enabledSpaceMod = resolveEffectiveModules(globalConfigs, {
      spaceTemplate: "project",
      spaceConfigs: [
        makeConfig({
          moduleId: "agents",
          spaceId: "sp-1",
          spaceEnabled: true,
          settings: { access: "change" },
        }),
      ],
    }).find((m) => m.manifest.id === "agents");

    expect(enabledSpaceMod?.effectiveEnabled).toBe(true);
    expect(enabledSpaceMod?.settings).toEqual({ access: "change" });
    expect(agentAccessLevel(enabledSpaceMod)).toBe("change");
  });

  it("preserves non-agents Space settings when spaceOverride is null", () => {
    const globalConfigs: ModuleConfigRecord[] = [
      makeConfig({
        moduleId: "habits",
        globalMode: "enabled",
      }),
    ];

    const habitsMod = resolveEffectiveModules(globalConfigs, {
      spaceTemplate: "life_area",
      spaceConfigs: [
        makeConfig({
          moduleId: "habits",
          spaceId: "sp-1",
          spaceEnabled: null,
          settings: { reminderHour: 8 },
        }),
      ],
    }).find((m) => m.manifest.id === "habits");

    expect(habitsMod?.effectiveEnabled).toBe(true);
    expect(habitsMod?.settings).toEqual({ reminderHour: 8 });
  });
});
