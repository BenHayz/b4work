import { cleanLine, cleanText, type Item } from "@b4work/contracts";

/** Structured details of a calendar invitation part (`text/calendar`) inside an email. */
export interface EmailInvitation {
  /** Local start date (`YYYY-MM-DD`). */
  dateKey: string;
  /** Inclusive local end date when different from `dateKey`. */
  endDateKey?: string | null;
  /** Local 24-hour start time (`HH:MM`), or null for all-day invitations. */
  startTimeLabel: string | null;
  /** Local 24-hour end time (`HH:MM`), or null when omitted. */
  endTimeLabel?: string | null;
  allDay: boolean;
  summary?: string | null;
  location?: string | null;
  canceled?: boolean;
}

/** Verified provenance and sender-vs-forwarded split stored in `item.meta.email`. */
export interface StoredEmailMeta {
  /** Verified sender email address (e.g. `"alex@example.com"`). */
  from: string;
  /** Display form from the email header (e.g. `"Alex Doe <alex@example.com>"`). */
  fromDisplay?: string;
  /** Always true for emails accepted through B4Work's DMARC-confirmed approved sender check. */
  approvedSender: true;
  /** What the approved sender wrote themselves (before any forward/quote boundary). */
  wrote?: string;
  /** Forwarded, quoted, or un-separable email text (treated as untrusted information). */
  forwarded?: string;
  /** True when any follow-up email on this thread had forwarded, quoted, or un-separable text. */
  hasForwardedFollowup?: boolean;
  /** Parsed calendar invitation details when the email carried a `text/calendar` part. */
  invitation?: EmailInvitation;
}

/** "On Tuesday at 10:00, Alex wrote:" is shorter than this, also with a long name and address. */
const MAX_QUOTE_INTRO_LEN = 500;
/** Trailing signatures after a quoted reply are short; cap the scan from the bottom. */
const MAX_SIGNATURE_LINES = 25;
/** Legitimate top notes on a forwarded email are short; deeper banners fail closed as decoys. */
const MAX_FORWARD_TOP_NOTE_LINES = 10;
const MAX_FORWARD_TOP_NOTE_CHARS = 800;
const MAX_FORWARD_TOP_NOTE_PARAGRAPHS = 3;

const LEADING_PREFIX_TOKEN_RE =
  /^\s*(res|re|fwd?|aw|wg|sv|vs|vb|tr|rv|enc|antw|doorst)(?:\[\d+\])?\s*:/i;
const SUBJECT_PREFIX_RE =
  /^(?:\s*(?:res|re|fwd?|aw|wg|sv|vs|vb|tr|rv|enc|antw|doorst)(?:\[\d+\])?\s*:)+/i;
const FORWARD_PREFIXES = new Set(["fw", "fwd", "wg", "tr", "rv", "vb", "enc", "doorst"]);

const FORWARD_BANNER_RE =
  /^(?:>\s*)?(?:-{2,}\s*(?:forwarded\s+message|weitergeleitete\s+nachricht|message\s+transf[eé]r[eé]|message\s+transmis|mensaje\s+reenviado|mensagem\s+encaminhada|messaggio\s+inoltrato|doorgestuurd\s+bericht|vidarebefordrat\s+meddelande|videresendt\s+(?:melding|besked)|v[aä]litetty\s+viesti|przekazana\s+wiadomo[sś][cć]|p[rř]eposlan[aá]\s+zpr[aá]va|пересланное\s+сообщение)\s*-{2,}|(?:begin\s+forwarded\s+message|anfang\s+der\s+weitergeleiteten\s+nachricht|d[eé]but\s+du\s+message\s+(?:r[eé]exp[eé]di[eé]|transf[eé]r[eé])|inicio\s+del\s+mensaje\s+reenviado|in[ií]cio\s+da\s+mensagem\s+(?:encaminhada|reencaminhada)|inizio\s+messaggio\s+inoltrato|begin\s+doorgestuurd\s+bericht|vidarebefordrat\s+brev|videresendt\s+(?:melding|besked)|pocz[aą]tek\s+przekazywanej\s+wiadomo[sś]ci|начало\s+переадресованного\s+сообщения)\s*[:：])$/i;

