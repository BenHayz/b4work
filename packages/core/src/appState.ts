import type { CoreContext } from "./context.ts";
import { safeJsonParse } from "./mappers.ts";

/** A small JSON value that belongs to the whole workspace. Null when it was never written. */
export function readAppState<T>(ctx: Pick<CoreContext, "conn">, key: string): T | null {
  const row = ctx.conn.db.prepare("SELECT value_json FROM app_state WHERE key = ?").get(key) as
    | { value_json: string }
    | undefined;
  return row ? safeJsonParse<T | null>(row.value_json, null) : null;
}

export function writeAppState(ctx: CoreContext, key: string, value: unknown): void {
  ctx.conn.db
    .prepare(
      `INSERT INTO app_state (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
    .run(key, JSON.stringify(value), ctx.nowIso());
}
