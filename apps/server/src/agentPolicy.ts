/**
 * What the scoped agent token may do over HTTP.
 *
 * Everything not listed here is refused with a 403, so a new route or command stays human-only until
 * someone adds it on purpose. Keep this list limited to what the MCP tools and daemon probe
 * actually call: every change goes through `POST /api/commands/:commandId`, `POST /api/proposals`,
 * or `POST /api/files`, and agents never delete directly (they queue a proposal for a human).
 */

/** `METHOD /path` exactly as registered in `app.ts`. */
export const AGENT_ROUTES: ReadonlySet<string> = new Set([
  // Read
  "GET /api/health",
  "GET /api/bootstrap",
  "GET /api/today",
  "GET /api/weekly-review",
  "GET /api/spaces",
  "GET /api/spaces/:id/overview",
  "GET /api/spaces/:id/repo",
  "GET /api/spaces/:spaceId/lists",
  "GET /api/cycles",
  "GET /api/labels",
  "GET /api/items",
  "GET /api/items/:id",
  "GET /api/items/:id/backlinks",
  "GET /api/items/:id/timeline",
  "GET /api/focus/item/:itemId",
  "GET /api/pages",
  "GET /api/pages/:id/backlinks",
  "GET /api/habits",
  "GET /api/smart-views",
  "GET /api/smart-views/:id/items",
  "GET /api/search",
  "GET /api/proposals",
  "GET /files/:id/:name",

  // Files, proposals, and commands
  "POST /api/files",
  "POST /api/proposals",
  "POST /api/commands/:commandId", // Only `AGENT_COMMAND_IDS`
]);

/** Commands agents may run directly through `POST /api/commands/:commandId`. */
export const AGENT_COMMAND_IDS: ReadonlySet<string> = new Set([
  "agents.start_work",
  "agents.ask_human",
  "agents.finish_work",
  "events.undo_batch",
  "items.create",
  "items.create_plan", // 25 items at most including subtasks (`enforceAgentPlanLimits`)
  "items.update",
  "items.bulk_update", // 25 items at most across a batch (`enforceAgentBulkLimits`)
  "items.duplicate",
  "items.skip_occurrence",
  "items.instantiate_template",
  "items.add_comment", // Never `kind: "answer"` or `"approved"` (`assertAgentCannotPostHumanCommentKind`)
  "pages.create",
  "pages.update",
  "pages.upsert_daily_log",
  "habits.log",
  "lists.create",
  "lists.update",
]);

function hasNonEmptyLinks(parsed: Record<string, unknown>): boolean {
  return Array.isArray(parsed.addLinks) && parsed.addLinks.length > 0;
}

/**
 * Commands that remain directly executable even when a Space (or global scope) is set to
 * "Look, and ask before changing" (`access: "ask"`). Everything else transparently becomes a
 * proposal waiting for approval (unless auto-approved by an enabled Standing Order).
 */
export function isAgentAskFreeCommand(commandId: string, parsed: Record<string, unknown>): boolean {
  switch (commandId) {
    case "agents.start_work":
    case "items.add_comment":
    case "events.undo_batch":
      return true;
    case "agents.ask_human":
      // Asking a question on an existing item stays free; creating a new item, changing priority,
      // or attaching links asks first.
      return (
        typeof parsed.itemId === "string" &&
        parsed.itemId.trim().length > 0 &&
        parsed.priority === undefined &&
        !hasNonEmptyLinks(parsed)
      );
    case "agents.finish_work":
      // Handing work in for human review stays free; closing directly (`needsReview: false`) or
      // attaching links asks first.
      return parsed.needsReview !== false && !hasNonEmptyLinks(parsed);
    default:
      return false;
  }
}
