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
    AND (b.space_id IS NULL OR (bsp.deleted_at IS NULL AND bsp.archived_at IS NULL))
    AND (bst."group" IS NULL OR bst."group" NOT IN ('done', 'canceled'))
))`;

/** Whether lists show it on its own: it is no subtask, or what it was a part of is deleted. */
export const IS_TOP_LEVEL_SQL = "(i.parent_id IS NULL OR parent.deleted_at IS NOT NULL)";

/** Live parent title for queries that alias `items` as `i` (NULL for top-level items or deleted parents). */
export const ITEM_PARENT_TITLE_SQL =
  "(SELECT p.title FROM items p WHERE p.id = i.parent_id AND p.deleted_at IS NULL) AS parent_title";

/** Columns for queries that alias `items` as `i`, including `parent_title` without N+1 queries. */
export const ITEM_COLUMNS_SQL = `i.*, ${ITEM_PARENT_TITLE_SQL}`;

/** Valid inclusive YYYY-MM-DD end date stored on a multi-day event (`meta.endDate >= scheduled_for`), or NULL. */
export const ITEM_END_DATE_SQL = `(CASE
  WHEN json_type(i.meta_json, '$.endDate') = 'text'
   AND json_extract(i.meta_json, '$.endDate') GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
   AND i.scheduled_for IS NOT NULL
   AND json_extract(i.meta_json, '$.endDate') >= i.scheduled_for
  THEN json_extract(i.meta_json, '$.endDate')
  ELSE NULL
END)`;

/** Inclusive last day of an item's scheduled span (`meta.endDate` when multi-day, else `scheduled_for`). */
export const ITEM_EFFECTIVE_END_DATE_SQL = `COALESCE(${ITEM_END_DATE_SQL}, i.scheduled_for)`;
