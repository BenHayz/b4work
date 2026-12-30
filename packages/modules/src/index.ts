import type {
  EffectiveModuleState,
  GlobalModuleMode,
  ModuleConfigRecord,
  ModuleId,
  ModuleManifest,
  OnboardingPreset,
  SpaceTemplate,
  SpaceTemplateInfo,
  StatusGroup,
} from "@b4work/contracts";

// ---------------------------------------------------------------------------
// Built-in v0.1 Modular Feature Pack
// ---------------------------------------------------------------------------

export const BUILTIN_MODULES: readonly ModuleManifest[] = [
  {
    id: "today",
    name: "Today",
    shortDescription:
      "Your day: what you planned, what is left from before, and what waits for you.",
    description:
      "Shows what waits for you, what is due soon, what is left from earlier, and the plan for the day. With a focus timer, and the habits and the daily log of the day.",
    category: "daily",
    scope: "global",
    icon: "sun",
    version: "0.1.0",
    defaultMode: "enabled",
    dependsOn: [],
    globalNavLabel: "Today",
    spaceViews: [],
  },
  {
    id: "intake",
    name: "Intake",
    shortDescription: "One place to write things down quickly, and sort them later.",
    description:
      "Zero-friction capture bar (Cmd+K) for tasks, thoughts, and links before sorting them into projects or life areas.",
    category: "daily",
    scope: "global",
    icon: "inbox",
    version: "0.1.0",
    defaultMode: "enabled",
    dependsOn: [],
    globalNavLabel: "Intake",
    spaceViews: [],
  },
  {
    id: "board",
    name: "Lists and boards",
    shortDescription: "The items of a Space as a list, a board with columns, or a table.",
    description:
      "Shows the items of a Space as a list, as a board to drag cards between columns, or as a table to sort and edit. All three share the same filters and saved views.",
    category: "planning",
    scope: "both",
    icon: "kanban",
    version: "0.2.0",
    defaultMode: "enabled",
    dependsOn: [],
    globalNavLabel: null,
    spaceViews: ["list", "kanban", "table"],
  },
  {
    id: "custom_fields",
    name: "Custom fields",
    shortDescription: "Your own details on items, such as a cost, a size or a link.",
    description:
      "Attach structured fields (select, number, date, checkbox, URL, rating) to items so each Space adapts to your exact workflow.",
    category: "data",
    scope: "both",
    icon: "sliders",
    version: "0.1.0",
    defaultMode: "enabled",
    dependsOn: [],
    globalNavLabel: null,
    spaceViews: [],
  },
  {
    id: "cycles",
    name: "Cycles",
    shortDescription: "Plan a week or two at a time, and see how far along you are.",
    description:
      "Which items of a Space to finish in the next weeks, how far along they are, and what happens to the rest when the time is up.",
    category: "planning",
    scope: "both",
    icon: "refresh-cw",
    version: "0.2.0",
    defaultMode: "enabled",
    dependsOn: [],
    globalNavLabel: null,
    spaceViews: ["cycles"],
  },
  {
    id: "calendar",
    name: "Calendar",
    shortDescription: "Items on the day they are planned for or due, by week or month.",
    description:
      "See scheduled tasks and due dates across a calm monthly or weekly calendar globally or inside any Space, with click-to-schedule capture.",
    category: "planning",
    scope: "both",
    icon: "calendar",
    version: "0.2.0",
    defaultMode: "enabled",
    dependsOn: [],
    globalNavLabel: "Calendar",
    spaceViews: ["calendar"],
  },
  {
    id: "habits",
    name: "Habits",
    shortDescription: "Things you want to do regularly, without streaks to break.",
    description:
      "Things to do on some days of every week. Missing a day is fine, because the week is what counts.",
    category: "life",
    scope: "both",
    icon: "repeat",
    version: "0.1.0",
    defaultMode: "enabled",
    dependsOn: [],
    globalNavLabel: "Habits",
    spaceViews: ["habits"],
  },
  {
    id: "pages",
    name: "Pages",
    shortDescription: "Notes and documents, and a page for each day.",
    description:
      "Long-form Markdown pages linked to any Space or Item, plus lightweight dated daily journal entries.",
    category: "knowledge",
    scope: "both",
    icon: "file-text",
    version: "0.1.0",
    defaultMode: "enabled",
    dependsOn: [],
    globalNavLabel: "Pages",
    spaceViews: ["pages"],
  },
  {
    id: "metrics",
    name: "Metrics",
    shortDescription: "What got done, where your time went, and how your habits are going.",
    description: "Looks back at finished items, focus time and habits, without scores.",
    category: "life",
    scope: "global",
    icon: "bar-chart-3",
    version: "0.2.0",
    defaultMode: "enabled",
    dependsOn: [],
    globalNavLabel: "Metrics",
    spaceViews: [],
  },
  {
    id: "agents",
    name: "Agents",
    shortDescription:
      "AI agents such as Claude Code and Codex can work on your items. You can undo what they do.",
    description:
      "Agents take items, ask what they need to know, and report back. They need your approval for anything risky, and you can undo what they did.",
    category: "ai",
    scope: "both",
    icon: "bot",
    version: "0.1.0",
    defaultMode: "enabled",
    dependsOn: [],
    globalNavLabel: "Agents",
    spaceViews: ["agents"],
  },
] as const;

