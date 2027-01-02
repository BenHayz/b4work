import { cleanLine, getLocalDateKey, type Item, type ModuleId } from "@b4work/contracts";
import { daysOfWeek, weeklyPageTitle, weekToReview } from "@b4work/contracts/weeklyReview";
import { completable } from "@modelcontextprotocol/sdk/server/completable.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDefaultTimezoneSync, type TimezoneSync } from "../timezone.ts";
import type { AgentApi } from "./api.ts";
import { shortId, uniqueShortIds } from "./ids.ts";
import { isOn as isSpaceModuleOn, Names } from "./names.ts";

// Commands that people can pick in their agent. They say which tools to use, and leave the reading
// to those: what they answer is up to date and marked as information.

const ID_PREFIX_RE = /^[0-9a-f-]{6,36}$/i;

function say(...lines: Array<string | false>) {
  const text = lines.filter((line) => line !== false).join("\n");
  return { messages: [{ role: "user" as const, content: { type: "text" as const, text } }] };
}

async function completeCycleSpaceNames(api: AgentApi, start: string): Promise<string[]> {
  const wanted = start.trim().toLowerCase();
  const names = await Names.load(api);
  const candidates = names.spaces
    .filter((entry) => !entry.space.archivedAt && isSpaceModuleOn(entry, "cycles"))
    .map(({ space }) => cleanLine(names.spaceName(space.id) ?? space.name));
  if (!wanted) return candidates;
  const starts = candidates.filter((name) => name.toLowerCase().startsWith(wanted));
  const contains = candidates.filter(
    (name) => !name.toLowerCase().startsWith(wanted) && name.toLowerCase().includes(wanted),
  );
  return [...starts, ...contains];
}

async function completeOpenItemIds(api: AgentApi, start: string): Promise<string[]> {
  const query = start.trim();
  const byTitle = (
    await api.get<{ items: Item[] }>("/api/items", {
      ...(query ? { titleContains: query } : {}),
      includeCompleted: false,
      includeArchived: false,
      limit: 50,
    })
  ).items;
  const byId = ID_PREFIX_RE.test(query)
    ? (
        await api.get<{ items: Item[] }>("/api/items", {
          idPrefix: query.toLowerCase(),
          includeCompleted: false,
          includeArchived: false,
          limit: 50,
        })
      ).items
    : [];
  const wanted = query.toLowerCase();
  const rankedByTitle = wanted
    ? [...byTitle].sort((a, b) => {
        const aLower = a.title.trim().toLowerCase();
        const bLower = b.title.trim().toLowerCase();
        const aRank = aLower === wanted ? 0 : aLower.startsWith(wanted) ? 1 : 2;
        const bRank = bLower === wanted ? 0 : bLower.startsWith(wanted) ? 1 : 2;
        return aRank - bRank;
      })
    : byTitle;
  const seen = new Set<string>();
  const combined: Item[] = [];
  for (const item of [...byId, ...rankedByTitle]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    combined.push(item);
  }
  return uniqueShortIds(combined);
}

/** Resolves an open item title to its safe short ID when unique, without leaking DB text into the prompt. */
async function resolveOpenItemIdFromTitle(api: AgentApi, query: string): Promise<string | null> {
  const { items } = await api.get<{ items: Item[] }>("/api/items", {
    titleContains: query,
    includeCompleted: false,
    includeArchived: false,
    limit: 5,
  });
  const wanted = query.toLowerCase();
  const exact = items.filter((item) => item.title.trim().toLowerCase() === wanted);
  if (exact.length === 1 && exact[0]) return shortId(exact[0].id);
  if (items.length === 1 && items[0]) return shortId(items[0].id);
  return null;
}

