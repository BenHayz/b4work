import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { clockOffset, shiftClock } from "../../setup/clock.mts";

// Match the daemon (`TZ: "UTC"`) and browser (`timezoneId: "UTC"`) so host Date helpers never
// drift across midnight on machines in UTC+11..+14.
process.env.TZ = "UTC";

const rootDir = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
/** The tests use the same files as someone who installs B4Work. `pnpm package` builds them. */
export const releaseCommand = join(rootDir, "dist/b4work/b4work.mjs");
export const e2eToken = "e2e-test-secret-token-0123456789abcdef";

/** Ceiling for silent stalls while starting a daemon (allows slow/loaded CPUs to keep booting). */
const STARTUP_IDLE_TIMEOUT_MS = 60_000;
/** Hard ceiling so a permanently hung daemon still fails with its log. */
const STARTUP_MAX_WAIT_MS = 120_000;

export function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

/**
 * Gives the app an empty home folder, so that a test never reads or changes the settings of the
 * agents that someone uses on this computer.
 */
export function environmentWithHome(home) {
  mkdirSync(home, { recursive: true });
  const places =
    /^(APPDATA|LOCALAPPDATA|XDG_CONFIG_HOME|CLAUDE_CONFIG_DIR|CODEX_HOME|COPILOT_HOME)$/;
  const others = Object.entries(process.env).filter(([name]) => !places.test(name));
  return { ...Object.fromEntries(others), HOME: home, USERPROFILE: home };
}

/**
 * Makes a folder for the data of one test. When the test ends, this does what is in `cleanups`, the
 * last one first, and deletes everything.
 */
