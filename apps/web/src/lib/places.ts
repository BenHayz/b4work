import type { BootstrapPayload } from "@b4work/contracts";
import {
  Archive,
  CalendarCheck,
  CircleHelp,
  Filter,
  FolderKanban,
  History,
  type LucideIcon,
  Settings,
  Trash2,
} from "lucide-react";
import { HELP_TOPICS } from "../help/sections.ts";
import { getWebModule } from "../modules/registry.ts";
import { SETTINGS_SECTIONS } from "../settings/sections.ts";
import { spaceSettingsPath, spaceSettingsSections } from "../space-settings/sections.ts";
import { isModuleOn } from "./modules.ts";
import { activeSpaces, archivedSpaces } from "./spaces.ts";

/** Somewhere to go that is there for everyone, or a Space. */
export interface Place {
  /** Stays the same when the place gets another name. */
  id: string;
  name: string;
  path: string;
  search?: Record<string, string>;
  icon?: LucideIcon;
  /** Of a Space, which has a dot instead of an icon. */
  color?: string;
  /** What to press after G to go there. */
  key?: string;
  /** Which part of the sidebar has it. */
  sidebar?: "top" | "spaces" | "bottom";
  /** How many things wait there. */
  count?: number | null;
  /** What it is a part of. */
  partOf?: string;
  /** Other words that people may look for. */
  words?: string;
  /** Every Space has one like it. */
  isMinor?: boolean;
}

/** Whether a page is this place, or a part of it. */
export function isAt(pathname: string, { path }: Pick<Place, "path">): boolean {
  return pathname === path || pathname.startsWith(`${path}/`);
}

/**
 * Everywhere this person can go, in the order of the sidebar. The sidebar, the keyboard, the list of
 * shortcuts, the search window and the title of the browser tab all go by this.
 */
export function listPlaces(bootstrap: BootstrapPayload): Place[] {
  const modules = bootstrap.modules.flatMap(({ manifest, effectiveEnabled }): Place[] => {
    const { icon, nav } = getWebModule(manifest.id);
    if (!effectiveEnabled || !nav) return [];
    return [
      {
        id: manifest.id,
        name: manifest.globalNavLabel ?? manifest.name,
        path: nav.path,
        icon,
        key: nav.key,
        sidebar: "top",
        count: nav.badge?.(bootstrap.counts),
      },
    ];
  });
  const openSpaces = activeSpaces(bootstrap.spaces);
  const putAwaySpaces = archivedSpaces(bootstrap.spaces);
  const spaces = openSpaces.map(
    ({ space, itemCount }, index): Place => ({
      id: `space:${space.id}`,
      name: space.name,
      path: `/s/${space.slug}`,
      color: space.color,
      key: index < 9 ? String(index + 1) : undefined,
      sidebar: "spaces",
      count: itemCount,
      words: "space project",
    }),
  );
  const archivedSpacePlaces = putAwaySpaces.map(
    ({ space }): Place => ({
      id: `space:${space.id}`,
      name: space.name,
      partOf: "Archived Spaces",
      path: `/s/${space.slug}`,
      color: space.color,
      words: "space project archived",
      isMinor: true,
    }),
  );
  const spaceSettings = openSpaces.flatMap((entry) =>
    spaceSettingsSections(entry).map(
      ({ id, label, icon }): Place => ({
        id: `space:${entry.space.id}:${id}`,
        ...(id === "general"
          ? { name: "Settings", partOf: entry.space.name }
          : { name: label, partOf: `Settings of ${entry.space.name}` }),
        path: spaceSettingsPath(entry.space.slug, id),
        icon,
        isMinor: true,
      }),
    ),
  );
  const review: Place = {
    id: "review",
    name: "Weekly review",
    path: "/review",
    icon: CalendarCheck,
    key: "R",
    words: "week look back done stuck reflect",
  };
  return [
    ...modules,
    {
      id: "views",
      name: "Views",
      path: "/views",
      icon: Filter,
      key: "V",
      sidebar: "top",
      words: "smart saved filters lists",
    },
    {
      id: "projects",
      name: "Projects",
      partOf: "Views",
      path: "/views",
      search: { view: "projects" },
      icon: FolderKanban,
      words: "projects spaces overview progress target date stalled quiet",
    },
    ...(isModuleOn(bootstrap, "today") ? [review] : []),
    ...spaces,
    ...(putAwaySpaces.length > 0
      ? [
          {
            id: "archived-spaces",
            name: "Archived Spaces",
            path: "/spaces/archived",
            icon: Archive,
            count: putAwaySpaces.length,
            words: "archived spaces put away finished projects",
          } satisfies Place,
        ]
      : []),
    ...archivedSpacePlaces,
    {
      id: "settings",
      name: "Settings",
      path: "/settings",
      icon: Settings,
      key: "S",
      sidebar: "bottom",
      words: "preferences options",
    },
    {
      id: "history",
      name: "History",
      path: "/activity",
      icon: History,
      key: "U",
      sidebar: "bottom",
      words: "undo redo activity changes log",
    },
    {
      id: "help",
      name: "Help",
      path: "/help",
      icon: CircleHelp,
      key: "G",
      sidebar: "bottom",
      words: "guide manual documentation faq how to",
    },
    {
      id: "trash",
      name: "Trash",
      partOf: "History",
      path: "/activity",
      search: { section: "trash" },
      icon: Trash2,
      words: "deleted restore recover bin",
    },
    ...HELP_TOPICS.map(
      ({ id, label, icon, keywords }): Place => ({
        id: `help:${id}`,
        name: label,
        partOf: "Help",
        path: `/help/${id}`,
        icon,
        words: keywords,
      }),
    ),
    ...SETTINGS_SECTIONS.map(
      ({ id, label, icon, keywords }): Place => ({
        id: `settings:${id}`,
        name: label,
        partOf: "Settings",
        path: `/settings/${id}`,
        icon,
        key: id === "modules" ? "M" : undefined,
        words: keywords,
      }),
    ),
    ...spaceSettings,
  ];
}