const ORIGINAL_MESSAGE_BANNER_RE =
  /^(?:>\s*)?-{2,}\s*(?:original\s+message|urspr[uü]ngliche\s+nachricht|message\s+d['’]origine|mensaje\s+original|mensagem\s+original|messaggio\s+originale|oorspronkelijk\s+bericht|ursprungligt\s+meddelande|oprindelig\s+meddelelse|opprinnelig\s+melding|alkuper[aä]inen\s+viesti|oryginalna\s+wiadomo[sś][cć]|исходное\s+сообщение)\s*-{2,}$/i;

const DIVIDER_LINE_RE = /^(?:>\s*)?[_-]{5,}$/;
const SIGNATURE_DELIMITER_RE = /^--[ \t]*$/;

const HEADER_FROM_RE =
  /^(?:from|von|de|da|van|fr[aå]n|fra|l[aä]hett[aä]j[aä]|od|от|差出人|发件人|寄件人|보낸\s*사람|kimden)\s*[:：]\s*(.+)$/i;
const HEADER_SENT_RE =
  /^(?:sent|gesendet|envoy[eé](?:\s+le)?|enviad[oa](?:\s+(?:el|em))?|inviato|verzonden|skickat|sendt|l[aä]hetetty|wys[lł]ano|odesl[aá]no|отправлено|送信日時|发送时间|傳送日期|보낸\s*날짜|g[oö]nderildi)\s*[:：]\s*(.+)$/i;
const HEADER_DATE_RE =
  /^(?:date|datum|fecha|data|dato|p[aä]iv[aä]m[aä][aä]r[aä]|дата|日付|日期|날짜|tarih)\s*[:：]\s*(.+)$/i;
const HEADER_SUBJECT_RE =
  /^(?:subject|betreff|objet|sujet|asunto|assunto|oggetto|onderwerp|[aä]mne|emne|aihe|temat|p[rř]edm[eě]t|тема|件名|主题|主旨|제목|konu)\s*[:：]\s*(.+)$/i;
const HEADER_OTHER_RE =
  /^(?:to|cc|bcc|cci|cco|reply-to|an|antwort\s+an|[aà]|r[eé]pondre\s+[aà]|para|responder\s+a|aan|till|til|kopia|kopi|vastaanottaja|kopio|do|dw|komu|kopie|кому|копия|宛先|收件人|抄送|副本|받는\s*사람|참조|kime|bilgi)\s*[:：]\s*(.*)$/i;
const HEADER_META_RE =
  /^(?:importance|import[aâ]ncia|wichtigkeit|belangrijkheid|priority|priorit[eéaà]|prioridade?|prioriteit|prioritet|sensitivity|sensibilit[eé]|sensibilidad|sensibilidade|vertraulichkeit|attachments?|anlagen|pi[eè]ces?\s+jointes?|adjuntos|archivos\s+adjuntos|anexos|allegati|bijlagen|categories|kategorien|cat[eé]gories|categor[ií]as)\s*[:：]\s*(.*)$/i;

const SUSPICIOUS_BANNER_OR_DIVIDER_RE = /^(?:[_=*~-]{5,}|[-=]{3,}\s*\S.*\S\s*[-=]{3,})$/;

const QUOTE_INTRO_RE = /\d[:.h]\d\d\b.*[:：]$/;

/** Removes English and localized reply/forward prefixes (`Re:`, `Fwd:`, `AW:`, `WG:`, etc.). */
export function stripEmailSubjectPrefixes(subject: string): string {
  return subject.replace(SUBJECT_PREFIX_RE, "").replace(/\s+/g, " ").trim();
}

/** Whether the subject starts with a forward prefix (`Fwd:`, `Fw:`, `WG:`, `TR:`, etc.). */
export function isForwardSubject(subject: string): boolean {
  let rest = subject;
  let sawForward = false;
  while (true) {
    const match = LEADING_PREFIX_TOKEN_RE.exec(rest);
    if (!match?.[1]) break;
    if (FORWARD_PREFIXES.has(match[1].toLowerCase())) sawForward = true;
    rest = rest.slice(match[0].length);
  }
  return sawForward;
}

/** Pulls the bare lowercase email address out of `"Alex Doe <alex@example.com>"` or returns trimmed input. */
export function extractEmailAddress(from: string): string {
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(from);
  if (angle?.[1]) return cleanLine(angle[1]).toLowerCase();
  const bare = /\b([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)\b/.exec(from);
  if (bare?.[1]) return cleanLine(bare[1]).toLowerCase();
  return cleanLine(from).toLowerCase();
}

/** First meaningful non-divider line of an email body, suitable as a fallback subject title. */
export function firstMeaningfulEmailLine(text: string): string {
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = cleanLine(rawLine);
    if (!cleaned) continue;
    if (
      DIVIDER_LINE_RE.test(cleaned) ||
      FORWARD_BANNER_RE.test(cleaned) ||
      ORIGINAL_MESSAGE_BANNER_RE.test(cleaned) ||
      SIGNATURE_DELIMITER_RE.test(cleaned)
    ) {
      continue;
    }
    return cleaned;
  }
  return "";
}

interface MatchedHeaderBlock {
  hasSent: boolean;
  hasDate: boolean;
  hasSubject: boolean;
  otherCount: number;
  fromHasAddress: boolean;
  /** Index of the last line belonging to the header block (inclusive). */
  endIdx: number;
}

function stripOneQuotePrefix(line: string): string {
  return line.replace(/^\s*>\s?/, "");
}

function classifyHeaderLine(
  raw: string,
): "from" | "sent" | "date" | "subject" | "other" | "meta" | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (HEADER_FROM_RE.test(trimmed)) return "from";
  if (HEADER_SENT_RE.test(trimmed)) return "sent";
  if (HEADER_DATE_RE.test(trimmed)) return "date";
  if (HEADER_SUBJECT_RE.test(trimmed)) return "subject";
  const other = HEADER_OTHER_RE.exec(trimmed);
  if (other) return other[1]?.trim() ? "other" : "meta";
  if (HEADER_META_RE.test(trimmed)) return "meta";
  return null;
}

function matchHeaderBlock(
  lines: readonly string[],
  startIdx: number,
  options: { allowQuoted?: boolean } = {},
): MatchedHeaderBlock | null {
  const firstRaw = lines[startIdx] ?? "";
  const isQuoted = /^\s*>\s?/.test(firstRaw);
  if (isQuoted && !options.allowQuoted) return null;
  const firstLine = (isQuoted ? stripOneQuotePrefix(firstRaw) : firstRaw).trim();
  const fromMatch = HEADER_FROM_RE.exec(firstLine);
  if (!fromMatch?.[1]) return null;

  const fromVal = fromMatch[1].trim();
  const fromHasAddress = /@|<[^<>]+>/.test(fromVal);
  let hasSent = false;
  let hasDate = false;
  let hasSubject = false;
  let otherCount = 0;
  let endIdx = startIdx;
  let consecutiveBlanks = 0;
  let continuationsSinceHeader = 0;

  const maxEnd = Math.min(lines.length, startIdx + 20);
  for (let i = startIdx + 1; i < maxEnd; i += 1) {
    const raw = lines[i] ?? "";
    const line = (isQuoted ? stripOneQuotePrefix(raw) : raw).trim();
    if (!line) {
      consecutiveBlanks += 1;
      if (consecutiveBlanks > 1) break;
      continue;
    }
    consecutiveBlanks = 0;

    // postal-mime closes message/rfc822 headers with a dashed divider line
    if (DIVIDER_LINE_RE.test(line)) {
      endIdx = i;
      break;
    }

    const kind = classifyHeaderLine(line);
    if (kind === "sent") {
      hasSent = true;
      endIdx = i;
      continuationsSinceHeader = 0;
      continue;
    }
    if (kind === "date") {
      hasDate = true;
      endIdx = i;
      continuationsSinceHeader = 0;
      continue;
    }
    if (kind === "subject") {
      hasSubject = true;
      endIdx = i;
      continuationsSinceHeader = 0;
      continue;
    }
    if (kind === "other") {
      otherCount += 1;
      endIdx = i;
      continuationsSinceHeader = 0;
      continue;
    }
    if (kind === "meta") {
      endIdx = i;
      continuationsSinceHeader = 0;
      continue;
    }
    if (kind === "from") {
      // A second From: begins a different message block
      break;
    }

    // Allow at most one wrapped continuation line (e.g. "<alex@example.com>" or indented address)
    const looksLikeContinuation =
      continuationsSinceHeader === 0 &&
      line.length <= 160 &&
      (/^\s{2,}/.test(raw) || /^<[^<>\s]+@[^<>\s]+>/.test(line));
    if (looksLikeContinuation) {
      continuationsSinceHeader += 1;
      endIdx = i;
      continue;
    }
    break;
  }

  return { hasSent, hasDate, hasSubject, otherCount, fromHasAddress, endIdx };
}

/**
 * Looks backward from `headerIdx` over at most one blank line for a divider (`____` / `----`),
 * an `Original Message` banner, or a forward banner.
 */
function findLeadInAbove(
  lines: readonly string[],
  headerIdx: number,
): { index: number; kind: "divider" | "original" | "forward" } | null {
  let cursor = headerIdx - 1;
  let blanks = 0;
  while (cursor >= 0 && !(lines[cursor] ?? "").trim()) {
    blanks += 1;
    if (blanks > 2) return null;
    cursor -= 1;
  }
  if (cursor < 0) return null;
  const trimmed = (lines[cursor] ?? "").trim();
  if (FORWARD_BANNER_RE.test(trimmed)) return { index: cursor, kind: "forward" };
  if (ORIGINAL_MESSAGE_BANNER_RE.test(trimmed)) return { index: cursor, kind: "original" };
  if (DIVIDER_LINE_RE.test(trimmed)) return { index: cursor, kind: "divider" };
  return null;
}

function isQuoteIntroText(intro: string): boolean {
  const trimmed = intro.trim();
  return (
    trimmed.length > 0 && trimmed.length <= MAX_QUOTE_INTRO_LEN && QUOTE_INTRO_RE.test(trimmed)
  );
}

/**
 * Looks for a trailing `>`-quoted reply at the end of `lines[0..limit)`, handling both:
 * - Gmail / standard mail apps (`On Tuesday at 10:00, Alex wrote:\n> ...`)
 * - iPhone / Apple Mail where the intro line itself is the first quoted line (`> On Dec 21, 2026, at 9:00 AM, Alex wrote:\n> ...`)
 */
function findTrailingQuotedReply(
  lines: readonly string[],
  limit: number,
): {
  /** Index where the user's reply ends (exclusive, before the intro line). */
  wroteEnd: number;
  /** Index to keep before inserting the "[Quoted text left out...]" note in `dropQuotedHistory`. */
  keepEnd: number;
  /** Index where the quoted section (including its intro line) starts. */
  quoteStart: number;
} | null {
  let end = limit;
  while (end > 0 && /^\s*(?:>.*)?$/.test(lines[end - 1] ?? "")) end -= 1;

  const quotedSlice = lines.slice(end, limit);
  const firstQuotedOffset = quotedSlice.findIndex((line) => line.trimStart().startsWith(">"));
  if (firstQuotedOffset === -1) return null;
  const firstQuoted = end + firstQuotedOffset;

  // 1. Standard unquoted intro line (1 or 2 lines immediately before the quote block)
  const unquotedIntroLen = [1, 2].find((count) => {
    if (end - count < 0) return false;
    const candidate = lines.slice(end - count, end);
    if (candidate.some((line) => !line.trim() || line.trimStart().startsWith(">"))) return false;
    return isQuoteIntroText(candidate.join(" "));
  });
  if (unquotedIntroLen) {
    const wroteEnd = end - unquotedIntroLen;
    const hasReplyAbove = lines.slice(0, wroteEnd).some((line) => line.trim().length > 0);
    if (hasReplyAbove) {
      return { wroteEnd, keepEnd: end, quoteStart: wroteEnd };
    }
  }

  // 2. iPhone / Apple Mail: the intro line(s) are the first level-1 `>`-quoted line(s)
  const quotedIntroLen = [1, 2].find((count) => {
    if (firstQuoted + count >= limit) return false;
    const candidateLines: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const raw = lines[firstQuoted + i] ?? "";
      // Must be a level-1 quote (`> ...`), not nested (`>> ...`)
      if (!/^\s*>(?!\s*>)/.test(raw)) return false;
      candidateLines.push(stripOneQuotePrefix(raw).trim());
    }
    const intro = candidateLines.join(" ");
    if (!isQuoteIntroText(intro)) return false;
    // There must be at least one more quoted line after the intro
    return lines.slice(firstQuoted + count, limit).some((line) => line.trimStart().startsWith(">"));
  });

  if (quotedIntroLen) {
    const hasReplyAbove = lines.slice(0, firstQuoted).some((line) => line.trim().length > 0);
    if (hasReplyAbove) {
      return { wroteEnd: firstQuoted, keepEnd: firstQuoted, quoteStart: firstQuoted };
    }
  }

  return null;
}

