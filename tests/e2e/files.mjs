import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "../../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StdioClientTransport } from "../../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";
import { environmentWithHome, releaseCommand, startApp } from "./support/app.mjs";
import { waitUntil } from "./support/lists.mjs";

/** The address of a file has numbers in it that say nothing to people. */
const readable = (markdown) => markdown.replaceAll(/[0-9a-f]{32}/g, "…");

/** Opens a page with this text. */
async function openPage(t, contentMd) {
  const app = await startApp(t, { preset: "builder_pm" });
  const { page: made } = await app.api("POST", "/api/pages", { title: "Second bakery", contentMd });
  const open = () => app.page.goto(`${app.baseUrl}/pages?page=${made.id}`);
  await open();
  const text = app.page.locator(".ProseMirror");
  await text.waitFor();
  const read = async () => (await app.api("GET", `/api/pages/${made.id}`)).page.contentMd;
  return { ...app, open, text, isSaved: (markdown) => waitForText(read, markdown) };
}

/** Opens an item with these notes in the panel. */
async function openItem(t, description, { phone } = {}) {
  const app = await startApp(t, { preset: "builder_pm", phone });
  const title = "Order the ovens";
  const { item } = await app.api("POST", "/api/items", { title, description });
  await app.page.goto(`${app.baseUrl}/intake?item=${item.id}`);
  const panel = app.page.getByRole(phone ? "dialog" : "complementary", {
    name: "Item",
    exact: true,
  });
  await panel.waitFor();
  const read = async () => (await app.api("GET", `/api/items/${item.id}`)).item.description;
  return { ...app, item, panel, isSaved: (markdown) => waitForText(read, markdown) };
}

const waitForText = (read, expected) =>
  waitUntil(
    async () => readable(await read()),
    (text) => (expected instanceof RegExp ? expected.test(text) : text === expected),
  );

/** Puts a picture on the clipboard, which is what the shortcuts for screenshots do. */
async function takeScreenshot({ baseUrl, context, page }) {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseUrl });
  await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    Object.assign(canvas, { width: 600, height: 1200 });
    canvas.getContext("2d").fillRect(0, 0, 300, 600);
    const picture = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    await navigator.clipboard.write([new ClipboardItem({ "image/png": picture })]);
  });
}

/** Drags files from the computer to the middle of something, and lets go. */
async function dropOn(target, paths) {
  const box = await target.boundingBox();
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const data = { items: [], files: paths, dragOperationsMask: 1 };
  const page = target.page();
  const session = await page.context().newCDPSession(page);
  for (const type of ["dragEnter", "dragOver", "drop"]) {
    await session.send("Input.dispatchDragEvent", { type, ...at, data });
  }
  await session.detach();
}

/** Makes files with these names and contents, and gives back where they are. */
function makeFiles({ dataDir }, files) {
  const folder = mkdtempSync(join(dataDir, "files-"));
  return Object.entries(files).map(([name, content]) => {
    writeFileSync(join(folder, name), content);
    return join(folder, name);
  });
}

/** Waits for a picture, and says how large it is on the page. */
async function sizeOf(picture) {
  await picture.waitFor();
  await waitUntil(
    () => picture.evaluate(({ complete, naturalWidth }) => complete && naturalWidth > 0),
    (isThere) => isThere,
  );
  return picture.boundingBox();
}

test("a screenshot can be pasted into a page, described and enlarged", async (t) => {
  const app = await openPage(t, "The new menu:");
  const { isSaved, open, page, text } = app;
  await takeScreenshot(app);
  await text.click();
  await page.keyboard.press("Enter");
  await page.keyboard.press("ControlOrMeta+v");
  await isSaved(/^The new menu:\n\n!\[Screenshot from [^\]\n]+\]\(\/files\/…\/picture\.png\)$/);

  await open();
  const picture = text.locator(".picture img");
  const { height } = await sizeOf(picture);
  assert.ok(height > 200 && height < 500, `It leaves room for the text: ${height}`);

  await picture.click();
  await page.getByRole("button", { name: "Edit picture..." }).click();
  await page.getByLabel("What it shows, for people who cannot see it").fill("Menu on a phone");
  await page.getByRole("button", { name: "Save" }).click();
  await isSaved("The new menu:\n\n![Menu on a phone](/files/…/picture.png)");

  await picture.dblclick();
  const viewer = page.getByRole("dialog", { name: "Menu on a phone" });
  assert.ok((await sizeOf(viewer.getByRole("img"))).height > height);
  await page.keyboard.press("Escape");
  await viewer.waitFor({ state: "detached" });
});

