import type { Item } from "@b4work/contracts";
import { readFileAddress } from "@b4work/contracts/files";
import { parseItemMentionHref } from "@b4work/contracts/itemMentions";
import { extractMarkdownChecklists, wikiLinkAt } from "@b4work/contracts/wikiLinks";
import { Marked } from "marked";
import { ITEM_MENTION_RE } from "../editor/markdown/document.ts";
import {
  externalPictureSite,
  fileLinkAttributes,
  isAllowedLinkHref,
  isInternalPictureUrl,
  missingPicture,
  scrubUrlControlChars,
} from "./files.ts";
import { createGuardedEmStrongTokenizer } from "./markedGuards.ts";
import { mentionLabel } from "./mentions.ts";

/** Texts longer than this show their beginning first in previews, with a "Show all" button. */
export const MARKDOWN_PREVIEW_LONG_THRESHOLD = 50_000;
/** Initial slice rendered before clicking "Show all" on very long texts. */
export const MARKDOWN_PREVIEW_INITIAL_CHARS = 25_000;
/** Plain-language notice shown when Markdown formatting fails and raw text is displayed instead. */
export const MARKDOWN_FORMAT_FALLBACK_NOTICE = "This text can't be shown with its formatting.";

/*
 * Turns Markdown into HTML that is safe to show, whoever wrote it. Only known tags and attributes
 * get through, and what B4Work adds itself, such as checkboxes, comes in after that.
 */

interface MarkedTokenLike {
  type?: string;
  raw?: string;
  text?: string;
  tokens?: MarkedTokenLike[];
}

const CALLOUT_HEADER_RE = /^[ \t]*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+(.*)|[ \t]*)$/i;

function isCalloutBlockquoteToken(tok: MarkedTokenLike): boolean {
  const inner = Array.isArray(tok.tokens) ? tok.tokens.find((t) => t.type !== "space") : undefined;
  if (inner?.type !== "paragraph") return false;
  const firstInline = Array.isArray(inner.tokens) ? inner.tokens[0] : undefined;
  if (firstInline?.type !== "text") return false;
  const firstLine = (firstInline.raw ?? firstInline.text ?? "").split("\n")[0] ?? "";
  return CALLOUT_HEADER_RE.test(firstLine);
}

const PREVIEW_DROP_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "svg",
  "math",
  "template",
  "noscript",
  "textarea",
  "title",
  "head",
  "link",
  "meta",
  "base",
  "form",
  "input",
  "select",
  "option",
  "button",
  "audio",
  "video",
  "source",
  "track",
  "canvas",
  "portal",
  "dialog",
  "marquee",
]);

const PREVIEW_ALLOWED_TAGS = new Set([
  "p",
  "br",
  "hr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "strong",
  "b",
  "em",
  "i",
  "del",
  "s",
  "u",
  "mark",
  "sub",
  "sup",
  "code",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "a",
  "img",
  "span",
  "div",
  "dl",
  "dt",
  "dd",
  "kbd",
  "abbr",
  "details",
  "summary",
]);

