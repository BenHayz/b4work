import { cleanLine, cleanText } from "@b4work/contracts";
import {
  dropQuotedHistory,
  type EmailInvitation,
  parseIcsInvitation,
  splitForwardedEmail,
} from "@b4work/core";
import PostalMime, { type Attachment, type Header } from "postal-mime";
import { HTML_NAMED_ENTITIES } from "./htmlEntities.ts";

export { cleanLine, dropQuotedHistory, splitForwardedEmail };

export interface EmailContent {
  /** What the From line says, which anyone can write. */
  fromName: string;
  fromAddress: string;
  subject: string;
  text: string;
  attachments: Array<{ name: string; sizeBytes: number }>;
  /** Parsed calendar invitation when the email carries a `text/calendar` / `.ics` part. */
  invitation?: EmailInvitation | null;
  /** True when a nested `message/rfc822` attachment hit parser limits (signals forwarded content). */
  hasRfc822Attachment?: boolean;
  /** Whether a machine wrote it in reply to another email, such as an out-of-office notice. */
  autoReply: "yes" | "maybe" | "no";
}

/** More than an item keeps. What lies beyond isn't worth reading. */
const MAX_TEXT_LEN = 100_000;
/** Caps calendar invitation decoding so hostile `.ics` parts cannot burn CPU/memory. */
const MAX_INVITATION_BYTES = 200 * 1024;

/** Enough for any real email, so a hostile one can't use up the computer's memory or time. */
const PARSER_LIMITS = {
  maxNestingDepth: 50,
  maxPartCount: 1_000,
  maxHeadersSize: 512 * 1024,
  maxRfc822NestingDepth: 5,
  maxForwardedAddresses: 1_000,
};

/** Reads an email, or only its header lines. */
export async function readEmail(source: Uint8Array): Promise<EmailContent> {
  const email = await PostalMime.parse(source, PARSER_LIMITS);
  let invitation: EmailInvitation | null = null;
  let hasRfc822Attachment = false;
  const attachments: Array<{ name: string; sizeBytes: number }> = [];

  for (const file of email.attachments) {
    if (file.rfc822DepthExceeded || file.mimeType === "message/rfc822") {
      hasRfc822Attachment = true;
    }
    const sizeBytes =
      typeof file.content === "string" ? file.content.length : file.content.byteLength;
    const rawName = cleanLine(file.filename ?? "");
    const isCalendarPart =
      file.mimeType === "text/calendar" ||
      file.mimeType === "application/ics" ||
      rawName.toLowerCase().endsWith(".ics");

    if (isCalendarPart) {
      const parsed = readCalendarPart(file, sizeBytes);
      if (parsed) {
        if (!invitation) invitation = parsed;
        // Drop unnamed inline calendar invitation parts so they never show up as "unnamed file"
        if (!rawName || file.disposition !== "attachment") {
          continue;
        }
      }
      attachments.push({
        name: rawName || "calendar invitation",
        sizeBytes,
      });
      continue;
    }

    attachments.push({
      name: rawName || "unnamed file",
      sizeBytes,
    });
  }

  return {
    fromName: cleanLine(email.from?.name ?? ""),
    fromAddress: cleanLine(email.from?.address ?? ""),
    subject: cleanLine(email.subject ?? ""),
    text: email.text?.trim() ? cleanEmailText(email.text) : htmlToText(email.html ?? ""),
    attachments,
    ...(invitation ? { invitation } : {}),
    ...(hasRfc822Attachment ? { hasRfc822Attachment: true } : {}),
    autoReply: readAutoReply(email.headers),
  };
}