export const MODULE_MAP: ReadonlyMap<ModuleId, ModuleManifest> = new Map(
  BUILTIN_MODULES.map((mod) => [mod.id, mod]),
);

// ---------------------------------------------------------------------------
// Onboarding Presets (Progressive Disclosure)
// ---------------------------------------------------------------------------

export const ONBOARDING_PRESETS: readonly OnboardingPreset[] = [
  {
    id: "custom",
    name: "Simple",
    description: "Your day, an inbox, and lists and boards for your projects.",
    enabledModules: ["today", "intake", "board"],
  },
  {
    id: "minimal_daily",
    name: "Life and habits",
    description: "Your day, an inbox and lists, with habits, notes and a calendar.",
    enabledModules: ["today", "intake", "board", "calendar", "habits", "pages"],
  },
  {
    id: "builder_pm",
    name: "Projects with agents",
    description:
      "Lists and boards, cycles, notes, a calendar, and AI agents that do some of the work.",
    enabledModules: [
      "today",
      "intake",
      "board",
      "custom_fields",
      "cycles",
      "calendar",
      "pages",
      "metrics",
      "agents",
    ],
  },
  {
    id: "life_os",
    name: "Everything",
    description: "All modules, for work and for the rest of your life.",
    enabledModules: [
      "today",
      "intake",
      "board",
      "custom_fields",
      "cycles",
      "calendar",
      "habits",
      "pages",
      "metrics",
      "agents",
    ],
  },
] as const;

// ---------------------------------------------------------------------------
// Space Templates (Default Status Groups + Template Defaults)
// ---------------------------------------------------------------------------

export interface DefaultStatusSpec {
  group: StatusGroup;
  name: string;
  color: string;
  isDefault?: boolean;
}

export interface SpaceTemplateSpec extends SpaceTemplateInfo {
  statuses: DefaultStatusSpec[];
  spaceModuleDefaults: Partial<Record<ModuleId, boolean>>;
}

export const SPACE_TEMPLATES: Record<SpaceTemplate, SpaceTemplateSpec> = {
  project: {
    id: "project",
    name: "Work",
    description: "Structured work with stages, cycles, custom fields, and agents.",
    icon: "folder-kanban",
    color: "#6366f1",
    statuses: [
      { group: "backlog", name: "Backlog", color: "#64748b" },
      { group: "todo", name: "Todo", color: "#3b82f6", isDefault: true },
      { group: "in_progress", name: "In Progress", color: "#f59e0b" },
      { group: "done", name: "Done", color: "#10b981" },
      { group: "canceled", name: "Canceled", color: "#ef4444" },
    ],
    spaceModuleDefaults: {
      board: true,
      custom_fields: true,
      cycles: true,
      calendar: true,
      pages: true,
      agents: true,
      habits: false,
    },
  },
  life_area: {
    id: "life_area",
    name: "Life area",
    description: "Something that goes on, such as your health, your money or your home.",
    icon: "compass",
    color: "#10b981",
    statuses: [
      { group: "todo", name: "Next", color: "#3b82f6", isDefault: true },
      { group: "in_progress", name: "Active", color: "#f59e0b" },
      { group: "done", name: "Done", color: "#10b981" },
      { group: "canceled", name: "Dropped", color: "#64748b" },
    ],
    spaceModuleDefaults: {
      board: true,
      calendar: true,
      habits: true,
      pages: true,
      custom_fields: false,
      cycles: false,
      agents: true,
    },
  },
  habits: {
    id: "habits",
    name: "Routines and habits",
    description: "Things you want to do regularly.",
    icon: "repeat",
    color: "#ec4899",
    statuses: [
      { group: "todo", name: "Active", color: "#ec4899", isDefault: true },
      { group: "done", name: "Completed", color: "#10b981" },
    ],
    spaceModuleDefaults: {
      habits: true,
      pages: true,
      board: false,
      custom_fields: false,
      cycles: false,
      calendar: false,
      agents: true,
    },
  },
  blank: {
    id: "blank",
    name: "Blank",
    description: "A few simple steps, and all the modules you use.",
    icon: "layers",
    color: "#8b5cf6",
    statuses: [
      { group: "todo", name: "Todo", color: "#3b82f6", isDefault: true },
      { group: "in_progress", name: "Doing", color: "#f59e0b" },
      { group: "done", name: "Done", color: "#10b981" },
    ],
    spaceModuleDefaults: {},
  },
};