/** Finds a trailing RFC 3676 signature delimiter (`--` or `-- `) near the end of `lines`. */
function findTrailingSignatureIndex(lines: readonly string[]): number {
  let end = lines.length;
  while (end > 0 && !(lines[end - 1] ?? "").trim()) end -= 1;
  const earliest = Math.max(0, end - MAX_SIGNATURE_LINES);
  for (let i = end - 1; i >= earliest; i -= 1) {
    if (SIGNATURE_DELIMITER_RE.test(lines[i] ?? "")) {
      return i;
    }
  }
  return -1;
}

/** Finds an Outlook-style non-`>` quoted reply block (`From:` + `Sent:` + `Subject:`, etc.). */
function findOutlookReplyStart(lines: readonly string[]): number {
  for (let i = 1; i < lines.length; i += 1) {
    const block = matchHeaderBlock(lines, i, { allowQuoted: false });
    if (!block) continue;
    const leadIn = findLeadInAbove(lines, i);
    // Do not strip an explicit forwarded message as if it were quoted reply history
    if (leadIn?.kind === "forward") continue;

    const isOutlookReply =
      (block.hasSent && block.hasSubject) ||
      (leadIn !== null && (block.hasSent || block.hasDate) && block.hasSubject);
    if (!isOutlookReply) continue;

    const cutAt = leadIn ? leadIn.index : i;
    const hasReplyAbove = lines.slice(0, cutAt).some((line) => line.trim().length > 0);
    if (hasReplyAbove) return cutAt;
  }
  return -1;
}

