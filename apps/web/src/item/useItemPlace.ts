import type {
  BootstrapPayload,
  BootstrapSpaceProject,
  Cycle,
  Item,
  SpaceWithMeta,
} from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { areAgentsOn } from "../lib/agents.ts";
import { api } from "../lib/api.ts";
import { isModuleOn } from "../lib/modules.ts";
import { queryKeys } from "../lib/queryKeys.ts";

export interface ItemPlace {
  /** The Space of the item, with its statuses and fields. */
  entry: SpaceWithMeta | null;
  hasAgents: boolean;
  hasPages: boolean;
  hasToday: boolean;
  /** Projects in this Space that the item can belong to. */
  projects: readonly BootstrapSpaceProject[];
  /** Those that the item can be in. */
  cycles: readonly Cycle[];
  /** What the code of the Space is on right now, if that says something. */
  branch: string | null;
}

/** What the Space of an item offers. */
export function useItemPlace(item: Item, bootstrap: BootstrapPayload): ItemPlace {
  const { spaceId } = item;
  const entry = bootstrap.spaces.find(({ space }) => space.id === spaceId) ?? null;

  const { data: withCycles } = useQuery({
    queryKey: queryKeys.spaceCycles(spaceId ?? ""),
    queryFn: () => api.listCycles(spaceId ?? ""),
    enabled: entry !== null && isModuleOn(entry, "cycles"),
  });
  const { data: withRepo } = useQuery({
    queryKey: queryKeys.spaceRepo(spaceId ?? "", entry?.space.repoPath ?? null),
    queryFn: () => api.getSpaceRepo(spaceId ?? ""),
    enabled: Boolean(entry?.space.repoPath),
    staleTime: 10_000,
    refetchOnWindowFocus: true,
  });
  const branch = withRepo?.repo.available && !withRepo.repo.detached ? withRepo.repo.branch : null;

  return {
    entry,
    hasAgents: areAgentsOn(bootstrap, spaceId),
    hasPages: isModuleOn(entry ?? bootstrap, "pages"),
    hasToday: isModuleOn(bootstrap, "today"),
    projects: (entry?.projects ?? []).filter(
      (project) => project.archivedAt === null || project.id === item.projectId,
    ),
    cycles: (withCycles?.cycles ?? [])
      .map(({ cycle }) => cycle)
      .filter(({ id, status }) => status !== "completed" || id === item.cycleId),
    branch: branch && !["main", "master"].includes(branch) ? branch : null,
  };
}
