import { randomUUID } from "node:crypto";
import {
  type AgentAccessLevel,
  agentAccessLevel,
  type EffectiveModuleState,
  type GlobalModuleMode,
  type ModuleConfigRecord,
  type ModuleId,
  type PresetId,
  readAgentAccessSetting,
  type SetModuleConfigInput,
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
  /** Effective permission tier outside of Spaces (`spaceId === null`). */
  globalLevel: AgentAccessLevel;
  allowedSpaceIds: Set<string>;
  /** Effective permission tier (`"change" | "ask" | "none"`) for every active Space. */
  spaceLevels: Map<string, AgentAccessLevel>;
  /** Number of active Spaces where Agents is switched off (closed to agents). */
  closedSpaceCount: number;
  scope: AgentSpaceScope;
  canAccessSpace(spaceId: string | null): boolean;
  accessLevelFor(spaceId: string | null): AgentAccessLevel;
  requiresApprovalFor(spaceId: string | null): boolean;
}

export function getAgentsGlobalMode(ctx: CoreContext): GlobalModuleMode {
  return (
    listEffectiveModules(ctx).find((m) => m.manifest.id === "agents")?.globalMode ?? "disabled"
  );
}

/** Which Spaces (and at what permission tier) an agent actor may access right now. */
export function getAgentAccess(ctx: CoreContext): AgentAccess {
  const globalConfigs = listRawModuleConfigs(ctx, null);
  const globalAgentsMod = resolveEffectiveModules(globalConfigs).find(
    (m) => m.manifest.id === "agents",
  );
  const globalMode: GlobalModuleMode = globalAgentsMod?.globalMode ?? "disabled";
  const allowsGlobal = globalMode === "enabled";
  const globalLevel: AgentAccessLevel = agentAccessLevel(globalAgentsMod);
  const allowedSpaceIds = new Set<string>();
  const spaceLevels = new Map<string, AgentAccessLevel>();
  let closedSpaceCount = 0;

  const spaces = ctx.conn.db
    .prepare("SELECT id, template FROM spaces WHERE deleted_at IS NULL")
    .all() as Array<{ id: string; template: string }>;

  if (globalMode === "disabled") {
    for (const { id } of spaces) {
      spaceLevels.set(id, "none");
      closedSpaceCount += 1;
    }
  } else {
    for (const { id, template } of spaces) {
      const spaceMod = resolveEffectiveModules(globalConfigs, {
        spaceTemplate: template as Parameters<typeof resolveEffectiveModules>[1] extends
          | { spaceTemplate?: infer T }
          | undefined
          ? T
          : never,
        spaceConfigs: listRawModuleConfigs(ctx, id),
      }).find((m) => m.manifest.id === "agents");
      const level = agentAccessLevel(spaceMod);
      spaceLevels.set(id, level);
      if (level !== "none") {
        allowedSpaceIds.add(id);
      } else {
        closedSpaceCount += 1;
      }
    }
  }

  const accessLevelFor = (spaceId: string | null): AgentAccessLevel => {
    if (globalMode === "disabled") return "none";
    if (spaceId === null) return globalLevel;
    return spaceLevels.get(spaceId) ?? "none";
  };

  return {
    globalMode,
    allowsGlobal,
    globalLevel,
    allowedSpaceIds,
    spaceLevels,
    closedSpaceCount,
    scope: { allowsGlobal, allowedSpaceIds: Array.from(allowedSpaceIds) },
    canAccessSpace(spaceId: string | null): boolean {
      return accessLevelFor(spaceId) !== "none";
    },
    accessLevelFor,
    requiresApprovalFor(spaceId: string | null): boolean {
      return accessLevelFor(spaceId) === "ask";
    },
  };
}

