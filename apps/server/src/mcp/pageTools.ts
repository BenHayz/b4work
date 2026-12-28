import { cleanLine, cleanText, type Page, type PageBacklinksResponse } from "@b4work/contracts";
import { z } from "zod";
import { type AgentApi, path } from "./api.ts";
import { expandItemMentionsForAgent, resolveMentionedItems, toLocalTime } from "./describe.ts";
import { findItemId, findPage, shortId } from "./ids.ts";
import { Names } from "./names.ts";
import { day, defineTool, type Input, line, markdown, name, version } from "./tool.ts";

const MAX_LINKS = 50;

function describePage(page: Page, names: Names) {
  const spaceName = names.spaceName(page.spaceId);
  return {
    id: shortId(page.id),
    title: cleanLine(page.title),
    dailyLog: page.dateKey,
    space: spaceName ? cleanLine(spaceName) : undefined,
    itemId: page.linkedItemId && shortId(page.linkedItemId),
    updatedAt: toLocalTime(page.updatedAt),
  };
}

export const listPages = defineTool({
  name: "b4work_list_pages",
  title: "List pages",
  about: "Lists notes, documents and daily logs, the last changed ones first.",
  effect: "reads",
  input: {
    query: line(200).optional().describe("Words in the title or the text"),
    space: name().nullable().optional().describe("null: only outside of Spaces"),
    itemId: name().optional().describe("Only pages of this item"),
    limit: z.number().int().min(1).max(200).optional().describe("50 unless you say otherwise"),
    offset: z.number().int().min(0).optional(),
  },
  async run({ query, space, itemId, limit = 50, offset = 0 }, { api }) {
    const names = await Names.load(api);
    const { pages, total } = await api.get<{ pages: Page[]; total: number }>("/api/pages", {
      q: query,
      spaceId: space ? (await names.findSpace(space)).space.id : space,
      linkedItemId: itemId && (await findItemId(api, itemId)),
      limit,
      offset,
    });
    const next = offset + pages.length;
    return {
      total,
      pages: pages.map((page) => describePage(page, names)),
      nextOffset: next < total ? next : undefined,
    };
  },
});

async function findPageToRead(
  api: AgentApi,
  { pageId, dailyLog }: { pageId?: string; dailyLog?: string },
): Promise<Page> {
  if (pageId !== undefined && dailyLog === undefined) return findPage(api, pageId);
  if (pageId !== undefined || dailyLog === undefined) {
    throw new Error("Give either a pageId or the day of a dailyLog.");
  }
  const query = { kind: "daily_log", dateKey: dailyLog, includeContent: true, limit: 1 };
  const { pages } = await api.get<{ pages: Page[] }>("/api/pages", query);
  if (pages[0]) return pages[0];
  throw new Error(`There is no daily log for ${dailyLog} yet.`);
}

export const getPage = defineTool({
  name: "b4work_get_page",
  title: "Read a page",
  about: "Reads a page, and which pages and items link to it with [[its title]].",
  effect: "reads",
  input: {
    pageId: name().optional().describe("ID of the page, 6 characters or more"),
    dailyLog: day().optional().describe("Instead of an ID: the daily log of this day"),
  },
  async run(input, { api }) {
    const page = await findPageToRead(api, input);
    const [names, links, mentionedItems] = await Promise.all([
      Names.load(api),
      api.get<PageBacklinksResponse>(path`/api/pages/${page.id}/backlinks`),
      resolveMentionedItems(api, [page.contentMd]),
    ]);
    return {
      ...describePage(page, names),
      text: cleanText(expandItemMentionsForAgent(page.contentMd, mentionedItems)),
      linksTo: links.outgoing.flatMap(({ pageId: id, resolvedTitle }) =>
        id
          ? { id: shortId(id), title: resolvedTitle ? cleanLine(resolvedTitle) : resolvedTitle }
          : [],
      ),
      linkedFrom: links.backlinks.slice(0, MAX_LINKS).map(({ entityType, id, title }) => ({
        kind: entityType,
        id: shortId(id),
        title: cleanLine(title),
      })),
      version: page.version,
    };
  },
});

export const writePageInput = {
  pageId: name().optional().describe("Write on this page. Leave it out for a new one"),
  dailyLog: day().optional().describe("Write in the daily log of this day"),
  title: line(200).optional().describe("For a new page, or to rename one"),
  text: markdown()
    .optional()
    .describe("Markdown. [[Title]] links to a page; [Title](b4work://item/<id>) links to an item"),
  replace: z
    .boolean()
    .optional()
    .describe(
      "true replaces the whole text of a page you have read. Otherwise yours goes below it",
    ),
  space: name().nullable().optional(),
  itemId: name().nullable().optional().describe("The item that the page belongs to"),
  expectedVersion: version().optional(),
};

export async function toWriteCommand(
  input: Input<typeof writePageInput>,
  names: Names,
  api: AgentApi,
) {
  const { pageId, dailyLog, title, replace, expectedVersion } = input;
  const values = {
    title,
    contentMd: input.text,
    spaceId: input.space ? (await names.findSpace(input.space)).space.id : input.space,
    linkedItemId: input.itemId ? await findItemId(api, input.itemId) : input.itemId,
  };
  const mode = input.text === undefined ? undefined : replace ? "replace" : "append";

  if (dailyLog !== undefined) {
    if (pageId || title || input.space || input.itemId) {
      throw new Error("A daily log only takes text, replace and expectedVersion.");
    }
    const payload = { dateKey: dailyLog, contentMd: input.text, mode, expectedVersion };
    return { commandId: "pages.upsert_daily_log", payload };
  }
  if (pageId !== undefined) {
    const { id } = await findPage(api, pageId);
    return { commandId: "pages.update", payload: { ...values, id, mode, expectedVersion } };
  }
  if (title === undefined)
    throw new Error("Give the new page a title, or say which page to write.");
  return { commandId: "pages.create", payload: values };
}

export const writePage = defineTool({
  name: "b4work_write_page",
  title: "Write a page",
  about:
    "Writes a new page, adds to a page or a daily log, or replaces its text. For notes, plans and results that are too long for a comment.",
  effect: "changes or adds",
  input: writePageInput,
  async run(input, { api, changes }) {
    const isNew = input.pageId === undefined && input.dailyLog === undefined;
    if (input.replace && input.text && !isNew && input.expectedVersion === undefined) {
      throw new Error(
        "To replace the text, read the page and give its version as expectedVersion. Someone may have written on it.",
      );
    }
    const names = await Names.load(api);
    const command = await toWriteCommand(input, names, api);
    const change = await changes.run<Page>(command);
    if (change.queued) {
      return { id: change.requestId, status: change.status, message: "Waits for approval." };
    }
    const { result, batchId } = change;
    return { ...describePage(result, names), version: result.version, batchId };
  },
});