function readCalendarPart(file: Attachment, sizeBytes: number): EmailInvitation | null {
  if (sizeBytes <= 0 || sizeBytes > MAX_INVITATION_BYTES) return null;
  try {
    const rawText =
      typeof file.content === "string"
        ? file.content
        : new TextDecoder("utf-8", { fatal: false }).decode(file.content);
    const parsed = parseIcsInvitation(rawText);
    if (!parsed) return null;
    const canceled = parsed.canceled || file.method === "CANCEL";
    return {
      dateKey: parsed.dateKey,
      ...(parsed.endDateKey ? { endDateKey: parsed.endDateKey } : {}),
      startTimeLabel: parsed.startTimeLabel,
      ...(parsed.endTimeLabel ? { endTimeLabel: parsed.endTimeLabel } : {}),
      allDay: parsed.allDay,
      ...(parsed.summary ? { summary: parsed.summary } : {}),
      ...(parsed.location ? { location: parsed.location } : {}),
      ...(canceled ? { canceled: true } : {}),
    };
  } catch {
    return null;
  }
}

function readAutoReply(headers: readonly Header[]): EmailContent["autoReply"] {
  const has = (...names: string[]) => headers.some((header) => names.includes(header.key));
  const label = headers.find((header) => header.key === "auto-submitted")?.value ?? "";
  if (/^\s*auto-replied\b/i.test(label) || has("x-autoreply", "x-autorespond")) return "yes";
  // Exchange says this in out-of-office notices, but other programs say it in any email they send
  const isGenerated = /^\s*auto-generated\b/i.test(label);
  return isGenerated && has("in-reply-to", "references") ? "maybe" : "no";
}

