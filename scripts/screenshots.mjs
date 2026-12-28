#!/usr/bin/env node
// Generates light and dark README screenshots in docs/screenshots/ from a clean temporary
// workspace with the sample project and a realistic agent question.
// Never touches ~/.b4work, port 4310, or any real agent configuration on this computer.
//
// Usage:
//   pnpm package && node scripts/screenshots.mjs
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { B4WorkCore } from "../packages/core/src/index.ts";
import { clockOffset, shiftClock } from "../tests/setup/clock.mts";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const releaseCommand = join(rootDir, "dist/b4work/b4work.mjs");
const screenshotsDir = join(rootDir, "docs/screenshots");
const token = "screenshot-temp-token-0123456789abcdef";

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate a local port.")));
        return;
      }
      const { port } = address;
      server.close(() => resolvePort(port));
    });
  });
}

function environmentWithHome(home) {
  mkdirSync(home, { recursive: true });
  const places =
    /^(APPDATA|LOCALAPPDATA|XDG_CONFIG_HOME|CLAUDE_CONFIG_DIR|CODEX_HOME|COPILOT_HOME)$/;
  const others = Object.entries(process.env).filter(([name]) => !places.test(name));
  return { ...Object.fromEntries(others), HOME: home, USERPROFILE: home };
}

function seedScreenshotWorkspace(dbPath) {
  const core = new B4WorkCore(dbPath);
  try {
    core.completeOnboarding({
      presetId: "life_os",
      seedStarterSpaces: true,
      addSample: true,
    });
    core.updateFirstSteps({ hidden: true });

    const spaces = core.listSpacesWithMeta();
    const sample = spaces.find((entry) => entry.space.slug === "sample-project");
    if (!sample) throw new Error("Sample Project space was not created.");

    const items = core.listItems({ spaceId: sample.space.id, includeCompleted: true });
    const questionItem = items.find((item) =>
      item.title.includes("Compare two ways to show the opening hours"),
    );
    if (!questionItem) {
      throw new Error("Expected agent-question item in Sample Project.");
    }

    // Clear the seed placeholder waiting state and recreate it via a realistic agent flow
    // so the open item panel shows the agent's comparison note and quick-answer buttons.
    core.updateItem(questionItem.id, {
      description:
        "Compare showing the bakery's opening hours in the top header bar vs. on a dedicated Hours & Location page.",
      estimatedMinutes: 20,
      waitingOn: null,
    });

    const agentActor = { actor: { type: "agent", id: "claude-code" } };
    core.createItemComment(
      {
        itemId: questionItem.id,
        kind: "note",
        body: [
          "I tried both layouts against the draft homepage:",
          "",
          "- **Top bar:** Always visible in one line (`Tue–Sun, 7:00–18:00`), with a link for holiday hours.",
          "- **Dedicated page:** Room for a map and seasonal schedule, but visitors need an extra click from the homepage.",
        ].join("\n"),
      },
      agentActor,
    );
    core.askHuman(
      {
        itemId: questionItem.id,
        question: "Should they be at the top of every page, or on a page of their own?",
        answers: ["At the top of every page (Recommended)", "On a page of their own"],
        agentRef: "Claude Code",
      },
      agentActor,
    );

    return { questionItemId: questionItem.id, sampleSlug: sample.space.slug };
  } finally {
    core.close();
  }
}