const WIKI_LINK_SKIP_ANCESTORS = new Set(["code", "pre", "a", "kbd", "button"]);
const SAFE_RASTER_DATA_URI_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;
const TRUSTED_GUIDE_LINK_RE = /^(?:\.\/)?[a-z0-9-]+\.md(?:#[^\s#]+)?$/i;

function isSafePreviewHref(
  raw: string,
  allowGuideLinks = false,
): { safe: boolean; normalized: string; external: boolean } {
  const normalized = scrubUrlControlChars(raw);
  if (isAllowedLinkHref(normalized)) {
    const external = /^(?:https?:|mailto:|tel:)/i.test(normalized);
    return { safe: true, normalized, external };
  }
  if (allowGuideLinks && TRUSTED_GUIDE_LINK_RE.test(normalized)) {
    return { safe: true, normalized, external: false };
  }
  return { safe: false, normalized: "", external: false };
}

type PreviewImgSrc =
  | { kind: "file" | "remote" | "data"; normalized: string }
  | { kind: "blocked_internal" | "unsafe"; normalized: "" };

function isSafePreviewImgSrc(raw: string): PreviewImgSrc {
  const normalized = scrubUrlControlChars(raw);
  const slashNormalized = normalized.replace(/\\/g, "/");
  if (!normalized || slashNormalized.startsWith("//")) {
    return { kind: "unsafe", normalized: "" };
  }
  if (SAFE_RASTER_DATA_URI_RE.test(normalized)) {
    return { kind: "data", normalized };
  }
  if (readFileAddress(normalized) !== null) {
    return { kind: "file", normalized };
  }
  if (/^https?:\/\//i.test(normalized)) {
    const bracketDecoded = normalized.replace(/^(https?:\/\/)%5b([0-9a-f:.]+)%5d/i, "$1[$2]");
    if (externalPictureSite(bracketDecoded) !== null) {
      return { kind: "remote", normalized: bracketDecoded };
    }
    // Same-origin, loopback, or private/LAN http(s) URL (not a valid `/files/...` path)
    if (!/^https?:\/\/[/\\]/i.test(bracketDecoded)) {
      try {
        const url = new URL(bracketDecoded);
        if ((url.protocol === "http:" || url.protocol === "https:") && isInternalPictureUrl(url)) {
          return { kind: "blocked_internal", normalized: "" };
        }
      } catch {
        // Malformed URL falls through to unsafe
      }
    }
    return { kind: "unsafe", normalized: "" };
  }
  // Reject any other scheme (javascript:, data:image/svg+xml, file:, blob:, vbscript:, etc.)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(normalized)) {
    return { kind: "unsafe", normalized: "" };
  }
  // Any other relative/internal address outside `/files/...` (e.g. `/api/export?format=json`,
  // `/files/../api/export`) must not be fetched by the browser.
  return { kind: "blocked_internal", normalized: "" };
}

