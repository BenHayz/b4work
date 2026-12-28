import { randomUUID } from "node:crypto";
import type {
  EffectiveModuleState,
  GlobalModuleMode,
  ModuleConfigRecord,
  ModuleId,
  PresetId,
  SetModuleConfigInput,
} from "@b4work/contracts";
import {
  BUILTIN_MODULES,
  MODULE_MAP,
  ONBOARDING_PRESETS,
  resolveEffectiveModules,
} from "@b4work/modules";
import type { AgentSpaceScope, CoreContext, MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { deepEqual, type ModuleConfigRow, mapModuleConfigRow, safeJsonParse } from "./mappers.ts";

export interface AgentAccess {
  globalMode: GlobalModuleMode;
  allowsGlobal: boolean;
  allowedSpaceIds: Set<string>;
  scope: AgentSpaceScope;
  canAccessSpace(spaceId: string | null): boolean;
}

export function getAgentsGlobalMode(ctx: CoreContext): GlobalModuleMode {
  return (
    listEffectiveModules(ctx).find((m) => m.manifest.id === "agents")?.globalMode ?? "disabled"
  );
}

/** Which Spaces (and whether personal/global items) an agent actor may access right now. */
export function getAgentAccess(ctx: CoreContext): AgentAccess {
  const globalMode = getAgentsGlobalMode(ctx);
  const allowsGlobal = globalMode === "enabled";
  const allowedSpaceIds = new Set<string>();
  if (globalMode !== "disabled") {
    const spaces = ctx.conn.db
      .prepare("SELECT id FROM spaces WHERE deleted_at IS NULL")
      .all() as Array<{ id: string }>;
    for (const { id } of spaces) {
      if (isModuleEnabled(ctx, "agents", id)) {
        allowedSpaceIds.add(id);
      }
    }
  }
  return {
    globalMode,
    allowsGlobal,
    allowedSpaceIds,
    scope: { allowsGlobal, allowedSpaceIds: Array.from(allowedSpaceIds) },
    canAccessSpace(spaceId: string | null): boolean {
      if (globalMode === "disabled") return false;
      if (spaceId === null) return allowsGlobal;
      return allowedSpaceIds.has(spaceId);
    },
  };
}

export function assertAgentsNotDisabled(ctx: CoreContext): void {
  if (getAgentsGlobalMode(ctx) === "disabled") {
    throw new B4WorkError("MODULE_DISABLED", "Agents are switched off in B4Work.", {
      moduleId: "agents",
      spaceId: null,
    });
  }
}

/**
 * Enforces the `agents` module gate for an agent actor targeting `spaceId` (`null` for global /
 * personal items outside of any Space).
 */
export function assertAgentsAllowedForAgent(ctx: CoreContext, spaceId: string | null): void {
  const globalMode = getAgentsGlobalMode(ctx);
  if (globalMode === "disabled") {
    throw new B4WorkError("MODULE_DISABLED", "Agents are switched off in B4Work.", {
      moduleId: "agents",
      spaceId: null,
    });
  }
  if (spaceId === null) {
    if (globalMode !== "enabled") {
      throw new B4WorkError(
        "MODULE_DISABLED",
        "Agents are only turned on in chosen Spaces, not outside of Spaces.",
        { moduleId: "agents", spaceId: null },
      );
    }
    return;
  }
  const space = ctx.getSpace(spaceId);
  if (!space) return;
  if (!isModuleEnabled(ctx, "agents", spaceId)) {
    throw new B4WorkError("MODULE_DISABLED", `Agents are switched off in ${space.name}.`, {
      moduleId: "agents",
      spaceId,
    });
  }
}

export function getRawModuleConfigRow(
  ctx: CoreContext,
  moduleId: ModuleId,
  spaceId: string | null,
): ModuleConfigRow | undefined {
  return spaceId === null
    ? (ctx.conn.db
        .prepare("SELECT * FROM module_configs WHERE module_id = ? AND space_id IS NULL")
        .get(moduleId) as unknown as ModuleConfigRow | undefined)
    : (ctx.conn.db
        .prepare("SELECT * FROM module_configs WHERE module_id = ? AND space_id = ?")
        .get(moduleId, spaceId) as unknown as ModuleConfigRow | undefined);
}

/** Null when a Space goes back to the usual setting. */
function describeSwitch(on: boolean | null): string {
  if (on === null) return "Reset";
  return on ? "Turned on" : "Turned off";
}

export function upsertModuleConfigRow(
  ctx: CoreContext,
  params: {
    moduleId: ModuleId;
    spaceId: string | null;
    globalMode: GlobalModuleMode | null;
    spaceEnabled: boolean | null;
    settings: Record<string, unknown>;
  },
): void {
  const now = ctx.nowIso();
  const existing = getRawModuleConfigRow(ctx, params.moduleId, params.spaceId);
  const settingsJson = JSON.stringify(params.settings);
  const spaceEnabledInt = params.spaceEnabled === null ? null : params.spaceEnabled ? 1 : 0;

  if (existing) {
    ctx.conn.db
      .prepare(
        `UPDATE module_configs
         SET global_mode = ?, space_enabled = ?, settings_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(params.globalMode, spaceEnabledInt, settingsJson, now, existing.id);
  } else {
    ctx.conn.db
      .prepare(
        `INSERT INTO module_configs
          (id, module_id, space_id, global_mode, space_enabled, settings_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        params.moduleId,
        params.spaceId,
        params.globalMode,
        spaceEnabledInt,
        settingsJson,
        now,
      );
  }
}

export function listRawModuleConfigs(
  ctx: CoreContext,
  spaceId: string | null,
): ModuleConfigRecord[] {
  const rows =
    spaceId === null
      ? (ctx.conn.db
          .prepare("SELECT * FROM module_configs WHERE space_id IS NULL")
          .all() as unknown as ModuleConfigRow[])
      : (ctx.conn.db
          .prepare("SELECT * FROM module_configs WHERE space_id = ?")
          .all(spaceId) as unknown as ModuleConfigRow[]);
  return rows.map(mapModuleConfigRow);
}

export function listEffectiveModules(
  ctx: CoreContext,
  spaceId?: string | null,
): EffectiveModuleState[] {
  const globalConfigs = listRawModuleConfigs(ctx, null);
  if (!spaceId) {
    return resolveEffectiveModules(globalConfigs);
  }
  const space = ctx.getSpace(spaceId);
  if (!space) {
    throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
  }
  const spaceConfigs = listRawModuleConfigs(ctx, spaceId);
  return resolveEffectiveModules(globalConfigs, {
    spaceTemplate: space.template,
    spaceConfigs,
  });
}

export function isModuleEnabled(
  ctx: CoreContext,
  moduleId: ModuleId,
  spaceId?: string | null,
): boolean {
  if (spaceId) {
    const space = ctx.getSpace(spaceId);
    if (space) {
      const mods = resolveEffectiveModules(listRawModuleConfigs(ctx, null), {
        spaceTemplate: space.template,
        spaceConfigs: listRawModuleConfigs(ctx, spaceId),
      });
      return mods.find((m) => m.manifest.id === moduleId)?.effectiveEnabled ?? false;
    }
  }
  const mods = resolveEffectiveModules(listRawModuleConfigs(ctx, null));
  const mod = mods.find((m) => m.manifest.id === moduleId);
  if (!mod) return false;
  // Without a spaceId, "per_space" still allows module operations scoped to an enabling space,
  // while "disabled" blocks everything.
  return mod.globalMode !== "disabled";
}

export interface ModuleDisabledMessageOptions {
  /** Space name when the module is turned off in a specific Space. */
  spaceName?: string | null;
  /** True when the module is in Per Space mode and was used without a Space. */
  perSpace?: boolean;
  /** Optional CLI flag hint for Per Space mode, such as `--space <name>`. */
  perSpaceFlagHint?: string;
  /** True when Per Space mode refused an action targeting No Space. */
  forNoSpace?: boolean;
}

/** One plain sentence whenever a module is off, matching the names in Settings → Modules. */
export function formatModuleDisabledMessage(
  moduleId: ModuleId,
  options: ModuleDisabledMessageOptions = {},
): string {
  const name = MODULE_MAP.get(moduleId)?.name ?? moduleId;
  if (options.perSpace) {
    if (options.perSpaceFlagHint) {
      return `${name} is only on for chosen Spaces. Pass ${options.perSpaceFlagHint}, or turn ${name} on everywhere in the app, under Settings → Modules.`;
    }
    if (options.forNoSpace) {
      return `${name} is only on for chosen Spaces, not for items in No Space. Turn ${name} on everywhere in the app, under Settings → Modules.`;
    }
    return `${name} is only on for chosen Spaces. Pick a Space where it is on, or turn ${name} on everywhere in the app, under Settings → Modules.`;
  }
  if (options.spaceName) {
    return `${name} is off in ${options.spaceName}. Turn it on in the app, under ${options.spaceName} → Space settings → Modules.`;
  }
  return `${name} is off. Turn it on in the app, under Settings → Modules.`;
}

export function assertModuleEnabled(
  ctx: CoreContext,
  moduleId: ModuleId,
  spaceId?: string | null,
): void {
  const globalState = listEffectiveModules(ctx).find((m) => m.manifest.id === moduleId);
  if (!globalState || globalState.globalMode === "disabled") {
    throw new B4WorkError("MODULE_DISABLED", formatModuleDisabledMessage(moduleId), {
      moduleId,
      spaceId: spaceId ?? null,
    });
  }
  if (spaceId) {
    const enabled =
      listEffectiveModules(ctx, spaceId).find((m) => m.manifest.id === moduleId)
        ?.effectiveEnabled ?? false;
    if (!enabled) {
      const spaceName = ctx.getSpace(spaceId)?.name ?? null;
      throw new B4WorkError(
        "MODULE_DISABLED",
        formatModuleDisabledMessage(moduleId, { spaceName }),
        { moduleId, spaceId },
      );
    }
  }
}

export function setModuleConfig(
  ctx: CoreContext,
  moduleId: ModuleId,
  input: SetModuleConfigInput,
  options: MutationOptions = {},
): EffectiveModuleState {
  const manifest = MODULE_MAP.get(moduleId);
  if (!manifest) {
    throw new B4WorkError("NOT_FOUND", `Unknown module: ${moduleId}`);
  }

  const spaceId = input.spaceId ?? null;
  if (spaceId !== null) {
    if (manifest.scope === "global") {
      throw new B4WorkError(
        "VALIDATION",
        `${manifest.name} applies to all of B4Work and can't be switched per Space.`,
      );
    }
    if (!ctx.getSpace(spaceId)) {
      throw new B4WorkError("NOT_FOUND", `Space not found: ${spaceId}`);
    }
  }

  return ctx.conn.transaction(() => {
    const existing = getRawModuleConfigRow(ctx, moduleId, spaceId);
    const prevSettings = existing
      ? safeJsonParse<Record<string, unknown>>(existing.settings_json, {})
      : {};

    const beforePatch: Record<string, unknown> = {
      existed: Boolean(existing),
      spaceId,
      globalMode: existing ? (existing.global_mode as GlobalModuleMode | null) : null,
      spaceEnabled:
        existing && existing.space_enabled !== null ? Boolean(existing.space_enabled) : null,
      settings: prevSettings,
    };

    const nextSettings =
      input.settings !== undefined ? { ...prevSettings, ...input.settings } : prevSettings;

    let nextGlobalMode: GlobalModuleMode | null = existing
      ? (existing.global_mode as GlobalModuleMode | null)
      : null;
    let nextSpaceEnabled: boolean | null =
      existing && existing.space_enabled !== null ? Boolean(existing.space_enabled) : null;

    if (spaceId === null) {
      if (input.globalMode !== undefined) {
        if (manifest.scope === "global" && input.globalMode === "per_space") {
          throw new B4WorkError(
            "VALIDATION",
            `${manifest.name} applies to all of B4Work and can't be set to Per Space.`,
          );
        }
        nextGlobalMode = input.globalMode;
      } else if (input.enabled !== undefined) {
        if (input.enabled === null) {
          throw new B4WorkError("VALIDATION", "Choose whether this module is on or off.");
        }
        nextGlobalMode = input.enabled ? "enabled" : "disabled";
      }
    } else {
      if (input.enabled !== undefined) {
        nextSpaceEnabled = input.enabled;
      }
    }

    upsertModuleConfigRow(ctx, {
      moduleId,
      spaceId,
      globalMode: nextGlobalMode,
      spaceEnabled: nextSpaceEnabled,
      settings: nextSettings,
    });

    const resolved = listEffectiveModules(ctx, spaceId).find((m) => m.manifest.id === moduleId);
    if (!resolved) {
      throw new B4WorkError("NOT_FOUND", `Failed to resolve module: ${moduleId}`);
    }

    const afterPatch: Record<string, unknown> = {
      existed: true,
      spaceId,
      globalMode: nextGlobalMode,
      spaceEnabled: nextSpaceEnabled,
      settings: nextSettings,
    };

    ctx.recordEvent({
      options,
      action: "module.updated",
      entityType: "module",
      entityId: moduleId,
      summary: spaceId
        ? `${describeSwitch(nextSpaceEnabled)} ${manifest.name} in "${ctx.getSpace(spaceId)?.name}"`
        : nextGlobalMode === "per_space"
          ? `Set ${manifest.name} to Per Space`
          : `${describeSwitch(nextGlobalMode !== "disabled")} ${manifest.name}`,
      patchBefore: beforePatch,
      patchAfter: afterPatch,
    });

    return resolved;
  });
}

export function applyPreset(
  ctx: CoreContext,
  presetId: PresetId,
  options: MutationOptions = {},
): EffectiveModuleState[] {
  const preset = ONBOARDING_PRESETS.find((p) => p.id === presetId);
  if (!preset) {
    throw new B4WorkError("NOT_FOUND", `Unknown preset: ${presetId}`);
  }

  const enabledSet = new Set(preset.enabledModules);
  return ctx.conn.transaction(() => {
    const prevModes: Record<string, GlobalModuleMode | null> = {};
    const nextModes: Record<string, GlobalModuleMode> = {};

    for (const mod of BUILTIN_MODULES) {
      const existing = getRawModuleConfigRow(ctx, mod.id, null);
      prevModes[mod.id] = existing ? (existing.global_mode as GlobalModuleMode | null) : null;
      const mode: GlobalModuleMode = enabledSet.has(mod.id) ? "enabled" : "disabled";
      nextModes[mod.id] = mode;

      upsertModuleConfigRow(ctx, {
        moduleId: mod.id,
        spaceId: null,
        globalMode: mode,
        spaceEnabled: null,
        settings: existing ? safeJsonParse(existing.settings_json, {}) : {},
      });
    }

    ctx.markOnboardingCompleted();

    ctx.recordEvent({
      options,
      action: "preset.applied",
      entityType: "preset",
      entityId: preset.id,
      summary: `Applied preset "${preset.name}"`,
      patchBefore: { globalModes: prevModes },
      patchAfter: { globalModes: nextModes },
    });

    return listEffectiveModules(ctx);
  });
}

export function applyModulePatchReverse(
  ctx: CoreContext,
  moduleId: ModuleId,
  patchBefore: Record<string, unknown> | null,
  patchAfter?: Record<string, unknown> | null,
): void {
  if (!patchBefore) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this because the previous module setting wasn't saved.",
    );
  }
  const spaceId = (patchBefore.spaceId as string | null | undefined) ?? null;
  const globalMode = (patchBefore.globalMode as GlobalModuleMode | null | undefined) ?? null;
  const spaceEnabled = (patchBefore.spaceEnabled as boolean | null | undefined) ?? null;
  const settings = (patchBefore.settings as Record<string, unknown> | undefined) ?? {};
  const existed = Boolean(patchBefore.existed);

  if (patchAfter) {
    const existing = getRawModuleConfigRow(ctx, moduleId, spaceId);
    const currentState: Record<string, unknown> = {
      existed: Boolean(existing),
      spaceId,
      globalMode: existing ? (existing.global_mode as GlobalModuleMode | null) : null,
      spaceEnabled:
        existing && existing.space_enabled !== null ? Boolean(existing.space_enabled) : null,
      settings: existing ? safeJsonParse<Record<string, unknown>>(existing.settings_json, {}) : {},
    };
    for (const [key, expectedVal] of Object.entries(patchAfter)) {
      if (!deepEqual(currentState[key], expectedVal)) {
        const modName = MODULE_MAP.get(moduleId)?.name ?? moduleId;
        throw new B4WorkError(
          "CONFLICT",
          `Can't undo this: ${modName} was changed again later. Undo that first.`,
          { field: key },
        );
      }
    }
  }

  if (!existed) {
    if (spaceId === null) {
      ctx.conn.db
        .prepare("DELETE FROM module_configs WHERE module_id = ? AND space_id IS NULL")
        .run(moduleId);
    } else {
      ctx.conn.db
        .prepare("DELETE FROM module_configs WHERE module_id = ? AND space_id = ?")
        .run(moduleId, spaceId);
    }
    return;
  }

  upsertModuleConfigRow(ctx, {
    moduleId,
    spaceId,
    globalMode,
    spaceEnabled,
    settings,
  });
}