async function startTempDaemon(dbPath, home) {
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

  let daemonLog = "";
  for (const stream of [daemon.stdout, daemon.stderr]) {
    stream.on("data", (chunk) => {
      daemonLog += chunk;
    });
  }

  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const res = await fetch(`${baseUrl}/api/health`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (res.ok) break;
    } catch {
      // Wait for server startup
    }
    if (daemon.exitCode !== null || Date.now() > deadline) {
      throw new Error(`Could not start temporary B4Work daemon.\n${daemonLog}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  return {
    baseUrl,
    stop: async () => {
      if (daemon.exitCode !== null) return;
      const exited = new Promise((done) => daemon.once("exit", done));
      daemon.kill("SIGTERM");
      await exited;
    },
  };
}

async function settle(page) {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await page.waitForTimeout(250);
}

async function captureTheme(browser, baseUrl, scheme, { sampleSlug, questionItemId }) {
  const context = await browser.newContext({
    viewport: { width: 1400, height: 840 },
    deviceScaleFactor: 2,
    colorScheme: scheme,
  });
  const pageErrors = [];
  const cspViolations = [];
  await context.exposeBinding("__b4workScreenshotCsp", (_source, violation) => {
    cspViolations.push(violation);
  });
  await context.addInitScript(shiftClock, clockOffset);
  await context.addInitScript(() => {
    window.addEventListener(
      "securitypolicyviolation",
      (event) => {
        window.__b4workScreenshotCsp?.({
          violatedDirective: event.violatedDirective,
          blockedURI: event.blockedURI,
        });
      },
      true,
    );
  });

  try {
    const page = await context.newPage();
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // 1. Today
    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: /^Today/ }).waitFor();
    await page.getByText("Compare two ways to show the opening hours").waitFor();
    await page.getByText("Write the text for the homepage").waitFor();
    await settle(page);
    await page.screenshot({ path: join(screenshotsDir, `today-${scheme}.png`) });

    // 2. Space board
    await page.goto(`${baseUrl}/s/${sampleSlug}?view=kanban`, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "Sample Project" }).waitFor();
    await page.getByText("Put the website online").waitFor();
    await page.getByText("Pick a name for the website").waitFor();
    await settle(page);
    await page.screenshot({ path: join(screenshotsDir, `board-${scheme}.png`) });

    // 3. Open item with an agent's question
    await page.goto(`${baseUrl}/s/${sampleSlug}?view=list&item=${questionItemId}`, {
      waitUntil: "networkidle",
    });
    const panel = page.getByRole("complementary", { name: "Item", exact: true });
    await panel.getByRole("textbox", { name: "Item title" }).waitFor();
    await panel.getByRole("button", { name: /At the top of every page/ }).waitFor();
    await panel.getByText("I tried both layouts against the draft homepage:").waitFor();
    // Scroll the item panel so the notes, agent comment, question, and answer buttons are all visible
    await panel.evaluate((el) => {
      const scroller = el.querySelector(".overflow-y-auto");
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    });
    // Move focus off any input so no stray focus ring distracts from the screenshot
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await settle(page);
    await page.screenshot({ path: join(screenshotsDir, `agent-question-${scheme}.png`) });

    if (pageErrors.length > 0) {
      throw new Error(`Page errors in ${scheme} mode: ${pageErrors.join("; ")}`);
    }
    if (cspViolations.length > 0) {
      throw new Error(`CSP violations in ${scheme} mode: ${JSON.stringify(cspViolations)}`);
    }
  } finally {
    await context.close();
  }
}

async function main() {
  if (!existsSync(releaseCommand)) {
    console.error("dist/b4work/b4work.mjs not found. Run `pnpm package` first.");
    process.exit(1);
  }

  mkdirSync(screenshotsDir, { recursive: true });
  const dataDir = mkdtempSync(join(tmpdir(), "b4work-screenshots-"));
  const dbPath = join(dataDir, "screenshots.sqlite");
  const home = join(dataDir, "home");

  let daemon;
  let browser;
  try {
    const seeded = seedScreenshotWorkspace(dbPath);
    daemon = await startTempDaemon(dbPath, home);
    browser = await chromium.launch();
    await captureTheme(browser, daemon.baseUrl, "light", seeded);
    await captureTheme(browser, daemon.baseUrl, "dark", seeded);
    console.log(`Wrote 6 screenshots to ${screenshotsDir}`);
  } finally {
    if (browser) await browser.close();
    if (daemon) await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

await main();