const QUOTED_OMITTED_NOTE = "[Quoted text left out here. It's in the email.]";

/**
 * Leaves out the copy of earlier emails that mail apps put under a reply:
 * - Standard `>` quotes after an "On Tuesday at 10:00, Alex wrote:" line
 * - Gmail replies that place a `--` signature below the quoted thread
 * - Apple Mail / iPhone replies where "On Dec 21, ..., Alex wrote:" is itself the first `>` line
 * - Outlook replies with `From:` / `Sent:` / `Subject:` (with or without `____` or localized headers)
 *
 * Preserves answers written below a quote, and leaves text quoted on purpose untouched.
 */
export function dropQuotedHistory(text: string): string {
  const lines = text.split("\n");

  const directQuote = findTrailingQuotedReply(lines, lines.length);
  if (directQuote) {
    return [...lines.slice(0, directQuote.keepEnd), QUOTED_OMITTED_NOTE].join("\n");
  }

  // Gmail often puts a `-- ` signature below the quoted reply; skip it before looking for the quote.
  const sigIdx = findTrailingSignatureIndex(lines);
  if (sigIdx > 0) {
    const quoteBeforeSig = findTrailingQuotedReply(lines, sigIdx);
    if (quoteBeforeSig) {
      return [...lines.slice(0, quoteBeforeSig.keepEnd), QUOTED_OMITTED_NOTE].join("\n");
    }
  }

  const outlookStart = findOutlookReplyStart(lines);
  if (outlookStart > 0) {
    const kept = lines.slice(0, outlookStart);
    while (kept.length > 0 && !(kept[kept.length - 1] ?? "").trim()) kept.pop();
    return [...kept, "", QUOTED_OMITTED_NOTE].join("\n");
  }

  return text;
}