test("files land where they are dropped, and open from there", async (t) => {
  const app = await openPage(t, "First\n\nSecond:\n\nThird");
  const { context, isSaved, page, text } = app;
  const files = makeFiles(app, { "Prices.txt": "Bread 3.20", "Offer (2).docx": "Not really" });
  await dropOn(text.getByText("Second:"), files);
  await isSaved(
    "First\n\nSecond:[Prices.txt](/files/…/Prices.txt)\n[Offer (2).docx](/files/…/Offer-2.docx)\n\nThird",
  );

  // Beside the text, the browser would open the file instead of the app
  await dropOn(page.getByRole("navigation").first(), files);
  await page.waitForTimeout(500);
  assert.equal(context.pages().length, 1);
  assert.match(page.url(), /\/pages\?page=/);

  const openLink = (name) =>
    text.getByRole("link", { name }).click({ modifiers: ["ControlOrMeta"] });
  const [tab] = await Promise.all([context.waitForEvent("page"), openLink("Prices.txt")]);
  await tab.getByText("Bread 3.20").waitFor();
  await tab.close();

  const [download] = await Promise.all([page.waitForEvent("download"), openLink("Offer (2).docx")]);
  assert.equal(download.suggestedFilename(), "Offer-2.docx");
});

test("the notes and comments of an item take files too", async (t) => {
  const lost = `![Old plan](/files/${"0".repeat(32)}/plan.png)`;
  const app = await openItem(t, `Ask for a price\n\n${lost}`);
  const { isSaved, page, panel } = app;
  await panel.getByText("This picture isn't on this computer: Old plan").waitFor();

  await dropOn(panel.getByText("Ask for a price"), makeFiles(app, { "Offer.txt": "14,500" }));
  await isSaved(
    "Ask for a price\n\n![Old plan](/files/…/plan.png)\n\n[Offer.txt](/files/…/Offer.txt)",
  );
  await panel.getByRole("link", { name: "Offer.txt" }).waitFor();

  await takeScreenshot(app);
  const comment = panel.getByLabel("Write a comment");
  await comment.fill("It looks like this: ");
  await page.keyboard.press("ControlOrMeta+v");
  await waitForText(
    () => comment.inputValue(),
    /^It looks like this: !\[Screenshot from [^\]\n]+\]\(\/files\/…\/picture\.png\)$/,
  );
  await panel.getByRole("button", { name: "Comment", exact: true }).click();

  // The keyboard opens the picture too, and comes back to it
  const picture = panel.getByRole("button", { name: /^Screenshot from / });
  await sizeOf(picture.locator("img"));
  await picture.press("Enter");
  await page.getByRole("dialog", { name: /^Screenshot from / }).waitFor();
  await page.keyboard.press("Escape");
  await picture.and(page.locator(":focus")).waitFor();
});

