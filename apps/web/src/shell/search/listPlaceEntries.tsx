import type { BootstrapPayload } from "@b4work/contracts";
import { BUILTIN_SMART_VIEWS } from "@b4work/contracts/smartViews";
import { FolderKanban, List, RefreshCw } from "lucide-react";
import { isModuleOn, isModuleOnAnywhere } from "../../lib/modules.ts";
import { listPlaces, type Place } from "../../lib/places.ts";
import { activeSpaces } from "../../lib/spaces.ts";
import { readSavedViewsFromSettings } from "../../modules/board/spaceFilters.ts";
import { spaceTabs } from "../../modules/registry.ts";
import { PlaceIcon } from "../../ui/PlaceIcon.tsx";
import { viewIcon } from "../../ui/ThingIcon.tsx";
import type { Entry } from "./entries.ts";

/** The views, and what the pages of the Spaces have in them. */
function listInnerPlaces(bootstrap: BootstrapPayload): Place[] {
  const { activeCycles = [], smartViews = [], spaces } = bootstrap;
  const hasAgents = isModuleOnAnywhere(bootstrap, "agents");
  const views = [
    ...smartViews.map(({ id, name }) => ({ id, name, icon: undefined, description: "saved" })),
    ...BUILTIN_SMART_VIEWS.filter(({ requiresAgents }) => hasAgents || !requiresAgents),
  ];
  return [
    ...views.map(({ id, name, icon, description }) => ({
      id: `view:${id}`,
      name,
      partOf: "View",
      path: "/views",
      search: { view: id },
      icon: viewIcon(icon),
      words: description,
    })),
    ...activeSpaces(spaces).flatMap((entry) =>
      (entry.projects ?? [])
        .filter((project) => project.archivedAt === null)
        .map((project) => ({
          id: `project:${project.id}`,
          name: project.name,
          partOf: `${project.kind === "list" ? "List" : "Project"} in ${entry.space.name}`,
          path: `/s/${entry.space.slug}/p/${project.slug}`,
          icon: project.kind === "list" ? List : FolderKanban,
          color: project.color,
          words:
            project.kind === "list"
              ? `list ${entry.space.name}`
              : `project list ${entry.space.name} ${project.status}`,
        })),
    ),
    ...activeCycles.map(({ id, name, spaceName, spaceSlug }) => ({
      id: `cycle:${id}`,
      name,
      partOf: `Cycle in ${spaceName}`,
      path: `/s/${spaceSlug}`,
      search: { view: "cycles", cycle: id },
      icon: RefreshCw,
      words: "sprint",
    })),
    ...activeSpaces(spaces).flatMap((entry) =>
      isModuleOn(entry, "board")
        ? readSavedViewsFromSettings(entry.space.settings).map((view) => ({
            id: `space-view:${entry.space.id}:${view.id}`,
            name: view.name,
            partOf: `View in ${entry.space.name}`,
            path: `/s/${entry.space.slug}`,
            search: { savedView: view.id },
            icon: viewIcon(undefined),
            words: `saved view ${entry.space.name}`,
          }))
        : [],
    ),
    ...activeSpaces(spaces).flatMap((entry) =>
      spaceTabs(entry).map(({ id, label, icon }) => ({
        id: `tab:${entry.space.id}:${id}`,
        name: label,
        partOf: entry.space.name,
        path: `/s/${entry.space.slug}`,
        search: { view: id },
        icon,
        isMinor: true,
      })),
    ),
  ];
}

/** Everywhere to go. The last ones only come up when someone types what they are called. */
export function listPlaceEntries(
  bootstrap: BootstrapPayload,
  goTo: (place: Place) => void,
): { main: Entry[]; others: Entry[] } {
  const toEntry = (place: Place): Entry => ({
    id: `place:${place.id}`,
    kind: "place",
    name: place.name,
    detail: place.partOf,
    words: place.words,
    keys: place.key ? ["G", place.key] : undefined,
    icon: <PlaceIcon icon={place.icon} color={place.color} />,
    isMinor: place.isMinor,
    run: () => goTo(place),
  });
  const places = listPlaces(bootstrap);
  return {
    main: places.filter(({ partOf }) => !partOf).map(toEntry),
    others: [...places.filter(({ partOf }) => partOf), ...listInnerPlaces(bootstrap)].map(toEntry),
  };
}
