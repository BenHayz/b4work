import type { Space, SpaceWithMeta } from "@b4work/contracts";

export function isSpaceArchived(entry: SpaceWithMeta | Space): boolean {
  const space = "space" in entry ? entry.space : entry;
  return space.archivedAt !== null;
}

/** Active Spaces only, preserving their configured order. */
export function activeSpaces(spaces: readonly SpaceWithMeta[]): SpaceWithMeta[] {
  return spaces.filter((entry) => entry.space.archivedAt === null);
}

/** Archived Spaces only, preserving their configured order. */
export function archivedSpaces(spaces: readonly SpaceWithMeta[]): SpaceWithMeta[] {
  return spaces.filter((entry) => entry.space.archivedAt !== null);
}

/**
 * Active Spaces for a picker, keeping `currentSpaceId` visible if the item/view/setting already
 * belongs to an archived Space so the field shows its real current Space.
 */
export function pickableSpaces(
  spaces: readonly SpaceWithMeta[],
  currentSpaceId?: string | null,
): SpaceWithMeta[] {
  return spaces.filter(
    (entry) => entry.space.archivedAt === null || entry.space.id === currentSpaceId,
  );
}