function sanitizePreviewNode(
  node: Node,
  outDoc: Document,
  gfmCheckMarker: string,
  linkRemoteImages: boolean,
  allowGuideLinks: boolean,
): Node | null {
  if (node.nodeType === Node.TEXT_NODE) {
    return outDoc.createTextNode(node.textContent ?? "");
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    // Drop comments, processing instructions, etc.
    return null;
  }

  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  // Only checkboxes of real checklists carry the marker. Those in raw HTML are dropped below, since
  // ticking one could not change the text.
  if (tag === "span" && gfmCheckMarker && el.getAttribute("data-bh-gfm-check") === gfmCheckMarker) {
    const box = outDoc.createElement("input");
    box.setAttribute("type", "checkbox");
    box.setAttribute("disabled", "");
    if (el.getAttribute("data-checked") === "1") box.setAttribute("checked", "");
    return box;
  }

  if (PREVIEW_DROP_TAGS.has(tag)) {
    return null;
  }

  if (!PREVIEW_ALLOWED_TAGS.has(tag)) {
    // Unwrap unknown non-dangerous wrapper tags into a fragment of their sanitized children
    const frag = outDoc.createDocumentFragment();
    for (const child of Array.from(el.childNodes)) {
      const cleanChild = sanitizePreviewNode(
        child,
        outDoc,
        gfmCheckMarker,
        linkRemoteImages,
        allowGuideLinks,
      );
      if (cleanChild) frag.appendChild(cleanChild);
    }
    return frag;
  }

  if (tag === "img") {
    const rawSrc = el.getAttribute("src") ?? "";
    const checkedSrc = isSafePreviewImgSrc(rawSrc);
    if (checkedSrc.kind === "unsafe") return null;
    const alt = el.getAttribute("alt");
    if (checkedSrc.kind === "blocked_internal") {
      const note = outDoc.createElement("span");
      note.textContent = missingPicture("", alt ?? "");
      const frame = outDoc.createElement("span");
      frame.setAttribute("class", "picture");
      frame.appendChild(note);
      return frame;
    }
    if (linkRemoteImages && checkedSrc.kind === "remote") {
      const label = alt || checkedSrc.normalized;
      if (el.closest("a")) return outDoc.createTextNode(label);
      const link = outDoc.createElement("a");
      link.setAttribute("href", checkedSrc.normalized);
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer nofollow");
      link.textContent = label;
      return link;
    }
    const cleanImg = outDoc.createElement("img");
    cleanImg.setAttribute("src", checkedSrc.normalized);
    if (alt !== null) cleanImg.setAttribute("alt", alt);
    const title = el.getAttribute("title");
    if (title !== null) cleanImg.setAttribute("title", title);
    cleanImg.setAttribute("loading", "lazy");
    cleanImg.setAttribute("referrerpolicy", "no-referrer");
    return cleanImg;
  }

  const clean = outDoc.createElement(tag);

  if (tag === "a") {
    const rawHref = el.getAttribute("href");
    if (rawHref) {
      const mentionId = parseItemMentionHref(rawHref);
      if (mentionId && gfmCheckMarker) {
        clean.setAttribute("data-bh-item-mention", gfmCheckMarker);
        clean.setAttribute("data-bh-item-id", mentionId);
      } else {
        const checkedHref = isSafePreviewHref(rawHref, allowGuideLinks);
        if (!checkedHref.safe) {
          const frag = outDoc.createDocumentFragment();
          for (const child of Array.from(el.childNodes)) {
            const cleanChild = sanitizePreviewNode(
              child,
              outDoc,
              gfmCheckMarker,
              linkRemoteImages,
              allowGuideLinks,
            );
            if (cleanChild) frag.appendChild(cleanChild);
          }
          return frag;
        }
        clean.setAttribute("href", checkedHref.normalized);
        if (checkedHref.external) {
          clean.setAttribute("target", "_blank");
          clean.setAttribute("rel", "noopener noreferrer nofollow");
        }
        for (const [name, value] of Object.entries(fileLinkAttributes(checkedHref.normalized))) {
          clean.setAttribute(name, value);
        }
      }
    }
    const title = el.getAttribute("title");
    if (title !== null) clean.setAttribute("title", title);
  } else if (tag === "th" || tag === "td") {
    const rawAlign =
      el.getAttribute("align") ??
      el.getAttribute("style")?.match(/text-align\s*:\s*(left|center|right)/i)?.[1] ??
      null;
    if (rawAlign && /^(?:left|center|right)$/i.test(rawAlign)) {
      clean.setAttribute("align", rawAlign.toLowerCase());
    }
    const colspan = Number.parseInt(el.getAttribute("colspan") ?? "", 10);
    if (Number.isInteger(colspan) && colspan >= 2 && colspan <= 20) {
      clean.setAttribute("colspan", String(colspan));
    }
    const rowspan = Number.parseInt(el.getAttribute("rowspan") ?? "", 10);
    if (Number.isInteger(rowspan) && rowspan >= 2 && rowspan <= 20) {
      clean.setAttribute("rowspan", String(rowspan));
    }
  } else if (tag === "ol") {
    const start = Number.parseInt(el.getAttribute("start") ?? "", 10);
    if (Number.isInteger(start) && start >= 1 && start <= 10000) {
      clean.setAttribute("start", String(start));
    }
  } else if (tag === "code") {
    const lang = el.getAttribute("class")?.match(/\b(language-[a-z0-9_-]{1,32})\b/i)?.[1];
    if (lang) clean.setAttribute("class", lang);
  } else if (tag === "details") {
    if (el.hasAttribute("open")) clean.setAttribute("open", "");
  } else if (
    tag === "blockquote" &&
    gfmCheckMarker &&
    el.getAttribute("data-bh-callout-ok") === gfmCheckMarker
  ) {
    clean.setAttribute("data-bh-callout-ok", gfmCheckMarker);
  }

  for (const child of Array.from(el.childNodes)) {
    const cleanChild = sanitizePreviewNode(
      child,
      outDoc,
      gfmCheckMarker,
      linkRemoteImages,
      allowGuideLinks,
    );
    if (cleanChild) clean.appendChild(cleanChild);
  }
  if (tag === "table") {
    // A wide table scrolls by itself
    const wrapper = outDoc.createElement("div");
    wrapper.setAttribute("class", "tableWrapper");
    wrapper.appendChild(clean);
    return wrapper;
  }
  return clean;
}

