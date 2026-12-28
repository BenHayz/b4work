import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "../../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";
import { connectToDaemon } from "../../apps/server/src/mcp/api.ts";
import { createMcpServer } from "../../apps/server/src/mcp/server.ts";
import { startApp } from "./support/app.mjs";
import { shows, waitUntil } from "./support/lists.mjs";

function getTodayKey() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

async function getWorkSpace(api) {
  const boot = await api("GET", "/api/bootstrap");
  const work = boot.spaces.find((s) => s.space.slug === "work");
  assert.ok(work, "Expected work Space in bootstrap");
  return work;
}

test("live MCP question arrives via SSE on Today Needs me and undoes on Agents", async (t) => {
  const { baseUrl, page, token } = await startApp(t, { preset: "life_os" });

  await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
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
});

test("item thread reply, Hand off + Undo, Reply and finish, agent instructions, and item links", async (t) => {
  const { api, baseUrl, page, token } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);

  // Agent question -> reply on Today -> thread + Show history in item panel
  const { item: threadItem } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v07 Thread Handback Item",
  });
  const askRes = await fetch(`${baseUrl}/api/commands/agents.ask_human`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-b4work-actor-type": "agent",
      "x-b4work-actor-id": "codex-e2e",
    },
    body: JSON.stringify({
      itemId: threadItem.id,
      question: "Should we enable PKCE S256?",
    }),
  });
  assert.ok(askRes.ok);

  await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: 'Reply to "v07 Thread Handback Item"' }).click();
  await page
    .getByRole("textbox", { name: 'Reply to "v07 Thread Handback Item"' })
    .fill("Yes, ship PKCE S256 now.");
  await page.getByRole("button", { name: "Reply to the agent" }).click();
  await page.getByText("Answered. Tell the agent to go on").waitFor();

  await page.goto(`${baseUrl}/s/work?view=list&item=${threadItem.id}`, {
    waitUntil: "networkidle",
  });
  const threadPanel = page.getByRole("complementary", { name: "Item", exact: true });
  const comments = threadPanel.getByRole("article");
  await comments.getByText("Should we enable PKCE S256?").waitFor();
  await comments.getByText("Yes, ship PKCE S256 now.").waitFor();
  await threadPanel.getByRole("button", { name: "Show history" }).click();
  await threadPanel.getByText(/Created task "v07 Thread Handback Item"/i).waitFor();
  await threadPanel.getByRole("button", { name: "Close the item" }).click();

  // Agent instructions + item links validation + copy prompt
  await api("PATCH", `/api/spaces/${workSpace.space.id}`, {
    settings: { agentInstructions: "v14 Space Rule: always verify tests before finishing." },
  });
  const { item: linkItem } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v14 Links & Prompt Target",
  });
  await page.goto(`${baseUrl}/s/work?view=list&item=${linkItem.id}`, { waitUntil: "networkidle" });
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

  // Hand off + 1-click Undo Batch
  const { item: handoffItem } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v16 Full-Loop Handoff Task",
  });
  await page.goto(`${baseUrl}/s/work?item=${handoffItem.id}`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Hand off", exact: true }).click();
  const handOff = page.getByRole("dialog", { name: "Hand off to an agent" });
  await handOff.getByLabel("What should it do").fill("Implement v1.6 tests cleanly");
  await handOff.getByLabel("Copy the prompt").uncheck();
  await handOff.getByRole("button", { name: "Hand off", exact: true }).click();
  const handedOff = page
    .getByRole("status")
    .filter({ hasText: 'Handed "v16 Full-Loop Handoff Task" to an agent' });
  await handedOff.waitFor();
  await shows(
    async () => (await api("GET", `/api/items/${handoffItem.id}`)).item.waitingOn,
    "agent",
  );
  await handedOff.getByRole("button", { name: "Undo" }).click();
  await handedOff.waitFor({ state: "detached" });
  await shows(async () => (await api("GET", `/api/items/${handoffItem.id}`)).item.waitingOn, null);

  // Reply and finish completes the item
  const { item: replyDoneItem } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v16 Reply And Done Task",
    waitingOn: "me",
    waitingNote: "Should we ship this?",
  });
  await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
  const needsMe = page.getByRole("region", { name: "Needs me" });
  await needsMe.getByRole("button", { name: 'Reply to "v16 Reply And Done Task"' }).click();
  await needsMe.locator("textarea").first().fill("Yes, shipped and verified!");
  await needsMe.getByRole("button", { name: "Reply and finish" }).click();
  await page.getByText('Replied, and completed "v16 Reply And Done Task"').waitFor();
  await shows(async () => {
    const { item } = await api("GET", `/api/items/${replyDoneItem.id}`);
    return [Boolean(item.completedAt), item.waitingOn];
  }, [true, null]);
});

