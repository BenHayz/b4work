export const STANDING_ORDER_ALLOWED_COMMANDS = [
  "items.create",
  "items.update",
  "pages.create",
  "pages.update",
  "pages.upsert_daily_log",
  "habits.log",
] as const;

export type StandingOrderCommandId = (typeof STANDING_ORDER_ALLOWED_COMMANDS)[number];

/** Requests an agent submits (or that an ask-first Space queues) that B4Work can auto-approve. */
export const STANDING_ORDER_LABELS: Record<StandingOrderCommandId, string> = {
  "items.create": "add items",
  "items.update": "change items",
  "pages.create": "add pages",
  "pages.update": "change pages",
  "pages.upsert_daily_log": "add to the daily log",
  "habits.log": "check off habits",
};
