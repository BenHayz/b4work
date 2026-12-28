import { stripTrackingParams, validateItemLinkUrl } from "@b4work/contracts/itemLinks";
import { cleanLine } from "@b4work/contracts/text";
import { hasFiles } from "./files.ts";

export interface DroppedLink {
  url: string;
  title?: string;
}

/** Whether a drag event carries a web link (and not local files). */
export function hasDraggedUrl(data: DataTransfer | null): boolean {
  if (!data || hasFiles(data)) return false;
  const types = [...data.types];
  return types.includes("text/uri-list") || types.includes("text/x-moz-url");
}

function isSameOriginUrl(url: string, currentOrigin: string | undefined): boolean {
  if (!currentOrigin) return false;
  try {
    return new URL(url).origin === currentOrigin;
  } catch {
    return false;
  }
}

function parseLinkFromHtml(html: string): { url?: string; title?: string } {
  if (!html.trim()) return {};
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const anchor = doc.querySelector("a[href]");
    if (!anchor) return {};
    const href = anchor.getAttribute("href")?.trim();
    const text = cleanLine(anchor.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim();
    return {
      ...(href ? { url: href } : {}),
      ...(text ? { title: text } : {}),
    };
  } catch {
    return {};
  }
}

function firstUriFromList(uriList: string): string | undefined {
  for (const rawLine of uriList.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    return line;
  }
  return undefined;
}

/**
 * Reads a dropped external `http(s)://` link (and optional anchor title) from a browser drop event.
 * Rejects non-web schemes (`javascript:`, `file:`, etc.), local file drops, and same-origin B4Work
 * links so dragging an internal navigation link never creates an accidental item.
 */
export function readDroppedUrl(
  data: DataTransfer | null,
  currentOrigin = typeof window !== "undefined" ? window.location.origin : undefined,
): DroppedLink | null {
  if (!data || hasFiles(data)) return null;

  let rawUrl: string | undefined;
  let title: string | undefined;

  const moz = data.getData("text/x-moz-url").trim();
  if (moz) {
    const [mozUrl, mozTitle] = moz.split(/\r?\n/);
    if (mozUrl?.trim()) rawUrl = mozUrl.trim();
    const cleanedTitle = cleanLine(mozTitle ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleanedTitle) title = cleanedTitle;
  }

  const fromHtml = parseLinkFromHtml(data.getData("text/html"));
  if (!rawUrl && fromHtml.url) rawUrl = fromHtml.url;
  if (!title && fromHtml.title) title = fromHtml.title;

  if (!rawUrl) {
    rawUrl = firstUriFromList(data.getData("text/uri-list"));
  }

  if (!rawUrl) {
    const plain = data.getData("text/plain").trim();
    if (plain && !/\s/.test(plain)) rawUrl = plain;
  }

  if (!rawUrl) return null;
  const checked = validateItemLinkUrl(stripTrackingParams(rawUrl));
  if (!checked.ok) return null;
  if (isSameOriginUrl(checked.url, currentOrigin)) return null;

  // Don't repeat the raw URL as the title — callers fall back to `shortAddress(url)`
  const cleanTitle =
    title && title !== rawUrl && title !== checked.url ? title.slice(0, 240) : undefined;
  return {
    url: checked.url,
    ...(cleanTitle ? { title: cleanTitle } : {}),
  };
}
