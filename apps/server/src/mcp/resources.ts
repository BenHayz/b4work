import { type ModuleId, cleanLine, cleanText } from "@b4work/contracts";
import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type TimezoneSync, getDefaultTimezoneSync } from "../timezone.ts";
import type { AgentApi } from "./api.ts";
import { cleanForAgent, withoutEmpty } from "./describe.ts";
import { findItemId } from "./ids.ts";
import { readItem } from "./itemTools.ts";
import { Names } from "./names.ts";
import { readBriefing, readSpace } from "./spaceTools.ts";

// What people can add to a chat themselves, with @ in most agents. The same as the tools answer.

const JSON_TYPE = { mimeType: "application/json" };

function toContents(uri: URL, data: unknown) {
  const text = JSON.stringify(withoutEmpty(cleanForAgent(data)));
  return { contents: [{ uri: uri.href, ...JSON_TYPE, text }] };
}

/** The part of an address that says what is meant. The SDK doesn't decode it. */
function decode(variable: string | string[] | undefined): string {
  return decodeURIComponent(String(variable ?? ""));
}

export function registerResources(
  server: McpServer,
  api: AgentApi,
  isOn: (moduleId: ModuleId) => boolean,
  timezoneSync: TimezoneSync = getDefaultTimezoneSync(),
  getAgentId?: () => string,
): void {
  if (!isOn("agents")) return;
  server.registerResource(
    "briefing",
    "b4work://briefing",
    { title: "Briefing", description: "What matters today, and your Spaces", ...JSON_TYPE },
    async (uri) => {
      timezoneSync.syncIfDue();
      return toContents(uri, await readBriefing(api, undefined, getAgentId?.()));
    },
  );

  const listSlugs = async () => (await Names.load(api)).spaces.map(({ space }) => space.slug);
  server.registerResource(
    "space",
    new ResourceTemplate("b4work://spaces/{slug}", {
      list: async () => {
        timezoneSync.syncIfDue();
        return {
          resources: (await Names.load(api)).spaces.map(({ space }) => ({
            uri: `b4work://spaces/${encodeURIComponent(space.slug)}`,
            name: cleanLine(space.name),
            description: cleanText(space.description),
            ...JSON_TYPE,
          })),
        };
      },
      complete: {
        slug: async (start) => {
          timezoneSync.syncIfDue();
          return (await listSlugs()).filter((slug) => slug.startsWith(start.trim().toLowerCase()));
        },
      },
    }),
    { title: "Space", description: "A Space with its open items and pages", ...JSON_TYPE },
    async (uri, { slug }) => {
      timezoneSync.syncIfDue();
      return toContents(uri, await readSpace(api, decode(slug), getAgentId?.()));
    },
  );

  server.registerResource(
    "item",
    new ResourceTemplate("b4work://items/{id}", { list: undefined }),
    { title: "Item", description: "An item with its comments and subtasks", ...JSON_TYPE },
    async (uri, { id }) => {
      timezoneSync.syncIfDue();
      const itemId = await findItemId(api, decode(id));
      return toContents(uri, await readItem(api, itemId, await Names.load(api)));
    },
  );
}