function hydratePreviewWikiLinks(container: HTMLElement, doc: Document): void {
  const textNodes: Text[] = [];
  const walk = (node: Node, insideSkipped: boolean) => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!insideSkipped && node.textContent && node.textContent.includes("[[")) {
        textNodes.push(node as Text);
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();
    const skip =
      insideSkipped || WIKI_LINK_SKIP_ANCESTORS.has(tag) || el.classList.contains("picture");
    for (const child of Array.from(node.childNodes)) {
      walk(child, skip);
    }
  };
  walk(container, false);

  for (const textNode of textNodes) {
    const text = textNode.textContent ?? "";
    const parts: (string | Node)[] = [];
    let start = 0;
    for (let place = text.indexOf("[["); place >= 0; place = text.indexOf("[[", place)) {
      const link = wikiLinkAt(text.slice(place));
      if (!link) {
        place += 1;
        continue;
      }
      const button = doc.createElement("button");
      button.setAttribute("type", "button");
      button.setAttribute("data-page", link.target.trim());
      button.textContent = link.alias ?? link.target;
      parts.push(text.slice(start, place), button);
      place += link.raw.length;
      start = place;
    }
    if (parts.length > 0) textNode.replaceWith(...parts, text.slice(start));
  }
}

/** Pictures of this app open in a larger view, also with the keyboard. */
function hydrateOwnPictures(container: HTMLElement, doc: Document): void {
  for (const picture of container.querySelectorAll("img")) {
    if (!readFileAddress(picture.getAttribute("src") ?? "") || picture.closest("a, summary")) {
      continue;
    }
    const button = doc.createElement("button");
    button.setAttribute("type", "button");
    button.setAttribute("data-picture", "");
    button.setAttribute("title", "Open the picture");
    picture.replaceWith(button);
    button.append(picture);
  }
}

/** Text of a line excluding any item mention chips/links so a mention's own title doesn't match itself. */
function surroundingLineText(line: Element | null, marker: string): string {
  if (!line) return "";
  let out = "";
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? "";
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    // Stop at nested lists inside an <li>
    if (el !== line && (tag === "ul" || tag === "ol")) return;
    if (tag === "button" && el.hasAttribute("data-item")) return;
    if (tag === "a" && el.getAttribute("data-bh-item-mention") === marker) return;
    if (tag === "code" && !el.closest("pre, a") && ITEM_MENTION_RE.test(el.textContent ?? "")) {
      return;
    }
    for (const child of Array.from(el.childNodes)) walk(child);
  };
  walk(line);
  return out.replace(/\s+/g, " ").trim();
}

function hydrateMentionedItems(
  container: HTMLElement,
  doc: Document,
  marker: string,
  mentionedItem: (id: string) => Item | null | undefined,
): void {
  const buildButton = (
    id: string,
    embeddedLabel: string | null,
    hostEl: Element,
  ): HTMLButtonElement => {
    const item = mentionedItem(id);
    const line = hostEl.closest("p, li, td, th, h1, h2, h3, h4, h5, h6, summary");
    const lineText = surroundingLineText(line, marker);
    const label = mentionLabel(item, lineText, embeddedLabel);
    const button = doc.createElement("button");
    button.setAttribute("type", "button");
    button.setAttribute("data-item", item?.id ?? id);
    button.setAttribute("data-mention-id", id.toLowerCase());
    if (item) button.setAttribute("title", `Open “${item.title}”`);
    else {
      button.setAttribute("disabled", "");
      if (item === null) button.setAttribute("title", label);
    }
    if (item?.completedAt) button.setAttribute("data-done", "");
    button.textContent = label;
    return button;
  };

  for (const link of Array.from(container.querySelectorAll("a"))) {
    if (link.getAttribute("data-bh-item-mention") !== marker) continue;
    const id = link.getAttribute("data-bh-item-id") ?? "";
    if (!id) continue;
    const embeddedLabel = link.textContent?.replace(/\s+/g, " ").trim() || null;
    link.replaceWith(buildButton(id, embeddedLabel, link));
  }

  for (const code of Array.from(container.querySelectorAll("code"))) {
    const id = ITEM_MENTION_RE.exec(code.textContent ?? "")?.[1];
    if (!id || code.closest("pre, a")) continue;
    code.replaceWith(buildButton(id, null, code));
  }
}

/** Strips internal mention markers when preview is rendered without live item hydration. */
function stripUnresolvedMentionMarkers(
  container: HTMLElement,
  doc: Document,
  marker: string,
): void {
  for (const link of Array.from(container.querySelectorAll("a"))) {
    if (link.getAttribute("data-bh-item-mention") !== marker) continue;
    const span = doc.createElement("span");
    span.textContent = link.textContent ?? "";
    link.replaceWith(span);
  }
}

