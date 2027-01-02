import {
  cleanLine,
  cleanText,
  extractMarkdownHeadings,
  extractMarkdownSection,
  type Page,
  type PageBacklinksResponse,
} from "@b4work/contracts";
import { z } from "zod";
import { type AgentApi, path } from "./api.ts";
import { expandItemMentionsForAgent, resolveMentionedItems, toLocalTime } from "./describe.ts";
import { findItemId, findPage, shortId } from "./ids.ts";
import { Names } from "./names.ts";
import { day, defineTool, type Input, line, markdown, name, version } from "./tool.ts";

const MAX_LINKS = 50;
const WIKI_LINK_DELIMITERS = /[#|[\]\r\n]/;

export function formatTextEditFeedback(textEdit?: { replacements: number; lines: string[] }) {
  if (!textEdit) return {};
  const changed = `${textEdit.replacements} ${textEdit.replacements === 1 ? "place" : "places"}`;
  const lines = textEdit.lines.map((entry) => cleanText(entry));
  return {
    changed,
    ...(lines.length === 1 ? { line: lines[0] } : lines.length > 1 ? { lines } : {}),
  };
}

function describePage(page: Page, names: Names) {
  const spaceName = names.spaceName(page.spaceId);
  const listName = page.listId ? names.listName(page.listId) : undefined;
  return {
    id: shortId(page.id),
    title: cleanLine(page.title),
    dailyLog: page.dateKey,
    space: spaceName ? cleanLine(spaceName) : undefined,
    list: listName ? cleanLine(listName) : undefined,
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
    offset: z.number().int().min(0).max(1_000_000).optional(),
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
  { pageId, dailyLog, space }: { pageId?: string; dailyLog?: string; space?: string | null },
  names?: Names,
): Promise<{ page: Page; names?: Names }> {
  if (pageId !== undefined && dailyLog === undefined) {
    if (space !== undefined) {
      throw new Error("Give space with dailyLog, not with pageId.");
    }
    return { page: await findPage(api, pageId), names };
  }
  if (pageId !== undefined || dailyLog === undefined) {
    throw new Error("Give either a pageId or the day of a dailyLog.");
  }
  const loadedNames = space ? (names ?? (await Names.load(api))) : names;
  const spaceEntry = space && loadedNames ? await loadedNames.findSpace(space) : undefined;
  const spaceId = spaceEntry ? spaceEntry.space.id : "null";
  const query = {
    kind: "daily_log",
    dateKey: dailyLog,
    spaceId,
    includeContent: true,
    limit: 1,
  };
  const { pages } = await api.get<{ pages: Page[] }>("/api/pages", query);
  if (pages[0]) return { page: pages[0], names: loadedNames };
  const where = spaceEntry ? ` in ${spaceEntry.space.name}` : "";
  throw new Error(`There is no daily log for ${dailyLog}${where} yet.`);
}

export async function readPage(api: AgentApi, pageId: string) {
  const page = await findPage(api, pageId);
  const [names, links, mentionedItems] = await Promise.all([
    Names.load(api),
    api.get<PageBacklinksResponse>(path`/api/pages/${page.id}/backlinks`),
    resolveMentionedItems(api, [page.contentMd]),
  ]);
  const linksTo = links.outgoing.flatMap(({ pageId: id, resolvedTitle }) =>
    id ? { id: shortId(id), title: resolvedTitle ? cleanLine(resolvedTitle) : resolvedTitle } : [],
  );
  const linkedFrom = links.backlinks.slice(0, MAX_LINKS).map(({ entityType, id, title }) => ({
    kind: entityType,
    id: shortId(id),
    title: cleanLine(title),
  }));
  return {
    ...describePage(page, names),
    text: cleanText(expandItemMentionsForAgent(page.contentMd, mentionedItems)),
    linksTo,
    linkedFrom,
    version: page.version,
  };
}

export const getPage = defineTool({
  name: "b4work_get_page",
  title: "Read a page",
  about:
    "Reads a page (or just its outline, a heading section, or a line range), and which pages and items link to it with [[its title]].",
  effect: "reads",
  input: {
    pageId: name().optional().describe("ID of the page, 6 characters or more"),
    dailyLog: day().optional().describe("Instead of an ID: the daily log of this day"),
    space: name()
      .nullable()
      .optional()
      .describe(
        "With dailyLog: Space name for a Space daily log, or null/omit for the workspace daily log",
      ),
    heading: line(200).optional().describe("Read only this heading and its section"),
    fromLine: z.number().int().min(1).optional().describe("Start reading at this 1-based line"),
    lines: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe("How many lines to return (200 by default when fromLine is given)"),
    outline: z
      .boolean()
      .optional()
      .describe("true returns only the page's headings and line numbers, without the text"),
  },
  async run(input, { api }) {
    if (
      input.outline &&
      (input.heading !== undefined || input.fromLine !== undefined || input.lines !== undefined)
    ) {
      throw new Error("Use outline on its own, without heading, fromLine or lines.");
    }
    if (
      input.heading !== undefined &&
      (input.fromLine !== undefined || input.lines !== undefined)
    ) {
      throw new Error("Use either heading, or fromLine and lines, not both.");
    }
    if (
      input.pageId !== undefined &&
      input.dailyLog === undefined &&
      input.space === undefined &&
      !input.outline &&
      input.heading === undefined &&
      input.fromLine === undefined &&
      input.lines === undefined
    ) {
      return readPage(api, input.pageId);
    }
    const { page, names: preloadedNames } = await findPageToRead(api, input);
    const [names, links] = await Promise.all([
      preloadedNames ?? Names.load(api),
      api.get<PageBacklinksResponse>(path`/api/pages/${page.id}/backlinks`),
    ]);
    const linksTo = links.outgoing.flatMap(({ pageId: id, resolvedTitle }) =>
      id
        ? { id: shortId(id), title: resolvedTitle ? cleanLine(resolvedTitle) : resolvedTitle }
        : [],
    );
    const linkedFrom = links.backlinks.slice(0, MAX_LINKS).map(({ entityType, id, title }) => ({
      kind: entityType,
      id: shortId(id),
      title: cleanLine(title),
    }));

    if (input.outline) {
      const normalized = page.contentMd.replaceAll("\r\n", "\n");
      const totalLines = normalized === "" ? 0 : normalized.split("\n").length;
      const headings = extractMarkdownHeadings(page.contentMd).map((h) => ({
        level: h.level,
        text: cleanLine(h.text),
        line: h.line,
      }));
      return {
        ...describePage(page, names),
        headings,
        totalLines,
        linksTo,
        linkedFrom,
        version: page.version,
      };
    }

    if (input.heading !== undefined) {
      const section = extractMarkdownSection(page.contentMd, input.heading);
      if (!section) {
        const available = extractMarkdownHeadings(page.contentMd);
        throw new Error(
          available.length > 0
            ? `No heading "${input.heading}" in "${page.title}". Headings: ${available
                .slice(0, 20)
                .map((h) => h.text)
                .join(", ")}.`
            : `"${page.title}" has no headings.`,
        );
      }
      const normalized = page.contentMd.replaceAll("\r\n", "\n");
      const totalLines = normalized === "" ? 0 : normalized.split("\n").length;
      const mentionedItems = await resolveMentionedItems(api, [section.text]);
      return {
        ...describePage(page, names),
        text: cleanText(expandItemMentionsForAgent(section.text, mentionedItems)),
        fromLine: section.startLine,
        toLine: section.endLine,
        totalLines,
        linksTo,
        linkedFrom,
        version: page.version,
      };
    }

    if (input.fromLine !== undefined || input.lines !== undefined) {
      const normalized = page.contentMd.replaceAll("\r\n", "\n");
      const allLines = normalized === "" ? [] : normalized.split("\n");
      const totalLines = allLines.length;
      const start = input.fromLine ?? 1;
      const count = input.lines ?? 200;
      const sliced = allLines.slice(start - 1, start - 1 + count);
      const sliceText = sliced.join("\n");
      const toLine =
        sliced.length > 0 ? start + sliced.length - 1 : Math.min(start - 1, totalLines);
      const nextFromLine =
        start - 1 + sliced.length < totalLines ? start + sliced.length : undefined;
      const mentionedItems = await resolveMentionedItems(api, [sliceText]);
      return {
        ...describePage(page, names),
        text: cleanText(expandItemMentionsForAgent(sliceText, mentionedItems)),
        fromLine: start,
        toLine,
        totalLines,
        nextFromLine,
        linksTo,
        linkedFrom,
        version: page.version,
      };
    }

    const mentionedItems = await resolveMentionedItems(api, [page.contentMd]);
    return {
      ...describePage(page, names),
      text: cleanText(expandItemMentionsForAgent(page.contentMd, mentionedItems)),
      linksTo,
      linkedFrom,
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
  find: markdown()
    .refine((v) => v.length > 0, "This is empty")
    .optional()
    .describe("Exact text to replace on the page, instead of sending the whole text"),
  replaceWith: markdown()
    .optional()
    .describe("What replaces find (use an empty string to remove it)"),
  everywhere: z
    .boolean()
    .optional()
    .describe("true replaces every match of find; otherwise find must match only once"),
  space: name()
    .nullable()
    .optional()
    .describe(
      "Space for a new page, moving a page, or a Space daily log (null/omit for outside of Spaces)",
    ),
  itemId: name().nullable().optional().describe("The item that the page belongs to"),
  expectedVersion: version().optional(),
};

export async function toWriteCommand(
  input: Input<typeof writePageInput>,
  names: Names,
  api: AgentApi,
) {
  const { pageId, dailyLog, title, replace, find, replaceWith, everywhere, expectedVersion } =
    input;
  const hasFind = find !== undefined;
  const hasReplaceWith = replaceWith !== undefined;
  const hasTargeted = hasFind || hasReplaceWith || everywhere !== undefined;
  if (hasFind && !hasReplaceWith) {
    throw new Error("Give replaceWith alongside find (use an empty string to remove it).");
  }
  if (!hasFind && hasReplaceWith) {
    throw new Error("Give find alongside replaceWith.");
  }
  if (everywhere !== undefined && !hasFind) {
    throw new Error("everywhere only works together with find and replaceWith.");
  }
  if (hasTargeted && (input.text !== undefined || replace !== undefined)) {
    throw new Error("Use either find and replaceWith, or text, not both.");
  }
  const isNew = pageId === undefined && dailyLog === undefined;
  if (hasTargeted && isNew) {
    throw new Error("Give pageId or dailyLog to use find and replaceWith.");
  }
  if (replace && input.text !== undefined && !isNew && expectedVersion === undefined) {
    throw new Error(
      "To replace the text, read the page and give its version as expectedVersion. Someone may have written on it.",
    );
  }

  const mode = input.text === undefined ? undefined : replace ? "replace" : "append";

  if (dailyLog !== undefined) {
    if (pageId !== undefined || title !== undefined || input.itemId !== undefined) {
      throw new Error(
        "A daily log only takes space, text, replace, find, replaceWith, everywhere and expectedVersion.",
      );
    }
    const spaceId = input.space ? (await names.findSpace(input.space)).space.id : null;
    const payload = {
      dateKey: dailyLog,
      ...(spaceId !== null ? { spaceId } : {}),
      contentMd: input.text,
      mode,
      find,
      replaceWith,
      everywhere,
      expectedVersion,
    };
    return { commandId: "pages.upsert_daily_log", payload };
  }

  const values = {
    title,
    contentMd: input.text,
    spaceId: input.space ? (await names.findSpace(input.space)).space.id : input.space,
    linkedItemId: input.itemId ? await findItemId(api, input.itemId) : input.itemId,
  };
  if (pageId !== undefined) {
    const existing = await findPage(api, pageId);
    const isRename = title !== undefined && title.trim() !== existing.title.trim();
    const canRefactorLinks = isRename && !WIKI_LINK_DELIMITERS.test(title.trim());
    return {
      commandId: "pages.update",
      payload: {
        ...values,
        id: existing.id,
        mode,
        find,
        replaceWith,
        everywhere,
        expectedVersion,
        ...(canRefactorLinks ? { refactorWikiLinks: true } : {}),
      },
    };
  }
  if (title === undefined)
    throw new Error("Give the new page a title, or say which page to write.");
  return { commandId: "pages.create", payload: values };
}

export const writePage = defineTool({
  name: "b4work_write_page",
  title: "Write a page",
  about:
    "Writes a new page, adds to a page or a daily log, edits a part with find and replaceWith, or replaces its text. For notes, plans and results that are too long for a comment.",
  effect: "changes or adds",
  input: writePageInput,
  async run(input, { api, changes }) {
    const names = await Names.load(api);
    const command = await toWriteCommand(input, names, api);
    let delimiterSkippedLinks = 0;
    if (
      command.commandId === "pages.update" &&
      input.title !== undefined &&
      WIKI_LINK_DELIMITERS.test(input.title.trim()) &&
      "id" in command.payload &&
      typeof command.payload.id === "string"
    ) {
      const existing = await findPage(api, command.payload.id);
      if (input.title.trim() !== existing.title.trim()) {
        const links = await api.get<PageBacklinksResponse>(
          path`/api/pages/${existing.id}/backlinks`,
        );
        delimiterSkippedLinks = links.backlinks.length;
      }
    }
    const change = await changes.run<Page>(command);
    if (change.queued) {
      return { id: change.requestId, status: change.status, message: "Waits for approval." };
    }
    const { result, batchId, effects } = change;
    const linksUpdated = {
      pages: effects?.refactoredPages || undefined,
      items: effects?.refactoredItems || undefined,
      comments: effects?.refactoredComments || undefined,
      templates: effects?.refactoredTemplates || undefined,
      spaceInstructions: effects?.refactoredInstructions || undefined,
    };
    const hasLinksUpdated = Object.values(linksUpdated).some((count) => count !== undefined);
    const linksLeftUntouched = delimiterSkippedLinks;
    const noteParts: string[] = [];
    if (delimiterSkippedLinks > 0) {
      noteParts.push(
        "Links to the old title were left untouched because the new title contains #, |, [, or ].",
      );
    }
    return {
      ...describePage(result, names),
      ...formatTextEditFeedback(effects?.textEdit),
      ...(hasLinksUpdated ? { linksUpdated } : {}),
      ...(linksLeftUntouched > 0 ? { linksLeftUntouched } : {}),
      ...(noteParts.length > 0 ? { note: noteParts.join(" ") } : {}),
      version: result.version,
      batchId,
    };
  },
});