/** Strips a leading-only signature (e.g. Gmail's `--\nAlex` when forwarding with no note above it). */
function stripStandaloneSignature(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const lines = trimmed.split("\n");
  if (SIGNATURE_DELIMITER_RE.test(lines[0] ?? "") && lines.length <= MAX_SIGNATURE_LINES) {
    return "";
  }
  return trimmed;
}

/** Unquotes one level of `>` prefixes if every non-empty line starts with `>` (Apple Mail forwards). */
function unwrapUniformQuote(text: string): string {
  const lines = text.split("\n");
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0 || !nonEmpty.every((line) => line.trimStart().startsWith(">"))) {
    return text.trim();
  }
  return lines
    .map((line) => (line.trim().length === 0 ? "" : stripOneQuotePrefix(line)))
    .join("\n")
    .trim();
}

function firstQuotedLineIndex(lines: readonly string[], limit = lines.length): number {
  const stop = Math.min(limit, lines.length);
  for (let i = 0; i < stop; i += 1) {
    if ((lines[i] ?? "").trimStart().startsWith(">")) return i;
  }
  return -1;
}

/**
 * Finds an unambiguous quote attribution line (`On ..., X wrote:`) immediately above or at
 * `firstQuoted` (supporting both standard unquoted intros and iPhone/Apple Mail level-1 quoted
 * intros). Returns the start index of the quoted section, or null when ambiguous.
 */
function findQuoteIntroAbove(lines: readonly string[], firstQuoted: number): number | null {
  let introEnd = firstQuoted;
  if (introEnd > 0 && !(lines[introEnd - 1] ?? "").trim()) {
    introEnd -= 1;
  }
  for (const count of [1, 2]) {
    if (introEnd - count < 0) continue;
    const candidate = lines.slice(introEnd - count, introEnd);
    if (candidate.some((line) => !line.trim() || line.trimStart().startsWith(">"))) continue;
    if (isQuoteIntroText(candidate.join(" "))) {
      return introEnd - count;
    }
  }
  for (const count of [1, 2]) {
    if (firstQuoted + count >= lines.length) continue;
    const candidateLines: string[] = [];
    let valid = true;
    for (let i = 0; i < count; i += 1) {
      const raw = lines[firstQuoted + i] ?? "";
      if (!/^\s*>(?!\s*>)/.test(raw)) {
        valid = false;
        break;
      }
      candidateLines.push(stripOneQuotePrefix(raw).trim());
    }
    if (!valid) continue;
    if (
      isQuoteIntroText(candidateLines.join(" ")) &&
      lines.slice(firstQuoted + count).some((line) => line.trimStart().startsWith(">"))
    ) {
      return firstQuoted;
    }
  }
  return null;
}