export const SPACE_TEMPLATE_LIST: readonly SpaceTemplateInfo[] = Object.values(SPACE_TEMPLATES).map(
  ({ id, name, description, icon, color }) => ({ id, name, description, icon, color }),
);

// ---------------------------------------------------------------------------
// Module Resolution (Global Mode + Per-Space Override + Template Default)
// ---------------------------------------------------------------------------

/**
 * Resolution order:
 * - Global context (no spaceTemplate / spaceConfigs):
 *   effectiveEnabled = globalMode === "enabled"
 * - Space context (spaceTemplate provided):
 *   - If globalMode === "disabled": always false (global kill switch)
 *   - If globalMode === "per_space": spaceOverride === true (only enabled in Spaces that explicitly turn it on)
 *   - If globalMode === "enabled": spaceOverride ?? templateDefault ?? true
 */
export function resolveEffectiveModules(
  globalConfigs: readonly ModuleConfigRecord[],
  options?: {
    spaceTemplate?: SpaceTemplate;
    spaceConfigs?: readonly ModuleConfigRecord[];
  },
): EffectiveModuleState[] {
  const globalById = new Map(globalConfigs.map((cfg) => [cfg.moduleId, cfg]));
  const spaceById = new Map((options?.spaceConfigs ?? []).map((cfg) => [cfg.moduleId, cfg]));
  const templateDefaults = options?.spaceTemplate
    ? SPACE_TEMPLATES[options.spaceTemplate].spaceModuleDefaults
    : undefined;

  return BUILTIN_MODULES.map((manifest) => {
    const globalCfg = globalById.get(manifest.id);
    const spaceCfg = manifest.scope === "both" ? spaceById.get(manifest.id) : undefined;

    let globalMode: GlobalModuleMode = globalCfg?.globalMode ?? manifest.defaultMode;
    if (manifest.scope === "global" && globalMode === "per_space") {
      globalMode = "enabled";
    }

    const globalEnabled = globalMode === "enabled";
    const spaceOverride = spaceCfg ? spaceCfg.spaceEnabled : null;

    let effectiveEnabled: boolean;
    if (!options?.spaceTemplate) {
      effectiveEnabled = globalEnabled;
    } else if (globalMode === "disabled") {
      effectiveEnabled = false;
    } else if (manifest.scope === "global") {
      effectiveEnabled = globalEnabled;
    } else if (globalMode === "per_space") {
      effectiveEnabled = spaceOverride === true;
    } else {
      const tplDefault = templateDefaults?.[manifest.id];
      effectiveEnabled = spaceOverride !== null ? spaceOverride : (tplDefault ?? true);
    }

    const globalSettings =
      options?.spaceTemplate && manifest.id === "agents" && globalMode === "per_space"
        ? (() => {
            const { access: _omitAccess, ...rest } = globalCfg?.settings ?? {};
            return rest;
          })()
        : (globalCfg?.settings ?? {});

    // Ignore any stale Space-level `access` setting unless Agents is explicitly enabled in this Space.
    const spaceSettings =
      manifest.id === "agents" && spaceOverride !== true
        ? (() => {
            const { access: _omitAccess, ...rest } = spaceCfg?.settings ?? {};
            return rest;
          })()
        : (spaceCfg?.settings ?? {});

    const settings: Record<string, unknown> = {
      ...globalSettings,
      ...spaceSettings,
    };

    return {
      manifest,
      globalMode,
      globalEnabled,
      spaceOverride,
      effectiveEnabled,
      settings,
    };
  });
}
