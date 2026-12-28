import { getLocalDateKey, type ModuleId } from "@b4work/contracts";
import { daysOfWeek, weeklyPageTitle, weekToReview } from "@b4work/contracts/weeklyReview";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDefaultTimezoneSync, type TimezoneSync } from "../timezone.ts";

// Commands that people can pick in their agent. They say which tools to use, and leave the reading
// to those: what they answer is up to date and marked as information.

function say(...lines: Array<string | false>) {
  const text = lines.filter((line) => line !== false).join("\n");
  return { messages: [{ role: "user" as const, content: { type: "text" as const, text } }] };
}

export function registerPrompts(
  server: McpServer,
  isOn: (moduleId: ModuleId) => boolean,
  timezoneSync: TimezoneSync = getDefaultTimezoneSync(),
  clock: () => Date = () => new Date(),
  agentsScope?: { allowsGlobal: boolean; partial: boolean },
): void {
  if (!isOn("agents")) return;
  const allowsGlobal = agentsScope?.allowsGlobal ?? true;
  if (isOn("today")) {
    server.registerPrompt(
      "daily_briefing",
      { title: "Daily briefing", description: "What waits for you, and what to focus on today" },
      () => {
        timezoneSync.syncIfDue();
        return say(
          "Give me a short and calm briefing for today. Read b4work_get_briefing first.",
          "",
          `- What waits for me: questions${isOn("agents") ? ", and requests to approve (b4work_list_proposals)" : ""}.`,
          "- What is left from earlier days. Suggest today, another day, later or dropping it, without making me feel bad about it.",
          "- One to three things to focus on, no more than fits in a day.",
          isOn("agents") && "- What agents are working on.",
          "",
          "Change nothing before I say so.",
        );
      },
    );
  }

  if (isOn("intake") && allowsGlobal) {
    server.registerPrompt(
      "triage_intake",
      { title: "Sort Intake", description: "Decide what happens with new items" },
      () => {
        timezoneSync.syncIfDue();
        return say(
          "Help me sort my Intake. Read b4work_list_items with intake: true, and b4work_get_briefing to know my Spaces.",
          "",
          "For each item, suggest a Space, a day, later, or archiving it. Suggest a priority only where it matters, and point out what is there twice.",
          "",
          "Wait until I agree. Then change the items with b4work_update_item.",
        );
      },
    );
  }

  if (isOn("cycles")) {
    server.registerPrompt(
      "plan_cycle",
      {
        title: "Plan a cycle",
        description: "Choose what to get done in a Space in the next week or two",
        argsSchema: { space: z.string().trim().optional().describe("Name of the Space") },
      },
      ({ space }) => {
        timezoneSync.syncIfDue();
        return say(
          `Help me plan the next cycle${space ? ` for my Space "${space}"` : ". If I have several Spaces, ask me which one it is for"}. Read b4work_get_space_context first.`,
          "",
          "- What to finish or take along from the current cycle.",
          "- Three to seven results that fit in one or two weeks.",
          "- What stands in the way, such as items that wait for me.",
          "",
          isOn("agents")
            ? "Wait until I agree. Then ask for the cycle with b4work_propose_action (create_cycle), and put the items into it with b4work_update_item once I have approved it."
            : "Wait until I agree and have added the cycle. Then put the items into it with b4work_update_item.",
        );
      },
    );
  }

  server.registerPrompt(
    "weekly_review",
    { title: "Weekly review", description: "Look back on a week, and plan the next" },
    () => {
      timezoneSync.syncIfDue();
      const today = getLocalDateKey(clock());
      const week = weekToReview(today);
      const { from, to } = daysOfWeek(week, today);
      return say(
        `Look back on the week from ${from} to ${to} with me. Read b4work_get_briefing${isOn("today") ? ` with week: "${week}"` : ""}, b4work_list_items with completedFrom ${from} and completedTo ${to}${isOn("habits") ? `, and b4work_list_habits with from ${from} and to ${to}` : ""}.`,
        "",
        "- What got done, and what it adds up to.",
        "- What is still open: what waits for me, and what hasn't moved for long.",
        "- One to three results for next week, no more than fits.",
        isOn("pages") && "",
        isOn("pages") &&
          (allowsGlobal
            ? `Then offer to save the review with b4work_write_page, on the page "${weeklyPageTitle(from)}". It may be there already.`
            : `Then offer to save the review with b4work_write_page inside one of the open Spaces, on the page "${weeklyPageTitle(from)}". It may be there already.`),
      );
    },
  );

  if (isOn("agents")) {
    server.registerPrompt(
      "work_on_item",
      {
        title: "Work on an item",
        description: "Take on an item, and work on it until you can check the result",
        argsSchema: { itemId: z.string().trim().min(6).describe("ID of the item") },
      },
      ({ itemId }) => {
        timezoneSync.syncIfDue();
        return say(...workOnItem(itemId));
      },
    );
  }
}

/** What the user asks for when an agent should do an item. */
export function workOnItem(itemId: string): string[] {
  return [
    `Work on the B4Work item ${itemId} until I can check the result.`,
    "",
    "- Call b4work_start_work before you change anything. It answers with the item and with my instructions for its Space: follow them. If other items come first or another agent has it, stop and tell me.",
    "- Read the pages and items that belong to it as far as you need them.",
    "- Log what you find and decide with b4work_add_comment. If you need a decision from me, call b4work_ask_human and stop.",
    "- Hand it in with b4work_finish_work: what changed, how you checked it, and links. If there is a pull request, pass needsReview: false, because I check it there.",
  ];
}