/**
 * Keeps checklist checkboxes aligned with the live completion state of a line's single linked item.
 * Runs AFTER `hydrateInteractiveChecklists` so Markdown line matching stays exact.
 */
function hydrateLinkedChecklistBoxes(
  container: HTMLElement,
  mentionedItem: (id: string) => Item | null | undefined,
): void {
  for (const li of Array.from(container.querySelectorAll("li"))) {
    const box = Array.from(li.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).find(
      (input) => input.closest("li") === li,
    );
    if (!box) continue;
    const scope = box.parentElement ?? li;
    const mentions: HTMLElement[] = [];
    for (const child of Array.from(scope.childNodes)) {
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as HTMLElement;
      const tag = el.tagName.toLowerCase();
      if (tag === "br" || tag === "ul" || tag === "ol" || tag === "p" || tag === "div") break;
      if (tag === "button" && el.hasAttribute("data-mention-id")) {
        mentions.push(el);
      } else {
        for (const nested of Array.from(
          el.querySelectorAll<HTMLElement>("button[data-mention-id]"),
        )) {
          mentions.push(nested);
        }
      }
    }
    if (mentions.length !== 1) continue;
    const mentionId = mentions[0]?.getAttribute("data-mention-id");
    if (!mentionId) continue;
    const item = mentionedItem(mentionId);
    if (!item) continue;
    if (item.completedAt) box.setAttribute("checked", "");
    else box.removeAttribute("checked");
    box.setAttribute("data-linked-item-id", item.id);
    box.setAttribute("data-linked-mention-id", mentionId);
  }
}

export interface PreviewRenderOptions {
  /** Lets people tick checkboxes. Each one says which line of the Markdown it belongs to. */
  interactiveChecklists?: boolean;
  /** Turn `[[Page]]` into buttons. On by default. */
  wikiLinks?: boolean;
  /** Turn `task:1234abcd` between backticks into a button, with what is known about the item. */
  mentionedItem?: (id: string) => Item | null | undefined;
  /**
   * Show pictures on other sites as links. Loading one tells that site you opened the text, and
   * its address can carry data out, which matters for text that agents and emails wrote.
   */
  linkRemoteImages?: boolean;
  /**
   * Allow relative `*.md` cross-links for trusted, bundled offline Help guide documents only.
   * Never enable on user-, agent-, email-, or external-authored Markdown.
   */
  allowGuideLinks?: boolean;
}

function hydrateInteractiveChecklists(container: HTMLElement, markdown: string): void {
  const checklistItems = extractMarkdownChecklists(markdown);
  if (checklistItems.length === 0) return;

  const boxes = Array.from(container.querySelectorAll("input"));
  // If the two ways of reading the text find different checkboxes, a tick could end up elsewhere
  const isSame =
    boxes.length === checklistItems.length &&
    boxes.every((box, index) => box.hasAttribute("checked") === checklistItems[index]?.checked);
  if (!isSame) return;

  boxes.forEach((box, index) => {
    const item = checklistItems[index];
    if (!item) return;
    box.removeAttribute("disabled");
    box.setAttribute("data-check-line", String(item.line));
    box.setAttribute("aria-label", item.text.slice(0, 60) || `Line ${item.line}`);
  });
}

const CALLOUT_ALLOWED_TITLE_INLINE_TAGS = new Set([
  "strong",
  "b",
  "em",
  "i",
  "code",
  "del",
  "s",
  "u",
  "mark",
  "kbd",
  "a",
  "span",
]);

/**
 * Strictly post-sanitization GFM/Obsidian callout hydration (`> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION]`).
 * Runs AFTER `sanitizePreviewNode` (which strips all raw `class` attributes and unsafe elements/URLs)
 * and BEFORE wiki-link & checklist hydration so links and interactive checkboxes work inside callouts.
 */
