/**
 * Decides who an email is really from, and whether they sent it to this mailbox.
 *
 * Anyone can write any name in an email's `From` line. The one part a sender can't write is the
 * `Authentication-Results` header that the mailbox's own mail server puts above everything it
 * received. When that server reports `dmarc=pass` for the domain in the `From` line, the domain's
 * own mail service vouches for the address.
 *
 * It still vouches when someone else sends the same email again. So the email also has to name this
 * mailbox as a recipient and be a week old at most, and B4Work adds each Message-ID only once.
 * The sender's mail service normally signs all three, so nobody else can change them.
 *
 * Anything unusual counts as unconfirmed. Such an email is only reported to the user, so reading a
 * strange header as harmless would be the more expensive mistake.
 */

export type SenderCheck =
  | { result: "confirmed"; address: string; messageId: string }
  /** From someone who isn't on the list, so it's none of B4Work's business. */
  | { result: "unapproved" }
  | { result: "unconfirmed"; reason: string };

/** All header lines of one email together. Real ones take a few KB. */
export const MAX_HEADERS_LEN = 256 * 1024;
/** One header line. Far longer than any real one, so a hostile email can't cost much time. */
const MAX_HEADER_LEN = 20_000;
/** Mail servers stop trying to deliver an email after about five days. */
const MAX_DELIVERY_MS = 7 * 24 * 60 * 60 * 1000;

export function checkSender(
  rawHeaders: string,
  options: {
    /** The mailbox itself. */
    address: string;
    approvedSenders: readonly string[];
    authServer: string;
    /** When the mailbox got the email, by its server's clock. */
    receivedAt: string;
  },
): SenderCheck {
  const refuse = (reason: string): SenderCheck => ({ result: "unconfirmed", reason });

  // Cut off there, so a second From line could be missing
  if (rawHeaders.length >= MAX_HEADERS_LEN) return refuse("Its headers are too long to check.");
  const headers = parseHeaders(rawHeaders);
  if (!headers) return refuse("Its headers are malformed.");
  /** The header's value, if there's exactly one. Of two, one could have been added later. */
  const readOnly = (name: string): string | null => {
    const [first, second] = headers.filter((header) => header.name === name);
    return first && !second ? first.value : null;
  };
  const from = readOnly("from");
  if (from === null) return refuse("It doesn't have exactly one From line.");
  const address = readFromAddress(from);
  if (!address) return refuse("Its From line isn't one plain email address.");
  if (!options.approvedSenders.includes(address)) return { result: "unapproved" };

  // Servers add headers at the top, so the first one was added last: by the mailbox's own server
  const topResult = headers.find((header) => header.name === "authentication-results");
  const result = topResult ? readAuthResults(topResult.value) : null;
  if (!result) return refuse("The mail server's check on the sender is missing or malformed.");
  if (!isServer(result.server, options.authServer)) {
    return refuse(`The sender was checked by ${result.server}, not ${options.authServer}.`);
  }
  const domain = address.slice(address.lastIndexOf("@") + 1);
  if (!result.dmarc) {
    return refuse(`${domain} doesn't use DMARC, so the mail server can't confirm who sent this.`);
  }
  if (result.dmarc.verdict !== "pass" || result.dmarc.domain !== domain) {
    return refuse(`The mail server couldn't confirm that ${domain} sent this.`);
  }
  if (!isSentTo(options.address, [readOnly("to"), readOnly("cc")])) {
    return refuse(`It isn't addressed to ${options.address}.`);
  }
  const messageId = readOnly("message-id")?.replace(/\s+/g, " ");
  if (!messageId) return refuse("It doesn't have exactly one Message-ID line.");
  const writtenAt = Date.parse(readOnly("date") ?? "");
  if (Number.isNaN(writtenAt)) return refuse("It doesn't have exactly one Date line with a date.");
  if (Date.parse(options.receivedAt) - writtenAt > MAX_DELIVERY_MS) {
    return refuse(
      "It was written more than a week before it arrived, so someone may have sent an old email again.",
    );
  }
  return { result: "confirmed", address, messageId };
}

interface Header {
  name: string;
  value: string;
}

