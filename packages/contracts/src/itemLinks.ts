export const MAX_ITEM_LINKS = 15;
export const MAX_ITEM_LINK_URL_LEN = 2048;
export const MAX_ITEM_LINK_TITLE_LEN = 120;

export const ITEM_LINK_KINDS = ["pr", "issue", "doc", "commit", "url"] as const;
export type ItemLinkKind = (typeof ITEM_LINK_KINDS)[number];

/** Local app-link schemes allowed ONLY for human-authored item links (never agents or imports). */
export const HUMAN_ITEM_LINK_SCHEMES = ["message:", "obsidian:", "notion:"] as const;
const HUMAN_APP_SCHEME_SET = new Set<string>(HUMAN_ITEM_LINK_SCHEMES);

export interface ValidateItemLinkUrlOptions {
  /**
   * Allow approved local app-link schemes (`message:`, `obsidian:`, `notion:`) alongside `http:`
   * and `https:`. MUST only be enabled for trusted human-authored item links (never for agents,
   * proposals, untrusted imports, or Markdown vault folder sync).
   */
  allowAppSchemes?: boolean;
}

export interface ItemLink {
  id: string;
  url: string;
  title?: string;
  kind: ItemLinkKind;
}

const ITEM_LINK_KIND_SET = new Set<string>(ITEM_LINK_KINDS);