function hydratePreviewCallouts(
  container: HTMLElement,
  doc: Document,
  calloutMarker: string,
): void {
  const quotes = Array.from(container.querySelectorAll("blockquote")).reverse();
  for (const bq of quotes) {
    const isVerifiedCallout = bq.getAttribute("data-bh-callout-ok") === calloutMarker;
    bq.removeAttribute("data-bh-callout-ok");
    if (!isVerifiedCallout) continue;
    const firstEl = Array.from(bq.children).find(
      (el) => el.textContent?.trim() || el.children.length > 0,
    );
    if (firstEl?.tagName.toLowerCase() !== "p") continue;

    // Require a direct TEXT_NODE first child so inline code (`> `[!NOTE]``) is never treated as a callout
    const firstNode = firstEl.firstChild;
    if (!firstNode || firstNode.nodeType !== Node.TEXT_NODE) continue;

    const rawText = firstNode.textContent ?? "";
    const newlineIdx = rawText.indexOf("\n");
    const firstLineText = newlineIdx === -1 ? rawText : rawText.slice(0, newlineIdx);
    const match = CALLOUT_HEADER_RE.exec(firstLineText);
    if (!match?.[1]) continue;

    const titleStartText = (match[2] ?? "").trimStart();

    // Collect already-sanitized inline title nodes before the first line break (<br> or \n)
    const titleFragment = doc.createDocumentFragment();
    if (titleStartText.length > 0) {
      titleFragment.appendChild(doc.createTextNode(titleStartText));
    }

    if (newlineIdx !== -1) {
      // Text node itself had a newline after the callout header; remaining lines belong to body!
      const afterNl = rawText.slice(newlineIdx + 1);
      if (afterNl.length > 0) {
        firstNode.textContent = afterNl;
      } else {
        firstNode.remove();
      }
    } else {
      firstNode.remove();
      // Consume remaining sibling nodes in first <p> up to the first <br> (or end of <p>) as custom title
      while (firstEl.firstChild) {
        const cur = firstEl.firstChild;
        if (cur.nodeType === Node.ELEMENT_NODE) {
          const tag = (cur as HTMLElement).tagName.toLowerCase();
          if (tag === "br") {
            cur.remove();
            break;
          }
          if (
            CALLOUT_ALLOWED_TITLE_INLINE_TAGS.has(tag) &&
            !(tag === "span" && (cur as HTMLElement).classList.contains("picture"))
          ) {
            titleFragment.appendChild(cur);
            continue;
          }
          // Drop disallowed/non-inline elements (e.g. <img>) from header title
          cur.remove();
          continue;
        }
        if (cur.nodeType === Node.TEXT_NODE) {
          const txt = cur.textContent ?? "";
          const nl = txt.indexOf("\n");
          if (nl !== -1) {
            const before = txt.slice(0, nl);
            const after = txt.slice(nl + 1);
            if (before) titleFragment.appendChild(doc.createTextNode(before));
            if (after) cur.textContent = after;
            else cur.remove();
            break;
          }
          titleFragment.appendChild(cur);
          continue;
        }
        cur.remove();
      }
    }

    // Remove leading <br> or empty whitespace-only first <p> so body stays crisp
    while (
      firstEl.firstChild &&
      firstEl.firstChild.nodeType === Node.ELEMENT_NODE &&
      (firstEl.firstChild as HTMLElement).tagName.toLowerCase() === "br"
    ) {
      firstEl.firstChild.remove();
    }
    const firstElHasContent =
      Boolean(firstEl.textContent?.trim()) ||
      firstEl.querySelector("img, input, button, span[data-bh-gfm-check]") !== null;
    if (!firstElHasContent) {
      firstEl.remove();
    }

    const wrapper = doc.createElement("div");
    wrapper.setAttribute("data-callout", match[1].toLowerCase());
    wrapper.setAttribute("role", "note");
    // While it is empty, the styles show the name of the kind here
    const title = doc.createElement("p");
    title.setAttribute("data-callout-title", "");
    if (titleFragment.textContent?.trim()) title.appendChild(titleFragment);
    wrapper.append(title, ...bq.childNodes);
    bq.replaceWith(wrapper);
  }
}

const AUTO_DIR_TOP_LEVEL_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "ul",
  "ol",
  "dl",
  "details",
]);

/**
 * Sets `dir="auto"` on top-level rendered blocks so Arabic/Hebrew paragraphs, headings, lists,
 * checklists, blockquotes, callouts, and tables automatically flip to RTL (including bullets,
 * numbers, checkboxes, and blockquote bars). Nested elements are intentionally left without `dir`
 * because the HTML spec makes `dir="auto"` skip descendants that carry any `dir` attribute.
 */