export function buildAgentScopeSql(
  scope: AgentSpaceScope,
  column: string,
): { sql: string; params: string[] } {
  if (!scope.allowsGlobal && scope.allowedSpaceIds.length === 0) {
    return { sql: "0 = 1", params: [] };
  }
  if (scope.allowsGlobal && scope.allowedSpaceIds.length === 0) {
    return { sql: `${column} IS NULL`, params: [] };
  }
  if (!scope.allowsGlobal) {
    return {
      sql: `${column} IN (${scope.allowedSpaceIds.map(() => "?").join(", ")})`,
      params: [...scope.allowedSpaceIds],
    };
  }
  return {
    sql: `(${column} IS NULL OR ${column} IN (${scope.allowedSpaceIds.map(() => "?").join(", ")}))`,
    params: [...scope.allowedSpaceIds],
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
  if (!space) {
    const trashed = ctx.conn.db
      .prepare("SELECT deleted_at FROM spaces WHERE id = ?")
      .get(spaceId) as { deleted_at: string | null } | undefined;
    if (trashed && trashed.deleted_at !== null) {
      throw new B4WorkError("MODULE_DISABLED", "Agents are switched off in this Space.", {
        moduleId: "agents",
        spaceId: null,
      });
    }
    return;
  }
  if (!isModuleEnabled(ctx, "agents", spaceId)) {
    throw new B4WorkError("MODULE_DISABLED", `Agents are switched off in ${space.name}.`, {
      moduleId: "agents",
      spaceId,
    });
  }
}

/**
 * Enforces the `agents` module gate for an untargeted agent call (no explicit Space/List/parent).
 * In `per_space` mode when the default Space does not have Agents enabled, fails closed with the
 * generic no-Space refusal instead of leaking the default Space's name.
 */
export function assertAgentsAllowedForUntargetedAgent(
  ctx: CoreContext,
  candidateSpaceId: string | null,
): void {
  const globalMode = getAgentsGlobalMode(ctx);
  if (globalMode === "disabled") {
    assertAgentsAllowedForAgent(ctx, null);
    return;
  }
  if (candidateSpaceId !== null && isModuleEnabled(ctx, "agents", candidateSpaceId)) {
    return;
  }
  if (globalMode === "per_space") {
    assertAgentsAllowedForAgent(ctx, null);
    return;
  }
  assertAgentsAllowedForAgent(ctx, candidateSpaceId);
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
  ctx: Pick<CoreContext, "conn">,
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

/**
 * Whether `moduleId` is enabled.
 * - With a non-null `spaceId`: checks that the active Space exists and enables `moduleId`
 *   (fails closed to `false` for trashed or unknown Space IDs).
 * - Without a Space (`undefined` or `null`): returns `true` when `globalMode !== "disabled"`
 *   (so `"per_space"` still allows Space-scoped operations). Use `isModuleEnabledForScope`
 *   when checking a nullable entity scope (`spaceId: string | null`) where `null` means
 *   "No Space" (enabled only when `globalMode === "enabled"`).
 */
export function isModuleEnabled(
  ctx: Pick<CoreContext, "conn" | "getSpace">,
  moduleId: ModuleId,
  spaceId?: string | null,
): boolean {
  if (typeof spaceId === "string") {
    const space = ctx.getSpace(spaceId);
    if (!space) return false;
    const mods = resolveEffectiveModules(listRawModuleConfigs(ctx, null), {
      spaceTemplate: space.template,
      spaceConfigs: listRawModuleConfigs(ctx, spaceId),
    });
    return mods.find((m) => m.manifest.id === moduleId)?.effectiveEnabled ?? false;
  }
  const mods = resolveEffectiveModules(listRawModuleConfigs(ctx, null));
  const mod = mods.find((m) => m.manifest.id === moduleId);
  if (!mod) return false;
  // Without a spaceId, "per_space" still allows module operations scoped to an enabling space,
  // while "disabled" blocks everything.
  return mod.globalMode !== "disabled";
}

/**
 * Whether `moduleId` is enabled for a concrete entity scope (`spaceId: string | null`):
 * - Non-null `spaceId`: requires an active Space where `moduleId` is effectively enabled
 *   (fails closed to `false` if the Space is trashed or missing).
 * - `null` (No Space): requires `globalMode === "enabled"` (returns `false` for `"per_space"`
 *   and `"disabled"`).
 */
export function isModuleEnabledForScope(
  ctx: Pick<CoreContext, "conn" | "getSpace">,
  moduleId: ModuleId,
  spaceId: string | null,
): boolean {
  if (spaceId !== null) {
    return isModuleEnabled(ctx, moduleId, spaceId);
  }
  const mods = resolveEffectiveModules(listRawModuleConfigs(ctx, null));
  const mod = mods.find((m) => m.manifest.id === moduleId);
  return mod?.globalMode === "enabled";
}

/**
 * Whether `spaceId` is an active (non-deleted, non-archived) scope where the Agents module is
 * enabled: rejects globally disabled Agents, `per_space` mode for No Space (`spaceId === null`),
 * Spaces with Agents disabled, deleted Spaces, and archived Spaces.
 */
export function isActiveAgentScope(
  ctx: Pick<CoreContext, "conn" | "getSpace">,
  spaceId: string | null,
): boolean {
  if (spaceId !== null) {
    const space = ctx.getSpace(spaceId);
    if (!space || space.archivedAt !== null) return false;
  }
  return isModuleEnabledForScope(ctx, "agents", spaceId);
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

    const prevSpaceEnabled: boolean | null =
      existing && existing.space_enabled !== null ? Boolean(existing.space_enabled) : null;

    const beforePatch: Record<string, unknown> = {
      existed: Boolean(existing),
      spaceId,
      globalMode: existing ? (existing.global_mode as GlobalModuleMode | null) : null,
      spaceEnabled: prevSpaceEnabled,
      settings: prevSettings,
    };

    if (moduleId === "agents" && input.settings && "access" in input.settings) {
      const rawAccess = input.settings.access;
      if (rawAccess !== undefined && rawAccess !== "change" && rawAccess !== "ask") {
        throw new B4WorkError("VALIDATION", 'Agents access must be "change" or "ask".');
      }
    }

    let nextSettings =
      input.settings !== undefined ? { ...prevSettings, ...input.settings } : { ...prevSettings };
    if (
      moduleId === "agents" &&
      input.settings !== undefined &&
      "access" in input.settings &&
      input.settings.access === undefined
    ) {
      const { access: _omitAccess, ...rest } = nextSettings;
      nextSettings = rest;
    }
    if (
      moduleId === "agents" &&
      spaceId !== null &&
      input.settings?.access === undefined &&
      (input.enabled === null ||
        input.enabled === false ||
        (input.enabled === true && prevSpaceEnabled !== true))
    ) {
      const { access: _omitAccess, ...rest } = nextSettings;
      nextSettings = rest;
    }

    let nextGlobalMode: GlobalModuleMode | null = existing
      ? (existing.global_mode as GlobalModuleMode | null)
      : null;
    let nextSpaceEnabled: boolean | null = prevSpaceEnabled;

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

    const agentsAccessSummary = (): string | null => {
      if (moduleId !== "agents") return null;
      const accessSetting = readAgentAccessSetting(nextSettings);
      if (spaceId) {
        const spaceName = ctx.getSpace(spaceId)?.name;
        if (nextSpaceEnabled === false) return `Turned off Agents in "${spaceName}"`;
        if (nextSpaceEnabled === true && accessSetting === "ask") {
          return `Set Agents in "${spaceName}" to ask before changing`;
        }
        if (nextSpaceEnabled === true && accessSetting === "change") {
          return `Set Agents in "${spaceName}" to change things`;
        }
        return null;
      }
      if (nextGlobalMode === "enabled" && accessSetting === "ask") {
        return "Set Agents to ask before changing";
      }
      if (nextGlobalMode === "enabled" && accessSetting === "change") {
        return "Set Agents to change things";
      }
      return null;
    };

    ctx.recordEvent({
      options,
      action: "module.updated",
      entityType: "module",
      entityId: moduleId,
      summary:
        agentsAccessSummary() ??
        (spaceId
          ? `${describeSwitch(nextSpaceEnabled)} ${manifest.name} in "${ctx.getSpace(spaceId)?.name}"`
          : nextGlobalMode === "per_space"
            ? `Set ${manifest.name} to Per Space`
            : `${describeSwitch(nextGlobalMode !== "disabled")} ${manifest.name}`),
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
