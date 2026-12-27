import { cleanLine, cleanText } from "@b4work/contracts";
import PostalMime, { type Header } from "postal-mime";

export { cleanLine };

export interface EmailContent {
  /** What the From line says, which anyone can write. */
  fromName: string;
  fromAddress: string;
  subject: string;
  text: string;
  attachments: Array<{ name: string; sizeBytes: number }>;
  /** Whether a machine wrote it in reply to another email, such as an out-of-office notice. */
  autoReply: "yes" | "maybe" | "no";
}

/** More than an item keeps. What lies beyond isn't worth reading. */
const MAX_TEXT_LEN = 100_000;
/** "On Tuesday at 10:00, Alex wrote:" is shorter than this, also with a long name and address. */
const MAX_QUOTE_INTRO_LEN = 500;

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
  return {
    fromName: cleanLine(email.from?.name ?? ""),
    fromAddress: cleanLine(email.from?.address ?? ""),
    subject: cleanLine(email.subject ?? ""),
    text: email.text?.trim() ? cleanEmailText(email.text) : htmlToText(email.html ?? ""),
    attachments: email.attachments.map((file) => ({
      name: cleanLine(file.filename ?? "") || "unnamed file",
      sizeBytes: typeof file.content === "string" ? file.content.length : file.content.byteLength,
    })),
    autoReply: readAutoReply(email.headers),
  };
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

/**
 * Leaves out the copy of earlier emails that mail apps put under a reply. Only when it's introduced
 * by a line with a time, "On Tuesday at 10:00, Alex wrote:", so text quoted on purpose stays. A note
 * takes its place, because that's a guess.
 */
export function dropQuotedHistory(text: string): string {
  const lines = text.split("\n");
  let end = lines.length;
  while (end > 0 && /^\s*(?:>.*)?$/.test(lines[end - 1] ?? "")) end -= 1;
  const hasQuote = lines.slice(end).some((line) => line.trimStart().startsWith(">"));
  // Mail apps often wrap that line onto two
  const introLength = [1, 2].find((count) => {
    const intro = lines.slice(Math.max(0, end - count), end).join(" ");
    return intro.length <= MAX_QUOTE_INTRO_LEN && /\d[:.h]\d\d\b.*:$/.test(intro);
  });
  const isAllQuote = !lines.slice(0, end - (introLength ?? 0)).some(Boolean);
  if (!hasQuote || !introLength || isAllQuote) return text;
  return [...lines.slice(0, end), "[Quoted text left out here. It's in the email.]"].join("\n");
}

const BLOCK_TAGS = new Set(
  "address article blockquote br div dl dt dd footer h1 h2 h3 h4 h5 h6 header hr li ol p pre section table tr ul".split(
    " ",
  ),
);
const SPACED_TAGS = new Set("blockquote h1 h2 h3 h4 h5 h6 ol p table ul".split(" "));
const HIDDEN_TAGS = new Set(["head", "script", "style", "template", "title"]);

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
    lines.push(line);
    line = "";
    length += 1;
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
      /^<(\/?)([a-z][a-z0-9]*)/.exec(lower.slice(tagStart, tagStart + 20)) ?? [];

    if (HIDDEN_TAGS.has(name) && !slash) {
      const close = lower.indexOf(`</${name}`, position);
      position = close === -1 ? html.length : close;
    } else if (name === "a") {
      endLink();
      const url = slash ? null : readHref(tag);
      if (url) link = { url, text: "" };
    } else if (name === "td" || name === "th") {
      addText(" ");
    } else if (BLOCK_TAGS.has(name)) {
      if (line || name === "br") endLine();
      if (slash && SPACED_TAGS.has(name) && lines.at(-1)) endLine();
      if (name === "li" && !slash) addText("- ");
    }
  }
  if (length < MAX_TEXT_LEN) addText(html.slice(position));
  endLink();
  lines.push(line);
  return cleanEmailText(lines.join("\n"));
}

function readHref(tag: string): string | null {
  const match = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
  const url = decodeEntities(match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
  return /^https?:\/\/\S+$/i.test(url) ? url : null;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  bull: "•",
  cent: "¢",
  copy: "©",
  euro: "€",
  gt: ">",
  hellip: "…",
  laquo: "«",
  ldquo: "“",
  lsquo: "‘",
  lt: "<",
  mdash: "—",
  middot: "·",
  nbsp: " ",
  ndash: "–",
  pound: "£",
  quot: '"',
  raquo: "»",
  rdquo: "”",
  reg: "®",
  rsquo: "’",
  shy: "",
  trade: "™",
  zwnj: "",
};

function decodeEntities(text: string): string {
  return text.replace(
    /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi,
    (entity, dec, hex, name) => {
      if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
      const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    },
  );
}