export function registerPrompts(
  server: McpServer,
  api: AgentApi,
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
    const completeSpace = async (start = "") => {
      timezoneSync.syncIfDue();
      return completeCycleSpaceNames(api, start);
    };
    server.registerPrompt(
      "plan_cycle",
      {
        title: "Plan a cycle",
        description: "Choose what to get done in a Space in the next week or two",
        argsSchema: {
          // Attach completion on both inner and outer optional schemas for SDK discovery & handling
          space: completable(
            completable(z.string().trim(), completeSpace).optional().describe("Name of the Space"),
            completeSpace,
          ),
        },
      },
      ({ space }) => {
        timezoneSync.syncIfDue();
        const spaceName = space ? cleanLine(space) : "";
        return say(
          `Help me plan the next cycle${spaceName ? ` for my Space "${spaceName}"` : ". If I have several Spaces, ask me which one it is for"}. Read b4work_get_space_context first.`,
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
    "setup_b4work",
    {
      title: "Set up B4Work",
      description: "Set up your Spaces, workflows, templates, habits, and rules together",
    },
    () => {
      timezoneSync.syncIfDue();
      return say(
        "Help me set up B4Work. Read b4work_get_briefing first so you see what is already there, then ask me about my projects, areas of life, repeating routines, and any rules for agents before proposing changes.",
        "",
        "What B4Work has and what each part is for:",
        "- Spaces: top-level containers for a project or life area (templates: project, life_area, habits, blank). Each Space has its own statuses (workflow stages with kinds backlog, todo, in_progress, done, canceled), labels, reusable item templates (with subtask checklists), and instructions for agents (rules every agent follows in that Space — put agent rules in `instructions`, never in the Space's description).",
        isOn("custom_fields") &&
          "- Custom fields: structured details per Space (`text`, `number`, `select`, `date`, `checkbox`, `url`, `rating`), such as a price, client, or location.",
        "- Global labels: omit `space` in `create_label` when a label belongs to all Spaces.",
        "- Views: saved filters across Spaces or inside one Space (such as all calls or urgent work).",
        '- Repeating items: daily, weekdays, weekly, or monthly (yearly is `{ frequency: "monthly", interval: 12 }`), with a first planned or due day.',
        isOn("habits") &&
          "- Habits: things to do a target number of days each week, in a Space or outside of Spaces.",
        isOn("cycles") &&
          "- Cycles: one- or two-week stretches to finish a group of items in a Space.",
        isOn("pages") && "- Pages: Markdown notes, docs, and daily logs.",
        "- Agents per Space: the user can turn Agents off for private Spaces, or only turn Agents on in chosen Spaces.",
        "",
        "How to propose everything at once (without multiple rounds of approval):",
        `- Propose each new Space in one \`b4work_propose_action\` (\`create_space\`) call that already includes its \`statuses\`, ${isOn("custom_fields") ? "`fields`, " : ""}\`labels\`, \`templates\`, and \`instructions\`.`,
        isOn("habits")
          ? "- Propose global labels (`create_label` without `space`) and habits (`create_habit`) in the same round."
          : "- Propose global labels (`create_label` without `space`) in the same round.",
        "- For starter plans or groups of items (once their Spaces exist, or outside Spaces), propose them together in one `b4work_propose_action` (`create_item` with `items`, `key`, `blockedBy`, and `subtasks`).",
        "",
        "What your tools can't do (tell the user where to do it in B4Work — never say B4Work lacks it):",
        "- Saved cross-Space Views: **Views → New view** (or **Save view** inside a Space's filter bar).",
        "- Turning modules on/off, or turning Agents off in specific Spaces: **Settings → Modules** (or **Space settings → Modules** for one Space).",
        "- Linking a Git project folder or changing a Space's appearance: **Space settings**.",
        "- Connecting email, T3 Code, calendars, or backups: **Settings → Connections**, **Settings → Import & export**, and **Settings → Backups**.",
        "- Auto-approval rules for harmless requests: **Agents → Approved for you**.",
      );
    },
  );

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
        argsSchema: {
          itemId: completable(
            z.string().trim().min(1).describe("ID or title of the item"),
            async (start) => {
              timezoneSync.syncIfDue();
              return completeOpenItemIds(api, start);
            },
          ),
        },
      },
      async ({ itemId }) => {
        timezoneSync.syncIfDue();
        const cleaned = cleanLine(itemId);
        if (ID_PREFIX_RE.test(cleaned)) {
          return say(...workOnItem(cleaned));
        }
        const resolvedId = await resolveOpenItemIdFromTitle(api, cleaned).catch(() => null);
        if (resolvedId) {
          return say(...workOnItem(resolvedId));
        }
        return say(...workOnItemByTitle(cleaned));
      },
    );
  }
}

function workOnItemByTitle(title: string): string[] {
  return [
    `Work on the B4Work item "${title}" until I can check the result.`,
    "",
    "- Find it first with b4work_search, then call b4work_start_work before you change anything. It answers with the item and with my instructions for its Space: follow them. If other items come first or another agent has it, stop and tell me.",
    "- Read the pages and items that belong to it as far as you need them.",
    "- Log what you find and decide with b4work_add_comment. If you need a decision from me, call b4work_ask_human and stop.",
    "- Hand it in with b4work_finish_work: what changed, how you checked it, and links. If there is a pull request, pass needsReview: false, because I check it there.",
  ];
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