/** Whether the lines right after a forward banner begin with a recognized embedded email header. */
function startsWithRecognizedHeader(afterLines: readonly string[]): boolean {
  let checked = 0;
  for (const raw of afterLines) {
    const unquoted = stripOneQuotePrefix(raw).trim();
    if (!unquoted) continue;
    const kind = classifyHeaderLine(unquoted);
    if (kind && kind !== "meta") return true;
    checked += 1;
    if (checked >= 2) break;
  }
  return false;
}

/**
 * Detects suspicious prior content or deep decoy banners before a candidate split when the email
 * subject (or `message/rfc822` attachment) already identifies it as a forward.
 */
function isSuspiciousForwardPrefix(beforeLines: readonly string[], wrote: string): boolean {
  const nonEmptyLines = wrote.split("\n").filter((line) => line.trim().length > 0);
  const paragraphs = wrote.split(/\n\s*\n/).filter((part) => part.trim().length > 0);
  if (
    nonEmptyLines.length > MAX_FORWARD_TOP_NOTE_LINES ||
    wrote.length > MAX_FORWARD_TOP_NOTE_CHARS ||
    paragraphs.length > MAX_FORWARD_TOP_NOTE_PARAGRAPHS
  ) {
    return true;
  }

  let sawSignature = false;
  let blankAfterSignature = false;
  for (let i = 0; i < beforeLines.length; i += 1) {
    const raw = beforeLines[i] ?? "";
    const trimmed = raw.trim();
    if (!trimmed) {
      if (sawSignature) blankAfterSignature = true;
      continue;
    }
    if (sawSignature && blankAfterSignature) {
      // Content after a finished signature block before a forward banner looks like an unseparated body
      return true;
    }
    if (SIGNATURE_DELIMITER_RE.test(raw)) {
      if (sawSignature) return true;
      sawSignature = true;
      blankAfterSignature = false;
      continue;
    }
    if (
      SUSPICIOUS_BANNER_OR_DIVIDER_RE.test(trimmed) ||
      HEADER_FROM_RE.test(trimmed) ||
      isQuoteIntroText(trimmed)
    ) {
      return true;
    }
    if (i > 0) {
      const prev = (beforeLines[i - 1] ?? "").trim();
      if (prev && isQuoteIntroText(`${prev} ${trimmed}`)) {
        return true;
      }
    }
  }
  return false;
}

function resolveSplitBefore(
  lines: readonly string[],
  cutAt: number,
  candidateForwarded: string,
  options: {
    cleaned: string;
    strictForward: boolean;
    isBanner?: boolean;
    afterLines?: readonly string[];
  },
): { wrote: string; forwarded: string } {
  const failClosed = () => ({ wrote: "", forwarded: options.cleaned });

  // Never permit ANY `>`-quoted line inside `wrote`.
  const firstQuote = firstQuotedLineIndex(lines, cutAt);
  if (firstQuote !== -1) {
    if (options.strictForward) return failClosed();
    const quoteBoundary = findQuoteIntroAbove(lines, firstQuote);
    if (quoteBoundary === null) return failClosed();
    const earlierWrote = stripStandaloneSignature(lines.slice(0, quoteBoundary).join("\n"));
    if (!earlierWrote || firstQuotedLineIndex(earlierWrote.split("\n")) !== -1) {
      return failClosed();
    }
    return {
      wrote: earlierWrote,
      forwarded: lines.slice(quoteBoundary).join("\n").trim(),
    };
  }

  const beforeLines = lines.slice(0, cutAt);
  const wrote = stripStandaloneSignature(beforeLines.join("\n"));
  if (!wrote) {
    return { wrote: "", forwarded: candidateForwarded || options.cleaned };
  }

  if (options.isBanner) {
    const afterLines = options.afterLines ?? [];
    if (afterLines.every((line) => !line.trim())) return failClosed();
    if (options.strictForward && !startsWithRecognizedHeader(afterLines)) return failClosed();
  }

  if (options.strictForward && isSuspiciousForwardPrefix(beforeLines, wrote)) {
    return failClosed();
  }

  if (firstQuotedLineIndex(wrote.split("\n")) !== -1) {
    return failClosed();
  }

  return { wrote, forwarded: candidateForwarded };
}

