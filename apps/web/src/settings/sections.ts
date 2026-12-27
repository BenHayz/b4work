import {
  ArrowLeftRight,
  DatabaseBackup,
  Info,
  Layers,
  type LucideIcon,
  Plug,
  SlidersHorizontal,
} from "lucide-react";

interface SettingsSection {
  id: string;
  label: string;
  icon: LucideIcon;
  /** Other words people may search for. */
  keywords: string;
}

export const SETTINGS_SECTIONS = [
  {
    id: "general",
    label: "General",
    icon: SlidersHorizontal,
    keywords: `theme dark light appearance color notifications alerts weekly review page ${
      window.b4workDesktop ? "open at login menu bar add from any app keys shortcut" : ""
    }`,
  },
  {
    id: "modules",
    label: "Modules",
    icon: Layers,
    keywords: "features presets turn on off",
  },
  {
    id: "backups",
    label: "Backups",
    icon: DatabaseBackup,
    keywords: "restore daily copy cloud drive folder off-site",
  },
  {
    id: "data",
    label: "Import & export",
    icon: ArrowLeftRight,
    keywords: "csv json linear todoist trello plane obsidian vault mirror markdown calendar ics",
  },
  {
    id: "connections",
    label: "Connections",
    icon: Plug,
    keywords: "github sync calendar feed subscribe agents mcp t3 code email mailbox gmail imap",
  },
  {
    id: "about",
    label: "About",
    icon: Info,
    keywords: "version data folder help changelog updates release whats new",
  },
] as const satisfies readonly SettingsSection[];

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]["id"];

export function findSettingsSection(id: string | undefined) {
  return SETTINGS_SECTIONS.find((section) => section.id === id);
}
