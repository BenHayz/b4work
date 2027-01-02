import type { Item, Page } from "@b4work/contracts";
import type { AgentApi } from "./api.ts";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Enough of an ID to find what it belongs to. The rest of it is long and says nothing. */
export function shortId(id: string): string {
  return UUID.test(id) ? id.slice(0, 8) : id;
}

/** Short IDs for completion values, falling back to full IDs only if two entries share a prefix. */
export function uniqueShortIds(entries: ReadonlyArray<{ id: string }>): string[] {
  const counts = new Map<string, number>();
  for (const { id } of entries) {
    const short = shortId(id);
    counts.set(short, (counts.get(short) ?? 0) + 1);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const { id } of entries) {
    const short = shortId(id);
    const value = (counts.get(short) ?? 0) > 1 ? id : short;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** Whether an agent means this ID. It may leave out the end, but has to give 6 characters. */
export function isId(id: string, given: string): boolean {
  const start = given.trim().toLowerCase();
  return id === given || (start.length >= 6 && id.startsWith(start));
}

export function findItem(api: AgentApi, given: string): Promise<Item> {
  return findById("item", given, async (idPrefix) => {
    const query = { idPrefix, includeCompleted: true, includeArchived: true, limit: 5 };
    return (await api.get<{ items: Item[] }>("/api/items", query)).items;
  });
}

export function findPage(api: AgentApi, given: string): Promise<Page> {
  return findById("page", given, async (idPrefix) => {
    const query = { idPrefix, includeContent: true, limit: 5 };
    return (await api.get<{ pages: Page[] }>("/api/pages", query)).pages;
  });
}

export async function findItemId(api: AgentApi, given: string): Promise<string> {
  return (await findItem(api, given)).id;
}

async function findById<T extends { id: string; title: string }>(
  kind: "item" | "page",
  given: string,
  search: (idPrefix: string) => Promise<readonly T[]>,
): Promise<T> {
  const start = given.trim().toLowerCase();
  if (!/^[0-9a-f-]{6,36}$/.test(start)) {
    throw new Error(`"${given}" isn't an ID. You can find the ${kind} with b4work_search.`);
  }
  const found = await search(start);
  const [match, another] = found;
  if (!match) throw new Error(`There is no ${kind} with the ID ${start}.`);
  if (another) {
    const list = found.map(({ id, title }) => `${id} ("${title}")`).join(", ");
    throw new Error(`Several IDs start with ${start}: ${list}. Use more of the one you mean.`);
  }
  return match;
}
