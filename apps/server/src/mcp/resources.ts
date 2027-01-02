import { cleanLine, cleanText, type ModuleId, type Page } from "@b4work/contracts";
import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getDefaultTimezoneSync, type TimezoneSync } from "../timezone.ts";
import { type AgentApi, orIfOff } from "./api.ts";
import { cleanForAgent, withoutEmpty } from "./describe.ts";
import { findItemId, uniqueShortIds } from "./ids.ts";
import { readItem } from "./itemTools.ts";
import { Names } from "./names.ts";
import { readPage } from "./pageTools.ts";
import { readBriefing, readSpace } from "./spaceTools.ts";

// What people can add to a chat themselves, with @ in most agents. The same as the tools answer.

const JSON_TYPE = { mimeType: "application/json" };
const SPACE_DESCRIPTION = "A Space with its open items and pages";
const ID_PREFIX_RE = /^[0-9a-f-]{6,36}$/i;

function toContents(uri: URL, data: unknown) {
  const text = JSON.stringify(withoutEmpty(cleanForAgent(data)));
  return { contents: [{ uri: uri.href, ...JSON_TYPE, text }] };
}

/** The part of an address that says what is meant. The SDK doesn't decode it. */
function decode(variable: string | string[] | undefined): string {
  return decodeURIComponent(String(variable ?? ""));
}

async function completePageIds(api: AgentApi, start: string): Promise<string[]> {
  const query = start.trim();
  const byTitle = (
    await api
      .get<{ pages: Page[] }>("/api/pages", {
        ...(query ? { titleContains: query } : {}),
        limit: 50,
      })
      .catch(orIfOff({ pages: [] }, "pages"))
  ).pages;
  const byId = ID_PREFIX_RE.test(query)
    ? (
        await api
          .get<{ pages: Page[] }>("/api/pages", {
            idPrefix: query.toLowerCase(),
            limit: 50,
          })
          .catch(orIfOff({ pages: [] }, "pages"))
      ).pages
    : [];
  const combined: Page[] = [];
  const seen = new Set<string>();
  for (const page of [...byId, ...byTitle]) {
    if (seen.has(page.id)) continue;
    seen.add(page.id);
    combined.push(page);
  }
  return uniqueShortIds(combined);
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
          resources: (await Names.load(api)).spaces.map(({ space }) => {
            const title = cleanLine(space.name);
            const description = cleanText(space.description).trim() || SPACE_DESCRIPTION;
            return {
              uri: `b4work://spaces/${encodeURIComponent(space.slug)}`,
              name: title,
              title,
              description,
              ...JSON_TYPE,
            };
          }),
        };
      },
      complete: {
        slug: async (start) => {
          timezoneSync.syncIfDue();
          return (await listSlugs()).filter((slug) => slug.startsWith(start.trim().toLowerCase()));
        },
      },
    }),
    { title: "Space", description: SPACE_DESCRIPTION, ...JSON_TYPE },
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

  if (isOn("pages")) {
    server.registerResource(
      "page",
      new ResourceTemplate("b4work://pages/{id}", {
        list: undefined,
        complete: {
          id: async (start) => {
            timezoneSync.syncIfDue();
            return completePageIds(api, start);
          },
        },
      }),
      { title: "Page", description: "A page with its text and links", ...JSON_TYPE },
      async (uri, { id }) => {
        timezoneSync.syncIfDue();
        return toContents(uri, await readPage(api, decode(id)));
      },
    );
  }
}
