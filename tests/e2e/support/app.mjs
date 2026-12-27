import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { clockOffset, shiftClock } from "../../setup/clock.mts";

const rootDir = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
/** The tests use the same files as someone who installs B4Work. `pnpm package` builds them. */
export const releaseCommand = join(rootDir, "dist/b4work/b4work.mjs");
const token = "e2e-test-secret-token-0123456789abcdef";

export function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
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
    for (const cleanup of cleanups.reverse()) await cleanup();
  });
  const dataDir = mkdtempSync(join(tmpdir(), "b4work-e2e-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  return { cleanups, dataDir, dbPath: join(dataDir, "e2e.sqlite"), home: join(dataDir, "home") };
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
  const daemon = spawn(
    process.execPath,
    ["--import", join(rootDir, "tests/setup/clock.mts"), releaseCommand, "serve"],
    {
      cwd: rootDir,
      env: {
        ...environmentWithHome(home),
        TEST_CLOCK_OFFSET_MS: String(clockOffset),
        B4WORK_HOST: "127.0.0.1",
        B4WORK_PORT: String(port),
        B4WORK_DB_PATH: dbPath,
        B4WORK_TOKEN: token,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  cleanups.push(async () => {
    if (daemon.exitCode !== null) return;
    const exited = new Promise((done) => daemon.once("exit", done));
    daemon.kill("SIGTERM");
    await exited;
  });
  let daemonLog = "";
  for (const stream of [daemon.stdout, daemon.stderr]) {
    stream.on("data", (chunk) => {
      daemonLog += chunk;
    });
  }

  /** Calls the API as the person using the app, and returns the parsed answer. */
  async function api(method, path, body) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text}`);
    return JSON.parse(text);
  }

  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      await api("GET", "/api/health");
      break;
    } catch (err) {
      if (daemon.exitCode !== null || Date.now() > deadline) {
        throw new Error(`The daemon did not start: ${err.message}\n${daemonLog}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  if (preset) {
    await api("POST", "/api/onboarding/complete", { presetId: preset, seedStarterSpaces: true });
  }
  return { api, baseUrl, cleanups, dataDir, dbPath, home };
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
 * fails the test.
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
    ...(phone
      ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
      : { viewport: { width: 1280, height: 860 } }),
    ...(forcedColors ? { forcedColors } : {}),
  });
  await context.addInitScript(shiftClock, clockOffset);
  cspViolations = await trackCspViolations(context);
  const page = await context.newPage();
  page.on("pageerror", (err) => pageErrors.push(err.message));

  return { ...server, browser, context, cspViolations, page };
}
