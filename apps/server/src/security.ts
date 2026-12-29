import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

function lstatSafe(filePath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(filePath);
  } catch {
    return null;
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

export function assertSafeBind(host: string, explicitToken: string | undefined): void {
  if (!isLoopbackHost(host) && (!explicitToken || explicitToken.trim().length < 16)) {
    throw new Error(
      `Refusing to bind non-loopback host "${host}" without an explicit B4WORK_TOKEN (>= 16 chars).`,
    );
  }
}

/**
 * Writes a file only its owner can read, such as a token or password. Atomic, and never through a
 * symbolic link: `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` + rename.
 */
export function writePrivateFile(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.token-tmp-${randomUUID()}`);
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(tmpPath, flags, 0o600);
  try {
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
  try {
    const existingStat = lstatSafe(filePath);
    if (existingStat?.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symbolic link: ${filePath}`);
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/** Reads a private file, or null when there is none. Never through a symbolic link. */
export function readPrivateFile(filePath: string): string | null {
  const stat = lstatSafe(filePath);
  if (!stat) return null;
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to read symbolic link: ${filePath}`);
  }
  return readFileSync(filePath, "utf8");
}

const TOKEN_PREFIX = "b4w_";

function generateToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(32).toString("hex")}`;
}

function loadOrCreateNamedToken(
  dbPath: string,
  filename: string,
  explicitToken?: string,
  minLength = 16,
): { token: string; tokenPath: string | null } {
  if (explicitToken && explicitToken.trim().length > 0) {
    const trimmed = explicitToken.trim();
    if (trimmed.length < minLength) {
      throw new Error(`Explicit token for ${filename} must be at least ${minLength} characters.`);
    }
    return { token: trimmed, tokenPath: null };
  }

  if (dbPath === ":memory:") {
    return { token: generateToken(), tokenPath: null };
  }

  const dir = dirname(dbPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tokenPath = join(dir, filename);

  const existing = readPrivateFile(tokenPath)?.trim() ?? "";
  if (existing.length >= minLength) return { token: existing, tokenPath };

  const generated = generateToken();
  writePrivateFile(tokenPath, `${generated}\n`);
  return { token: generated, tokenPath };
}

export function loadOrCreateDaemonToken(
  dbPath: string,
  explicitToken?: string,
): { token: string; tokenPath: string | null } {
  return loadOrCreateNamedToken(dbPath, "daemon.token", explicitToken, 16);
}

/**
 * Loads or generates a dedicated scoped agent token (`agent.token`, 0600) that enforces
 * `actor.type = "agent"` server-side and is blocked from human-only approval & admin routes.
 */
export function loadOrCreateAgentToken(
  dbPath: string,
  explicitToken?: string,
): { token: string; tokenPath: string | null } {
  return loadOrCreateNamedToken(dbPath, "agent.token", explicitToken, 16);
}

/**
 * Loads or generates a dedicated read-only calendar subscription token (`calendar.token`, 0600)
 * accepted ONLY by `GET /api/calendar.ics?token=...` and never valid on any other route.
 */
export function loadOrCreateCalendarToken(
  dbPath: string,
  explicitToken?: string,
): { token: string; tokenPath: string | null } {
  return loadOrCreateNamedToken(dbPath, "calendar.token", explicitToken, 32);
}

export function rotateCalendarToken(dbPath: string): { token: string; tokenPath: string | null } {
  const generated = generateToken();
  if (dbPath === ":memory:") {
    return { token: generated, tokenPath: null };
  }
  const tokenPath = join(dirname(dbPath), "calendar.token");
  writePrivateFile(tokenPath, `${generated}\n`);
  return { token: generated, tokenPath };
}

export function assertDistinctTokens(tokens: {
  daemonToken: string;
  agentToken?: string;
  calendarToken?: string;
}): void {
  if (tokens.agentToken && constantTimeTokenEquals(tokens.daemonToken, tokens.agentToken)) {
    throw new Error("B4WORK_AGENT_TOKEN must be distinct from B4WORK_TOKEN.");
  }
  if (tokens.calendarToken && constantTimeTokenEquals(tokens.daemonToken, tokens.calendarToken)) {
    throw new Error("B4WORK_CALENDAR_TOKEN must be distinct from B4WORK_TOKEN.");
  }
  if (
    tokens.agentToken &&
    tokens.calendarToken &&
    constantTimeTokenEquals(tokens.agentToken, tokens.calendarToken)
  ) {
    throw new Error("B4WORK_CALENDAR_TOKEN must be distinct from B4WORK_AGENT_TOKEN.");
  }
}

// RFC 9110 §7.2: Host = uri-host [ ":" port ]
const VALID_HOST_REGNAME_RE = /^[a-z0-9.-]+$/i;
const VALID_IPV6_LITERAL_RE = /^\[[0-9a-f:.]+\]$/i;

function isValidHostPort(rawPort: string): boolean {
  if (!/^[1-9]\d{0,4}$/.test(rawPort)) return false;
  const port = Number(rawPort);
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

function hasForbiddenHostChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /[@/\\?#]/.test(value);
}

export function extractHostnameFromHostHeader(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  const trimmed = hostHeader.trim();
  if (!trimmed) return null;
  // Reject control characters, whitespace, userinfo (@), paths (/ \), query (?), and fragment (#)
  if (hasForbiddenHostChar(trimmed)) return null;

  let host: string;
  let portPart: string | undefined;

  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end === -1) return null;
    host = trimmed.slice(0, end + 1);
    const rest = trimmed.slice(end + 1);
    if (rest !== "") {
      if (!rest.startsWith(":")) return null;
      portPart = rest.slice(1);
    }
    if (!VALID_IPV6_LITERAL_RE.test(host) || !host.includes(":")) return null;
  } else {
    const firstColon = trimmed.indexOf(":");
    if (firstColon === -1) {
      host = trimmed;
    } else {
      // Multiple colons outside brackets (e.g. unbracketed IPv6 or extra colons) are invalid
      if (trimmed.indexOf(":", firstColon + 1) !== -1) return null;
      host = trimmed.slice(0, firstColon);
      portPart = trimmed.slice(firstColon + 1);
    }
    if (!host || !VALID_HOST_REGNAME_RE.test(host)) return null;
  }

  if (portPart !== undefined && !isValidHostPort(portPart)) return null;

  try {
    const candidate = portPart !== undefined ? `${host}:${portPart}` : host;
    const parsed = new URL(`http://${candidate}`);
    if (parsed.username !== "" || parsed.password !== "") return null;
    if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") return null;
  } catch {
    return null;
  }

  return host.toLowerCase();
}

export interface AllowedOriginOptions {
  /** Raw `Host` header of the request (already validated against the Host allowlist). */
  hostHeader?: string;
  /** Explicitly configured full origins, e.g. `https://b4work.example.com`. */
  allowedOrigins?: readonly string[];
  /** Accept the local Vite dev server (`http://localhost:<devVitePort>`). */
  allowDevViteOrigin?: boolean;
  /** Port of the local Vite dev server to trust when `allowDevViteOrigin` is true (default 5173). */
  devVitePort?: number | string;
}

const DEFAULT_DEV_VITE_PORT = "5173";

function resolveDevVitePort(port: number | string | undefined): string {
  if (port === undefined) return DEFAULT_DEV_VITE_PORT;
  const trimmed = String(port).trim();
  if (!/^\d+$/.test(trimmed)) return DEFAULT_DEV_VITE_PORT;
  const num = Number(trimmed);
  return Number.isInteger(num) && num >= 1 && num <= 65_535 ? String(num) : DEFAULT_DEV_VITE_PORT;
}

/** True when `origin` is exactly the origin the request's own `Host` header names (host AND port). */
function isOwnHostOrigin(origin: string, hostHeader: string | undefined): boolean {
  const trimmedHost = hostHeader?.trim();
  if (!trimmedHost || extractHostnameFromHostHeader(trimmedHost) === null) return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (url.username !== "" || url.password !== "") return false;
    // Parse Host with the Origin's scheme so default ports (:80 / :443) normalize identically.
    const hostUrl = new URL(`${url.protocol}//${trimmedHost}`);
    if (hostUrl.username !== "" || hostUrl.password !== "") return false;
    return hostUrl.host === url.host;
  } catch {
    return false;
  }
}

