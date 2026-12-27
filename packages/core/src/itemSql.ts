// Conditions for queries that call the items `i`, their statuses `st` and their parents `parent`

/** Whether something is left to do. */
export const IS_OPEN_SQL = `(i.completed_at IS NULL
  AND (st."group" IS NULL OR st."group" NOT IN ('done', 'canceled')))`;

/** Whether it waits for other items that are open. Nothing that is completed still does. */
export const IS_BLOCKED_SQL = `(i.blocked_by_ids_json != '[]' AND ${IS_OPEN_SQL} AND EXISTS (
  SELECT 1
  FROM json_each(i.blocked_by_ids_json) jb
  JOIN items b ON b.id = jb.value
  LEFT JOIN spaces bsp ON bsp.id = b.space_id
  LEFT JOIN statuses bst ON bst.id = b.status_id
  WHERE b.deleted_at IS NULL
    AND b.archived_at IS NULL
    AND b.completed_at IS NULL
    AND (b.space_id IS NULL OR bsp.deleted_at IS NULL)
    AND (bst."group" IS NULL OR bst."group" NOT IN ('done', 'canceled'))
))`;

/** Whether lists show it on its own: it is no subtask, or what it was a part of is deleted. */
export const IS_TOP_LEVEL_SQL = "(i.parent_id IS NULL OR parent.deleted_at IS NOT NULL)";