test("Space project folder Git bar shows branch and commits", async (t) => {
  const { api, baseUrl, dataDir, page } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);

  const e2eRepoDir = join(dataDir, "e2e-git-repo");
  execFileSync("git", ["init", "-b", "feat/e2e-repo", e2eRepoDir], { stdio: "ignore" });
  execFileSync("git", ["-C", e2eRepoDir, "config", "user.email", "e2e@b4work.local"]);
  execFileSync("git", ["-C", e2eRepoDir, "config", "user.name", "E2E Tester"]);
  writeFileSync(join(e2eRepoDir, "README.md"), "# E2E Repo\n", "utf8");
  execFileSync("git", ["-C", e2eRepoDir, "add", "README.md"]);
  execFileSync("git", ["-C", e2eRepoDir, "commit", "-m", "feat: e2e initial commit"]);

  await api("PATCH", `/api/spaces/${workSpace.space.id}`, { repoPath: e2eRepoDir });
  await page.goto(`${baseUrl}/s/work?view=kanban`, { waitUntil: "networkidle" });
  const repoPill = page.getByRole("button", { name: /^feat\/e2e-repo/i });
  await repoPill.waitFor();
  await repoPill.click();
  await page.getByText("feat: e2e initial commit").waitFor();
  await repoPill.click();
});

test("ICS import, Linear CSV import with Undo, theme persistence, and weekly review page toggle", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });

  // ICS calendar import
  await page.goto(`${baseUrl}/settings/data`, { waitUntil: "networkidle" });
  const calendarImport = page.getByRole("region", { name: "Import calendar events" });
  await calendarImport.getByRole("button", { name: "Paste text" }).click();
  const todayIsoCompact = getTodayKey().replaceAll("-", "");
  await calendarImport
    .getByLabel("Text to import")
    .fill(
      `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:e2e-ics-1\r\nDTSTART:${todayIsoCompact}\r\nSUMMARY:E2E Calendar Sync\r\nEND:VEVENT\r\nEND:VCALENDAR`,
    );
  await calendarImport.getByRole("button", { name: "Import events" }).click();
  await page.getByText("Calendar: 1 new, 0 updated, 0 unchanged").waitFor();

  // Linear CSV import + atomic Batch Undo
  const linearSample = [
    "Identifier,Title,Status,Priority,Labels",
    'E2E-1,Imported Linear Epic,In Progress,High,"migration"',
    'E2E-2,Imported Linear Child,Todo,Medium,"migration"',
  ].join("\n");
  const taskImport = page.getByRole("region", { name: "Import tasks" });
  await taskImport.getByRole("button", { name: "Paste text" }).click();
  await taskImport.getByLabel("Text to import").fill(linearSample);
  await taskImport.getByText("Would add 2 items and 1 new label").waitFor();
  await shows(
    () => taskImport.getByLabel("Format").locator("option:checked").innerText(),
    "Found: Linear (CSV)",
  );
  await taskImport.getByRole("button", { name: "Import", exact: true }).click();
  await page.getByText("Imported 2 items and 1 label").waitFor();
  await page.goto(`${baseUrl}/activity?section=bulk`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Undo all" }).first().click();
  await page.getByText("Undid 3 changes").waitFor();
  await shows(async () => {
    const { items } = await api("GET", "/api/items?limit=500");
    return items.filter((i) => i.title.includes("Imported Linear")).length;
  }, 0);

  // Light/Dark theme persistence + weekly review page routine toggle
  await page.goto(`${baseUrl}/settings/general`, { waitUntil: "networkidle" });
  const themeChoice = page.getByRole("group", { name: "Theme" });
  await themeChoice.getByRole("radio", { name: "Light" }).click();
  await shows(() => page.evaluate(() => document.documentElement.dataset.theme), "light");
  await page.reload({ waitUntil: "networkidle" });
  await shows(() => page.evaluate(() => document.documentElement.dataset.theme), "light");
  await themeChoice.getByRole("radio", { name: "Dark" }).click();

  const weeklyPages = page.getByRole("region", { name: "Weekly review page" });
  await weeklyPages.getByText("No page yet.").waitFor();
  await weeklyPages.getByRole("switch", { name: "Write a page about every week" }).click();
  await weeklyPages.getByText(/^The first page comes on .+\.$/).waitFor();
});