function hydrateAutoDirection(container: HTMLElement): void {
  for (const child of Array.from(container.children)) {
    const tag = child.tagName.toLowerCase();
    if (
      AUTO_DIR_TOP_LEVEL_TAGS.has(tag) ||
      (tag === "div" &&
        (child.hasAttribute("data-callout") || child.classList.contains("tableWrapper")))
    ) {
      child.setAttribute("dir", "auto");
    }
  }
}

function closeUnclosedCodeFence(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;
  let activeBqPrefix = "";
  let activeBqCount = 0;

  for (const line of lines) {
    let idx = 0;
    let bqCount = 0;
    const len = line.length;
    while (idx < len) {
      let sp = 0;
      while (sp < 3 && idx + sp < len && line.charCodeAt(idx + sp) === 32) sp += 1;
      if (idx + sp < len && line.charCodeAt(idx + sp) === 62) {
        bqCount += 1;
        idx += sp + 1;
        if (idx < len && line.charCodeAt(idx) === 32) idx += 1;
      } else {
        break;
      }
    }
    const rest = idx === 0 ? line : line.slice(idx);

    if (activeFenceChar !== null) {
      if (bqCount < activeBqCount) {
        activeFenceChar = null;
        activeFenceLen = 0;
        activeBqPrefix = "";
        activeBqCount = 0;
      } else {
        const closeRe = new RegExp(`^[ ]{0,3}${activeFenceChar}{${activeFenceLen},}[ \\t]*$`);
        if (closeRe.test(rest)) {
          activeFenceChar = null;
          activeFenceLen = 0;
          activeBqPrefix = "";
          activeBqCount = 0;
        }
        continue;
      }
    }

    const openMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(rest);
    if (openMatch?.[1]) {
      const marker = openMatch[1];
      const info = openMatch[2] ?? "";
      const ch = marker[0] as "`" | "~";
      if (ch === "~" || !info.includes("`")) {
        activeFenceChar = ch;
        activeFenceLen = marker.length;
        activeBqPrefix = idx === 0 ? "" : line.slice(0, idx);
        activeBqCount = bqCount;
      }
    }
  }

  if (activeFenceChar === null) return markdown;
  return `${markdown}\n${activeBqPrefix}${activeFenceChar.repeat(activeFenceLen)}`;
}

/**
 * Slices the beginning of a very long Markdown string at a clean paragraph, line, or word boundary
 * without splitting surrogate pairs or leaving a fenced code block unclosed. Preserves 1-based line
 * numbers for all lines in the returned prefix so interactive checkboxes still toggle accurately.
 */
export function sliceMarkdownPreview(
  markdown: string,
  maxChars = MARKDOWN_PREVIEW_INITIAL_CHARS,
): string {
  if (markdown.length <= maxChars) return markdown;
  const windowStart = Math.floor(maxChars * 0.8);
  const spaceWindowStart = Math.floor(maxChars * 0.9);

  let cut = markdown.lastIndexOf("\n\n", maxChars);
  if (cut < windowStart) {
    cut = markdown.lastIndexOf("\n", maxChars);
  }
  if (cut < windowStart) {
    const lastSpace = markdown.lastIndexOf(" ", maxChars);
    const lastTab = markdown.lastIndexOf("\t", maxChars);
    const bestWs = Math.max(lastSpace, lastTab);
    cut = bestWs >= spaceWindowStart ? bestWs : maxChars;
  }
  if (cut <= 0) cut = maxChars;
  // Never split a UTF-16 surrogate pair
  if (cut < markdown.length) {
    const prevCode = markdown.charCodeAt(cut - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      cut -= 1;
    }
  }
  return closeUnclosedCodeFence(markdown.slice(0, cut).trimEnd());
}

function buildPlainTextFallbackHtml(markdown: string): string {
  if (typeof DOMParser === "undefined") return "";
  const outDoc = new DOMParser().parseFromString("", "text/html");
  const notice = outDoc.createElement("p");
  notice.setAttribute("data-format-fallback-notice", "");
  notice.textContent = MARKDOWN_FORMAT_FALLBACK_NOTICE;
  const pre = outDoc.createElement("pre");
  pre.setAttribute("data-format-fallback", "");
  pre.textContent = markdown;
  outDoc.body.append(notice, pre);
  return outDoc.body.innerHTML;
}