export function applyPresetPatchReverse(
  ctx: CoreContext,
  patchBefore: Record<string, unknown> | null,
  patchAfter?: Record<string, unknown> | null,
): void {
  const prevModes = patchBefore?.globalModes as Record<string, GlobalModuleMode | null> | undefined;
  if (!prevModes) {
    throw new B4WorkError(
      "VALIDATION",
      "Can't undo this because the previous module settings weren't saved.",
    );
  }
  const expectedAfterModes = patchAfter?.globalModes as
    | Record<string, GlobalModuleMode | null>
    | undefined;
  if (expectedAfterModes) {
    for (const [modId, expectedMode] of Object.entries(expectedAfterModes)) {
      const existing = getRawModuleConfigRow(ctx, modId as ModuleId, null);
      const actualMode = existing ? (existing.global_mode as GlobalModuleMode | null) : null;
      if (actualMode !== expectedMode) {
        const modName = MODULE_MAP.get(modId as ModuleId)?.name ?? modId;
        throw new B4WorkError(
          "CONFLICT",
          `Can't undo this: ${modName} was changed again later. Undo that first.`,
          { field: modId },
        );
      }
    }
  }
  for (const [modId, mode] of Object.entries(prevModes)) {
    const existing = getRawModuleConfigRow(ctx, modId as ModuleId, null);
    if (mode === null) {
      if (existing) {
        ctx.conn.db
          .prepare("UPDATE module_configs SET global_mode = NULL, updated_at = ? WHERE id = ?")
          .run(ctx.nowIso(), existing.id);
      }
    } else {
      upsertModuleConfigRow(ctx, {
        moduleId: modId as ModuleId,
        spaceId: null,
        globalMode: mode,
        spaceEnabled: null,
        settings: existing ? safeJsonParse(existing.settings_json, {}) : {},
      });
    }
  }
}