function cleanEmailText(value: string): string {
  return cleanText(value.slice(0, MAX_TEXT_LEN))
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const BLOCK_TAGS = new Set(
  "address article blockquote br div dl dt dd footer h1 h2 h3 h4 h5 h6 header hr li ol p pre section table tr ul".split(
    " ",
  ),
);
const SPACED_TAGS = new Set("blockquote h1 h2 h3 h4 h5 h6 ol p table ul".split(" "));
const HIDDEN_TAGS = new Set(["head", "script", "style", "template", "title"]);
/** Caps repeated `> ` prefixes so deeply nested hostile blockquotes remain strictly O(n). */
const MAX_QUOTE_PREFIX_DEPTH = 10;

/**
 * The readable text of an HTML email, with web addresses next to their links. One pass over the
 * input, because forwarded HTML can come from anyone and must not cost more than its size.
 */
export function htmlToText(html: string): string {
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const lines: string[] = [];
  let line = "";
  let endsWithSpace = true;
  let link: { url: string; text: string } | null = null;
  let blockquoteDepth = 0;
  let length = 0;
  let position = 0;

  const addText = (raw: string) => {
    let text = decodeEntities(raw.replace(/\s+/g, " "));
    if (endsWithSpace) text = text.trimStart();
    if (!text) return;
    line += text;
    if (link) link.text += text;
    length += text.length;
    endsWithSpace = text.endsWith(" ");
  };
  const endLine = () => {
    if (line && blockquoteDepth > 0) {
      const prefix = "> ".repeat(Math.min(blockquoteDepth, MAX_QUOTE_PREFIX_DEPTH));
      lines.push(`${prefix}${line}`);
      length += prefix.length + 1;
    } else {
      lines.push(line);
      length += 1;
    }
    line = "";
    endsWithSpace = true;
  };
  const endLink = () => {
    const ended = link;
    link = null;
    if (ended && !ended.text.includes(ended.url)) addText(` (${ended.url})`);
  };

  while (position < html.length && length < MAX_TEXT_LEN) {
    const tagStart = html.indexOf("<", position);
    if (tagStart === -1) break;
    addText(html.slice(position, tagStart));
    if (html.startsWith("<!--", tagStart)) {
      const commentEnd = html.indexOf("-->", tagStart + 4);
      position = commentEnd === -1 ? html.length : commentEnd + 3;
      continue;
    }
    if (!/[a-z/!?]/i.test(html[tagStart + 1] ?? "")) {
      addText("<");
      position = tagStart + 1;
      continue;
    }
    const tagEnd = html.indexOf(">", tagStart);
    position = tagEnd === -1 ? html.length : tagEnd + 1;
    const tag = html.slice(tagStart, position);
    const [, slash, name = ""] =
      /^<(\/?)([a-z][a-z0-9-]*)/.exec(lower.slice(tagStart, tagStart + 32)) ?? [];

    if (HIDDEN_TAGS.has(name) && !slash) {
      if (!/\/\s*>$/.test(tag)) {
        position = findHiddenTagClose(lower, name, position);
      }
    } else if (name === "a") {
      endLink();
      const url = slash ? null : readHref(tag);
      if (url) link = { url, text: "" };
    } else if (name === "td" || name === "th") {
      addText(" ");
    } else if (BLOCK_TAGS.has(name)) {
      if (name === "blockquote" && slash) endLink();
      if (line || name === "br") endLine();
      if (name === "blockquote") {
        if (slash) {
          blockquoteDepth = Math.max(0, blockquoteDepth - 1);
        } else if (!/\/\s*>$/.test(tag)) {
          blockquoteDepth += 1;
        }
      }
      if (slash && SPACED_TAGS.has(name) && lines.at(-1)) endLine();
      if (name === "li" && !slash) addText("- ");
    }
  }
  if (length < MAX_TEXT_LEN) addText(html.slice(position));
  endLink();
  if (line) endLine();
  return cleanEmailText(lines.join("\n"));
}

function findHiddenTagClose(lower: string, name: string, from: number): number {
  const needle = `</${name}`;
  let searchFrom = from;
  while (searchFrom < lower.length) {
    const idx = lower.indexOf(needle, searchFrom);
    if (idx === -1) return lower.length;
    const next = lower[idx + needle.length] ?? "";
    if (next === ">" || /\s/.test(next)) {
      return idx;
    }
    searchFrom = idx + needle.length;
  }
  return lower.length;
}

function readHref(tag: string): string | null {
  const match = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
  const url = decodeEntities(match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
  return /^https?:\/\/\S+$/i.test(url) ? url : null;
}

/** WHATWG HTML5 Windows-1252 mappings for numeric character references 128–159 (e.g. `&#146;` -> `’`). */
const WINDOWS_1252_ENTITIES: Readonly<Record<number, number>> = Object.assign(
  Object.create(null) as Record<number, number>,
  {
    128: 0x20ac,
    130: 0x201a,
    131: 0x0192,
    132: 0x201e,
    133: 0x2026,
    134: 0x2020,
    135: 0x2021,
    136: 0x02c6,
    137: 0x2030,
    138: 0x0160,
    139: 0x2039,
    140: 0x0152,
    142: 0x017d,
    145: 0x2018,
    146: 0x2019,
    147: 0x201c,
    148: 0x201d,
    149: 0x2022,
    150: 0x2013,
    151: 0x2014,
    152: 0x02dc,
    153: 0x2122,
    154: 0x0161,
    155: 0x203a,
    156: 0x0153,
    158: 0x017e,
    159: 0x0178,
  },
);

function decodeEntities(text: string): string {
  return text.replace(
    /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,31}));/gi,
    (entity, dec, hex, name) => {
      if (name) {
        const exact = Object.hasOwn(HTML_NAMED_ENTITIES, name)
          ? HTML_NAMED_ENTITIES[name]
          : undefined;
        if (exact !== undefined) return exact;
        if (name === name.toUpperCase()) {
          const lowerName = name.toLowerCase();
          const lower = Object.hasOwn(HTML_NAMED_ENTITIES, lowerName)
            ? HTML_NAMED_ENTITIES[lowerName]
            : undefined;
          if (lower !== undefined) return lower;
        }
        return entity;
      }
      const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
      if (code >= 0x80 && code <= 0x9f) {
        const mapped = Object.hasOwn(WINDOWS_1252_ENTITIES, code)
          ? WINDOWS_1252_ENTITIES[code]
          : undefined;
        return mapped !== undefined ? String.fromCodePoint(mapped) : "";
      }
      if (code >= 0xd800 && code <= 0xdfff) return "";
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    },
  );
}