test("on a phone, files are picked and pictures open with a tap", async (t) => {
  const app = await openItem(t, "", { phone: true });
  const { baseUrl, context, isSaved, page, panel } = app;
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    panel.getByRole("button", { name: "Add files" }).first().tap(),
  ]);
  const script = "document.documentElement.append(document.createElement('script-ran'))";
  const drawing = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="90"><script>${script}</script></svg>`;
  await chooser.setFiles(makeFiles(app, { "Floor plan.svg": drawing }));
  await isSaved("![Floor plan](/files/…/Floor-plan.svg)");

  const picture = panel.getByRole("img", { name: "Floor plan" });
  assert.ok((await sizeOf(picture)).width < 390);
  await picture.tap();
  const link = page
    .getByRole("dialog", { name: "Floor plan" })
    .getByRole("link", { name: "Open the original" });
  const [tab] = await Promise.all([context.waitForEvent("page"), link.tap()]);
  // By itself, it could do what the app can do, so nothing in it runs
  await tab.locator("svg").waitFor();
  assert.ok(tab.url().startsWith(`${baseUrl}/files/`));
  assert.equal(await tab.locator("script-ran").count(), 0);
});

test("an agent shows what it did, and looks at what people show", async (t) => {
  const app = await openItem(t, "");
  const { dataDir, home, item, page, panel } = app;
  const agent = new Client({ name: "codex", version: "1.0.0" });
  t.after(() => agent.close());
  const workDir = mkdtempSync(join(tmpdir(), "b4work-e2e-work-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));
  await agent.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [releaseCommand, "mcp"],
      cwd: workDir,
      env: { ...environmentWithHome(home), B4WORK_DB_PATH: join(dataDir, "e2e.sqlite") },
      stderr: "ignore",
    }),
  );
  const use = async (name, input) => {
    const { content, isError } = await agent.callTool({ name, arguments: input });
    assert.ok(!isError, content[0].text);
    return content;
  };

  const path = join(workDir, "New shop page.png");
  await page.screenshot({ path });
  const [added] = await use("b4work_add_file", { path });
  const { markdown } = JSON.parse(added.text);
  await use("b4work_add_comment", { itemId: item.id, text: `It works now:\n\n${markdown}` });
  const picture = panel.getByRole("img", { name: "New shop page" });
  await sizeOf(picture);

  const address = await picture.getAttribute("src");
  const shown = (await use("b4work_get_file", { address })).find(({ type }) => type === "image");
  assert.equal(shown.mimeType, "image/png");
  assert.deepEqual(Buffer.from(shown.data, "base64"), readFileSync(path));
});

test("pictures pointing at internal app routes are blocked without fetching them", async (t) => {
  const app = await startApp(t, { preset: "builder_pm" });
  const { api, baseUrl, page } = app;
  const exportRequests = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/export")) exportRequests.push(req.url());
  });

  const hostileText = [
    '<img src="/api/export?format=json">',
    "![Traversal](/files/../api/export?format=json)",
    `![Loopback](${baseUrl}/api/export?format=json)`,
  ].join("\n\n");
  const { item } = await api("POST", "/api/items", {
    title: "Check hostile text",
    description: hostileText,
  });
  await api("POST", `/api/items/${item.id}/comments`, {
    body: '<img src="/api/export?format=json" alt="In comment">',
  });

  await page.goto(`${baseUrl}/intake?item=${item.id}`, { waitUntil: "networkidle" });
  const panel = page.getByRole("complementary", { name: "Item", exact: true });
  await panel.getByText("Could not load this picture", { exact: true }).waitFor();
  await panel.getByText("Could not load this picture: Traversal").waitFor();
  await panel.getByText("Could not load this picture: Loopback").waitFor();
  await panel.getByText("Could not load this picture: In comment").waitFor();
  assert.equal(await panel.locator("img").count(), 0);

  const { page: docPage } = await api("POST", "/api/pages", {
    title: "Hostile page",
    contentMd: [
      "![Export](/api/export?format=json)",
      "![Up](/files/../api/export?format=json)",
      `![Same origin](${baseUrl}/api/export?format=json)`,
    ].join("\n\n"),
  });
  await page.goto(`${baseUrl}/pages?page=${docPage.id}`, { waitUntil: "networkidle" });
  const editor = page.locator(".ProseMirror");
  await editor.getByText("Could not load this picture: Export").waitFor();
  await editor.getByText("Could not load this picture: Up").waitFor();
  await editor.getByText("Could not load this picture: Same origin").waitFor();
  assert.equal(await editor.locator("img[src]").count(), 0);
  assert.equal(await editor.locator(".picture img").count(), 0);

  assert.deepEqual(exportRequests, [], "Browser must never fetch /api/export from embedded images");
});

test("app HTML serves a strict Content-Security-Policy that blocks injected scripts", async (t) => {
  const { baseUrl, cspViolations, page } = await startApp(t, { preset: "builder_pm" });
  const response = await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
  const csp = response.headers()["content-security-policy"] ?? "";
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/);
  assert.match(csp, /style-src 'self'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.match(csp, /form-action 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);

  // The inline theme script in index.html ran without any violation, and print layout stays clean
  assert.equal(await page.evaluate(() => document.documentElement.dataset.palette), "default");
  await page.emulateMedia({ media: "print" });
  await page.emulateMedia({ media: "screen" });
  assert.deepEqual(cspViolations, []);

  // Even if raw HTML slipped past sanitization straight into the DOM, CSP blocks script execution
  await page.evaluate(() => {
    window.__cspProbeRan = false;
    const holder = document.createElement("div");
    holder.innerHTML = '<img src="x" onerror="window.__cspProbeRan = true">';
    document.body.append(holder);
    const script = document.createElement("script");
    script.textContent = "window.__cspProbeRan = true;";
    document.body.append(script);
  });

  await waitUntil(
    () => cspViolations.length,
    (count) => count >= 2,
  );
  assert.equal(await page.evaluate(() => window.__cspProbeRan), false);
  const directives = cspViolations.map((v) => v.effectiveDirective || v.violatedDirective);
  assert.ok(
    directives.some((d) => d.startsWith("script-src")),
    `Expected script-src CSP violation, got: ${JSON.stringify(cspViolations)}`,
  );

  // Clear the intentionally triggered probe violations so teardown verifies no others occurred
  cspViolations.length = 0;
});

test("transparent drawings get a neutral light gray backdrop in dark mode across notes, comments, pages, and lightbox", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "builder_pm" });
  await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });

  const address = await page.evaluate(async () => {
    const response = await fetch("/api/files?name=plan.svg", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><path d="M10 40H110" stroke="#000" stroke-width="4"/></svg>',
    });
    const { file } = await response.json();
    return file.address;
  });

  const { item } = await api("POST", "/api/items", {
    title: "Review transparent drawing",
    description: `![Note plan](${address})`,
  });
  await api("POST", `/api/items/${item.id}/comments`, {
    body: `![Comment plan](${address})`,
  });
  const { page: docPage } = await api("POST", "/api/pages", {
    title: "Drawing page",
    contentMd: `![Page plan](${address})`,
  });

  const bgOf = (locator) => locator.evaluate((el) => getComputedStyle(el).backgroundColor);

  // Dark mode: neutral light gray (#d4d4d8 = rgb(212, 212, 216)) behind pictures everywhere
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");

  await page.goto(`${baseUrl}/intake?item=${item.id}`, { waitUntil: "networkidle" });
  const panel = page.getByRole("complementary", { name: "Item", exact: true });
  const noteImg = panel.getByRole("img", { name: "Note plan" });
  const commentImg = panel.getByRole("img", { name: "Comment plan" });
  await sizeOf(noteImg);
  await sizeOf(commentImg);
  assert.equal(await bgOf(noteImg), "rgb(212, 212, 216)");
  assert.equal(await bgOf(commentImg), "rgb(212, 212, 216)");

  await noteImg.click();
  const viewer = page.getByRole("dialog", { name: "Note plan" });
  const viewerImg = viewer.getByRole("img", { name: "Note plan" });
  await sizeOf(viewerImg);
  assert.equal(await bgOf(viewerImg), "rgb(212, 212, 216)");

  // Forced colors clears the custom backdrop so system high-contrast colors stay clean
  await page.emulateMedia({ colorScheme: "dark", forcedColors: "active" });
  assert.notEqual(await bgOf(viewerImg), "rgb(212, 212, 216)");
  await page.keyboard.press("Escape");
  await viewer.waitFor({ state: "detached" });
  assert.notEqual(await bgOf(noteImg), "rgb(212, 212, 216)");

  // Light mode: transparent background
  await page.emulateMedia({ colorScheme: "light", forcedColors: "none" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
  assert.equal(await bgOf(noteImg), "rgba(0, 0, 0, 0)");

  await noteImg.click();
  const lightViewer = page.getByRole("dialog", { name: "Note plan" });
  const lightViewerImg = lightViewer.getByRole("img", { name: "Note plan" });
  await sizeOf(lightViewerImg);
  assert.equal(await bgOf(lightViewerImg), "rgba(0, 0, 0, 0)");
  await page.keyboard.press("Escape");
  await lightViewer.waitFor({ state: "detached" });

  // Page editor: dark vs light
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(`${baseUrl}/pages?page=${docPage.id}`, { waitUntil: "networkidle" });
  const pageImg = page.locator(".ProseMirror .picture img");
  await sizeOf(pageImg);
  assert.equal(await bgOf(pageImg), "rgb(212, 212, 216)");

  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
  assert.equal(await bgOf(pageImg), "rgba(0, 0, 0, 0)");
});
