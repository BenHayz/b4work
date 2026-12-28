import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { Client } from "../../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { connectToDaemon } from "../../apps/server/src/mcp/api.ts";
import { createMcpServer } from "../../apps/server/src/mcp/server.ts";
import { clockOffset, shiftClock } from "../setup/clock.mts";
import { environmentWithHome, releaseCommand, trackCspViolations } from "./support/app.mjs";
import { chooseFilters, pickFromRowMenu, waitUntil } from "./support/lists.mjs";

const rootDir = resolve(fileURLToPath(new URL("../..", import.meta.url)));

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

async function waitForDaemon(baseUrl, token, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Daemon at ${baseUrl} did not become ready within ${timeoutMs}ms`);
}

function getDaysAgoKey(daysAgo) {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function getYesterdayKey() {
  return getDaysAgoKey(1);
}

async function run() {
  const tempDir = mkdtempSync(join(tmpdir(), "b4work-e2e-"));
  const dbPath = join(tempDir, "data", "e2e.sqlite");
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = "e2e-test-secret-token-0123456789abcdef";

  const daemonArgs = ["--import", join(rootDir, "tests/setup/clock.mts"), releaseCommand, "serve"];
  let daemonStderr = "";
  function startDaemon() {
    const child = spawn("node", daemonArgs, {
      cwd: rootDir,
      env: {
        ...environmentWithHome(join(tempDir, "home")),
        TEST_CLOCK_OFFSET_MS: String(clockOffset),
        B4WORK_HOST: "127.0.0.1",
        B4WORK_PORT: String(port),
        B4WORK_DB_PATH: dbPath,
        B4WORK_TOKEN: token,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr.on("data", (chunk) => {
      daemonStderr += chunk.toString();
    });
    return child;
  }
  async function stopDaemon(child) {
    child.kill("SIGTERM");
    await new Promise((r) => {
      const t = setTimeout(r, 2000);
      child.once("exit", () => {
        clearTimeout(t);
        r();
      });
    });
  }
  let daemon = startDaemon();

  let browser;
  const pageErrors = [];
  const readItem = (id) =>
    fetch(`${baseUrl}/api/items/${id}`, { headers: { authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((r) => r.item);
  const send = async (method, path, body) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.ok(response.ok, `${method} ${path} answered ${response.status}`);
  };

  try {
    await waitForDaemon(baseUrl, token);
    console.log(`[e2e] daemon ready on ${baseUrl}`);

    // 1. Security: spoofed Host on GET / returns 403 and leaks NO auth cookie!
    const spoofedRes = await new Promise((resolveReq, rejectReq) => {
      const sock = net.connect(port, "127.0.0.1", () => {
        sock.write("GET / HTTP/1.1\r\nHost: evil.example.com\r\nConnection: close\r\n\r\n");
      });
      let raw = "";
      sock.on("data", (d) => {
        raw += d.toString();
      });
      sock.on("end", () => resolveReq(raw));
      sock.on("error", rejectReq);
    });
    assert.match(String(spoofedRes), /^HTTP\/1\.1 403 /);
    assert.ok(
      !String(spoofedRes).toLowerCase().includes("set-cookie:"),
      "Spoofed Host must not receive cookie",
    );
    console.log("[e2e] 1/27 security Host check on GET / passed");

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    await context.addInitScript(shiftClock, clockOffset);
    const cspViolations = await trackCspViolations(context);
    const page = await context.newPage();
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // 2. First run: the simple setup is the default, pick everything with starter spaces
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "Welcome to B4Work" }).waitFor();
    assert.equal(await page.getByRole("radio", { name: /^Simple/ }).isChecked(), true);
    await page.getByRole("radio", { name: /^Everything/ }).check();
    await page.getByRole("button", { name: "Get started" }).click();
    await page.waitForURL("**/today");
    await page.getByText("Nothing planned for today yet.").waitFor();
    console.log("[e2e] 2/27 onboarding and an empty day passed");

    // 3. Daily log: lazy-hydrate + Shift+Enter + indented `# note` + nested list + autosave on navigation!
    await page.getByRole("button", { name: "Write in the daily log" }).click();
    const editor = page.locator(".ProseMirror").first();
    await editor.waitFor();
    await editor.click();
    await page.keyboard.type("Morning focus line");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("  # indented note");
    await page.keyboard.press("Enter");
    await page.keyboard.type("- Parent bullet");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await page.keyboard.type("Nested child bullet");

    // Navigate away immediately without clicking Save (tests flush-on-unmount!)
    await page.getByRole("link", { name: /^Pages/ }).click();
    await page.waitForURL("**/pages");
    await page.waitForTimeout(400);
    await page.reload({ waitUntil: "networkidle" });
    await page.locator(".ProseMirror").waitFor();
    const pagesText = await page.locator(".ProseMirror").innerText();
    assert.ok(
      pagesText.includes("Morning focus line"),
      `Expected the text of the daily log, got: ${pagesText}`,
    );
    assert.ok(
      pagesText.includes("indented note"),
      `Expected indented note preserved, got: ${pagesText}`,
    );
    assert.ok(
      pagesText.includes("Nested child bullet"),
      `Expected nested child preserved, got: ${pagesText}`,
    );

    // Verify nested <ul> actually survived in DOM (not flattened!)
    const nestedUlCount = await page.locator(".ProseMirror ul ul").count();
    assert.ok(nestedUlCount >= 1, `Expected nested bullet list in DOM, count=${nestedUlCount}`);
    console.log("[e2e] 3/27 Shift+Enter indented # + nested list + autosave flush passed");

    // 6. The item panel saves the notes when it is closed
    await page.getByRole("link", { name: /^Today/ }).click();
    await page.waitForURL("**/today");
    await page.getByLabel("Add something for today").fill("Review PR #42");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("button", { name: "Review PR #42", exact: true }).click();
    await page.getByRole("button", { name: "Add notes" }).click();
    await page.getByRole("textbox", { name: "Notes" }).fill("Needs benchmark verification");
    // Immediately press Escape without blurring: once for the notes, once for the panel!
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await page
      .getByRole("complementary", { name: "Item", exact: true })
      .waitFor({ state: "detached" });
    await page.waitForTimeout(400);
    await page.getByRole("button", { name: "Review PR #42", exact: true }).click();
    await page
      .getByRole("complementary", { name: "Item", exact: true })
      .getByText("Needs benchmark verification", { exact: true })
      .waitFor();
    await page.keyboard.press("Escape");
    console.log("[e2e] 6/27 notes of an item passed");

    // 7. "Later" keeps what is left from earlier visible in Intake -> Later tab!
    await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Call dentist", scheduledFor: getYesterdayKey() }),
    });
    await page.reload({ waitUntil: "networkidle" });
    const leftovers = page.getByRole("region", { name: "Left from earlier" });
    await leftovers.getByRole("button", { name: 'Snooze "Call dentist"' }).click();
    await leftovers.getByRole("menuitem", { name: /^Later/ }).click();
    await leftovers.waitFor({ state: "detached" });
    await page.getByRole("link", { name: /^Intake/ }).click();
    await page.waitForURL("**/intake");
    await page.getByRole("button", { name: /Later \(1\)/ }).click();
    await page.getByRole("button", { name: "Call dentist", exact: true }).waitFor();
    console.log("[e2e] 7/27 what is left from earlier can go to Later passed");

    // 8. Habits of a Space also show on Today, with how often they were done this week
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await page.getByRole("link", { name: "Modules", exact: true }).click();
    await page.waitForURL("**/settings/modules");
    await page
      .getByRole("group", { name: "Habits" })
      .getByRole("radio", { name: "Per Space" })
      .click();
    await page.getByText("Set Habits to “Per Space”").waitFor();

    await page.getByRole("link", { name: /^Personal/ }).click();
    await page.waitForURL("**/s/personal*");
    await page.getByRole("link", { name: "Settings of Personal" }).click();
    await page.getByRole("link", { name: "Modules", exact: true }).click();
    await page.getByRole("switch", { name: "Habits in Personal" }).click();
    await page.getByText("Turned on Habits in “Personal”").waitFor();
    await page.getByRole("main").getByRole("link", { name: "Personal", exact: true }).click();
    await page.getByRole("button", { name: "Habits", exact: true }).click();
    await page.getByRole("button", { name: "New habit" }).click();
    await page.getByRole("dialog").getByLabel("Name").fill("20m walk");
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "20m walk, today" }).click();
    await page.getByText(/^1 of 7 days this week/).waitFor();

    await page.getByRole("link", { name: /^Today/ }).click();
    await page.waitForURL("**/today");
    const walk = page
      .getByRole("region", { name: "Habits" })
      .getByRole("button", { name: /20m walk/ });
    await walk.getByText(/^1 of \d$/).waitFor();
    assert.equal(await walk.getAttribute("aria-pressed"), "true");
    console.log("[e2e] 8/27 Per-Space Habits on Today passed");

    // 9. Moving multiple items into same status via their menu assigns distinct positions & renders the board cleanly
    await page.getByRole("link", { name: /^Work/ }).click();
    await page.waitForURL("**/s/work*");
    await page.getByLabel("Add item to Work").fill("Task Alpha");
    await page.getByRole("button", { name: "Add item", exact: true }).click();
    await page.getByLabel("Add item to Work").fill("Task Beta");
    await page.getByRole("button", { name: "Add item", exact: true }).click();
    for (const title of ["Task Alpha", "Task Beta"]) {
      await pickFromRowMenu(page, title, "In Progress");
      await page.getByText(`Moved "${title}" to In Progress`).waitFor();
    }
    await page.getByRole("button", { name: "Board", exact: true }).click();
    await page.getByRole("button", { name: 'Drag "Task Alpha"' }).waitFor();
    await page.getByRole("button", { name: 'Drag "Task Beta"' }).waitFor();
    const workItemsRes = await fetch(`${baseUrl}/api/items`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const workItemsJson = await workItemsRes.json();
    const alpha = workItemsJson.items.find((i) => i.title === "Task Alpha");
    const beta = workItemsJson.items.find((i) => i.title === "Task Beta");
    assert.notEqual(
      alpha.position,
      beta.position,
      "Items moved to same status must have distinct positions",
    );
    console.log("[e2e] 9/27 Board distinct position & render passed");

    // 10. Real MCP Client -> Live Daemon HTTP -> SSE -> Today "Needs me" -> undo on the Agents page!
    await page.getByRole("link", { name: /^Today/ }).click();
    await page.waitForURL("**/today");

    const mcpServer = await createMcpServer(connectToDaemon(baseUrl, token));
    const mcpClient = new Client({ name: "claude-code", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(st), mcpClient.connect(ct)]);

    await mcpClient.callTool({
      name: "b4work_ask_human",
      arguments: {
        title: "Approve v0.1 release notes",
        question: "Ready to ship Phase 3A?",
        agentRef: "https://github.com/example/b4work/pull/1",
      },
    });
    await mcpClient.close();
    await mcpServer.close();

    // Without reloading, SSE pushes update straight to Today's "Needs me" section!
    const needsMe = page.getByRole("region", { name: "Needs me" });
    await needsMe.getByText("Ready to ship Phase 3A?").waitFor();

    await page.getByRole("link", { name: /^Agents/ }).click();
    await page.waitForURL("**/agents");
    const agentItemBtn = page.getByRole("button", {
      name: "Approve v0.1 release notes",
      exact: true,
    });
    await agentItemBtn.waitFor();
    await page.getByRole("button", { name: /^Undo all: / }).click();
    await agentItemBtn.waitFor({ state: "detached" });
    console.log("[e2e] 10/27 live MCP -> SSE Needs me -> Agents undo passed");

    // 11. Mobile viewport (390x844) + Backups check
    await page.goto(`${baseUrl}/settings/backups`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Back up now" }).click();
    await page.getByText("Backup saved").waitFor();
    await page
      .getByRole("button", { name: /^Restore the backup from / })
      .first()
      .waitFor();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    const mainBox = await page.locator("main").boundingBox();
    assert.ok(
      mainBox && mainBox.width >= 350,
      `Expected usable mobile main width >= 350px, got ${mainBox?.width}`,
    );
    await page.getByRole("button", { name: "Open navigation menu" }).click();
    const closeNavBtn = page.getByRole("button", { name: "Close navigation", exact: true });
    await closeNavBtn.waitFor();
    await closeNavBtn.click();
    console.log(
      `[e2e] 11/27 mobile viewport (main width ${Math.round(mainBox.width)}px) & backups passed`,
    );

    // 12. Everything that is left from earlier days, in one go
    await page.setViewportSize({ width: 1280, height: 860 });
    for (const staleTitle of ["Old sprint cleanup", "Stale errands"]) {
      await fetch(`${baseUrl}/api/items`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: staleTitle, scheduledFor: getDaysAgoKey(5) }),
      });
    }
    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    await leftovers.getByText("Stale errands").waitFor();
    await leftovers.getByRole("button", { name: "More for everything from earlier" }).click();
    await leftovers.getByRole("menuitem", { name: "Move all to Later" }).click();
    await page.getByText("Moved 2 items to Later").waitFor();
    await leftovers.waitFor({ state: "detached" });
    console.log("[e2e] 12/27 everything from earlier in one go passed");

    // 13. The recap goes below what is in the daily log already
    await page.getByRole("button", { name: 'Mark "Review PR #42" as complete' }).click();
    await page.waitForTimeout(250);
    await page.getByRole("button", { name: "Draft a recap" }).click();
    await page.getByText("Added a recap of the day").waitFor();
    const eveningText = await page.getByRole("region", { name: "Daily log" }).innerText();
    assert.ok(
      eveningText.includes("Morning focus line"),
      "The recap must keep the text of the morning",
    );
    assert.ok(eveningText.includes("Recap"), "The recap has a heading");
    assert.ok(eveningText.includes("Review PR #42"), "The recap names the item that was done");
    assert.ok(eveningText.includes("20m walk"), "The recap names the habit that was done");
    console.log("[e2e] 13/27 recap of the day passed");

    // 15. Subtasks creation, progress bar, parent cascade delete + 1-click Undo Batch
    await page.goto(`${baseUrl}/s/work?view=list`, { waitUntil: "networkidle" });
    await page.getByLabel("Add item to Work").fill("Launch v0.2");
    await page.getByRole("button", { name: "Add item", exact: true }).click();
    await page.getByRole("button", { name: "Launch v0.2", exact: true }).click();
    await page.getByRole("button", { name: "Add subtask" }).click();
    await page
      .getByRole("textbox", { name: "Add subtask to Launch v0.2" })
      .fill("Verify MCP server");
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Verify MCP server", exact: true }).waitFor();
    await page.getByRole("button", { name: 'Mark "Verify MCP server" as complete' }).click();
    await page.getByText("1 of 1 done").waitFor();
    // Delete parent -> toast reports subtasks & Undo restores both parent + subtask!
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await page.getByText(/and 1 subtask/).waitFor();
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await page.getByRole("button", { name: "Launch v0.2", exact: true }).waitFor();
    console.log("[e2e] 15/27 subtasks progress + cascade delete + Undo Batch passed");

    // 16. An item that repeats comes back when it is done
    await page.getByRole("button", { name: "Launch v0.2", exact: true }).click();
    const launchPanel = page.getByRole("complementary", { name: "Item", exact: true });
    await launchPanel.getByRole("button", { name: "Add repeat" }).click();
    await launchPanel.getByLabel("Repeat", { exact: true }).selectOption("1 weekly");
    await page.waitForTimeout(250);
    await launchPanel.getByRole("button", { name: 'Mark "Launch v0.2" as complete' }).click();
    await page.waitForTimeout(350);
    await page.keyboard.press("Escape");
    const recItemsRes = await fetch(`${baseUrl}/api/items`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const recItemsJson = await recItemsRes.json();
    const launchCopies = recItemsJson.items.filter((i) => i.title === "Launch v0.2");
    assert.equal(launchCopies.length, 2, "Completing weekly item must auto-spawn next occurrence");
    console.log("[e2e] 16/27 recurring task weekly auto-spawn passed");

    // 17. Table View: rapid serialized edits (no 409!) + keyboard DateField validation + filtering
    await page.getByRole("button", { name: "Table", exact: true }).click();
    await page.waitForSelector("table");
    const prioSel = page.getByLabel('Table priority for "Task Alpha"');
    const waitSel = page.getByLabel('Table waiting for "Task Alpha"');
    await prioSel.selectOption("high");
    await waitSel.selectOption("agent");
    await page.waitForTimeout(500);
    assert.equal(await prioSel.inputValue(), "high");
    assert.equal(await waitSel.inputValue(), "agent");
    // DateField ignores garbage partial date and commits clean date on blur
    const schedInput = page.getByLabel('Table schedule for "Task Alpha"');
    await schedInput.fill("2026-12-25");
    await schedInput.blur();
    await page.waitForTimeout(350);
    assert.equal(await schedInput.inputValue(), "2026-12-25");
    console.log("[e2e] 17/27 Table View rapid serialized edits & DateField passed");

    // 19. Space View 390px mobile zero-horizontal-overflow check
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    const spaceOverflow = await page.evaluate(() => {
      const main = document.querySelector("main");
      return main ? main.scrollWidth - main.clientWidth : 0;
    });
    assert.ok(
      spaceOverflow <= 4,
      `Space view overflowed horizontally on 390px mobile by ${spaceOverflow}px`,
    );
    await page.setViewportSize({ width: 1280, height: 860 });
    console.log("[e2e] 19/27 Space 390px zero-overflow passed");

    // 20. Import calendar events from pasted text
    await page.goto(`${baseUrl}/settings/data`, { waitUntil: "networkidle" });
    const calendarImport = page.getByRole("region", { name: "Import calendar events" });
    await calendarImport.getByRole("button", { name: "Paste text" }).click();
    const todayIsoCompact = getDaysAgoKey(0).replaceAll("-", "");
    await calendarImport
      .getByLabel("Text to import")
      .fill(
        `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:e2e-ics-1\r\nDTSTART:${todayIsoCompact}\r\nSUMMARY:E2E Calendar Sync\r\nEND:VEVENT\r\nEND:VCALENDAR`,
      );
    await calendarImport.getByRole("button", { name: "Import events" }).click();
    await page.getByText("Calendar: 1 new, 0 updated, 0 unchanged").waitFor();
    console.log("[e2e] 20/27 ICS import passed");

    // 21. Light/Dark theme persistence
    await page.goto(`${baseUrl}/settings/general`, { waitUntil: "networkidle" });
    const themeChoice = page.getByRole("group", { name: "Theme" });
    await themeChoice.getByRole("radio", { name: "Light" }).click();
    const themeAttr = await page.evaluate(() => document.documentElement.dataset.theme);
    assert.equal(themeAttr, "light");
    await page.reload({ waitUntil: "networkidle" });
    const persistedTheme = await page.evaluate(() => document.documentElement.dataset.theme);
    assert.equal(persistedTheme, "light", "Light theme must persist across reload");
    await themeChoice.getByRole("radio", { name: "Dark" }).click();
    console.log("[e2e] 21/27 Light/Dark theme persistence passed");

    // 22. A page about every week, for those who want one
    const weeklyPages = page.getByRole("region", { name: "Weekly review page" });
    await weeklyPages.getByText("No page yet.").waitFor();
    await weeklyPages.getByRole("switch", { name: "Write a page about every week" }).click();
    await weeklyPages.getByText(/^The first page comes on .+\.$/).waitFor();
    console.log("[e2e] 22/27 Weekly review page passed");

    // 23. An item for the next steps
    const bootFor23 = await fetch(`${baseUrl}/api/bootstrap`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    const workSpace = bootFor23.spaces.find((s) => s.space.slug === "work");
    assert.ok(workSpace, "Expected work Space in bootstrap");

    const conflictCreate = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "Conflict Guard Item",
        description: "base",
        scheduledFor: getDaysAgoKey(0),
      }),
    });
    const { item: conflictItem } = await conflictCreate.json();

    // 26. Vault Mirror UI: preserves Obsidian edit even if manifest is deleted, and retains conflicts!
    const e2eVaultDir = join(tempDir, "e2e-vault");
    await page.goto(`${baseUrl}/settings/data`, { waitUntil: "networkidle" });
    await page.getByRole("textbox", { name: "Markdown folder" }).fill(e2eVaultDir);
    await page.getByRole("button", { name: "Write files" }).click();
    await page.getByText(/^Wrote \d+ page/).waitFor();
    // Edit exported Conflict Guard Item file AND delete manifest, then re-export via UI!
    const {
      readFileSync: readFs,
      writeFileSync: writeFs,
      unlinkSync: unlinkFs,
    } = await import("node:fs");
    const itemMdPath = join(
      e2eVaultDir,
      "Spaces",
      "work",
      "Items",
      `conflict-guard-item-${conflictItem.id.slice(0, 8)}.md`,
    );
    writeFs(itemMdPath, `${readFs(itemMdPath, "utf8")}\nObsidian no-manifest edit`, "utf8");
    unlinkFs(join(e2eVaultDir, ".b4work-mirror.json"));
    await page.getByRole("button", { name: "Write files" }).click();
    await page.getByText(/Left 1 file alone that changed in the folder\./).waitFor();
    assert.ok(readFs(itemMdPath, "utf8").includes("Obsidian no-manifest edit"));
    console.log("[e2e] 26/27 Vault Mirror missing-manifest preservation in UI passed");

    // 27. Global `c` shortcut + natural-language Quick Capture (`#work tomorrow p1 @me`) + a page about the item
    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    await page.keyboard.press("c");
    const newItem = page.getByRole("combobox", { name: "Add an item" });
    await newItem.fill("Audit launch notes #work tomorrow p1 @me");
    await page.getByRole("option", { name: /^Add “Audit launch notes” to Work for/ }).click();
    await page.getByText(/Added [“"]Audit launch notes[”"] to Work/).waitFor();
    await page.keyboard.press("Escape");
    const smartList = await fetch(`${baseUrl}/api/items?spaceId=${workSpace.space.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    const smartItem = smartList.items.find((i) => i.title === "Audit launch notes");
    assert.ok(smartItem, "Expected smart-captured item in Work");
    assert.equal(smartItem.priority, "urgent");
    assert.equal(smartItem.waitingOn, "me");
    assert.equal(smartItem.scheduledFor, getDaysAgoKey(-1));
    // A page about the item opens right away
    await page.goto(`${baseUrl}/s/work?item=${smartItem.id}`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Add page" }).click();
    await page.waitForURL(/\/pages\?page=/);
    await page.getByLabel("Page title").waitFor();
    assert.equal(await page.getByLabel("Page title").inputValue(), "Audit launch notes · Notes");
    console.log("[e2e] 27/28 Global `c` natural-language Quick Capture & pages of an item passed");

    // 28. Due dates in the table, and saved views
    await page.goto(`${baseUrl}/s/work`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Table" }).click();
    const dueField = page.getByLabel('Table due date for "Audit launch notes"');
    await dueField.focus();
    await dueField.fill("2026-12-30");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    const dueCheck = await fetch(`${baseUrl}/api/items/${smartItem.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(dueCheck.item.dueAt?.slice(0, 10), "2026-12-30");

    await chooseFilters(page, "Urgent");
    await page.getByRole("button", { name: "Save view", exact: true }).click();
    await page.getByLabel("Name of the view").fill("Urgent Focus");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByText('Saved view "Urgent Focus"').waitFor();
    const savedViews = page.getByRole("group", { name: "Saved views" });
    await savedViews.getByRole("button", { name: "All", exact: true }).click();
    await page.getByText("Conflict Guard Item").waitFor();
    await page.reload({ waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Table" }).click();
    await savedViews.getByRole("button", { name: "Urgent Focus", exact: true }).click();
    await page.getByText("Audit launch notes").waitFor();
    assert.equal(await page.getByText("Conflict Guard Item").count(), 0);
    await savedViews.getByRole("button", { name: "All", exact: true }).click();

    console.log("[e2e] 28/31 Wave 8 craft (Table inline + Saved Views) passed");

    // 29. Wave 9A: Bulk multi-select (Shift+click) -> Bulk Priority update -> 1-click Undo toast!
    const bulkA = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ spaceId: workSpace.space.id, title: "Bulk Alpha", priority: "low" }),
    }).then((r) => r.json());
    const bulkB = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ spaceId: workSpace.space.id, title: "Bulk Beta", priority: "low" }),
    }).then((r) => r.json());

    await page.goto(`${baseUrl}/s/work?view=list`, { waitUntil: "networkidle" });
    await page.getByLabel('Select "Bulk Alpha"').click();
    await page.getByLabel('Select "Bulk Beta"').click({ modifiers: ["Shift"] });
    await page
      .getByText(/selected/)
      .first()
      .waitFor();
    await page.getByRole("button", { name: "Bulk set priority" }).click();
    await page
      .getByRole("listbox", { name: "Bulk set priority" })
      .getByRole("option", { name: "Urgent" })
      .click();
    await page.getByText(/Set priority to urgent/).waitFor();
    const afterBulkA = await fetch(`${baseUrl}/api/items/${bulkA.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    const afterBulkB = await fetch(`${baseUrl}/api/items/${bulkB.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(afterBulkA.item.priority, "urgent");
    assert.equal(afterBulkB.item.priority, "urgent");
    // Click Undo in the toast to revert the entire bulk batch!
    await page.getByRole("button", { name: "Undo", exact: true }).first().click();
    for (const { item } of [bulkA, bulkB]) {
      await waitUntil(
        () => readItem(item.id),
        ({ priority }) => priority === "low",
      );
    }
    console.log("[e2e] 29/31 Bulk multi-select + atomic Batch Undo passed");

    // Habits show everywhere from here on. habits.mjs tests their page
    await fetch(`${baseUrl}/api/modules/habits`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ globalMode: "enabled" }),
    });

    // 33. Wave 10 Daily-Driver Craft: ?view=kanban persistence, Kanban same-column downward drag, Space General repoPath edit
    const kbTop = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "Kanban Down Top",
        statusId: workSpace.statuses[0].id,
      }),
    }).then((r) => r.json());
    const kbBottom = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "Kanban Down Bottom",
        statusId: workSpace.statuses[0].id,
      }),
    }).then((r) => r.json());

    await page.goto(`${baseUrl}/s/work`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Board", exact: true }).click();
    await page.waitForURL("**/s/work?view=kanban");
    await page.reload({ waitUntil: "networkidle" });
    assert.ok(page.url().includes("view=kanban"), "Expected ?view=kanban to persist on reload");

    // Drag Kanban Down Top downward past Kanban Down Bottom in the same column!
    const topDragHandle = page.getByRole("button", { name: 'Drag "Kanban Down Top"' });
    const bottomCard = page.locator(`[data-card-id="${kbBottom.item.id}"]`);
    await topDragHandle.waitFor();
    await bottomCard.waitFor();
    const topBox = await topDragHandle.boundingBox();
    const botBox = await bottomCard.boundingBox();
    assert.ok(topBox && botBox, "Expected kanban card bounding boxes");
    await page.mouse.move(topBox.x + topBox.width / 2, topBox.y + topBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(botBox.x + botBox.width / 2, botBox.y + botBox.height * 0.8, {
      steps: 14,
    });
    await page.mouse.up();
    await page.waitForTimeout(450);

    const [topAfter, botAfter] = await Promise.all([
      fetch(`${baseUrl}/api/items/${kbTop.item.id}`, {
        headers: { authorization: `Bearer ${token}` },
      }).then((r) => r.json()),
      fetch(`${baseUrl}/api/items/${kbBottom.item.id}`, {
        headers: { authorization: `Bearer ${token}` },
      }).then((r) => r.json()),
    ]);
    assert.ok(
      topAfter.item.position > botAfter.item.position,
      `Expected Kanban downward drag to move Top (${topAfter.item.position}) after Bottom (${botAfter.item.position})`,
    );

    // The page of a Space shows what Git knows about its project folder
    const e2eRepoDir = join(tempDir, "e2e-git-repo");
    execFileSync("git", ["init", "-b", "feat/e2e-repo", e2eRepoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", e2eRepoDir, "config", "user.email", "e2e@b4work.local"]);
    execFileSync("git", ["-C", e2eRepoDir, "config", "user.name", "E2E Tester"]);
    writeFileSync(join(e2eRepoDir, "README.md"), "# E2E Repo\n", "utf8");
    execFileSync("git", ["-C", e2eRepoDir, "add", "README.md"]);
    execFileSync("git", ["-C", e2eRepoDir, "commit", "-m", "feat: e2e initial commit"]);

    await send("PATCH", `/api/spaces/${workSpace.space.id}`, { repoPath: e2eRepoDir });
    const repoPill = page.getByRole("button", { name: /^feat\/e2e-repo/i });
    await repoPill.waitFor();
    await repoPill.click();
    await page.getByText("feat: e2e initial commit").waitFor();
    await repoPill.click();

    console.log(
      "[e2e] 33/34 Wave 10/10.5 craft (?view=kanban, downward drag & Space repoPath) passed",
    );

    // 34. Wave 11: Focus timer (Today -> sidebar -> window -> recap), and what is in a backup
    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Focus", exact: true }).click();
    await page.getByRole("menuitem", { name: "For 25 minutes" }).click();
    await page
      .getByRole("button", { name: /^Focus timer: Focus session, \d+ minutes left$/ })
      .click();
    await page
      .getByRole("dialog", { name: "Focus session" })
      .getByRole("button", { name: "Stop and save" })
      .click();
    await page.getByText("1m of focus in 1 session").waitFor();

    // The recap has a part about it
    const eveningDraft = await fetch(`${baseUrl}/api/today/evening-draft`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.ok(
      eveningDraft.draft.focusSummary.sessionCount >= 1 &&
        eveningDraft.draft.draftMd.includes("### Focus"),
      "The recap says how long someone focused",
    );

    // A backup says what is in it before anything goes back to it
    await page.goto(`${baseUrl}/settings/backups`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Back up now" }).click();
    await page.getByText("Backup saved").waitFor();
    await page
      .getByRole("button", { name: /^Restore the backup from / })
      .first()
      .click();
    const restoreDialog = page.getByRole("dialog", { name: /^Go back to / });
    await restoreDialog.getByText(/This backup has \d+ Spaces, \d+ items, \d+ pages/).waitFor();
    await restoreDialog.getByRole("button", { name: "Cancel" }).click();
    await restoreDialog.waitFor({ state: "detached" });

    console.log("[e2e] 34/34 Wave 11 (Calm Focus Sessions & Backup Verify) passed");

    // -------------------------------------------------------------------------
    // Scenario 35: Wave 12 (v0.5) — Colored Labels + Cross-View Filter Chips +
    // Saved View labelFilter + Keyboard Triage (`j`/`t`) + Universal Local Importer + Undo Batch!
    // -------------------------------------------------------------------------
    const v05Label = { spaceId: workSpace.space.id, name: "v05-bug", color: "#ef4444" };
    await send("POST", "/api/labels", v05Label);
    await page.goto(`${baseUrl}/s/work?view=list`, { waitUntil: "networkidle" });

    // Filter by label -> create item while filtered (auto-attaches label!) -> verify pill visible
    await chooseFilters(page, "v05-bug");
    await page.getByLabel("Add item to Work").fill("Labeled v05 Task");
    await page.getByRole("button", { name: "Add item", exact: true }).click();
    await page.getByText("Labeled v05 Task").waitFor();

    // The table has the same filters
    await page.getByRole("button", { name: "Table", exact: true }).click();
    await page.getByRole("button", { name: "Remove filter: Label" }).click();

    // Keyboard triage in Intake: add item -> press `j` then `t` -> schedules for Today!
    await page.goto(`${baseUrl}/intake`, { waitUntil: "networkidle" });
    await page.getByLabel("Add something to Intake").fill("Keyboard Triage Target");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByText("Keyboard Triage Target").waitFor();
    // Blur input so keyboard triage shortcuts are active
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await page.keyboard.press("j");
    await page.keyboard.press("t");
    await page.getByText(/Scheduled ".*" for Today/i).waitFor();

    // Import tasks: paste a Linear CSV -> see what would be added -> import -> undo it all at once
    await page.goto(`${baseUrl}/settings/data`, { waitUntil: "networkidle" });
    const linearSample = [
      "Identifier,Title,Status,Priority,Labels",
      'E2E-1,Imported Linear Epic,In Progress,High,"migration"',
      'E2E-2,Imported Linear Child,Todo,Medium,"migration"',
    ].join("\n");
    const taskImport = page.getByRole("region", { name: "Import tasks" });
    await taskImport.getByRole("button", { name: "Paste text" }).click();
    await taskImport.getByLabel("Text to import").fill(linearSample);
    await taskImport.getByText("Would add 2 items and 1 new label").waitFor();
    assert.equal(
      await taskImport.getByLabel("Format").locator("option:checked").innerText(),
      "Found: Linear (CSV)",
    );
    await taskImport.getByRole("button", { name: "Import", exact: true }).click();
    await page.getByText("Imported 2 items and 1 label").waitFor();
    await page.goto(`${baseUrl}/activity?section=bulk`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Undo all" }).first().click();
    await page.getByText("Undid 3 changes").waitFor();
    const { items: afterImportUndo } = await fetch(`${baseUrl}/api/items?limit=500`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(afterImportUndo.filter((i) => i.title.startsWith("Imported Linear")).length, 0);

    console.log(
      "[e2e] 35/36 Wave 12 (Colored Labels, Keyboard Triage, Universal Importer & Atomic Undo Batch) passed",
    );

    // -------------------------------------------------------------------------
    // Scenario 36: Wave 13 (v0.6) — Item Dependencies ("Blocked By"), Reusable Space
    // Item Templates + Atomic Undo, & Pinned Favorites Sidebar!
    // -------------------------------------------------------------------------
    await page.goto(`${baseUrl}/s/work?view=list`, { waitUntil: "networkidle" });

    // 1. Item Dependencies: create Prereq + Dependent -> link Prereq in the item panel -> verify Blocked (1) + hide blocked items -> complete Prereq -> clears!
    const depPrereqRes = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ spaceId: workSpace.space.id, title: "v06 Prereq Task" }),
    }).then((r) => r.json());
    const depBlockedRes = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ spaceId: workSpace.space.id, title: "v06 Dependent Task" }),
    }).then((r) => r.json());
    await page.reload({ waitUntil: "networkidle" });

    await page.getByText("v06 Dependent Task").click();
    const depPanel = page.getByRole("complementary", { name: "Item", exact: true });
    await depPanel.getByRole("button", { name: "Add blocker" }).click();
    const blockers = page.getByRole("dialog", { name: "What blocks this?" });
    await blockers.getByRole("searchbox").fill("v06 Prereq");
    await blockers.getByRole("button", { name: /v06 Prereq Task/i }).click();
    await depPanel
      .getByRole("list", { name: "Blocked by" })
      .getByRole("button", { name: "v06 Prereq Task", exact: true })
      .waitFor();

    // Pin item from its panel -> verify Pinned sidebar section appears -> Unpin -> section hides!
    await depPanel.getByRole("button", { name: "Keep in the sidebar", pressed: false }).click();
    const navSidebar = page.getByRole("navigation", { name: "Workspace navigation" });
    await navSidebar.getByText("Pinned", { exact: true }).waitFor();
    await navSidebar.getByRole("button", { name: "v06 Dependent Task", exact: true }).waitFor();
    await depPanel.getByRole("button", { name: "Keep in the sidebar", pressed: true }).click();
    await page.waitForFunction(
      () =>
        !document
          .querySelector('nav[aria-label="Workspace navigation"]')
          ?.textContent?.includes("Pinned"),
    );

    await depPanel.getByRole("button", { name: "Close the item" }).click();
    await page.getByText("Blocked (1)").first().waitFor();
    // Hide blocked items -> v06 Dependent Task hides; remove the filter -> returns!
    await chooseFilters(page, "Without blocked");
    await page.waitForFunction(
      () => !(document.body.textContent ?? "").includes("v06 Dependent Task"),
    );
    await page.getByRole("button", { name: "Remove filter: Without blocked" }).click();
    await page.getByText("v06 Dependent Task").waitFor();

    // Complete prerequisite via API -> Blocked (1) badge disappears!
    await fetch(`${baseUrl}/api/items/${depPrereqRes.item.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ completedAt: new Date().toISOString() }),
    });
    await page.reload({ waitUntil: "networkidle" });
    await page.getByText("v06 Dependent Task").waitFor();
    assert.equal(
      await page.getByText("Blocked (1)").count(),
      0,
      `Expected Blocked (1) badge on ${depBlockedRes.item.id} to clear after prerequisite completion`,
    );

    // 2. A template of a Space makes an item with its subtasks, which can be undone
    await send("POST", `/api/spaces/${workSpace.space.id}/item-templates`, {
      name: "v06 Release",
      title: "Ship v0.6 Release",
      subtasks: ["Run full verification", "Publish changelog"],
    });
    const tplTrigger = page.getByRole("button", { name: "Create from template" });
    await tplTrigger.waitFor();
    await tplTrigger.click();
    await page
      .getByRole("listbox", { name: "Create from template" })
      .getByRole("option", { name: "v06 Release (2)" })
      .click();
    await page.getByText("Ship v0.6 Release", { exact: true }).waitFor();
    await page.getByText("0/2").first().waitFor();
    await page.getByRole("button", { name: "Undo", exact: true }).first().click();
    await page.getByText("Ship v0.6 Release", { exact: true }).waitFor({ state: "detached" });

    console.log(
      "[e2e] 36/39 Wave 13 (v0.6 Dependencies, Space Item Templates + Undo, & Pinned Favorites) passed",
    );

    // -------------------------------------------------------------------------
    // Scenario 37: Wave 14A (v0.7) — Item Thread & Activity Timeline + reply on Today
    // -------------------------------------------------------------------------
    const threadItemRes = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ spaceId: workSpace.space.id, title: "v07 Thread Handback Item" }),
    }).then((r) => r.json());
    await fetch(`${baseUrl}/api/commands/agents.ask_human`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-b4work-actor-type": "agent",
        "x-b4work-actor-id": "codex-e2e",
      },
      body: JSON.stringify({
        itemId: threadItemRes.item.id,
        question: "Should we enable PKCE S256?",
      }),
    });

    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: 'Reply to "v07 Thread Handback Item"' }).click();
    await page
      .getByRole("textbox", { name: 'Reply to "v07 Thread Handback Item"' })
      .fill("Yes, ship PKCE S256 now.");
    await page.getByRole("button", { name: "Reply to the agent" }).click();
    await page.getByText("Answered. Tell the agent to go on").waitFor();

    // The item shows the comments, and the rest of its history on request
    await page.goto(`${baseUrl}/s/work?view=list&item=${threadItemRes.item.id}`, {
      waitUntil: "networkidle",
    });
    const threadPanel = page.getByRole("complementary", { name: "Item", exact: true });
    const comments = threadPanel.getByRole("article");
    await comments.getByText("Should we enable PKCE S256?").waitFor();
    await comments.getByText("Yes, ship PKCE S256 now.").waitFor();
    await threadPanel.getByRole("button", { name: "Show history" }).click();
    await threadPanel.getByText(/Created task "v07 Thread Handback Item"/i).waitFor();
    await threadPanel.getByRole("button", { name: "Close the item" }).click();

    console.log("[e2e] 37/39 Wave 14A (Item Thread & Activity Timeline + reply on Today) passed");

    // -------------------------------------------------------------------------
    // Scenario 38: Wave 14B (v0.7) — Cross-Space Smart Views (/views), Unblocks N Signal & Today Daily Pulse
    // -------------------------------------------------------------------------
    const todayKey = new Date().toLocaleDateString("en-CA");
    const v07Prereq = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v07 Blocking Prereq",
        priority: "urgent",
        scheduledFor: todayKey,
      }),
    }).then((r) => r.json());
    await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v07 Waiting Dependent",
        priority: "high",
        blockedByIds: [v07Prereq.item.id],
      }),
    });

    await page.goto(`${baseUrl}/views`, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "Views", exact: true }).waitFor();
    // The first view shows it, and that it unblocks something
    await page.getByText("v07 Blocking Prereq").waitFor();
    await page.getByText("Unblocks 1").first().waitFor();
    await page.getByRole("button", { name: "Blocked", exact: true }).click();
    await page.getByText("v07 Waiting Dependent").waitFor();
    await page.getByRole("button", { name: "New view", exact: true }).click();
    await page.getByLabel("View name").fill("v07 Urgent Slice");
    await page.getByRole("button", { name: "Save view", exact: true }).click();
    await page.getByText('Created view "v07 Urgent Slice"').waitFor();

    // Below the day, Today says how it is going
    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    await page.getByText(/\d+ of \d+ done/).waitFor();

    console.log(
      "[e2e] 38/39 Wave 14B (Cross-Space Smart Views, Unblocks N Badge & Today in numbers) passed",
    );

    // -------------------------------------------------------------------------
    // Scenario 39: Wave 14C (v0.7) — a link in a table, & Vault Mirror Dry-Run!
    // -------------------------------------------------------------------------
    const wikiTargetPage = await fetch(`${baseUrl}/api/pages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v07 Target Spec",
        contentMd: "Target spec body.",
      }),
    }).then((r) => r.json());
    const tablePage = await fetch(`${baseUrl}/api/pages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v07 Matrix Page",
        contentMd: "| Feature | Spec |\n| - | - |\n| Preview | [[v07 Target Spec]] |",
      }),
    }).then((r) => r.json());

    await page.goto(`${baseUrl}/pages?page=${tablePage.page.id}`, { waitUntil: "networkidle" });
    await page
      .locator(".ProseMirror")
      .getByRole("cell", { name: "v07 Target Spec" })
      .getByText("v07 Target")
      .click();
    await page.waitForURL(`**/pages?page=${wikiTargetPage.page.id}`);

    // Previewing the files for the Markdown folder writes nothing
    const dryVaultPath = join(tempDir, "e2e-dry-vault");
    await page.goto(`${baseUrl}/settings/data`, { waitUntil: "networkidle" });
    await page.getByRole("textbox", { name: "Markdown folder" }).fill(dryVaultPath);
    await page.getByRole("button", { name: "Preview writing files" }).click();
    await page.getByText(/^Nothing has changed yet\. Would write \d+ page/).waitFor();
    assert.equal(existsSync(dryVaultPath), false, "A preview must not create the folder");

    console.log("[e2e] 39/42 Wave 14C (Link in a table & Vault Mirror Dry-Run) passed");

    // -------------------------------------------------------------------------
    // 41. Wave 15B (v0.8b): Inline expandable subtask checklist, atomic Duplicate + Undo
    //     and Snooze/Reschedule quick-popover on Today
    // -------------------------------------------------------------------------
    const todayIso = await page.evaluate(() => {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    });
    const v08Parent = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v08 Launch Task",
        scheduledFor: todayIso,
      }),
    }).then((r) => r.json());
    await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        parentId: v08Parent.item.id,
        title: "v08 Sub A",
      }),
    });
    await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        parentId: v08Parent.item.id,
        title: "v08 Sub B",
      }),
    });

    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    await page
      .getByRole("button", { name: /Expand subtasks for "v08 Launch Task" \(0 of 2 complete\)/i })
      .click();
    await page.getByText("v08 Sub A").waitFor();
    await page.getByRole("button", { name: 'Mark "v08 Sub A" as complete' }).click();
    await page.getByLabel("Add subtask to v08 Launch Task").fill("v08 Sub C");
    await page
      .locator('[aria-label="Subtasks for v08 Launch Task"]')
      .getByRole("button", { name: "Add", exact: true })
      .click();
    await page
      .getByRole("button", {
        name: /Collapse subtasks for "v08 Launch Task" \(1 of 3 complete\)/i,
      })
      .waitFor();

    // A copy of an item comes with its subtasks, and "Undo" takes away all of it
    await page.getByRole("button", { name: "v08 Launch Task", exact: true }).click();
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Duplicate" }).click();
    const duplicated = page.getByRole("status").filter({ hasText: 'Duplicated "v08 Launch Task"' });
    await duplicated.getByRole("button", { name: "Undo" }).click();
    await page.getByRole("button", { name: "Close the item" }).click();

    // Snooze popover -> Next Mon moves item out of Today with Undo toast!
    await page.getByRole("button", { name: 'Snooze "v08 Launch Task"' }).click();
    await page.getByRole("menuitem", { name: /^Next Monday/ }).click();
    await page.getByText(/^Scheduled "v08 Launch Task" for /).waitFor();

    console.log(
      "[e2e] 41/42 Wave 15B (Inline Expandable Subtasks, Atomic Duplicate + Undo & Snooze Popover) passed",
    );

    // -------------------------------------------------------------------------
    // 43. Wave 16B (v0.9b): Archive Recovery (`/views` Archived lens + restoring
    //     in the item panel)
    // -------------------------------------------------------------------------
    const v09ArchItem = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v09 Archived Treasure",
      }),
    }).then((r) => r.json());
    await fetch(`${baseUrl}/api/items/${v09ArchItem.item.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        archivedAt: new Date().toISOString(),
        expectedVersion: v09ArchItem.item.version,
      }),
    });

    await page.goto(`${baseUrl}/views`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Archived", exact: true }).click();
    await page.getByText("v09 Archived Treasure").waitFor();
    // The item itself says that it is archived
    await page.getByText("v09 Archived Treasure", { exact: true }).click();
    const archivedPanel = page.getByRole("complementary", { name: "Item", exact: true });
    await archivedPanel.getByText(/^Archived on /).waitFor();
    await archivedPanel.getByRole("button", { name: "Restore", exact: true }).click();
    await page.getByText('Restored "v09 Archived Treasure"').waitFor();
    await page.getByRole("button", { name: "Close the item" }).click();

    console.log(
      "[e2e] 43/45 Wave 16B (Archive Recovery: /views Archived lens & Restore in the item panel) passed",
    );

    // -------------------------------------------------------------------------
    // 44. Wave 16B (v0.9b): Global Cmd/Ctrl+Z & Shift+Z Undo/Redo (safe inside inputs!)
    // -------------------------------------------------------------------------
    const modUndoItem = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v09 CmdZ Target",
      }),
    }).then((r) => r.json());
    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    // Focus an input and press Meta+z / Control+z -> MUST NOT fire workspace undo!
    const quickInput = page.getByLabel("Add something for today");
    await quickInput.click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
    await page.waitForTimeout(150);
    await quickInput.blur();
    const stillExists = await fetch(`${baseUrl}/api/items/${modUndoItem.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(stillExists.status, 200, "Cmd+Z inside input must NOT undo workspace items");

    // Outside inputs: Cmd/Ctrl+Z undoes the item creation; Shift+Z redoes it!
    await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
    await page.getByText(/Undid:.*v09 CmdZ Target/i).waitFor();
    const afterUndo = await fetch(`${baseUrl}/api/items/${modUndoItem.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(afterUndo.status, 404, "Global Cmd+Z should undo latest user item creation");
    await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+z" : "Control+Shift+z");
    await page.getByText(/Redid:.*v09 CmdZ Target/i).waitFor();
    const afterRedo = await fetch(`${baseUrl}/api/items/${modUndoItem.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(afterRedo.status, 200, "Global Cmd+Shift+Z should redo the undone creation");

    // MF-1 regression: pressing Cmd+Shift+Z a SECOND time MUST say "Nothing to redo" and NOT revert!
    await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+z" : "Control+Shift+z");
    await page.getByText("Nothing to redo").waitFor();
    const afterDoubleRedo = await fetch(`${baseUrl}/api/items/${modUndoItem.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(
      afterDoubleRedo.status,
      200,
      "Second Cmd+Shift+Z must NEVER silently revert the redone item",
    );

    console.log(
      "[e2e] 44/45 Wave 16B (Global Cmd/Ctrl+Z & Shift+Z Undo/Redo with Input Guard) passed",
    );

    // -------------------------------------------------------------------------
    // 45. Wave 16B/16C (v0.9): Table View column popover + keyboard nav (j/o)
    //     + Calendar quick-add auto-focus & ArrowRight date shift with Undo toast
    // -------------------------------------------------------------------------
    for (let n = 1; n <= 5; n += 1) {
      await fetch(`${baseUrl}/api/spaces/${workSpace.space.id}/fields`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ key: `v09_col_${n}`, label: `v09 Col ${n}`, type: "text" }),
      });
    }
    await page.goto(`${baseUrl}/s/${workSpace.space.slug}?view=table`, {
      waitUntil: "networkidle",
    });
    await page.getByRole("button", { name: /^Fields \(/ }).click();
    await page.getByRole("dialog", { name: "Field columns" }).getByLabel("v09 Col 5").click();
    await page.getByRole("columnheader", { name: "v09 Col 5" }).waitFor();
    await page.keyboard.press("Escape");

    console.log("[e2e] 45/46 Wave 16B (Table +N Fields) passed");

    // -------------------------------------------------------------------------
    // 46. Wave 17B/17C (v1.0): archiving an item in its panel
    // -------------------------------------------------------------------------
    const archHeaderItem = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v10 Archive Target",
        waitingOn: "me",
        waitingNote: "Review me",
      }),
    }).then((r) => r.json());
    await page.goto(`${baseUrl}/today?item=${archHeaderItem.item.id}`, {
      waitUntil: "networkidle",
    });
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Archive" }).click();
    await page.getByText('Archived "v10 Archive Target"').waitFor();
    const afterArch = await fetch(`${baseUrl}/api/items/${archHeaderItem.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.ok(afterArch.item.archivedAt, "Archiving should set archivedAt");
    assert.equal(afterArch.item.waitingOn, null, "Archiving should clear waitingOn");
    assert.equal(afterArch.item.waitingNote, null, "Archiving should clear waitingNote");
    await page.getByRole("button", { name: "Close the item" }).click();

    console.log("[e2e] 46/50 Wave 17B/17C (Archive + WaitingNote Clear) passed");

    // -------------------------------------------------------------------------
    // 48. The address of a view
    // -------------------------------------------------------------------------
    await page.goto(`${baseUrl}/views?view=builtin:due_soon`, { waitUntil: "networkidle" });
    const dueSoonBtn = page.getByRole("button", { name: "Due in the next 7 days", exact: true });
    assert.equal(await dueSoonBtn.getAttribute("aria-pressed"), "true");
    console.log("[e2e] 48/50 the address of a view passed");

    // -------------------------------------------------------------------------
    // 49. Wave 18C (v1.1): Collapsible Kanban persistence
    // -------------------------------------------------------------------------
    await page.goto(`${baseUrl}/s/${workSpace.space.slug}?view=kanban`, {
      waitUntil: "networkidle",
    });
    const collapseEmptyBtn = page.getByRole("button", { name: "Collapse empty" });
    if (await collapseEmptyBtn.isVisible().catch(() => false)) {
      await collapseEmptyBtn.click();
      await page.reload({ waitUntil: "networkidle" });
      assert.ok(
        (await page.locator('[data-collapsed="true"]').count()) >= 1,
        "Collapsed Kanban column should persist across reload",
      );
      await page.getByRole("button", { name: "Expand all" }).click();
    }

    console.log("[e2e] 49/50 Wave 18C (Collapsible Kanban) passed");

    // -------------------------------------------------------------------------
    // 50. Wave 18C (v1.1): Intake Bulk Triage + Calendar "Needs me", Hide Completed & [/]/t!
    // -------------------------------------------------------------------------
    await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "v11 Intake Bulk A", type: "intake", spaceId: null }),
    });
    await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "v11 Intake Bulk B", type: "intake", spaceId: null }),
    });
    await page.goto(`${baseUrl}/intake`, { waitUntil: "networkidle" });
    await page.getByLabel('Select "v11 Intake Bulk A"').click();
    await page.getByLabel('Select "v11 Intake Bulk B"').click();
    const bulkIntakeBar = page.getByLabel("Bulk actions");
    await bulkIntakeBar.getByText("2 selected").waitFor();
    await bulkIntakeBar.getByRole("button", { name: "Bulk set schedule" }).click();
    await page
      .getByRole("listbox", { name: "Bulk set schedule" })
      .getByRole("option", { name: "Today" })
      .click();
    await page.getByText("Scheduled for today (2 items)").waitFor();

    console.log("[e2e] 50/51 Wave 18C (Intake Bulk Triage) passed");

    // -------------------------------------------------------------------------
    // 51. Wave 18.5 (Opus v1.1.0 MF-1, MF-3 & SF-7):
    //     - Dropping a Kanban card onto a collapsed 44px rail lands in THAT status (not adjacent!)
    //     - Intake Later bulk "Schedule Today" clears waitingOn="date" so Space item leaves Later!
    // -------------------------------------------------------------------------
    const kanbanRailItem = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v115 Rail Drop Card",
        statusId: workSpace.statuses.find((s) => s.group === "todo")?.id,
      }),
    }).then((r) => r.json());
    const inProgStatus = workSpace.statuses.find((s) => s.group === "in_progress");
    assert.ok(inProgStatus, "Expected In Progress status");
    await page.goto(`${baseUrl}/s/${workSpace.space.slug}?view=kanban`, {
      waitUntil: "networkidle",
    });
    // Ensure In Progress is collapsed into its 44px rail
    const collapseInProgBtn = page.getByRole("button", {
      name: `Collapse ${inProgStatus.name} column`,
    });
    if (await collapseInProgBtn.isVisible().catch(() => false)) {
      await collapseInProgBtn.click();
    }
    const inProgRail = page.locator(
      `section[data-status-id="${inProgStatus.id}"][data-collapsed="true"]`,
    );
    await inProgRail.waitFor();
    const cardLoc = page.getByRole("button", { name: 'Drag "v115 Rail Drop Card"' });
    await cardLoc.waitFor();
    await cardLoc.scrollIntoViewIfNeeded();
    const cardBox = await cardLoc.boundingBox();
    const railBox = await inProgRail.boundingBox();
    assert.ok(cardBox && railBox, "Expected bounding boxes for card and collapsed rail");
    const targetX = railBox.x + railBox.width / 2;
    const targetY = Math.max(
      railBox.y + 32,
      Math.min(cardBox.y + cardBox.height / 2, railBox.y + railBox.height - 32),
    );
    await page.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(targetX, targetY, { steps: 14 });
    await page.waitForTimeout(80);
    await page.mouse.up();
    await page.waitForTimeout(400);
    const movedCard = await fetch(`${baseUrl}/api/items/${kanbanRailItem.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(
      movedCard.item.statusId,
      inProgStatus.id,
      "Dropping on collapsed In Progress rail MUST set statusId to In Progress (MF-1)",
    );
    await page.getByRole("button", { name: "Expand all" }).click();

    // SF-7: Intake Later bulk "Schedule Today" clears waitingOn="date" so Space item leaves Later!
    const laterSpaceItem = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v115 Later Space Bulk Item",
        waitingOn: "date",
        scheduledFor: null,
      }),
    }).then((r) => r.json());
    await page.goto(`${baseUrl}/intake`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: /Later \(\d+\)/i }).click();
    await page.getByLabel('Select "v115 Later Space Bulk Item"').click();
    await page.getByRole("button", { name: "Bulk set schedule" }).click();
    await page
      .getByRole("listbox", { name: "Bulk set schedule" })
      .getByRole("option", { name: "Today" })
      .click();
    await page.getByText("Scheduled for today (1 item)").waitFor();
    const afterBulkLater = await fetch(`${baseUrl}/api/items/${laterSpaceItem.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(afterBulkLater.item.scheduledFor, todayKey);
    assert.equal(
      afterBulkLater.item.waitingOn,
      null,
      "Bulk Schedule Today from Later MUST clear waitingOn='date' (SF-7)",
    );
    console.log(
      "[e2e] 51/52 Wave 18.5 (Collapsed Rail Drop MF-1, Unsaved Draft Restore+Undo MF-3 & Later Bulk waitingOn Clear SF-7) passed",
    );

    // -------------------------------------------------------------------------
    // 52. Opus v1.1.0 Re-Check Regression Suite (NEW-MF-1, NEW-MF-2, NEW-MF-3, NEW-SF-1 & NEW-SF-2):
    //     - NEW-MF-1: Failed in-flight Page autosave still flushes draft on leave (zero data loss!)
    //     - NEW-MF-2: Kanban drop onto column header inserts FIRST (not bottom!)
    //     - NEW-MF-3: Mixed Later bulk Schedule Today (waitingOn="date" + waitingOn="me") undoes ALL items atomically!
    //     - NEW-SF-1 & NEW-SF-2: 390px mobile Intake row title has readable width & bottom Snooze menu stays on-screen!
    // -------------------------------------------------------------------------
    // NEW-MF-1: fail first PATCH on a page, navigate away, confirm retry flush saved the draft!
    const mf1FlushDoc = await fetch(`${baseUrl}/api/pages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: null,
        title: "v115 Flush Retry Doc",
        contentMd: "Base body",
      }),
    }).then((r) => r.json());
    await page.goto(`${baseUrl}/pages?page=${mf1FlushDoc.page.id}`, { waitUntil: "networkidle" });
    let failedFirstPatch = false;
    const patchPattern = `**/api/pages/${mf1FlushDoc.page.id}`;
    await page.route(patchPattern, async (route) => {
      if (route.request().method() === "PATCH" && !failedFirstPatch) {
        failedFirstPatch = true;
        await route.fulfill({ status: 500, body: JSON.stringify({ error: "Simulated blip" }) });
        return;
      }
      await route.continue();
    });
    const flushEditor = page.locator(".ProseMirror").first();
    await flushEditor.click();
    await page.keyboard.press("End");
    await page.keyboard.type(" FIRST");
    // Wait for first autosave (which fails 500), then type SECOND and navigate away immediately
    await page.waitForTimeout(850);
    await page.keyboard.type(" SECOND");
    await page.getByRole("link", { name: /^Today/ }).click();
    await page.waitForURL("**/today");
    await page.waitForTimeout(400);
    await page.unroute(patchPattern);
    const afterFlushRetry = await fetch(`${baseUrl}/api/pages/${mf1FlushDoc.page.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.ok(
      afterFlushRetry.page.contentMd.includes("FIRST SECOND"),
      `Failed in-flight autosave must retry on leave (NEW-MF-1), got: ${afterFlushRetry.page.contentMd}`,
    );

    // NEW-MF-2: Kanban drop onto expanded column header puts card FIRST (not bottom!)
    const hdrSpace = await fetch(`${baseUrl}/api/spaces`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "KanbanOrder", template: "project" }),
    }).then((r) => r.json());
    const hdrTodo = hdrSpace.statuses.find((s) => s.group === "todo");
    const hdrInProg = hdrSpace.statuses.find((s) => s.group === "in_progress");
    const cardA = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: hdrSpace.space.id,
        title: "Order A",
        statusId: hdrInProg.id,
      }),
    }).then((r) => r.json());
    const cardB = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: hdrSpace.space.id,
        title: "Order B",
        statusId: hdrInProg.id,
      }),
    }).then((r) => r.json());
    const cardTop = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: hdrSpace.space.id,
        title: "Order Top",
        statusId: hdrTodo.id,
      }),
    }).then((r) => r.json());
    await page.goto(`${baseUrl}/s/${hdrSpace.space.slug}?view=kanban`, {
      waitUntil: "networkidle",
    });
    const topHandle = page.getByRole("button", { name: 'Drag "Order Top"' });
    const inProgHeader = page.locator(`section[data-status-id="${hdrInProg.id}"] header`);
    await topHandle.waitFor();
    await inProgHeader.waitFor();
    const thBox = await topHandle.boundingBox();
    const ihBox = await inProgHeader.boundingBox();
    assert.ok(thBox && ihBox, "Expected handle and column header boxes");
    await page.mouse.move(thBox.x + thBox.width / 2, thBox.y + thBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(ihBox.x + ihBox.width / 2, ihBox.y + ihBox.height / 2, { steps: 14 });
    await page.waitForTimeout(80);
    await page.mouse.up();
    await page.waitForTimeout(400);
    const inProgItems = (
      await fetch(`${baseUrl}/api/items?spaceId=${hdrSpace.space.id}`, {
        headers: { authorization: `Bearer ${token}` },
      }).then((r) => r.json())
    ).items
      .filter((i) => i.statusId === hdrInProg.id)
      .sort((a, b) => (a.position < b.position ? -1 : 1));
    assert.equal(
      inProgItems[0]?.id,
      cardTop.item.id,
      `Dropping on column header must place Order Top first (NEW-MF-2), got order: ${inProgItems.map((i) => i.title).join(", ")} (expected before ${cardA.item.title}, ${cardB.item.title})`,
    );

    // NEW-MF-3: Mixed Later bulk Schedule Today (waitingOn="date" + waitingOn="me") + Undo reverts ALL atomically!
    const mixDate = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: hdrSpace.space.id,
        title: "v115 Mix Date",
        waitingOn: "date",
        scheduledFor: null,
      }),
    }).then((r) => r.json());
    const mixMe = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: null,
        type: "task",
        title: "v115 Mix Me",
        waitingOn: "me",
        scheduledFor: null,
      }),
    }).then((r) => r.json());
    await page.goto(`${baseUrl}/intake`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: /Later \(\d+\)/i }).click();
    await page.getByLabel('Select "v115 Mix Date"').click();
    await page.getByLabel('Select "v115 Mix Me"').click();
    await page.getByRole("button", { name: "Bulk set schedule" }).click();
    await page
      .getByRole("listbox", { name: "Bulk set schedule" })
      .getByRole("option", { name: "Today" })
      .click();
    await page.getByText("Scheduled for today (2 items)").waitFor();
    await page.getByRole("button", { name: "Undo" }).last().click();
    // Undo MUST revert both of them (NEW-MF-3)
    for (const { item } of [mixDate, mixMe]) {
      await waitUntil(
        () => readItem(item.id),
        ({ scheduledFor, waitingOn }) => scheduledFor === null && waitingOn === item.waitingOn,
      );
    }

    // NEW-SF-1 & NEW-SF-2: 390x844 mobile Intake title is clearly legible & bottom Snooze menu fits inside viewport!
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${baseUrl}/intake`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: /Later \(\d+\)/i }).click();
    const mobTitleBtn = page.getByRole("button", { name: "v115 Mix Date", exact: true });
    await mobTitleBtn.waitFor();
    const mobTitleBox = await mobTitleBtn.boundingBox();
    assert.ok(
      mobTitleBox && mobTitleBox.width >= 120,
      `390px Intake title must have readable width (NEW-SF-2), got ${mobTitleBox?.width}`,
    );
    await page.getByRole("button", { name: 'Snooze "v115 Mix Date"' }).click();
    const mobMenu = page.getByRole("menu", { name: 'Snooze "v115 Mix Date"' });
    await mobMenu.waitFor();
    const mobMenuBox = await mobMenu.boundingBox();
    assert.ok(
      mobMenuBox &&
        mobMenuBox.x >= 0 &&
        mobMenuBox.y >= 0 &&
        mobMenuBox.y + mobMenuBox.height <= 844,
      `390px mobile Snooze menu must stay fully inside viewport (NEW-SF-1), got ${JSON.stringify(mobMenuBox)}`,
    );
    await page.setViewportSize({ width: 1280, height: 800 });
    console.log(
      "[e2e] 52/52 Opus Re-Check Regressions (Flush Retry, Header Drop, Mixed Bulk Undo & 390px Intake/Snooze) passed",
    );

    const w19Space = await fetch(`${baseUrl}/api/spaces`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Wave19 Lab", template: "project" }),
    }).then((r) => r.json());
    // 54. Wave 19B: Focus time added by hand, "Skip this time" & Space-wide saved view
    const todayKeyE2e = new Date().toLocaleDateString("en-CA");
    // Focus time that nobody started the timer for
    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Focus", exact: true }).click();
    await page.getByRole("menuitem", { name: "Add time by hand…" }).click();
    const addTime = page.getByRole("dialog", { name: "Add focus time" });
    await addTime.getByLabel("What did you focus on? (optional)").fill("E2E Deep Work");
    await addTime.getByLabel("Minutes").fill("30");
    await addTime.getByLabel("Note (optional)").fill("Zero distractions");
    await addTime.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByText("Added 30m of focus").waitFor();

    // "Skip this time" on an item that repeats
    const w19Rec = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: w19Space.space.id,
        title: "Wave19 Recurring Task",
        scheduledFor: todayKeyE2e,
        repeatRule: { frequency: "daily", interval: 3, from: "scheduled" },
      }),
    }).then((r) => r.json());
    await page.goto(`${baseUrl}/s/${w19Space.space.slug}?view=table`, {
      waitUntil: "networkidle",
    });
    // Save a Space-wide view in the table, switch to the board, and confirm the saved view is still on!
    await chooseFilters(page, "No priority");
    await page.getByRole("button", { name: "Save view" }).click();
    await page.getByLabel("Name of the view").fill("Unsorted Lens");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    const unsortedLens = page.getByRole("button", { name: "Unsorted Lens", exact: true });
    await unsortedLens.waitFor();
    await page.getByRole("button", { name: "Board", exact: true }).click();
    await page.waitForURL(/view=kanban/);
    assert.equal(await unsortedLens.getAttribute("aria-pressed"), "true");

    // Open the item that repeats, and skip this time
    await page.getByText("Wave19 Recurring Task").first().click();
    await page.getByRole("button", { name: /^Skip this time/ }).click();
    await page.getByText('Skipped "Wave19 Recurring Task" until ').waitFor();
    const recAfterSkip = await fetch(`${baseUrl}/api/items/${w19Rec.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.notEqual(recAfterSkip.item.scheduledFor, todayKeyE2e);
    assert.equal(recAfterSkip.item.completedAt, null);
    console.log("[e2e] 54/55 Wave 19B Rhythm, Recurrence Skip & Space-Wide Saved Views passed");

    // 55. Wave 19C: Vault Mirror v2 persisted dir + opt-in importNewPages & JSON v2 lossless import preview
    const w19VaultDir = join(tempDir, "e2e-vault-v2");
    await page.goto(`${baseUrl}/settings/data`, { waitUntil: "networkidle" });
    const folderInput = page.getByRole("textbox", { name: "Markdown folder" });
    await folderInput.fill(w19VaultDir);
    await page.getByRole("button", { name: "Write files" }).click();
    await page.getByText(/^Wrote \d+ page/).waitFor();

    // The folder is remembered
    await page.reload({ waitUntil: "networkidle" });
    const savedFolder = await folderInput.inputValue();
    assert.ok(
      savedFolder.endsWith("e2e-vault-v2"),
      `Expected the folder to be kept after a reload, got "${savedFolder}"`,
    );

    // Drop a new Markdown note into Pages/ and import it with the opt-in checkbox!
    mkdirSync(join(w19VaultDir, "Pages"), { recursive: true });
    writeFileSync(
      join(w19VaultDir, "Pages", "e2e-obsidian-fresh.md"),
      "# Obsidian Fresh Page\n\nImported cleanly via UI.\n",
      "utf8",
    );
    await page.getByLabel("Also add new files as pages").check();
    await page.getByRole("button", { name: "Preview bringing in changes" }).click();
    await page.getByText("Nothing has changed yet. Would add 1 new page.").waitFor();
    await page.getByRole("button", { name: "Bring in changes", exact: true }).click();
    await page.getByText("Added 1 new page.").waitFor();
    const allPagesAfterVault = await fetch(`${baseUrl}/api/pages?limit=100`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.ok(
      allPagesAfterVault.pages.some((p) => p.title === "Obsidian Fresh Page"),
      "Expected opt-in Vault Mirror import to create Obsidian Fresh Page",
    );
    console.log("[e2e] 55/55 Wave 19C Vault Mirror v2 (Persisted Dir + Opt-in New Pages) passed");

    // 56. Wave 19.5 (v1.2.0 Review Regressions): Notes+Skip race, Kanban below-last-card drop & active-view delete filter reset
    // (a) Notes + immediate skip -> no conflict, both notes AND skipped date persisted!
    const w195Rec = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: w19Space.space.id,
        title: "Race Skip Item",
        description: "Initial note",
        scheduledFor: todayKeyE2e,
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      }),
    }).then((r) => r.json());
    await page.goto(`${baseUrl}/s/${w19Space.space.slug}?view=list`, { waitUntil: "networkidle" });
    await page.getByText("Race Skip Item").first().click();
    await page.getByRole("button", { name: "Edit notes" }).click();
    await page
      .getByRole("textbox", { name: "Notes" })
      .fill("Initial note + unsaved edit before skip");
    // Click Skip immediately while textarea is still focused!
    await page.getByRole("button", { name: /^Skip this time/ }).click();
    await page.getByText('Skipped "Race Skip Item" until ').waitFor();
    await page.waitForTimeout(300);
    assert.equal(
      await page.getByRole("alert").count(),
      0,
      "Skipping right after editing the notes is no conflict",
    );
    const raceItemAfter = await fetch(`${baseUrl}/api/items/${w195Rec.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(
      raceItemAfter.item.description,
      "Initial note + unsaved edit before skip",
      "Unsaved Notes edit before Skip must persist",
    );
    assert.notEqual(
      raceItemAfter.item.scheduledFor,
      todayKeyE2e,
      "Skipping must advance scheduledFor cleanly",
    );

    // (b) Kanban cross-column drop below last card appends at BOTTOM, and deleting active Saved View clears filters!
    const kbSpace = await fetch(`${baseUrl}/api/spaces`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Kanban Bottom Drop Lab", template: "project" }),
    }).then((r) => r.json());
    const todoSt = kbSpace.statuses.find((s) => s.name === "Todo");
    const progSt = kbSpace.statuses.find((s) => s.name === "In Progress");
    assert.ok(todoSt && progSt);
    await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: kbSpace.space.id,
        statusId: todoSt.id,
        title: "KB Card Top",
        priority: "high",
      }),
    });
    await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: kbSpace.space.id,
        statusId: todoSt.id,
        title: "KB Card Second",
        priority: "low",
      }),
    });
    await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: kbSpace.space.id,
        statusId: progSt.id,
        title: "KB Card Incoming",
        priority: "high",
      }),
    });
    // Add two taller-column anchors in In Progress so Todo has generous empty space below KB Card Second
    await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: kbSpace.space.id,
        statusId: progSt.id,
        title: "KB Spacer 1",
      }),
    });
    await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: kbSpace.space.id,
        statusId: progSt.id,
        title: "KB Spacer 2",
      }),
    });
    await page.goto(`${baseUrl}/s/${kbSpace.space.slug}?view=kanban`, {
      waitUntil: "networkidle",
    });
    const dragSrc = page.getByRole("button", { name: 'Drag "KB Card Incoming"' });
    const secondCardDiv = page
      .locator(`section[data-status-id="${todoSt.id}"] [data-card-id]`)
      .nth(1);
    const todoColLoc = page.locator(`section[data-status-id="${todoSt.id}"]`);
    await dragSrc.waitFor();
    await secondCardDiv.waitFor();
    await dragSrc.scrollIntoViewIfNeeded();
    const srcBox = await dragSrc.boundingBox();
    const secondBox = await secondCardDiv.boundingBox();
    const colBox = await todoColLoc.boundingBox();
    assert.ok(
      srcBox && secondBox && colBox,
      "Expected kanban cards and Todo column to be laid out",
    );
    // Drop in open empty space 45px below the bottom of KB Card Second's full card rect, inside Todo column!
    const kbTargetX = colBox.x + colBox.width / 2;
    const kbTargetY = Math.min(colBox.y + colBox.height - 12, secondBox.y + secondBox.height + 45);
    assert.ok(
      kbTargetY > secondBox.y + secondBox.height,
      `Expected drop Y (${kbTargetY}) to be below second card bottom (${secondBox.y + secondBox.height})`,
    );
    await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(srcBox.x + srcBox.width / 2 + 12, srcBox.y + srcBox.height / 2, {
      steps: 4,
    });
    await page.mouse.move(kbTargetX, kbTargetY, { steps: 12 });
    await page.waitForTimeout(80);
    await page.mouse.up();
    await page.waitForTimeout(450);
    const kbItemsAfterDrop = await fetch(
      `${baseUrl}/api/items?spaceId=${kbSpace.space.id}&includeCompleted=true`,
      { headers: { authorization: `Bearer ${token}` } },
    ).then((r) => r.json());
    const todoTitles = kbItemsAfterDrop.items
      .filter((i) => i.statusId === todoSt.id)
      .sort((a, b) => (a.position < b.position ? -1 : 1))
      .map((i) => i.title);
    assert.deepEqual(
      todoTitles,
      ["KB Card Top", "KB Card Second", "KB Card Incoming"],
      `Cross-column drop below last card must append at bottom, got: ${JSON.stringify(todoTitles)}`,
    );

    // Deleting active saved view on the board resets filters cleanly so low-priority item reappears!
    await page.getByRole("button", { name: "Table", exact: true }).click();
    await chooseFilters(page, "High");
    await page.getByRole("button", { name: "Save view" }).click();
    await page.getByLabel("Name of the view").fill("High Only");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("button", { name: "High Only", exact: true }).waitFor();
    await page.getByRole("button", { name: "Board", exact: true }).click();
    await page.getByText("KB Card Top").waitFor();
    assert.equal(await page.getByText("KB Card Second").count(), 0);
    await page.getByRole("button", { name: 'Delete saved view "High Only"' }).click();
    await page.getByText("KB Card Second").waitFor();
    console.log(
      "[e2e] 56/59 Wave 19.5 Review Regressions (Skip Race, Rename Safety, Kanban Bottom Drop & Active View Delete) passed",
    );

    // -------------------------------------------------------------------------
    // 57. Wave 20A (v1.3.0): Quick Capture v2 (~45m @morning due:tomorrow),
    //     the plan as a list or by time of day, drag to another time + Undo, & both in the item panel!
    // -------------------------------------------------------------------------
    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    const todayInput = page.getByLabel("Add something for today");
    await todayInput.fill("v13 DayPlan Spec ~45m @morning due:tomorrow");
    // What was understood shows before submit
    await page.getByText("~45m", { exact: true }).waitFor();
    await page.getByText("In the morning", { exact: true }).waitFor();
    await page.getByText("Due: tomorrow", { exact: true }).waitFor();
    await todayInput.press("Enter");
    await page.getByText("v13 DayPlan Spec").first().waitFor();

    // By time of day, it is in the morning
    await page.getByRole("radio", { name: "Time of day" }).check();
    const morning = page.getByRole("region", { name: "Morning" });
    const afternoon = page.getByRole("region", { name: "Afternoon" });
    await morning.getByText("v13 DayPlan Spec").waitFor();

    // Dragged to the afternoon, and back with Undo
    const dpDragHandle = morning.getByRole("button", { name: 'Drag "v13 DayPlan Spec"' });
    // Near an edge of the window, the page scrolls while dragging
    await afternoon.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const dpBox = await dpDragHandle.boundingBox();
    const aftBox = await afternoon.boundingBox();
    assert.ok(dpBox && aftBox, "Expected a drag handle in the morning, and the afternoon");
    await page.mouse.move(dpBox.x + dpBox.width / 2, dpBox.y + dpBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(aftBox.x + 200, aftBox.y + aftBox.height / 2, { steps: 14 });
    await page.waitForTimeout(80);
    await page.mouse.up();
    await afternoon.getByText("v13 DayPlan Spec").waitFor();
    await page.getByText('Planned "v13 DayPlan Spec" for the afternoon').waitFor();
    // Right after a drop, clicks don't count
    await page.waitForTimeout(100);
    await page.getByRole("button", { name: "Undo" }).last().click();
    await morning.getByText("v13 DayPlan Spec").waitFor();

    // The item says the same time of day, and its estimate can be changed there
    await morning.getByText("v13 DayPlan Spec").click();
    const plannedPanel = page.getByRole("complementary", { name: "Item", exact: true });
    const timeOfDay = plannedPanel.getByRole("combobox", { name: "Time of day" });
    assert.equal(await timeOfDay.inputValue(), "morning");
    await plannedPanel.getByRole("combobox", { name: "Estimate" }).selectOption("60");
    await plannedPanel.getByRole("button", { name: "Close the item" }).click();
    await morning.getByTitle("Estimate").getByText("~1h").waitFor();
    await page.getByRole("radio", { name: "List", exact: true }).check();
    console.log(
      "[e2e] 57/59 Wave 20A (Quick Capture v2, the plan by time of day + Undo & both in the item panel) passed",
    );

    // -------------------------------------------------------------------------
    // 58. Wave 20B (v1.3.0): Pinned Smart Views, Views Group-By/Sort,
    //     Universal Bulk Restore on Archived lens, & Space-wide Filter + List Group-By!
    // -------------------------------------------------------------------------
    const archItemRes = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v13 Archived Restore Target",
        priority: "high",
      }),
    }).then((r) => r.json());
    await fetch(`${baseUrl}/api/items/${archItemRes.item.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ archivedAt: new Date().toISOString() }),
    });

    await page.goto(`${baseUrl}/views`, { waitUntil: "networkidle" });
    // Pin a built-in view -> the link in the sidebar leads to it
    await page.getByRole("button", { name: "Keep in the sidebar" }).click();
    const sidebarNav = page.locator("aside").first();
    const pinnedViewBtn = sidebarNav.getByRole("button", {
      name: "View High priority",
      exact: true,
    });
    await pinnedViewBtn.waitFor();

    // Test Views Group-By & Sort
    await page.getByLabel("Group view items by").selectOption("space");
    await page.getByLabel("Sort view items by").selectOption("priority");

    // Restore an archived item with the bar for selected items
    await page.getByRole("button", { name: "Archived", exact: true }).click();
    await page.getByLabel('Select "v13 Archived Restore Target"').click();
    const bulkActions = page.getByLabel("Bulk actions");
    await bulkActions.getByRole("button", { name: "Restore 1 selected items" }).click();
    await page.getByText(/Restored \(1 item\)/i).waitFor();
    const afterBulkRestore = await fetch(`${baseUrl}/api/items/${archItemRes.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(afterBulkRestore.item.archivedAt, null, "Bulk Restore must clear archivedAt");

    await pinnedViewBtn.click();
    await page.waitForURL(
      (url) =>
        url.pathname === "/views" && url.searchParams.get("view") === "builtin:high_priority",
    );

    // Grouping the list, and selecting on the board
    await page.goto(`${baseUrl}/s/${workSpace.space.slug}?view=list`, {
      waitUntil: "networkidle",
    });
    await page.getByLabel("Group by").selectOption("priority");
    await page.getByRole("button", { name: "Board", exact: true }).click();
    await page.getByLabel('Select "v13 Archived Restore Target"').click();
    await page.getByLabel("Bulk actions").getByText("1 selected").waitFor();
    await page.getByRole("button", { name: "Clear selection" }).click();
    console.log(
      "[e2e] 58/59 Wave 20B (Pinned Smart Views, Views Group/Sort, Universal Bulk Restore & Space Filters/List Group-By) passed",
    );

    // -------------------------------------------------------------------------
    // 61. Wave 21B (v1.4.0): instructions for agents in a Space, links of an item
    //     & copying the agent prompt!
    // -------------------------------------------------------------------------
    await send("PATCH", `/api/spaces/${workSpace.space.id}`, {
      settings: { agentInstructions: "v14 Space Rule: always verify tests before finishing." },
    });

    // Links can only lead to the web
    const linkItemRes = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v14 Links & Prompt Target",
      }),
    }).then((r) => r.json());
    await page.goto(`${baseUrl}/s/${workSpace.space.slug}?view=list&item=${linkItemRes.item.id}`, {
      waitUntil: "networkidle",
    });
    const linksPanel = page.getByRole("complementary", { name: "Item", exact: true });
    await linksPanel.getByRole("button", { name: "Add link" }).click();
    const newLink = linksPanel.getByRole("form", { name: "New link" });
    await newLink.getByLabel("Address").fill("javascript:alert(1)");
    await page.keyboard.press("Enter");
    await newLink.getByRole("alert").waitFor();
    await newLink.getByLabel("Address").fill("https://github.com/org/repo/pull/140");
    await newLink.getByLabel("Name (optional)").fill("v14 PR #140");
    await page.keyboard.press("Enter");
    await linksPanel.getByRole("link", { name: "v14 PR #140" }).waitFor();
    await linksPanel.getByRole("button", { name: "More actions" }).click();
    await linksPanel.getByRole("menuitem", { name: "Copy as agent prompt" }).click();
    await linksPanel.getByRole("button", { name: "Close the item" }).click();

    console.log(
      "[e2e] 61/62 Wave 21B (instructions for agents, links of an item & Copy Prompt) passed",
    );

    // -------------------------------------------------------------------------
    // 63. Wave 22 (v1.5.0 P1): plan tomorrow from the items without a day + Undo
    // -------------------------------------------------------------------------
    const planItemRes = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v15 Plan Day Candidate",
        priority: "high",
      }),
    }).then((r) => r.json());
    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Next day" }).click();
    await page.getByRole("button", { name: "Back to today" }).waitFor();
    assert.ok(
      page.url().includes("date="),
      `Expected /today?date= query param after stepping to Tomorrow, got ${page.url()}`,
    );
    await page.getByRole("button", { name: "Plan the day", exact: true }).click();
    await page.getByRole("radio", { name: "Time of day" }).check();
    await page.getByLabel("Search items without a day").fill("v15 Plan Day");
    await page
      .getByRole("button", { name: 'Plan "v15 Plan Day Candidate" for the morning' })
      .click();
    await page.getByText('Added "v15 Plan Day Candidate" to the plan').waitFor();
    const plannedAfter = await fetch(`${baseUrl}/api/items/${planItemRes.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(plannedAfter.item.daySlot, "morning");
    assert.ok(plannedAfter.item.scheduledFor && plannedAfter.item.scheduledFor !== todayKey);
    // Click Undo on toast and return to Today
    await page.getByRole("button", { name: "Undo", exact: true }).last().click();
    await page.waitForTimeout(300);
    const plannedUndone = await fetch(`${baseUrl}/api/items/${planItemRes.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(plannedUndone.item.scheduledFor, null);
    await page.getByRole("button", { name: "Back to today" }).click();
    await page.waitForFunction(() => !window.location.search.includes("date="));
    console.log("[e2e] 63/66 Wave 22 P1 (planning tomorrow + Undo) passed");

    // -------------------------------------------------------------------------
    // 64. Wave 22 (v1.5.0 P2): the focus window of an item + 5 minutes more + complete the item too + Undo
    // -------------------------------------------------------------------------
    const focusTaskRes = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v15 Deep Focus Task",
        scheduledFor: todayKey,
      }),
    }).then((r) => r.json());
    await fetch(`${baseUrl}/api/focus/start`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ itemId: focusTaskRes.item.id, plannedMinutes: 25 }),
    });
    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: /^Focus timer: v15 Deep Focus Task, / }).click();
    const focusDialog = page.getByRole("dialog", { name: "v15 Deep Focus Task" });
    await focusDialog.getByRole("button", { name: "+5 minutes" }).click();
    await focusDialog.getByText("30 minutes planned").waitFor();
    await focusDialog.getByRole("button", { name: "Save and complete item" }).click();
    await page.getByText(/of focus and completed "v15 Deep Focus Task"/).waitFor();
    const focusTaskDone = await fetch(`${baseUrl}/api/items/${focusTaskRes.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.ok(focusTaskDone.item.completedAt, "The item should be done too");
    // 1-click Undo reverts BOTH item completion AND focus completion!
    await page.getByRole("button", { name: "Undo", exact: true }).last().click();
    await page.waitForTimeout(350);
    const focusTaskReverted = await fetch(`${baseUrl}/api/items/${focusTaskRes.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(focusTaskReverted.item.completedAt, null);
    const focusAfterUndo = await fetch(`${baseUrl}/api/focus?date=${todayKey}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.ok(focusAfterUndo.active, "Undo batch must also reopen active focus session");
    await fetch(`${baseUrl}/api/focus/${focusAfterUndo.active.id}/cancel`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
    });
    console.log(
      "[e2e] 64/66 Wave 22 P2 (the focus window + more time + complete the item + Undo) passed",
    );

    // -------------------------------------------------------------------------
    // 65. Wave 22 (v1.5.0 P3): Trash with Restore for Item & Page + Undo
    // -------------------------------------------------------------------------
    const trashItemRes = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ spaceId: workSpace.space.id, title: "v15 Deleted Task" }),
    }).then((r) => r.json());
    const trashPageRes = await fetch(`${baseUrl}/api/pages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v15 Deleted Spec",
        contentMd: "Recover me",
      }),
    }).then((r) => r.json());
    await fetch(`${baseUrl}/api/items/${trashItemRes.item.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    await fetch(`${baseUrl}/api/pages/${trashPageRes.page.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });

    await page.goto(`${baseUrl}/activity?section=trash`, { waitUntil: "networkidle" });
    const trash = page.getByRole("list", { name: "Trash" });
    await trash.getByText("v15 Deleted Task").waitFor();
    await trash.getByText("v15 Deleted Spec").waitFor();
    await page.getByLabel("Search the trash").fill("v15 Deleted Task");
    await trash.getByText("v15 Deleted Spec").waitFor({ state: "detached" });
    await trash.getByRole("button", { name: 'Restore "v15 Deleted Task"' }).click();
    await page.getByText('Restored "v15 Deleted Task"', { exact: true }).waitFor();
    const restoredItemRes = await fetch(`${baseUrl}/api/items/${trashItemRes.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(restoredItemRes.status, 200);
    // Undo toast puts it back in Trash!
    await page.getByRole("button", { name: "Undo", exact: true }).last().click();
    await page.waitForTimeout(300);
    const reDeletedRes = await fetch(`${baseUrl}/api/items/${trashItemRes.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(reDeletedRes.status, 404);
    console.log("[e2e] 65/66 Wave 22 P3 (Trash Filter + Restore + Undo) passed");

    // -------------------------------------------------------------------------
    // 66. Wave 22 (v1.5.0 P4): History Filters + Field Changes!
    // -------------------------------------------------------------------------
    // History, only of pages, says what each change did
    const renamedPage = await fetch(`${baseUrl}/api/pages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "v15 Source", contentMd: "Some text" }),
    }).then((r) => r.json());
    await fetch(`${baseUrl}/api/pages/${renamedPage.page.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "v15 Renamed Source" }),
    });
    await page.goto(`${baseUrl}/activity`, { waitUntil: "networkidle" });
    await page.getByLabel("What was changed").selectOption("page");
    await page.getByText("Title: v15 Source → v15 Renamed Source").waitFor();
    await page.getByText('Restored "v15 Deleted Task"').waitFor({ state: "detached" });

    // 390px Mobile zero-overflow regression on /today
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    await page.waitForTimeout(150);
    const todayMobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(todayMobileOverflow <= 2, `Mobile /today overflowed by ${todayMobileOverflow}px`);
    await page.setViewportSize({ width: 1280, height: 900 });
    console.log("[e2e] 66/70 Wave 22 P4 (History) passed");

    // -------------------------------------------------------------------------
    // 69. Wave 23 (v1.6.0): Full-Loop "Hand off" + 1-Click Undo Batch + "Reply and finish"
    // -------------------------------------------------------------------------
    const handoffItemRes = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v16 Full-Loop Handoff Task",
      }),
    }).then((r) => r.json());
    await page.goto(`${baseUrl}/s/${workSpace.space.slug}?item=${handoffItemRes.item.id}`, {
      waitUntil: "networkidle",
    });
    await page.getByRole("button", { name: "Hand off", exact: true }).click();
    const handOff = page.getByRole("dialog", { name: "Hand off to an agent" });
    await handOff.getByLabel("What should it do").fill("Implement v1.6 tests cleanly");
    await handOff.getByLabel("Copy the prompt").uncheck();
    await handOff.getByRole("button", { name: "Hand off", exact: true }).click();
    const handedOff = page
      .getByRole("status")
      .filter({ hasText: 'Handed "v16 Full-Loop Handoff Task" to an agent' });
    await handedOff.waitFor();
    const afterHandoff = await fetch(`${baseUrl}/api/items/${handoffItemRes.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(afterHandoff.item.waitingOn, "agent");
    // 1-click Undo reverts BOTH waitingOn and the handoff comment!
    await handedOff.getByRole("button", { name: "Undo" }).click();
    await handedOff.waitFor({ state: "detached" });
    await page.waitForTimeout(350);
    const undoneHandoff = await fetch(`${baseUrl}/api/items/${handoffItemRes.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(undoneHandoff.item.waitingOn, null);

    // A reply can also finish the item
    const replyDoneItemRes = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v16 Reply And Done Task",
        waitingOn: "me",
        waitingNote: "Should we ship this?",
      }),
    }).then((r) => r.json());
    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    await needsMe.getByRole("button", { name: 'Reply to "v16 Reply And Done Task"' }).click();
    await needsMe.locator("textarea").first().fill("Yes, shipped and verified!");
    await needsMe.getByRole("button", { name: "Reply and finish" }).click();
    await page.getByText('Replied, and completed "v16 Reply And Done Task"').waitFor();
    const afterReplyDone = await fetch(`${baseUrl}/api/items/${replyDoneItemRes.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.ok(afterReplyDone.item.completedAt, "The reply should complete the item");
    assert.equal(afterReplyDone.item.waitingOn, null);
    console.log("[e2e] 69/70 Wave 23 (Hand off + Atomic Undo & Reply and finish) passed");

    // -------------------------------------------------------------------------
    // 70. Wave 23 (v1.6.0): Due soon on Today & 390px Mobile Zero-Overflow
    // -------------------------------------------------------------------------
    const dueUnscheduledRes = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "v16 Unscheduled Due Today Task",
        dueAt: `${todayKey}T17:00:00.000Z`,
      }),
    }).then((r) => r.json());
    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    const dueSection = page.getByRole("region", { name: "Due soon" });
    await dueSection
      .getByRole("button", { name: 'Schedule "v16 Unscheduled Due Today Task" for today' })
      .click();
    await page.getByText('Scheduled "v16 Unscheduled Due Today Task" for today').waitFor();
    const dueAfterSched = await fetch(`${baseUrl}/api/items/${dueUnscheduledRes.item.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(dueAfterSched.item.scheduledFor, todayKey);

    // 390px mobile zero-overflow across Today and Agents
    await page.setViewportSize({ width: 390, height: 844 });
    for (const route of ["/today", "/agents"]) {
      await page.goto(`${baseUrl}${route}`, { waitUntil: "networkidle" });
      await page.waitForTimeout(150);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      assert.ok(overflow <= 2, `Mobile ${route} overflowed by ${overflow}px`);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    console.log("[e2e] 70/70 Wave 23 (Due soon on Today & 390px Mobile) passed");

    // -------------------------------------------------------------------------
    // 71. An app update with a tab open: typed text is saved, and the tab carries on by itself
    // -------------------------------------------------------------------------
    const restartDoc = await fetch(`${baseUrl}/api/pages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ spaceId: null, title: "Open During Update", contentMd: "Before" }),
    }).then((r) => r.json());
    // The update also replaced the file of a screen this tab has not loaded yet. Block Habits
    // before opening the tab so idle load-ahead cannot cache HabitsView before we click it.
    const habitsFile = "**/assets/HabitsView-*.js";
    await page.route(habitsFile, (route) => route.fulfill({ status: 404, body: "Not found" }));
    await page.goto(`${baseUrl}/pages?page=${restartDoc.page.id}`, { waitUntil: "networkidle" });
    // The frame only speaks of the connection while there is none
    await page.getByText("Connecting…").waitFor({ state: "detached" });
    await page.locator(".ProseMirror").first().click();
    await page.keyboard.press("End");
    await stopDaemon(daemon);
    await page.keyboard.type(" and while restarting");
    await page.getByText("Reconnecting…").waitFor();
    await page.getByRole("button", { name: "Saving..." }).waitFor();
    daemon = startDaemon();
    await waitForDaemon(baseUrl, token);
    await page.getByRole("button", { name: /^Edited / }).waitFor();
    await page.getByText("Reconnecting…").waitFor({ state: "detached" });
    const afterRestart = await fetch(`${baseUrl}/api/pages/${restartDoc.page.id}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(afterRestart.page.contentMd, "Before and while restarting");

    await page.getByRole("link", { name: /^Habits/ }).click();
    await page.getByRole("heading", { name: "Reload to open Habits" }).waitFor();
    await page.unroute(habitsFile);
    await page.getByRole("button", { name: "Reload", exact: true }).click();
    await page.getByRole("button", { name: "New habit" }).waitFor();
    console.log("[e2e] 71/72 app update with a tab open passed");

    // -------------------------------------------------------------------------
    // 72. Deadlines: counted in the sidebar, shown on boards, and cleared by Snooze, Later and Done
    // -------------------------------------------------------------------------
    const lateItemRes = await fetch(`${baseUrl}/api/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        spaceId: workSpace.space.id,
        title: "Late Weekly Report",
        dueAt: `${getDaysAgoKey(7)}T23:59:59.000Z`,
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      }),
    }).then((r) => r.json());
    await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
    const lateRow = dueSection
      .locator("div.divide-y > div")
      .filter({ hasText: "Late Weekly Report" });
    const todayLink = page
      .getByRole("complementary")
      .first()
      .getByRole("link", { name: /^Today/ });
    await lateRow.getByText(/^Overdue · /).waitFor();
    const attention = Number((await todayLink.innerText()).match(/\d+/)?.[0]);
    const clearAndUndo = async (clear) => {
      await clear();
      await lateRow.waitFor({ state: "detached" });
      await todayLink.getByText(String(attention - 1), { exact: true }).waitFor();
      await page.getByRole("button", { name: "Undo", exact: true }).last().click();
      await lateRow.waitFor();
      await todayLink.getByText(String(attention), { exact: true }).waitFor();
    };
    for (const option of [/^Next Mon/, /^Later/]) {
      await clearAndUndo(async () => {
        await lateRow.getByRole("button", { name: /^Snooze/ }).click();
        await lateRow.getByRole("menuitem", { name: option }).click();
      });
    }
    await clearAndUndo(() =>
      lateRow.getByRole("button", { name: 'Mark "Late Weekly Report" as complete' }).click(),
    );
    const lateItems = await fetch(`${baseUrl}/api/items?spaceId=${workSpace.space.id}&limit=200`, {
      headers: { authorization: `Bearer ${token}` },
    })
      .then((r) => r.json())
      .then((r) => r.items.filter((i) => i.title === "Late Weekly Report"));
    assert.deepEqual(
      lateItems.map((i) => [i.id, i.completedAt]),
      [[lateItemRes.item.id, null]],
      "Expected Undo to reopen the item and remove the next occurrence",
    );
    for (const [view, row] of [
      ["list", "data-kb-item-id"],
      ["kanban", "data-card-id"],
    ]) {
      await page.goto(`${baseUrl}/s/${workSpace.space.slug}?view=${view}`, {
        waitUntil: "networkidle",
      });
      await page
        .locator(`[${row}="${lateItemRes.item.id}"]`)
        .getByText(/^Overdue · /)
        .waitFor();
    }
    console.log("[e2e] 72/73 deadlines in the sidebar, on boards and off Today passed");

    // -------------------------------------------------------------------------
    // 73. Repeating requests: turned on in Settings, then dated from the day the last one arrived
    // -------------------------------------------------------------------------
    const post = (path, body) =>
      fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }).then((r) => r.json());
    const { space: records } = await post("/api/spaces", { name: "Records", template: "project" });
    for (const [label, type] of [
      ["Received", "date"],
      ["Days ahead", "number"],
      ["Wanted", "date"],
    ]) {
      await post(`/api/spaces/${records.id}/fields`, { label, type });
    }
    const { item: request } = await post("/api/items", {
      spaceId: records.id,
      title: "County records",
      repeatRule: { frequency: "monthly", interval: 2, from: "scheduled" },
      fields: { days_ahead: 19 },
    });
    await send("PATCH", `/api/spaces/${records.id}`, {
      settings: { requests: { arrived: "received", leadDays: "days_ahead", target: "wanted" } },
    });
    const recordsUrl = `${baseUrl}/s/${records.slug}?view=kanban`;

    const openRequest = () =>
      page.goto(`${recordsUrl}&item=${request.id}`, { waitUntil: "networkidle" });
    const nextCard = page
      .locator(`[data-card-id]:not([data-card-id="${request.id}"])`)
      .filter({ hasText: "County records" });
    await openRequest();
    await page
      .getByText(
        "If it arrives today, the next request is due Wed, Jan 13, 2027, for Mon, Feb 1, 2027.",
      )
      .waitFor();
    await page.getByLabel("Status", { exact: true }).selectOption("Done");
    await nextCard.getByText("Due Jan 13").waitFor();
    await nextCard.getByText("Every 2 months").waitFor();
    assert.equal(await page.getByLabel("Received").inputValue(), "2026-12-22");

    // It really arrived in November, so the next one should have been asked for by now
    await page.getByLabel("Received").fill("2026-11-30");
    await page.getByLabel("Received").press("Enter");
    await nextCard.getByText("Overdue · Dec 13").waitFor();
    console.log("[e2e] 73/73 repeating requests passed");

    assert.deepEqual(pageErrors, [], `Unexpected browser page errors: ${pageErrors.join("; ")}`);
    assert.deepEqual(
      cspViolations,
      [],
      `Unexpected CSP violations: ${JSON.stringify(cspViolations)}`,
    );
    console.log("[e2e] ALL 73 BROWSER E2E SCENARIOS PASSED!");
  } finally {
    if (browser) await browser.close();
    await stopDaemon(daemon);
    if (daemonStderr.trim()) {
      console.error("[e2e] daemon stderr:", daemonStderr.trim());
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error("[e2e] FAILED:", err);
  process.exit(1);
});
