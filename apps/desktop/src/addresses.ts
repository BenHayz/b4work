import { readFileAddress } from "@b4work/contracts/files";
import { validateItemLinkUrl } from "@b4work/contracts/itemLinks";
import { cleanLine } from "@b4work/contracts/text";

/**
 * What an address leads to: a "page" of B4Work, a "file" in it, or something "outside", which
 * belongs in the browser, the email app, or an approved note app (`message:`, `obsidian:`,
 * `notion:`). Others could start any program, so they lead nowhere.
 */
export function kindOf(address: string, home: string | null): "page" | "file" | "outside" | null {
  if (!URL.canParse(address)) return null;
  const { origin, pathname, protocol } = new URL(address);
  if (home && URL.canParse(home) && origin === new URL(home).origin) {
    return pathname.startsWith("/files/") ? "file" : "page";
  }
  if (["http:", "https:", "mailto:", "tel:"].includes(protocol)) return "outside";
  return validateItemLinkUrl(address, { allowAppSchemes: true }).ok ? "outside" : null;
}

/**
 * The readable filename from a `/files/...` URL (such as `notes.txt` or `plan.svg`), used as the
 * title of a standalone file window when the file brings no title of its own.
 */
export function fileTitleOf(address: string): string | null {
  const pathname = URL.canParse(address)
    ? new URL(address).pathname
    : address.startsWith("/")
      ? (address.split(/[?#]/, 1)[0] ?? "")
      : "";
  if (!pathname.startsWith("/files/")) return null;

  const parsed = readFileAddress(pathname);
  if (parsed) {
    const clean = cleanLine(parsed.name);
    return clean && clean !== "." && clean !== ".." ? clean : null;
  }

  const segments = pathname.slice("/files/".length).split("/").filter(Boolean);
  if (segments.length === 0) return null;
  // A bare content hash without a filename segment has no user-facing name to show
  if (segments.length === 1 && /^[0-9a-f]{32}$/i.test(segments[0] ?? "")) return null;
  const raw = segments.at(-1) ?? "";
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  if (decoded === "." || decoded === ".." || /[/\\]/.test(decoded)) return null;
  const clean = cleanLine(decoded);
  return clean && clean !== "." && clean !== ".." ? clean : null;
}

/** Whether a `page-title-updated` event carries an explicit, non-empty document title. */
export function shouldUseExplicitPageTitle(title: string, explicitSet: boolean): boolean {
  return explicitSet && cleanLine(title).length > 0;
}

/** Returns the normalized origin for `http:` / `https:` URLs, or null for any other scheme or invalid URL. */
export function originOf(raw: string | null | undefined): string | null {
  if (!raw || !URL.canParse(raw)) return null;
  const parsed = new URL(raw);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed.origin;
}

/** Whether `raw` is a valid `http:` or `https:` URL. */
export function isHttpOrHttps(raw: string): boolean {
  return originOf(raw) !== null;
}

/**
 * Validates `params.srcURL` before passing it to `webContents.downloadURL`. Only `http:` / `https:`
 * URLs are ever allowed (and file windows are restricted strictly to same-origin `/files/` URLs).
 */
export function isSafeDownloadUrl(
  rawUrl: string | null | undefined,
  options?: { home?: string | null; fileOnly?: boolean },
): boolean {
  if (!rawUrl || !URL.canParse(rawUrl)) return false;
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (options?.fileOnly) {
    if (!options.home) return false;
    return kindOf(rawUrl, options.home) === "file";
  }
  return true;
}

const FILE_VIEWER_INTERNAL_PROTOCOLS = new Set([
  "chrome-extension:",
  "chrome-untrusted:",
  "blob:",
  "data:",
  "devtools:",
]);

const FILE_SUBFRAME_INTERNAL_PROTOCOLS = new Set([
  "chrome-extension:",
  "chrome-untrusted:",
  "blob:",
]);

function hasRawPathTraversal(rawUrl: string): boolean {
  const beforeQuery = rawUrl.split(/[?#]/, 1)[0] ?? "";
  return /(?:^|[\\/])\.\.(?:[\\/]|$)|%2e%2e/i.test(beforeQuery);
}

/**
 * Network filter for the isolated non-persistent file-window session: permits same-origin `/files/`
 * loads and Chromium's built-in PDF viewer internals while blocking `/api/*`, app pages,
 * WebSockets, and external origins.
 */
export function isAllowedFileSessionRequest(rawUrl: string, home: string | null): boolean {
  if (!rawUrl || !URL.canParse(rawUrl)) return false;
  const parsed = new URL(rawUrl);
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return home !== null && kindOf(rawUrl, home) === "file" && !hasRawPathTraversal(rawUrl);
  }
  if (parsed.protocol === "ws:" || parsed.protocol === "wss:") return false;
  return FILE_VIEWER_INTERNAL_PROTOCOLS.has(parsed.protocol);
}

function isAllowedFileSubframeUrl(rawUrl: string, home: string | null): boolean {
  if (rawUrl === "about:blank") return true;
  if (!URL.canParse(rawUrl)) return false;
  const parsed = new URL(rawUrl);
  if (FILE_SUBFRAME_INTERNAL_PROTOCOLS.has(parsed.protocol)) return true;
  return home !== null && kindOf(rawUrl, home) === "file" && !hasRawPathTraversal(rawUrl);
}

export type NavigationDecision = "allow" | "deny" | "open" | "open-external";

/**
 * Unified navigation/redirect/subframe/window-open policy for page windows and isolated file windows.
 */
export function decideNavigation(params: {
  windowKind: "page" | "file";
  eventKind: "will-navigate" | "will-redirect" | "will-frame-navigate" | "window-open";
  url: string;
  isMainFrame: boolean;
  home: string | null;
}): NavigationDecision {
  const { windowKind, eventKind, url, isMainFrame, home } = params;
  const kind = kindOf(url, home);

  if (windowKind === "page") {
    if (eventKind === "window-open") return "open";
    if (eventKind === "will-navigate") return kind === "page" ? "allow" : "open";
    // `will-redirect` and `will-frame-navigate` never duplicate `will-navigate`'s `open()`
    if (isMainFrame) return kind === "page" ? "allow" : "deny";
    return kind === "page" || url === "about:blank" ? "allow" : "deny";
  }

  // Isolated file windows must never navigate or redirect to B4Work `"page"` URLs
  if (eventKind === "window-open" || eventKind === "will-navigate") {
    return kind === "outside" && isHttpOrHttps(url) ? "open-external" : "deny";
  }
  if (eventKind === "will-redirect") {
    if (isMainFrame) return kind === "file" && !hasRawPathTraversal(url) ? "allow" : "deny";
    return isAllowedFileSubframeUrl(url, home) ? "allow" : "deny";
  }
  // `will-frame-navigate` in a file window: block main-frame navigations, allow only viewer subframes
  if (isMainFrame) return "deny";
  return isAllowedFileSubframeUrl(url, home) ? "allow" : "deny";
}

const NEEDED_PERMISSIONS = new Set(["notifications", "clipboard-sanitized-write"]);

/**
 * Scopes Electron permission checks/requests strictly to B4Work's own page origin and non-file
 * windows.
 */
export function isPermissionAllowed(params: {
  permission: string;
  requestingOrigin?: string | null;
  requestingUrl?: string | null;
  webContentsUrl?: string | null;
  isMainFrame?: boolean;
  isFileWindow: boolean;
  home: string | null;
}): boolean {
  const {
    permission,
    requestingOrigin,
    requestingUrl,
    webContentsUrl,
    isMainFrame,
    isFileWindow,
    home,
  } = params;
  if (!NEEDED_PERMISSIONS.has(permission)) return false;
  if (isFileWindow || isMainFrame === false) return false;
  const homeOrigin = originOf(home);
  if (!home || !homeOrigin) return false;

  const hasOriginInput = Boolean(requestingOrigin || requestingUrl);
  if (!hasOriginInput) return false;
  if (requestingOrigin && originOf(requestingOrigin) !== homeOrigin) return false;
  if (
    requestingUrl &&
    (originOf(requestingUrl) !== homeOrigin || kindOf(requestingUrl, home) !== "page")
  ) {
    return false;
  }
  if (
    webContentsUrl &&
    (originOf(webContentsUrl) !== homeOrigin || kindOf(webContentsUrl, home) !== "page")
  ) {
    return false;
  }
  return true;
}

export interface NavigationHistoryLike {
  canGoBack(): boolean;
  canGoForward(): boolean;
  getActiveIndex(): number;
  getEntryAtIndex(index: number): { url: string } | null | undefined;
}

/**
 * Checks whether Back / Forward navigation in a page window leads to another B4Work `"page"` entry,
 * refusing `file:` URLs (such as `waiting.html`) and any non-page destination.
 */
export function canNavigateHistory(
  history: NavigationHistoryLike,
  direction: "back" | "forward",
  home: string | null,
): boolean {
  if (!home) return false;
  const canMove = direction === "back" ? history.canGoBack() : history.canGoForward();
  if (!canMove) return false;
  const targetIndex = history.getActiveIndex() + (direction === "back" ? -1 : 1);
  if (targetIndex < 0) return false;
  const entry = history.getEntryAtIndex(targetIndex);
  if (!entry?.url) return false;
  if (/^file:/i.test(entry.url.trim())) return false;
  return kindOf(entry.url, home) === "page";
}
