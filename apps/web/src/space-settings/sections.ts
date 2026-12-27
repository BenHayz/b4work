import type { Label, ModuleId, SpaceWithMeta } from "@b4work/contracts";
import {
  Bot,
  CircleDot,
  CopyPlus,
  Layers,
  type LucideIcon,
  SlidersHorizontal,
  Tag,
  TextCursorInput,
} from "lucide-react";
import { isModuleOn } from "../lib/modules.ts";

interface SpaceSettingsSection {
  id: string;
  label: string;
  icon: LucideIcon;
  /** Only there while this module is on in the Space. */
  moduleId: ModuleId | null;
}

const SECTIONS = [
  { id: "general", label: "General", icon: SlidersHorizontal, moduleId: null },
  { id: "modules", label: "Modules", icon: Layers, moduleId: null },
  { id: "statuses", label: "Statuses", icon: CircleDot, moduleId: null },
  { id: "labels", label: "Labels", icon: Tag, moduleId: null },
  { id: "fields", label: "Custom fields", icon: TextCursorInput, moduleId: "custom_fields" },
  { id: "templates", label: "Templates", icon: CopyPlus, moduleId: null },
  { id: "agents", label: "Agents", icon: Bot, moduleId: "agents" },
] as const satisfies readonly SpaceSettingsSection[];

export type SpaceSettingsSectionId = (typeof SECTIONS)[number]["id"];

/** What there is to set up in a Space. */
export function spaceSettingsSections(entry: SpaceWithMeta) {
  return SECTIONS.filter(({ moduleId }) => !moduleId || isModuleOn(entry, moduleId));
}

/** Where a section is. */
export const spaceSettingsPath = (slug: string, id: SpaceSettingsSectionId) =>
  `/s/${slug}/settings/${id}`;

export interface SectionProps {
  entry: SpaceWithMeta;
  /** Those that its items can have. */
  labels: readonly Label[];
  /** Labels across all Spaces. */
  allLabels?: readonly Label[];
  /** All Spaces, for naming where matching labels live. */
  spaces?: readonly SpaceWithMeta[];
  /** The Space is gone. */
  onDeleted: () => void;
}