/**
 * Separates what an approved sender wrote themselves (`wrote`) from forwarded or quoted text
 * (`forwarded`). Always splits at the FIRST boundary so forwarded content can never break back
 * into `wrote`, and never permits any `>`-quoted line in `wrote`. Whenever the email looks
 * forwarded or quoted but no reliable boundary is found, fails closed by placing all text in
 * `forwarded`.
 */
export function splitForwardedEmail(
  text: string,
  options: { subject?: string; hasRfc822Attachment?: boolean } = {},
): { wrote: string; forwarded: string } {
  const cleaned = cleanText(text).trim();
  if (!cleaned) return { wrote: "", forwarded: "" };

  const lines = cleaned.split("\n");
  const forwardSubject = Boolean(options.subject && isForwardSubject(options.subject));
  const strictForward = forwardSubject || Boolean(options.hasRfc822Attachment);

  // Scan top-down and take the FIRST explicit forward banner or embedded email header block.
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed) continue;

    // 1. Explicit forward banner (Gmail, Apple Mail, Thunderbird, localized)
    if (FORWARD_BANNER_RE.test(trimmed) || ORIGINAL_MESSAGE_BANNER_RE.test(trimmed)) {
      const afterLines = lines.slice(i + 1);
      const afterBanner = afterLines.join("\n").trim();
      const forwarded = afterBanner ? unwrapUniformQuote(afterBanner) : trimmed;
      return resolveSplitBefore(lines, i, forwarded, {
        cleaned,
        strictForward,
        isBanner: true,
        afterLines,
      });
    }

    // 2. Embedded email header block (Outlook with/without ____, Apple Mail bare headers, postal-mime rfc822)
    const block = matchHeaderBlock(lines, i, { allowQuoted: true });
    if (block) {
      const leadIn = findLeadInAbove(lines, i);
      const hasDividerAbove = leadIn?.kind === "divider";
      const isStrongForwardHeader =
        ((block.hasSent || block.hasDate) && block.hasSubject) ||
        (hasDividerAbove && (block.hasSent || block.hasDate || block.hasSubject)) ||
        (block.fromHasAddress &&
          (block.hasSent || block.hasDate || block.hasSubject) &&
          block.otherCount >= 1);

      if (isStrongForwardHeader) {
        const cutAt = hasDividerAbove && leadIn ? leadIn.index : i;
        const forwarded = unwrapUniformQuote(lines.slice(i).join("\n"));
        return resolveSplitBefore(lines, cutAt, forwarded, {
          cleaned,
          strictForward,
        });
      }
    }
  }

  // No explicit forward banner or header block found.
  // If the subject says it's a forward or a nested rfc822 attachment was present, fail closed!
  if (strictForward) {
    return { wrote: "", forwarded: cleaned };
  }

  // Check for a clean trailing `>`-quoted reply block (with or without Gmail signature below it)
  const directQuote = findTrailingQuotedReply(lines, lines.length);
  if (directQuote) {
    return resolveSplitBefore(
      lines,
      directQuote.wroteEnd,
      lines.slice(directQuote.quoteStart).join("\n").trim(),
      { cleaned, strictForward: false },
    );
  }
  const sigIdx = findTrailingSignatureIndex(lines);
  if (sigIdx > 0) {
    const quoteBeforeSig = findTrailingQuotedReply(lines, sigIdx);
    if (quoteBeforeSig) {
      return resolveSplitBefore(
        lines,
        quoteBeforeSig.wroteEnd,
        lines.slice(quoteBeforeSig.quoteStart).join("\n").trim(),
        { cleaned, strictForward: false },
      );
    }
  }

  // If the email contains any `>`-quoted lines we couldn't cleanly separate, fail closed!
  if (firstQuotedLineIndex(lines) !== -1) {
    return { wrote: "", forwarded: cleaned };
  }

  return { wrote: cleaned, forwarded: "" };
}

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTH_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function formatShortDay(dateKey: string): string {
  const [y, m, d] = dateKey.split("-").map(Number);
  if (!y || !m || !d) return dateKey;
  const dt = new Date(y, m - 1, d);
  const weekday = WEEKDAY_SHORT[dt.getDay()];
  const month = MONTH_SHORT[m - 1];
  return weekday && month ? `${weekday}, ${month} ${d}` : dateKey;
}

