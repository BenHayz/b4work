import { dirname, join } from "node:path";
import { readPidFile } from "../../server/src/daemonDiscovery.ts";
import { isInsideUsualDataDir } from "../../server/src/paths.ts";
import { isLoopbackHost, parseCookieValue, readPrivateFile } from "../../server/src/security.ts";

export interface DesktopCookieSetter {
  set(details: {
    url: string;
    name: string;
    value: string;
    httpOnly: boolean;
    sameSite: "strict";
    path: string;
  }): Promise<void>;
}

function parseHttpUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed;
  } catch {
    return null;
  }
}

function effectivePort(parsed: URL): string {
  return parsed.port || (parsed.protocol === "https:" ? "443" : "80");
}

function matchesLocalDaemonUrl(target: URL, daemonUrl: string): boolean {
  const daemon = parseHttpUrl(daemonUrl);
  if (!daemon) return false;
  return (
    isLoopbackHost(target.hostname) &&
    isLoopbackHost(daemon.hostname) &&
    target.protocol === daemon.protocol &&
    effectivePort(target) === effectivePort(daemon)
  );
}

/**
 * Reads this B4Work's private daemon token (0600), or null when none should be used.
 *
 * When `B4WORK_URL` is set, only an explicit `B4WORK_TOKEN` is used unless `B4WORK_DB_PATH` was
 * explicitly supplied AND the target URL matches a local loopback daemon for that database — so
 * setting `B4WORK_URL` alone can never exfiltrate `~/.b4work/daemon.token`.
 */
export function readDesktopDaemonToken(
  dbPath: string,
  env: NodeJS.ProcessEnv = process.env,
  targetUrl?: string,
): string | null {
  const fromEnv = env.B4WORK_TOKEN?.trim();
  if (fromEnv) return fromEnv;

  const overrideUrl = env.B4WORK_URL?.trim();
  if (overrideUrl) {
    if (!env.B4WORK_DB_PATH?.trim()) return null;
    const parsed = parseHttpUrl(targetUrl ?? overrideUrl);
    if (!parsed || !isLoopbackHost(parsed.hostname)) return null;

    const pidInfo = readPidFile(dbPath);
    if (pidInfo) {
      if (!matchesLocalDaemonUrl(parsed, pidInfo.url)) return null;
    } else if (isInsideUsualDataDir(dbPath)) {
      return null;
    }
  }

  try {
    const fromFile = readPrivateFile(join(dirname(dbPath), "daemon.token"))?.trim();
    return fromFile || null;
  } catch {
    return null;
  }
}

/**
 * Exchanges the local `daemon.token` for an HttpOnly SameSite=Strict session cookie and stores it
 * on the Electron session so windows open signed in even when "Ask for the key in a new browser"
 * is on. Returns true when a cookie was installed, or false when no token was available or login
 * could not complete.
 */
export async function authenticateDesktopSession(options: {
  url: string;
  dbPath: string;
  cookies: DesktopCookieSetter;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
}): Promise<boolean> {
  const parsed = parseHttpUrl(options.url);
  if (!parsed) return false;

  const token = readDesktopDaemonToken(options.dbPath, options.env, parsed.href);
  if (!token) return false;

  const fetchFn = options.fetchFn ?? fetch;
  const origin = parsed.origin;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const res = await fetchFn(`${origin}/api/auth/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
      signal: controller.signal,
    });
    if (!res.ok) return false;
    const sessionValue = parseCookieValue(
      res.headers.get("set-cookie") ?? undefined,
      "b4work_token",
    );
    if (!sessionValue) return false;
    await options.cookies.set({
      url: origin,
      name: "b4work_token",
      value: sessionValue,
      httpOnly: true,
      sameSite: "strict",
      path: "/",
    });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Exchanges the local `daemon.token` for a short-lived, single-use handoff code and appends
 * `?handoff=<code>` so `File → Open in Browser` signs the browser in without hitting the key prompt
 * when "Ask for the key in a new browser" is on. Falls back to `options.url` on any error or when
 * no daemon token is permitted for the target URL.
 */
export async function resolveBrowserOpenUrl(options: {
  url: string;
  dbPath: string;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
}): Promise<string> {
  const parsed = parseHttpUrl(options.url);
  if (!parsed) return options.url;

  const token = readDesktopDaemonToken(options.dbPath, options.env, parsed.href);
  if (!token) return options.url;

  const fetchFn = options.fetchFn ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_500);
  try {
    const res = await fetchFn(`${parsed.origin}/api/auth/handoff`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: "{}",
      signal: controller.signal,
    });
    if (!res.ok) return options.url;
    const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
    if (typeof body?.code !== "string" || !body.code) return options.url;
    const target = new URL(parsed.href);
    target.searchParams.set("handoff", body.code);
    return target.toString();
  } catch {
    return options.url;
  } finally {
    clearTimeout(timer);
  }
}
