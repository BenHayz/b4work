import net from "node:net";

/**
 * Port 4310 belongs to the installed B4Work app. Unit tests must never connect to or bind it;
 * use an ephemeral port (`0`) and a temporary `B4WORK_DB_PATH` instead.
 */
const INSTALLED_APP_PORT = 4310;
const GUARD_INSTALLED = Symbol.for("b4work.test.noInstalledPortGuard");

function isLocalTargetHost(host: unknown): boolean {
  if (host === undefined || host === null || host === "") return true;
  if (typeof host !== "string") return false;
  const norm = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return (
    norm === "" ||
    norm === "localhost" ||
    norm === "127.0.0.1" ||
    norm === "::1" ||
    norm === "0.0.0.0" ||
    norm === "::" ||
    /^127\.\d+\.\d+\.\d+$/.test(norm)
  );
}

function installedPortError(detail: string): Error {
  return new Error(
    `Port ${INSTALLED_APP_PORT} belongs to the installed B4Work app; unit tests must not touch it (${detail}). Use an ephemeral port (0) and a temporary B4WORK_DB_PATH.`,
  );
}

function checkFetchInput(input: Parameters<typeof fetch>[0]): void {
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : typeof input === "object" && input !== null && "url" in input
          ? String(input.url)
          : "";
  if (!rawUrl) return;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return;
  }
  const effectivePort = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === "https:"
      ? 443
      : parsed.protocol === "http:"
        ? 80
        : Number.NaN;
  if (effectivePort === INSTALLED_APP_PORT && isLocalTargetHost(parsed.hostname)) {
    throw installedPortError(`fetch ${parsed.origin}${parsed.pathname}`);
  }
}

function extractPortAndHost(args: readonly unknown[]): { port: number; host: unknown } | null {
  if (args.length === 0) return null;
  let first = args[0];
  let second = args[1];

  // Node's internal `net._normalizeArgs` wraps `(options, cb)` into a 2-element array.
  if (Array.isArray(first)) {
    second = first[1];
    first = first[0];
  }

  if (typeof first === "object" && first !== null) {
    const opts = first as Record<string, unknown>;
    if (opts.path || opts.fd !== undefined || opts.handle) return null;
    if (opts.port === undefined || opts.port === null || opts.port === "") return null;
    return { port: Number(opts.port), host: opts.host ?? opts.hostname };
  }

  if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    return {
      port: Number(first),
      host: typeof second === "string" ? second : undefined,
    };
  }
  return null;
}

if (!(globalThis as Record<PropertyKey, unknown>)[GUARD_INSTALLED]) {
  (globalThis as Record<PropertyKey, unknown>)[GUARD_INSTALLED] = true;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = function guardedFetch(input, init) {
    checkFetchInput(input);
    return originalFetch.call(this, input, init);
  };

  const originalConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args: unknown[]) {
    const target = extractPortAndHost(args);
    if (target && target.port === INSTALLED_APP_PORT && isLocalTargetHost(target.host)) {
      throw installedPortError(`net.connect ${String(target.host ?? "localhost")}:${target.port}`);
    }
    return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;

  const originalListen = net.Server.prototype.listen;
  net.Server.prototype.listen = function guardedListen(...args: unknown[]) {
    const target = extractPortAndHost(args);
    if (target && target.port === INSTALLED_APP_PORT && isLocalTargetHost(target.host)) {
      throw installedPortError(`net.listen ${String(target.host ?? "127.0.0.1")}:${target.port}`);
    }
    return (originalListen as (...a: unknown[]) => net.Server).apply(this, args);
  } as typeof net.Server.prototype.listen;
}