function hasControlChars(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/**
 * Strictly validates an external reference link URL.
 * By default allows ONLY `http:` or `https:` URLs with a non-empty hostname and rejects control
 * characters, internal whitespace, protocol-relative (`//...`), backslash prefixes, and unsafe
 * schemes (`javascript:`, `data:`, `vbscript:`, `file:`, `blob:`, `mailto:`, etc.).
 * When `allowAppSchemes: true` is passed for human-authored links, also allows `message:`,
 * `obsidian:`, and `notion:` URLs with a non-empty target.
 */
export function validateItemLinkUrl(
  raw: unknown,
  options: ValidateItemLinkUrlOptions = {},
): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: "Link URL must be a string" };
  }
  if (hasControlChars(raw)) {
    return { ok: false, error: "Link URL cannot contain control characters" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Link URL is required" };
  }
  if (trimmed.length > MAX_ITEM_LINK_URL_LEN) {
    return {
      ok: false,
      error: `Link URL must be at most ${MAX_ITEM_LINK_URL_LEN} characters`,
    };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, error: "Link URL cannot contain whitespace" };
  }
  if (trimmed.startsWith("//") || trimmed.startsWith("\\")) {
    return { ok: false, error: "Link URL must include http:// or https://" };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    if (/^https?:\/\/[^/?#]*\\/i.test(trimmed)) {
      return { ok: false, error: "Link URL authority cannot contain backslashes" };
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, error: "Link URL is not a valid http(s) URL" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, error: "Only http:// and https:// URLs are allowed" };
    }
    if (!parsed.hostname) {
      return { ok: false, error: "Link URL must include a hostname" };
    }
    return { ok: true, url: trimmed };
  }

  if (options.allowAppSchemes !== true) {
    return { ok: false, error: "Only http:// and https:// URLs are allowed" };
  }

  const schemeMatch = /^([a-z][a-z0-9+.-]*:)(.*)$/i.exec(trimmed);
  if (!schemeMatch?.[1]) {
    return {
      ok: false,
      error: "Only http://, https://, message:, obsidian:, and notion: links are allowed",
    };
  }
  const scheme = schemeMatch[1].toLowerCase();
  const rest = schemeMatch[2] ?? "";
  if (!HUMAN_APP_SCHEME_SET.has(scheme)) {
    return {
      ok: false,
      error: "Only http://, https://, message:, obsidian:, and notion: links are allowed",
    };
  }
  if (rest.includes("\\")) {
    return { ok: false, error: "Link URL cannot contain backslashes" };
  }
  if (scheme === "message:") {
    // Apple Mail uses both `message://%3Cid@host%3E` and `message:%3Cid@host%3E`
    const target = rest.startsWith("//") ? rest.slice(2) : rest;
    if (!target || target.startsWith("/")) {
      return { ok: false, error: "Message link must include a message address" };
    }
  } else if (!rest.startsWith("//") || rest.length <= 2 || rest[2] === "/") {
    return { ok: false, error: `${scheme}// link must include a target` };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Link URL is not a valid ${scheme} URL` };
  }
  if (parsed.protocol !== scheme) {
    return {
      ok: false,
      error: "Only http://, https://, message:, obsidian:, and notion: links are allowed",
    };
  }
  return { ok: true, url: trimmed };
}

/**
 * Canonical key for deduplicating http(s) item links: normalizes scheme, host, and default port
 * via `URL.href` while preserving exact case sensitivity of path, query string, and fragment.
 */
export function normalizeItemLinkKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    return new URL(trimmed).href;
  } catch {
    return trimmed;
  }
}

const CLICK_TRACKING_PARAMS = new Set(["fbclid", "gclid"]);

/**
 * Strips click-counting tracking parameters (`utm_*`, `fbclid`, `gclid`) from an `http(s)://` URL
 * while leaving every other query parameter and untouched URLs completely unchanged.
 */
export function stripTrackingParams(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return trimmed;

  let removed = false;
  for (const key of [...parsed.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith("utm_") || CLICK_TRACKING_PARAMS.has(lower)) {
      parsed.searchParams.delete(key);
      removed = true;
    }
  }
  if (!removed) return trimmed;

  const hadBareRoot = /^https?:\/\/[^/?#]+\?/i.test(trimmed);
  const cleaned = parsed.toString();
  if (hadBareRoot && parsed.pathname === "/" && !parsed.search && !parsed.hash) {
    return cleaned.replace(/\/$/, "");
  }
  return cleaned;
}

/** What a link is called if nobody gives it a name, such as "example.com/plan". */
export function shortAddress(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.protocol === "message:") return "Email message";
  if (parsed.protocol === "obsidian:") {
    const file = parsed.searchParams.get("file") ?? parsed.searchParams.get("name");
    const leaf = file?.split("/").filter(Boolean).at(-1);
    const vault = parsed.searchParams.get("vault");
    if (leaf) return `Obsidian: ${leaf}`;
    if (vault) return `Obsidian: ${vault}`;
    return "Obsidian";
  }
  if (parsed.protocol === "notion:") {
    const end = parsed.pathname.split("/").filter(Boolean).slice(-1).join("/");
    if (end) return `Notion: ${end}`;
    return parsed.hostname && parsed.hostname !== "www.notion.so"
      ? `Notion: ${parsed.hostname}`
      : "Notion";
  }
  const { hostname, pathname } = parsed;
  const end = pathname.split("/").filter(Boolean).slice(-2).join("/");
  return end ? `${hostname}/${end}` : hostname;
}

/**
 * Strips trailing prose punctuation (`.,;:!?` and unmatched closing brackets) from a raw URL
 * candidate while keeping balanced parentheses inside URLs (such as Wikipedia articles).
 */
export function trimTrailingUrlPunctuation(raw: string): string {
  let out = raw;
  while (out.length > 0) {
    const last = out[out.length - 1];
    if (
      last === "." ||
      last === "," ||
      last === ";" ||
      last === ":" ||
      last === "!" ||
      last === "?"
    ) {
      out = out.slice(0, -1);
      continue;
    }
    if (last === ")" || last === "]" || last === "}" || last === ">") {
      const open = last === ")" ? "(" : last === "]" ? "[" : last === "}" ? "{" : "<";
      let opens = 0;
      let closes = 0;
      for (let i = 0; i < out.length; i += 1) {
        if (out[i] === open) opens += 1;
        else if (out[i] === last) closes += 1;
      }
      if (closes > opens) {
        out = out.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return out;
}

export interface FoundWebUrl {
  url: string;
  label?: string;
}

/**
 * Finds valid, deduplicated `http(s)://` URLs inside plain text (including `[Label](https://…)`
 * Markdown links and bare web addresses), preserving their order of appearance.
 */
export function findWebUrlsInText(text: string): FoundWebUrl[] {
  if (!text || !/https?:\/\//i.test(text)) return [];
  const results: FoundWebUrl[] = [];
  const seen = new Set<string>();
  const add = (rawUrl: string, label?: string) => {
    const check = validateItemLinkUrl(rawUrl);
    if (!check.ok) return;
    const key = normalizeItemLinkKey(check.url);
    if (seen.has(key)) return;
    seen.add(key);
    const cleanLabel = label?.trim().slice(0, MAX_ITEM_LINK_TITLE_LEN);
    results.push({
      url: check.url,
      ...(cleanLabel ? { label: cleanLabel } : {}),
    });
  };

  let i = 0;
  const n = text.length;
  while (i < n) {
    if (text[i] === "[") {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket > i + 1 && text[closeBracket + 1] === "(") {
        const label = text.slice(i + 1, closeBracket);
        if (!label.includes("\n") && !label.includes("[")) {
          const urlStart = closeBracket + 2;
          let depth = 1;
          let j = urlStart;
          while (j < n && depth > 0 && !/\s/.test(text[j] ?? "")) {
            if (text[j] === "(") depth += 1;
            else if (text[j] === ")") depth -= 1;
            if (depth > 0) j += 1;
          }
          if (depth === 0 && j > urlStart) {
            const candidate = text.slice(urlStart, j);
            if (validateItemLinkUrl(candidate).ok) {
              add(candidate, label);
              i = j + 1;
              continue;
            }
          }
        }
      }
    }

    if (
      (text[i] === "h" || text[i] === "H") &&
      /^https?:\/\//i.test(text.slice(i, i + 8)) &&
      (i === 0 || /[\s([{<"'`=:,-]/.test(text[i - 1] ?? ""))
    ) {
      let end = i;
      while (end < n && !/[\s"'`<>]/.test(text[end] ?? "")) end += 1;
      const candidate = trimTrailingUrlPunctuation(text.slice(i, end));
      if (candidate) add(candidate);
      i = end;
      continue;
    }

    i += 1;
  }

  return results;
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

const FORGE_PR_PATH = /(?:^|\/)[^/]+\/[^/]+\/pulls?\/\d+(?:\/|$)/;
const FORGE_ISSUE_PATH = /(?:^|\/)[^/]+\/[^/]+\/issues\/\d+(?:\/|$)/;
const FORGE_COMMIT_PATH = /(?:^|\/)[^/]+\/[^/]+\/commit\/[0-9a-f]{7,64}(?:\/|$)/;
const GITLAB_MR_PATH = /(?:^|\/)-\/merge_requests\/\d+(?:\/|$)/;
const GITLAB_ISSUE_PATH = /(?:^|\/)-\/issues\/\d+(?:\/|$)/;
const GITLAB_COMMIT_PATH = /(?:^|\/)-\/commit\/[0-9a-f]{7,64}(?:\/|$)/;

/**
 * Pure client-only link kind inference based on URL host/path (zero network fetches / zero SSRF).
 */
export function inferItemLinkKind(rawUrl: string): ItemLinkKind {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === "obsidian:" || parsed.protocol === "notion:") return "doc";
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "url";
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();

    if (hostMatches(host, "github.com")) {
      if (path.includes("/pull/")) return "pr";
      if (path.includes("/issues/")) return "issue";
      if (path.includes("/commit/")) return "commit";
    }
    if (hostMatches(host, "gitlab.com")) {
      if (path.includes("/-/merge_requests/")) return "pr";
      if (path.includes("/-/issues/")) return "issue";
      if (path.includes("/-/commit/")) return "commit";
    }
    if (
      hostMatches(host, "notion.so") ||
      hostMatches(host, "notion.site") ||
      hostMatches(host, "linear.app") ||
      hostMatches(host, "docs.google.com") ||
      hostMatches(host, "coda.io") ||
      (hostMatches(host, "atlassian.net") && path.includes("/wiki")) ||
      host.startsWith("confluence.")
    ) {
      return "doc";
    }
    if (FORGE_PR_PATH.test(path) || GITLAB_MR_PATH.test(path)) return "pr";
    if (FORGE_ISSUE_PATH.test(path) || GITLAB_ISSUE_PATH.test(path)) return "issue";
    if (FORGE_COMMIT_PATH.test(path) || GITLAB_COMMIT_PATH.test(path)) return "commit";
    return "url";
  } catch {
    return "url";
  }
}

/**
 * Defensively reads and re-validates `item.meta.links` so corrupted/legacy rows can NEVER render
 * an unsafe `href` in the browser or Markdown handoff prompt.
 */
export function readItemLinks(
  meta: Record<string, unknown> | null | undefined,
  options: ValidateItemLinkUrlOptions = { allowAppSchemes: true },
): ItemLink[] {
  if (!meta || !Array.isArray(meta.links)) return [];
  const seenIds = new Set<string>();
  const out: ItemLink[] = [];
  for (const entry of meta.links) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim().slice(0, 64) : "";
    if (!id || seenIds.has(id)) continue;
    const urlCheck = validateItemLinkUrl(rec.url, options);
    if (!urlCheck.ok) continue;
    const rawKind = typeof rec.kind === "string" ? rec.kind : "";
    const kind: ItemLinkKind = ITEM_LINK_KIND_SET.has(rawKind)
      ? (rawKind as ItemLinkKind)
      : inferItemLinkKind(urlCheck.url);
    let title: string | undefined;
    if (typeof rec.title === "string" && !hasControlChars(rec.title)) {
      const trimmedTitle = rec.title.trim().slice(0, MAX_ITEM_LINK_TITLE_LEN);
      if (trimmedTitle) title = trimmedTitle;
    }
    seenIds.add(id);
    out.push({
      id,
      url: urlCheck.url,
      ...(title ? { title } : {}),
      kind,
    });
    if (out.length >= MAX_ITEM_LINKS) break;
  }
  return out;
}