test("Vault Mirror dry-run preview, persisted folder, conflict protection, and opt-in new pages", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);
  const outsideDir = realpathSync(mkdtempSync(join(tmpdir(), "b4work-e2e-vault-")));
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
  const { item: conflictItem } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "Conflict Guard Item",
    description: "base",
    scheduledFor: getTodayKey(),
  });
  await api("POST", "/api/pages", {
    spaceId: workSpace.space.id,
    title: "Vault Mirror Seed Page",
    contentMd: "Seed body",
  });

  // Dry-run preview writes nothing
  const dryVaultPath = join(outsideDir, "e2e-dry-vault");
  await page.goto(`${baseUrl}/settings/data`, { waitUntil: "networkidle" });
  const folderInput = page.getByRole("textbox", { name: "Markdown folder" });
  await folderInput.fill(dryVaultPath);
  await page.getByRole("button", { name: "Preview writing files" }).click();
  await page.getByText(/^Nothing has changed yet\. Would write \d+ page/).waitFor();
  assert.equal(existsSync(dryVaultPath), false, "A preview must not create the folder");

  // Real export preserves Obsidian edits even if manifest is deleted
  const e2eVaultDir = join(outsideDir, "e2e-vault");
  await folderInput.fill(e2eVaultDir);
  await page.getByRole("button", { name: "Write files" }).click();
  await page.getByText(/^Wrote \d+ page/).waitFor();

  // Persisted folder survives reload
  await page.reload({ waitUntil: "networkidle" });
  await shows(async () => (await folderInput.inputValue()).endsWith("e2e-vault"), true);

  const itemMdPath = join(
    e2eVaultDir,
    "Spaces",
    "work",
    "Items",
    `conflict-guard-item-${conflictItem.id.slice(0, 8)}.md`,
  );
  writeFileSync(
    itemMdPath,
    `${readFileSync(itemMdPath, "utf8")}\nObsidian no-manifest edit`,
    "utf8",
  );
  unlinkSync(join(e2eVaultDir, ".b4work-mirror.json"));
  await page.getByRole("button", { name: "Write files" }).click();
  await page.getByText(/Left 1 file alone that changed in the folder\./).waitFor();
  assert.ok(readFileSync(itemMdPath, "utf8").includes("Obsidian no-manifest edit"));

  // Opt-in import of new Markdown files in Pages/
  mkdirSync(join(e2eVaultDir, "Pages"), { recursive: true });
  writeFileSync(
    join(e2eVaultDir, "Pages", "e2e-obsidian-fresh.md"),
    "# Obsidian Fresh Page\n\nImported cleanly via UI.\n",
    "utf8",
  );
  await page.getByLabel("Also add new files as pages").check();
  await page.getByRole("button", { name: "Preview bringing in changes" }).click();
  await page
    .getByText("Nothing has changed yet. Would update 1 item. Would add 1 new page.")
    .waitFor();
  await page.getByRole("button", { name: "Bring in changes", exact: true }).click();
  await page.getByText("Updated 1 item. Added 1 new page.").waitFor();
  await waitUntil(
    async () => (await api("GET", "/api/pages?limit=100")).pages,
    (pages) => pages.some((p) => p.title === "Obsidian Fresh Page"),
  );
});

test("failed page autosave retries on leave and wiki-links inside tables open the target page", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);

  // Wiki-link inside table opens target page
  const { page: wikiTarget } = await api("POST", "/api/pages", {
    spaceId: workSpace.space.id,
    title: "v07 Target Spec",
    contentMd: "Target spec body.",
  });
  const { page: tablePage } = await api("POST", "/api/pages", {
    spaceId: workSpace.space.id,
    title: "v07 Matrix Page",
    contentMd: "| Feature | Spec |\n| - | - |\n| Preview | [[v07 Target Spec]] |",
  });
  await page.goto(`${baseUrl}/pages?page=${tablePage.id}`, { waitUntil: "networkidle" });
  await page
    .locator(".ProseMirror")
    .getByRole("cell", { name: "v07 Target Spec" })
    .getByText("v07 Target")
    .click();
  await page.waitForURL(`**/pages?page=${wikiTarget.id}`);

  // Failed in-flight page autosave still retries cleanly on leave (zero data loss)
  const { page: flushDoc } = await api("POST", "/api/pages", {
    spaceId: null,
    title: "v115 Flush Retry Doc",
    contentMd: "Base body",
  });
  await page.goto(`${baseUrl}/pages?page=${flushDoc.id}`, { waitUntil: "networkidle" });
  let failedFirstPatch = false;
  let resolveFirstFailure;
  const firstPatchFailed = new Promise((r) => {
    resolveFirstFailure = r;
  });
  const patchPattern = `**/api/pages/${flushDoc.id}`;
  await page.route(patchPattern, async (route) => {
    if (route.request().method() === "PATCH" && !failedFirstPatch) {
      failedFirstPatch = true;
      await route.fulfill({ status: 500, body: JSON.stringify({ error: "Simulated blip" }) });
      resolveFirstFailure();
      return;
    }
    await route.continue();
  });
  const flushEditor = page.locator(".ProseMirror").first();
  await flushEditor.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" FIRST");
  await firstPatchFailed;
  await page.keyboard.type(" SECOND");
  await page.getByRole("link", { name: /^Today/ }).click();
  await page.waitForURL("**/today");
  await waitUntil(
    async () => (await api("GET", `/api/pages/${flushDoc.id}`)).page.contentMd,
    (contentMd) => contentMd.includes("FIRST SECOND"),
  );
  await page.unroute(patchPattern);
});