export function makeDataDir(t) {
  const cleanups = [];
  t.after(async () => {
    const errors = [];
    for (const cleanup of [...cleanups].reverse()) {
      try {
        await cleanup();
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, `${errors.length} cleanup steps failed`);
    }
  });
  const dataDir = mkdtempSync(join(tmpdir(), "b4work-e2e-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  return { cleanups, dataDir, dbPath: join(dataDir, "e2e.sqlite"), home: join(dataDir, "home") };
}

function artifactDir() {
  const explicit = process.env.B4WORK_E2E_ARTIFACTS_DIR?.trim();
  if (explicit) return resolve(rootDir, explicit);
  if (process.env.GITHUB_ACTIONS === "true") return join(rootDir, "test-results/e2e-artifacts");
  return "";
}

function slugifyName(name) {
  return (
    String(name || "e2e-failure")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "e2e-failure"
  );
}

/**
 * Starts the release on an empty database of its own.
 *
 * `preset` skips the first-run dialog by picking that setup. Leave it out to test the dialog.
 * `fill` gets the path of the database before the release starts, to put something into it.
 */
export async function startServer(t, { preset, fill } = {}) {
  const { cleanups, dataDir, dbPath, home } = makeDataDir(t);
  fill?.(dbPath);
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let daemon = null;
  let daemonLog = "";
  let lastDaemonOutputAt = Date.now();

  /** Calls the API as the person using the app, and returns the parsed answer. */
  async function api(method, path, body) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${e2eToken}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text}`);
    return JSON.parse(text);
  }

  function spawnDaemon() {
    lastDaemonOutputAt = Date.now();
    const child = spawn(
      process.execPath,
      ["--import", join(rootDir, "tests/setup/clock.mts"), releaseCommand, "serve"],
      {
        cwd: rootDir,
        env: {
          ...environmentWithHome(home),
          TEST_CLOCK_OFFSET_MS: String(clockOffset),
          TZ: "UTC",
          LANG: "en_US.UTF-8",
          LC_ALL: "en_US.UTF-8",
          B4WORK_HOST: "127.0.0.1",
          B4WORK_PORT: String(port),
          B4WORK_DB_PATH: dbPath,
          B4WORK_TOKEN: e2eToken,
          B4WORK_NO_DIALOGS: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => {
        lastDaemonOutputAt = Date.now();
        daemonLog += chunk;
      });
    }
    daemon = child;
    return child;
  }

  async function waitUntilReady(child) {
    const startedAt = Date.now();
    for (;;) {
      try {
        await api("GET", "/api/health");
        return;
      } catch (err) {
        const now = Date.now();
        const stalled = now - lastDaemonOutputAt > STARTUP_IDLE_TIMEOUT_MS;
        const timedOut = now - startedAt > STARTUP_MAX_WAIT_MS;
        if (child.exitCode !== null || stalled || timedOut) {
          throw new Error(`The daemon did not start: ${err.message}\n${daemonLog}`);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }

  async function stopDaemon() {
    const child = daemon;
    if (!child || child.exitCode !== null) return;
    const exited = new Promise((done) => {
      const force = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
        done();
      }, 5_000);
      child.once("exit", () => {
        clearTimeout(force);
        done();
      });
    });
    child.kill("SIGTERM");
    await exited;
  }

  async function startDaemon() {
    const child = spawnDaemon();
    await waitUntilReady(child);
  }

  cleanups.push(stopDaemon);
  await startDaemon();

  if (preset) {
    await api("POST", "/api/onboarding/complete", { presetId: preset, seedStarterSpaces: true });
  }
  return {
    api,
    baseUrl,
    cleanups,
    dataDir,
    dbPath,
    getDaemonLog: () => daemonLog,
    home,
    port,
    restartDaemon: async () => {
      await stopDaemon();
      await startDaemon();
    },
    startDaemon,
    stopDaemon,
    token: e2eToken,
  };
}

/**
 * Records Content Security Policy violations on app pages in this browser context so E2E tests fail
 * whenever a real screen or feature gets blocked. Sandboxed `/files/...` previews are excluded
 * because tests intentionally open hostile uploaded files there to verify the file sandbox.
 */
export async function trackCspViolations(context) {
  const violations = [];
  await context.exposeBinding("__b4workReportCspViolation", ({ page }, violation) => {
    try {
      if (new URL(page.url() || "about:blank").pathname.startsWith("/files/")) return;
    } catch {
      // keep recording if URL cannot be parsed
    }
    violations.push(violation);
  });
  await context.addInitScript(() => {
    window.addEventListener(
      "securitypolicyviolation",
      (event) => {
        window.__b4workReportCspViolation?.({
          url: window.location.href,
          violatedDirective: event.violatedDirective,
          effectiveDirective: event.effectiveDirective,
          blockedURI: event.blockedURI,
          disposition: event.disposition,
          sourceFile: event.sourceFile,
          lineNumber: event.lineNumber,
          sample: event.sample,
        });
      },
      true,
    );
  });
  return violations;
}

/**
 * Starts the release with a browser tab to drive it. An uncaught error or CSP violation on the page
 * fails the test. On failure in CI (or when `B4WORK_E2E_ARTIFACTS_DIR` is set), captures a full-page
 * screenshot and the daemon log before closing the browser and server.
 *
 * `phone` makes the screen small, and has it touched instead of clicked.
 */
export async function startApp(t, { phone = false, forcedColors, ...options } = {}) {
  const { cleanups, ...server } = await startServer(t, options);
  const pageErrors = [];
  let cspViolations = [];
  cleanups.unshift(() =>
    assert.deepEqual(cspViolations, [], "Content Security Policy violations on the page"),
  );
  cleanups.unshift(() => assert.deepEqual(pageErrors, [], "Errors on the page"));

  const browser = await chromium.launch();
  cleanups.push(() => browser.close());
  const context = await browser.newContext({
    timezoneId: "UTC",
    locale: "en-US",
    ...(phone
      ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
      : { viewport: { width: 1280, height: 860 } }),
    ...(forcedColors ? { forcedColors } : {}),
  });
  await context.addInitScript(shiftClock, clockOffset);
  cspViolations = await trackCspViolations(context);

  const cpuThrottle = Number(process.env.B4WORK_E2E_CPU_THROTTLE ?? 0);
  const shouldThrottle = Number.isFinite(cpuThrottle) && cpuThrottle > 1;
  const trackedPages = new WeakMap();
  const trackPage = (tab) => {
    const existing = trackedPages.get(tab);
    if (existing) return existing;
    tab.on("pageerror", (err) => pageErrors.push(err.message));
    const ready = shouldThrottle
      ? context
          .newCDPSession(tab)
          .then((cdp) => cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuThrottle }))
          .catch((err) => {
            if (tab.isClosed()) return;
            throw err;
          })
      : Promise.resolve();
    trackedPages.set(tab, ready);
    return ready;
  };
  context.on("page", (tab) => {
    void trackPage(tab).catch(() => {});
  });

  const page = await context.newPage();
  await trackPage(page);

  // Runs before browser.close() and stopDaemon() because cleanups execute LIFO.
  cleanups.push(async () => {
    const failed = t.passed === false || pageErrors.length > 0 || cspViolations.length > 0;
    const outDir = artifactDir();
    if (!failed || !outDir) return;
    mkdirSync(outDir, { recursive: true });
    const stem = `${slugifyName(t.name)}-${Date.now().toString(36)}`;
    if (!page.isClosed()) {
      await page.screenshot({ path: join(outDir, `${stem}.png`), fullPage: true }).catch(() => {});
    }
    const details = [
      `Test: ${t.name}`,
      `URL: ${page.isClosed() ? "(closed)" : page.url()}`,
      ...(pageErrors.length > 0 ? [`Page errors:\n${pageErrors.join("\n")}`] : []),
      ...(cspViolations.length > 0
        ? [`CSP violations:\n${JSON.stringify(cspViolations, null, 2)}`]
        : []),
      "--- Daemon log ---",
      server.getDaemonLog(),
    ].join("\n\n");
    writeFileSync(join(outDir, `${stem}.daemon.log`), details, "utf8");
  });

  return { ...server, browser, context, cspViolations, page };
}
