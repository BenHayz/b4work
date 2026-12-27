import { dirname, join } from "node:path";
import { parseCookieValue, readPrivateFile } from "../../server/src/security.ts";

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

/** Reads this B4Work's private daemon token (0600), or null when none is available. */
export function readDesktopDaemonToken(
  dbPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const fromEnv = env.B4WORK_TOKEN?.trim();
  if (fromEnv) return fromEnv;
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
  const token = readDesktopDaemonToken(options.dbPath, options.env);
  if (!token) return false;

  const fetchFn = options.fetchFn ?? fetch;
  const origin = options.url.replace(/\/+$/, "");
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