/** The header fields in order, names in lower case. Null when any line isn't a proper header. */
export function parseHeaders(raw: string): Header[] | null {
  const headers: Array<{ name: string; lines: string[] }> = [];
  for (const line of raw.replaceAll("\r\n", "\n").split("\n")) {
    if (line === "") break;
    if (hasControlCharacter(line)) return null;
    if (line.startsWith(" ") || line.startsWith("\t")) {
      const last = headers.at(-1);
      if (!last) return null;
      last.lines.push(line.trim());
      continue;
    }
    const match = /^([!-9;-~]+)[ \t]*:(.*)$/.exec(line);
    if (!match) return null;
    headers.push({ name: (match[1] ?? "").toLowerCase(), lines: [(match[2] ?? "").trim()] });
  }
  return headers.map(({ name, lines }) => ({ name, value: lines.filter(Boolean).join(" ") }));
}

function hasControlCharacter(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    const code = line.charCodeAt(i);
    if ((code < 32 && code !== 9) || code === 127) return true;
  }
  return false;
}

const ADDRESS = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+";
const BARE_ADDRESS = new RegExp(`^(${ADDRESS})$`);
/** RFC 2047 encoded-word token (`=?charset?Q|B?text?=`), forbidding angle-addr and quote delimiters. */
const RFC2047_WORD_STICKY = /=\?[A-Za-z0-9._*-]+\?[bBqQ]\?[^?\s<>\\"]+\?=/y;
const UNQUOTED_DISPLAY_FORBIDDEN = /["\\<>@,;:()[\]\s]/;
const PLAIN_DOMAIN_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const HEADER_FROM_PREFIX_RE = /(?:^|[\s;])header\.from\s*=\s*$/i;

function isValidDisplayName(display: string): boolean {
  let i = 0;
  while (i < display.length) {
    const ch = display.charAt(i);
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < display.length) {
        const inner = display.charAt(i);
        if (inner === "\\") {
          if (i + 1 >= display.length) return false;
          i += 2;
        } else if (inner === '"') {
          i += 1;
          closed = true;
          break;
        } else {
          i += 1;
        }
      }
      if (!closed) return false;
      if (i < display.length && display.charAt(i) !== " " && display.charAt(i) !== "\t") {
        return false;
      }
      continue;
    }
    if (display.startsWith("=?", i)) {
      RFC2047_WORD_STICKY.lastIndex = i;
      if (!RFC2047_WORD_STICKY.test(display)) return false;
      i = RFC2047_WORD_STICKY.lastIndex;
      if (i < display.length && display.charAt(i) !== " " && display.charAt(i) !== "\t") {
        return false;
      }
      continue;
    }
    if (UNQUOTED_DISPLAY_FORBIDDEN.test(ch)) return false;
    while (i < display.length && !UNQUOTED_DISPLAY_FORBIDDEN.test(display.charAt(i))) {
      i += 1;
    }
  }
  return true;
}

function readFromAddress(value: string): string | null {
  if (value.length > MAX_HEADER_LEN) return null;
  const bare = BARE_ADDRESS.exec(value);
  if (bare?.[1]) return bare[1].toLowerCase();
  if (!value.endsWith(">")) return null;
  const openAngle = value.lastIndexOf("<");
  if (openAngle === -1) return null;
  const address = value.slice(openAngle + 1, -1);
  if (!BARE_ADDRESS.test(address)) return null;
  const display = value.slice(0, openAngle);
  if (!isValidDisplayName(display)) return null;
  return address.toLowerCase();
}

/** Whether one of these To and Cc lines names the mailbox. */
function isSentTo(mailbox: string, lines: ReadonlyArray<string | null>): boolean {
  const wanted = normalizeAddress(mailbox);
  return lines.some((line) =>
    readRecipients(line ?? "")
      .map(normalizeAddress)
      .includes(wanted),
  );
}

/** The addresses in a To or Cc line, without the names, because those can say anything. */
function readRecipients(value: string): string[] {
  let plain = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i += 1) {
    const char = value.charAt(i);
    if (char === "\\") {
      i += 1;
    } else if (char === '"' && depth === 0) {
      quoted = !quoted;
    } else if (!quoted && char === "(") {
      depth += 1;
    } else if (!quoted && char === ")") {
      depth = Math.max(0, depth - 1);
    } else if (!quoted && depth === 0) {
      plain += char;
    }
  }
  return plain.split(/[,;:]/).map((entry) => {
    const [address = ""] = entry.slice(entry.lastIndexOf("<") + 1).split(">");
    return address.trim();
  });
}

