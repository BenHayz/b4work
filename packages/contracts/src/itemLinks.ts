export const MAX_ITEM_LINKS = 15;
export const MAX_ITEM_LINK_URL_LEN = 2048;
export const MAX_ITEM_LINK_TITLE_LEN = 120;

export const ITEM_LINK_KINDS = ["pr", "issue", "doc", "commit", "url"] as const;
export type ItemLinkKind = (typeof ITEM_LINK_KINDS)[number];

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
 * Allows ONLY `http:` or `https:` URLs with a non-empty hostname and rejects control characters,
 * internal whitespace, protocol-relative (`//...`), backslash prefixes, and unsafe schemes
 * (`javascript:`, `data:`, `vbscript:`, `file:`, `blob:`, `mailto:`, etc.).
 */
export function validateItemLinkUrl(
  raw: unknown,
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
  if (!/^https?:\/\//i.test(trimmed)) {
    return { ok: false, error: "Only http:// and https:// URLs are allowed" };
  }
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
export function readItemLinks(meta: Record<string, unknown> | null | undefined): ItemLink[] {
  if (!meta || !Array.isArray(meta.links)) return [];
  const seenIds = new Set<string>();
  const out: ItemLink[] = [];
  for (const entry of meta.links) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim().slice(0, 64) : "";
    if (!id || seenIds.has(id)) continue;
    const urlCheck = validateItemLinkUrl(rec.url);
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
