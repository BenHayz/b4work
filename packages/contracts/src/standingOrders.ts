export const STANDING_ORDER_ALLOWED_COMMANDS = [
  "items.create",
  "items.update",
  "intake.capture",
  "intake.triage",
  "pages.create",
  "pages.update",
  "pages.upsert_daily_log",
  "today.schedule_item",
  "today.rollover",
  "agents.ask_human",
  "agents.finish_work",
] as const;

export type StandingOrderCommandId = (typeof STANDING_ORDER_ALLOWED_COMMANDS)[number];

/** Requests an agent submits via b4work_propose_action that B4Work can auto-approve, to go after "asks to". */
export const STANDING_ORDER_LABELS: Record<StandingOrderCommandId, string> = {
  "items.create": "add items",
  "items.update": "change items",
  "intake.capture": "add things to Intake",
  "intake.triage": "sort what is in Intake",
  "pages.create": "add pages",
  "pages.update": "change pages",
  "pages.upsert_daily_log": "add to the daily log",
  "today.schedule_item": "plan items for a day",
  "today.rollover": "move unfinished items to another day",
  "agents.ask_human": "send you questions",
  "agents.finish_work": "hand in finished work",
};
