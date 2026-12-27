import { homedir } from "node:os";
import { DEFAULT_DAEMON_PORT } from "@b4work/contracts/daemon";
import { IS_SOURCE_CHECKOUT, isInsideUsualDataDir, usualDataDir } from "./paths.ts";
import { isLoopbackHost } from "./security.ts";

/** Raised when code running from a source checkout tries to touch the installed app or its data. */
export class InstalledTargetBlockedError extends Error {}

export interface CheckoutTarget {
  dbPath?: string;
  port?: number | string | null;
  host?: string | null;
  url?: string | null;
  /** Explicit CLI `--installed` flag. */
  installed?: boolean;
  /** Override for tests; defaults to `IS_SOURCE_CHECKOUT`. */
  isSourceCheckout?: boolean;
  /** Override for tests; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Override for tests; defaults to `homedir()`. */
  home?: string;
}

function isLocalBindOrLoopback(host?: string | null): boolean {
  const trimmed = host?.trim().toLowerCase() ?? "";
  if (!trimmed) return true;
  return isLoopbackHost(trimmed) || trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "[::]";
}

function urlTargetsInstalledPort(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (!isLocalBindOrLoopback(parsed.hostname)) return false;
    const effectivePort = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === "https:"
        ? 443
        : 80;
    return effectivePort === DEFAULT_DAEMON_PORT;
  } catch {
    return false;
  }
}

export function isInstalledAllowedFromCheckout(
  options: Pick<CheckoutTarget, "installed" | "env"> = {},
): boolean {
  const env = options.env ?? process.env;
  return Boolean(options.installed) || env.B4WORK_ALLOW_INSTALLED === "1";
}

/**
 * Refuses opening or connecting to the installed app's data (`~/.b4work`) or port (`4310`) when
 * running from a source checkout, unless `--installed` (or `B4WORK_ALLOW_INSTALLED=1`) is passed.
 * Built releases (`dist/b4work` and the installed app) always pass through without opting in.
 */
export function assertNotInstalledFromCheckout(target: CheckoutTarget): void {
  const isSource = target.isSourceCheckout ?? IS_SOURCE_CHECKOUT;
  if (!isSource) return;
  if (isInstalledAllowedFromCheckout(target)) return;

  const home = target.home ?? homedir();
  if (target.dbPath && isInsideUsualDataDir(target.dbPath, home)) {
    throw new InstalledTargetBlockedError(
      `This is running from a source checkout, so it won't touch the installed app's data in ${usualDataDir(home)}. Use "pnpm dev" and "pnpm b4work" for dev data (.b4work/dev.sqlite), pass --db <file> (or B4WORK_DB_PATH), or pass --installed (or B4WORK_ALLOW_INSTALLED=1) to use the installed data on purpose.`,
    );
  }

  if (target.url && urlTargetsInstalledPort(target.url)) {
    throw new InstalledTargetBlockedError(
      `This is running from a source checkout, so it won't connect to the installed app on port ${DEFAULT_DAEMON_PORT}. Use "pnpm dev" (port 4311), pass another --port / B4WORK_URL, or pass --installed (or B4WORK_ALLOW_INSTALLED=1) to target the installed app on purpose.`,
    );
  }

  if (target.port !== undefined && target.port !== null && String(target.port).trim() !== "") {
    const portNum = Number(target.port);
    if (portNum === DEFAULT_DAEMON_PORT && isLocalBindOrLoopback(target.host)) {
      throw new InstalledTargetBlockedError(
        `This is running from a source checkout, so it won't use port ${DEFAULT_DAEMON_PORT} (which belongs to the installed app). Use "pnpm dev" (port 4311), pass another --port / B4WORK_PORT, or pass --installed (or B4WORK_ALLOW_INSTALLED=1) to target the installed app on purpose.`,
      );
    }
  }
}