function formatTime12h(hhmm: string): string {
  const [hRaw, mRaw] = hhmm.split(":");
  const h = Number(hRaw);
  const m = Number(mRaw);
  if (!Number.isInteger(h) || !Number.isInteger(m)) return hhmm;
  const period = h >= 12 ? "PM" : "AM";
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${String(m).padStart(2, "0")} ${period}`;
}

/** Formats a parsed calendar invitation as e.g. `"Invitation: Tue, Jan 5, 3:00 PM"`. */
export function formatInvitationLine(invitation: EmailInvitation): string {
  const prefix = invitation.canceled ? "Canceled invitation" : "Invitation";
  const startDay = formatShortDay(invitation.dateKey);
  let when: string;
  if (invitation.allDay || !invitation.startTimeLabel) {
    when =
      invitation.endDateKey && invitation.endDateKey > invitation.dateKey
        ? `${startDay} – ${formatShortDay(invitation.endDateKey)}`
        : startDay;
  } else {
    const startTime = formatTime12h(invitation.startTimeLabel);
    if (invitation.endDateKey && invitation.endDateKey > invitation.dateKey) {
      const endPart = invitation.endTimeLabel
        ? `${formatShortDay(invitation.endDateKey)}, ${formatTime12h(invitation.endTimeLabel)}`
        : formatShortDay(invitation.endDateKey);
      when = `${startDay}, ${startTime} – ${endPart}`;
    } else if (invitation.endTimeLabel && invitation.endTimeLabel !== invitation.startTimeLabel) {
      when = `${startDay}, ${startTime}–${formatTime12h(invitation.endTimeLabel)}`;
    } else {
      when = `${startDay}, ${startTime}`;
    }
  }
  const location = invitation.location ? cleanLine(invitation.location) : "";
  return location ? `${prefix}: ${when} · ${location}` : `${prefix}: ${when}`;
}

/**
 * Reads structured email provenance from an item (`meta.email`), with safe fail-closed fallback
 * for legacy email items (`meta.connector === "email"` created before structured metadata).
 */
export function readItemEmailMeta(
  item: Pick<Item, "meta" | "description">,
): StoredEmailMeta | null {
  const raw = item.meta?.email;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.from === "string" && rec.from.trim() && rec.approvedSender === true) {
      const out: StoredEmailMeta = {
        from: cleanLine(rec.from),
        approvedSender: true,
      };
      if (typeof rec.fromDisplay === "string" && rec.fromDisplay.trim()) {
        out.fromDisplay = cleanLine(rec.fromDisplay);
      }
      if (typeof rec.wrote === "string" && rec.wrote.trim()) {
        out.wrote = cleanText(rec.wrote).trim();
      }
      if (typeof rec.forwarded === "string" && rec.forwarded.trim()) {
        out.forwarded = cleanText(rec.forwarded).trim();
      }
      if (rec.hasForwardedFollowup === true) {
        out.hasForwardedFollowup = true;
      }
      if (rec.invitation && typeof rec.invitation === "object" && !Array.isArray(rec.invitation)) {
        const inv = rec.invitation as Record<string, unknown>;
        if (typeof inv.dateKey === "string" && inv.dateKey.trim()) {
          out.invitation = {
            dateKey: cleanLine(inv.dateKey),
            endDateKey: typeof inv.endDateKey === "string" ? cleanLine(inv.endDateKey) : null,
            startTimeLabel:
              typeof inv.startTimeLabel === "string" ? cleanLine(inv.startTimeLabel) : null,
            endTimeLabel: typeof inv.endTimeLabel === "string" ? cleanLine(inv.endTimeLabel) : null,
            allDay: Boolean(inv.allDay),
            summary: typeof inv.summary === "string" ? cleanLine(inv.summary) : null,
            location: typeof inv.location === "string" ? cleanLine(inv.location) : null,
            ...(inv.canceled ? { canceled: true } : {}),
          };
        }
      }
      return out;
    }
  }

  // Legacy email items created before `meta.email` existed: fail closed (all body text as `forwarded`).
  if (item.meta?.connector === "email") {
    const lines = item.description.split("\n");
    const firstLine = lines[0] ?? "";
    const fromHeader = /^From\s+(.+?),\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.exec(firstLine);
    const fromDisplay = fromHeader?.[1] ? cleanLine(fromHeader[1].replaceAll("\\", "")) : "";
    const fromAddress = fromDisplay ? extractEmailAddress(fromDisplay) : "";
    const body = (fromHeader ? lines.slice(2).join("\n") : item.description).trim();
    if (fromAddress) {
      return {
        from: fromAddress,
        ...(fromDisplay ? { fromDisplay } : {}),
        approvedSender: true,
        ...(body ? { forwarded: cleanText(body) } : {}),
      };
    }
  }

  return null;
}
