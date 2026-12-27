import type { CoreContext } from "./context.ts";

// The order of the statuses and the custom fields of a Space. The place of one is how many are before
// it, and that is also the number it is saved with.

const IDS = {
  statuses: "SELECT id FROM statuses WHERE space_id = ? ORDER BY position ASC, rowid ASC",
  field_definitions: `SELECT id FROM field_definitions
    WHERE space_id = ? AND deleted_at IS NULL
    ORDER BY position ASC, rowid ASC`,
} as const;

type List = keyof typeof IDS;

function idsOf(ctx: CoreContext, list: List, spaceId: string): string[] {
  const rows = ctx.conn.db.prepare(IDS[list]).all(spaceId) as Array<{ id: string }>;
  return rows.map(({ id }) => id);
}

export function placeInList(ctx: CoreContext, list: List, spaceId: string, id: string): number {
  return idsOf(ctx, list, spaceId).indexOf(id);
}

/** Moves one to a place in its list, or to the end if the list is shorter. */
export function moveInList(
  ctx: CoreContext,
  list: List,
  spaceId: string,
  id: string,
  place: number,
): void {
  const ids = idsOf(ctx, list, spaceId).filter((other) => other !== id);
  ids.splice(place, 0, id);
  number(ctx, list, ids);
}

/** Closes the gap that is left where one was taken away. */
export function closeGaps(ctx: CoreContext, list: List, spaceId: string): void {
  number(ctx, list, idsOf(ctx, list, spaceId));
}

function number(ctx: CoreContext, list: List, ids: readonly string[]): void {
  const save = ctx.conn.db.prepare(`UPDATE ${list} SET position = ? WHERE id = ?`);
  for (const [place, id] of ids.entries()) save.run(place, id);
}