export interface SafePreviewResult {
  html: string;
  /** True when Markdown formatting threw and the HTML contains the plain-text fallback. */
  fallback: boolean;
}

/**
 * Renders full GFM Markdown into strictly allowlist-sanitized HTML, falling back cleanly to
 * escaped plain text with a quiet notice if formatting fails (e.g., deeply nested blockquotes).
 */
export function renderSafePreviewHtml(
  markdown: string,
  options?: PreviewRenderOptions,
): SafePreviewResult {
  if (!markdown.trim()) return { html: "", fallback: false };
  if (typeof DOMParser === "undefined") {
    return { html: "", fallback: false };
  }

  try {
    const gfmCheckMarker =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? `bhchk_${crypto.randomUUID()}`
        : `bhchk_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
    const previewParser = new Marked({
      gfm: true,
      breaks: true,
      tokenizer: createGuardedEmStrongTokenizer({
        maxUnmatchedWork: 250_000,
        onLimitExceeded: "plain",
      }),
      renderer: {
        checkbox(arg: boolean | { checked?: boolean }) {
          const checked = typeof arg === "boolean" ? arg : Boolean(arg?.checked);
          return `<span data-bh-gfm-check="${gfmCheckMarker}" data-checked="${checked ? "1" : "0"}"></span>`;
        },
        blockquote(token: { tokens?: MarkedTokenLike[] } | string) {
          if (typeof token === "string") return `<blockquote>\n${token}</blockquote>\n`;
          const body = (this as { parser: { parse: (t: unknown[]) => string } }).parser.parse(
            token.tokens ?? [],
          );
          const attr = isCalloutBlockquoteToken(token)
            ? ` data-bh-callout-ok="${gfmCheckMarker}"`
            : "";
          return `<blockquote${attr}>\n${body}</blockquote>\n`;
        },
        text(token) {
          // The sanitizer drops the comment, but it keeps an escaped "\[[Page]]" from becoming a link
          return token.type === "escape" && token.text === "[" ? "[<!---->" : false;
        },
      },
    });
    const rawHtml = previewParser.parse(markdown.replace(/\r\n/g, "\n"), { async: false });
    const parser = new DOMParser();
    const parsedDoc = parser.parseFromString(rawHtml, "text/html");
    const outDoc = parser.parseFromString("", "text/html");

    const linkRemoteImages = Boolean(options?.linkRemoteImages);
    const allowGuideLinks = Boolean(options?.allowGuideLinks);
    for (const child of Array.from(parsedDoc.body.childNodes)) {
      const clean = sanitizePreviewNode(
        child,
        outDoc,
        gfmCheckMarker,
        linkRemoteImages,
        allowGuideLinks,
      );
      if (clean) outDoc.body.appendChild(clean);
    }

    hydratePreviewCallouts(outDoc.body, outDoc, gfmCheckMarker);
    hydrateOwnPictures(outDoc.body, outDoc);
    if (options?.wikiLinks !== false) hydratePreviewWikiLinks(outDoc.body, outDoc);
    if (options?.mentionedItem) {
      hydrateMentionedItems(outDoc.body, outDoc, gfmCheckMarker, options.mentionedItem);
    } else {
      stripUnresolvedMentionMarkers(outDoc.body, outDoc, gfmCheckMarker);
    }
    if (options?.interactiveChecklists) hydrateInteractiveChecklists(outDoc.body, markdown);
    if (options?.mentionedItem) hydrateLinkedChecklistBoxes(outDoc.body, options.mentionedItem);
    hydrateAutoDirection(outDoc.body);
    return { html: outDoc.body.innerHTML.trim(), fallback: false };
  } catch {
    return { html: buildPlainTextFallbackHtml(markdown), fallback: true };
  }
}

/**
 * Renders full GFM Markdown (tables, images, H1–H6, checklists, blockquotes, callouts, fenced code)
 * into strictly allowlist-sanitized HTML with post-sanitization callouts, clickable `[[Wiki-Links]]`,
 * and optional post-sanitization interactive checklists. Never throws on pathological input.
 */
export function markdownToSafePreviewHtml(
  markdown: string,
  options?: PreviewRenderOptions,
): string {
  return renderSafePreviewHtml(markdown, options).html;
}