/** One spelling per mailbox: `tasks+home@` reaches `tasks@`, and Gmail ignores dots. */
function normalizeAddress(address: string): string {
  const [name = "", domain = "", ...rest] = address.toLowerCase().split("@");
  if (rest.length > 0) return "";
  const [mailbox = ""] = name.split("+");
  return domain === "gmail.com" || domain === "googlemail.com"
    ? `${mailbox.replaceAll(".", "")}@gmail.com`
    : `${mailbox}@${domain}`;
}

interface AuthResults {
  server: string;
  dmarc: { verdict: string; domain: string } | null;
}

/**
 * Reads an `Authentication-Results` value (RFC 8601): the server's name, then one result per check,
 * separated by semicolons. Parts of it repeat what the sender wrote, such as the bounce address, so
 * comments and quoted text are dropped first, and anything that could hide more text is refused.
 */
function readAuthResults(value: string): AuthResults | null {
  if (value.length > MAX_HEADER_LEN) return null;
  const plain = dropCommentsAndQuotes(value);
  if (plain === null) return null;
  const [head = "", ...results] = plain.split(";");
  // The name may be followed by the version of the format
  const server = /^\s*([a-z0-9.-]+)(?:\s+\d+)?\s*$/i.exec(head)?.[1]?.toLowerCase();
  if (!server) return null;

  let spfResults = 0;
  let dmarc: AuthResults["dmarc"] = null;
  for (const result of results) {
    const text = result.trim();
    if (text === "" || text.toLowerCase() === "none") continue;
    const [check = "", ...properties] = text.replace(/\s*=\s*/g, "=").split(/\s+/);
    const eqIdx = check.indexOf("=");
    if (eqIdx === -1) return null;
    const method = check.slice(0, eqIdx).toLowerCase();
    const verdict = check.slice(eqIdx + 1).toLowerCase();
    const isStandardMethod = /^[a-z0-9-]+(?:\/\d+)?$/.test(method);
    const isDottedExtensionMethod =
      !isStandardMethod && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(method);
    if (isStandardMethod) {
      if (!/^[a-z]+$/.test(verdict)) return null;
    } else if (isDottedExtensionMethod) {
      if (!/^(?:[a-z0-9_.-]+|"")$/.test(verdict)) return null;
    } else {
      return null;
    }
    if (method === "spf") spfResults += 1;
    if (method !== "dmarc") continue;
    // One result, about one domain. Two would mean that one of them isn't the server's own.
    const domains = properties.filter((property) => /^header\.from=/i.test(property));
    if (dmarc || domains.length !== 1 || properties.some((p) => /^(?:smtp|body)\./i.test(p))) {
      return null;
    }
    const rawDomain = (domains[0] ?? "").slice("header.from=".length);
    const domain = (
      /^"([a-z0-9-]+(?:\.[a-z0-9-]+)+)"$/i.exec(rawDomain)?.[1] ?? rawDomain
    ).toLowerCase();
    dmarc = { verdict, domain };
  }
  return spfResults > 1 ? null : { server, dmarc };
}

/** Null when quotes or parentheses don't pair up, or are nested in a way that could mislead. */
function dropCommentsAndQuotes(value: string): string | null {
  let plain = "";
  let depth = 0;
  let quoted = false;
  let quotedBuf = "";
  let preserveQuotedDomain = false;
  for (const char of value) {
    if (char === "\\") return null;
    if (char === '"') {
      if (depth > 0) return null;
      if (!quoted) {
        quoted = true;
        quotedBuf = "";
        preserveQuotedDomain = HEADER_FROM_PREFIX_RE.test(plain);
      } else {
        quoted = false;
        // Keeps quoted text from joining what is around it; preserve strictly domain-only
        // `header.from="example.com"` values (RFC 8601) while dropping all other quoted text.
        plain += preserveQuotedDomain && PLAIN_DOMAIN_RE.test(quotedBuf) ? `"${quotedBuf}"` : '""';
        quotedBuf = "";
        preserveQuotedDomain = false;
      }
    } else if (quoted) {
      if (char === ";") return null;
      quotedBuf += char;
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
      if (depth < 0) return null;
      plain += " ";
    } else if (depth === 0) {
      plain += char;
    }
  }
  return depth === 0 && !quoted ? plain : null;
}

/** True for the server itself and its subdomains: large services check mail on many servers. */
function isServer(name: string, expected: string): boolean {
  return name === expected || name.endsWith(`.${expected}`);
}