/**
 * Explicit origin allowlist: the daemon's own origin, configured origins, and (opt-in) the Vite dev
 * server. "Any loopback origin" is NOT enough: every other local web app on another port is loopback too.
 */
export function isAllowedOrigin(origin: string, options: AllowedOriginOptions = {}): boolean {
  if (options.allowedOrigins?.includes(origin)) return true;
  if (isOwnHostOrigin(origin, options.hostHeader)) return true;
  if (!options.allowDevViteOrigin) return false;
  const expectedPort = resolveDevVitePort(options.devVitePort);
  try {
    const url = new URL(origin);
    return url.protocol === "http:" && url.port === expectedPort && isLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Cookies ignore ports, so a page on any other localhost port sends ours along with
 * `Sec-Fetch-Site: same-site`. Only same-origin and user-initiated (`none`) requests may use the
 * session cookie; an absent header means a non-browser (or pre-2023) client.
 */
export function isCrossOriginFetchSite(secFetchSite: string | undefined): boolean {
  const value = secFetchSite?.trim().toLowerCase();
  return value === "same-site" || value === "cross-site";
}

export function constantTimeTokenEquals(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const prefix = `${name}=`;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      try {
        return decodeURIComponent(trimmed.slice(prefix.length));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Extracts CSP `'sha256-...'` hashes for all inline `<script>` elements (those without a `src`
 * attribute) in an HTML document, normalizing line endings to `\n` per HTML parsing rules so the
 * hash matches what browsers compute on every platform.
 */
export function extractInlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  const seen = new Set<string>();
  const scriptRe = /<script(?:\s+([^>]*))?>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scriptRe)) {
    const attrs = match[1] ?? "";
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const body = (match[2] ?? "").replace(/\r\n?/g, "\n");
    const digest = createHash("sha256").update(body, "utf8").digest("base64");
    const token = `'sha256-${digest}'`;
    if (!seen.has(token)) {
      seen.add(token);
      hashes.push(token);
    }
  }
  return hashes;
}

/**
 * Builds the strict Content-Security-Policy header for B4Work's HTML app shell.
 *
 * - Scripts may load only from `'self'` plus exact SHA-256 hashes of inline `<script>` blocks
 *   present in the served HTML (such as the theme bootstrap in `index.html`).
 * - Styles load only from `'self'` (no inline `<style>` tags or `style="..."` HTML attributes).
 * - Pictures allow `'self'`, `data:` (for CSS SVG masks and inline raster previews), and `https:`
 *   so pages can load external HTTPS web pictures after the user explicitly opts in per site while
 *   blocking cleartext `http:` tracking and cross-loopback/LAN fetches.
 */
export function buildAppContentSecurityPolicy(html: string): string {
  const scriptSources = ["'self'", ...extractInlineScriptHashes(html)].join(" ");
  return [
    "default-src 'self'",
    `script-src ${scriptSources}`,
    "style-src 'self'",
    "img-src 'self' data: https:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}
