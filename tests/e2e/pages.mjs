import assert from "node:assert/strict";
import { test } from "node:test";
import { asAgent } from "./support/agents.mjs";
import { startApp } from "./support/app.mjs";
import { shows, waitUntil } from "./support/lists.mjs";

/** Opens a new page with this text. */
async function openPage(t, contentMd, { phone } = {}) {
  const app = await startApp(t, { preset: "builder_pm", phone });
  const { page: made } = await app.api("POST", "/api/pages", { title: "Second bakery", contentMd });
  const read = async () => (await app.api("GET", `/api/pages/${made.id}`)).page;
  const open = async () => {
    await app.page.goto(`${app.baseUrl}/pages?page=${made.id}`, { waitUntil: "networkidle" });
    await app.page.locator(".ProseMirror").waitFor();
  };
  await open();
  return {
    ...app,
    made,
    open,
    read,
    text: app.page.locator(".ProseMirror"),
    line: (words) => app.page.locator(".ProseMirror p").filter({ hasText: words }),
    keys: app.page.keyboard,
    isSaved: (markdown) => waitUntil(read, (page) => page.contentMd === markdown),
  };
}

const title = (page) => page.getByRole("textbox", { name: "Page title" });

/** Clicks right after the last word of a line, which puts the cursor there. */
async function clickAfter(line) {
  await line.scrollIntoViewIfNeeded();
  const { x, y } = await line.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const { right, top, height } = [...range.getClientRects()].at(-1);
    // Past the last letter: with a narrow one, the middle can be less than a pixel away
    return { x: right + 1, y: top + height / 2 };
  });
  await line.page().mouse.click(x, y);
}

test("typing formats the text, and the rest of the page stays as it was", async (t) => {
  const before = 'Our plan\n========\n\nWe need [a site](https://example.com "Site")  \nsoon.';
  const { isSaved, keys, line, read, text } = await openPage(t, `${before}\n\n* One\n* Two`);

  await clickAfter(line("Two"));
  await keys.press("Enter");
  await keys.type("Three with a detail");
  await keys.press("Enter");
  await keys.press("Tab");
  await keys.type("Here");
  await keys.press("Enter");
  await keys.press("Enter");
  await keys.press("Enter");
  await keys.type("## Costs");
  await keys.press("Enter");
  await keys.type("[ ] Ask **three** bakers");
  await keys.press("Enter");
  await keys.type("Pay `them`");
  await text.getByRole("checkbox", { name: "Ask three bakers" }).check();

  const after = [
    "* One",
    "* Two",
    "* Three with a detail",
    "  - Here",
    "",
    "## Costs",
    "",
    "- [x] Ask **three** bakers",
    "- [ ] Pay `them`",
  ].join("\n");
  await isSaved(`${before}\n\n${after}`);
  assert.equal((await read()).title, "Second bakery");
});

test("a table grows while someone types", async (t) => {
  const { isSaved, keys, line, page } = await openPage(t, "Costs:");
  await clickAfter(line("Costs:"));
  await keys.press("Enter");
  await keys.type("/tab");
  await page.getByRole("option", { name: "Table" }).waitFor();
  await keys.press("Enter");
  for (const word of ["What", "Euro", "", "Rent", "1,200", "", "Ovens", "14,500", "", "Paint"]) {
    await keys.type(word);
    if (word !== "Paint") await keys.press("Tab");
  }
  const table = page.getByRole("button", { name: "Table", exact: true });
  const pick = async (name) => {
    await table.click();
    await page.getByRole("menu").getByText(name, { exact: true }).click();
    await page.waitForFunction(() => document.activeElement.matches(".ProseMirror"));
  };
  await page.getByRole("cell", { name: "14,500" }).click();
  await pick("Align right");
  await keys.press("Tab");
  await pick("Delete column");
  await isSaved(
    "Costs:\n\n| What | Euro |\n| --- | ---: |\n| Rent | 1,200 |\n| Ovens | 14,500 |\n| Paint |  |",
  );
  await keys.press("ControlOrMeta+z");
  await keys.press("ControlOrMeta+z");
  await isSaved(
    "Costs:\n\n| What | Euro |  |\n| --- | --- | --- |\n| Rent | 1,200 |  |\n| Ovens | 14,500 |  |\n| Paint |  |  |",
  );
});

test("other apps get Markdown, and what comes from them is formatted", async (t) => {
  const markdown = "## Costs\n\n- Rent\n- **Ovens**";
  const { baseUrl, context, isSaved, keys, page, text } = await openPage(t, markdown);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseUrl });
  const copied = () => page.evaluate(() => navigator.clipboard.readText());
  /** Puts something on the clipboard the way another app does. */
  const copyElsewhere = (data) =>
    page.evaluate(async (parts) => {
      const blobs = Object.entries(parts).map(([type, part]) => [type, new Blob([part], { type })]);
      await navigator.clipboard.write([new ClipboardItem(Object.fromEntries(blobs))]);
    }, data);

  await text.click();
  await keys.press("ControlOrMeta+a");
  await keys.press("ControlOrMeta+c");
  assert.equal(await copied(), markdown);

  await copyElsewhere({
    "text/plain": "Later\nWhat\tEuro\nPaint\t800",
    "text/html":
      "<h3>Later</h3><table><tr><td>What</td><td>Euro</td></tr><tr><td>Paint</td><td>800</td></tr></table>",
  });
  await keys.press("ArrowRight");
  await keys.press("Enter");
  await keys.press("Enter");
  await keys.press("ControlOrMeta+v");
  const table = "| What | Euro |\n| --- | --- |\n| Paint | 800 |";
  await isSaved(`${markdown}\n\n### Later\n\n${table}`);

  await copyElsewhere({ "text/plain": "1. Read *this*\n2. And [this](https://example.com)" });
  await text.getByRole("heading", { name: "Costs" }).click();
  await keys.press("ControlOrMeta+a");
  await keys.press("ControlOrMeta+v");
  await isSaved("1. Read *this*\n2. And [this](https://example.com)");
});

test("the list of pages is next to the cursor, and a link opens its page", async (t) => {
  const { api, isSaved, keys, line, page, text } = await openPage(t, "First line\n\nLast line");
  await api("POST", "/api/pages", { title: "Recipe ideas", contentMd: "Cinnamon buns" });
  const list = page.getByRole("listbox", { name: "Pages" });

  await clickAfter(line("First line"));
  await keys.type(" and [[reci");
  await list.getByRole("option", { name: "Recipe ideas" }).waitFor();
  const words = await line("First line").boundingBox();
  const box = await list.boundingBox();
  assert.ok(box.y >= words.y + words.height - 2 && box.y < words.y + words.height + 12);
  await keys.press("Enter");
  await list.waitFor({ state: "detached" });
  await keys.type("more");
  await isSaved("First line and [[Recipe ideas]] more\n\nLast line");

  // Without room below the line, the list is above it
  await clickAfter(line("Last line"));
  for (let each = 0; each < 40; each += 1) await keys.press("Enter");
  await keys.type("[[");
  await list.getByRole("option", { name: "Recipe ideas" }).waitFor();
  const cursor = await text.getByText("[[").boundingBox();
  const above = await list.boundingBox();
  assert.ok(
    above.y >= 0 && above.y + above.height <= cursor.y + 2,
    JSON.stringify({ above, cursor }),
  );
  await keys.press("Escape");

  await text.getByText("Recipe ideas").click();
  await text.getByText("Cinnamon buns").waitFor();
  await shows(() => title(page).inputValue(), "Recipe ideas");
  await page.goBack();

  // A page that is not there yet starts with the first click on a link to it
  await clickAfter(line("First line"));
  await keys.type(" [[Prices]] ");
  await text.getByText("Prices").click();
  const mentions = page.getByRole("region", { name: "Mentioned in" });
  await mentions.getByRole("button", { name: /^Second bakery/ }).waitFor();
  await shows(() => title(page).inputValue(), "Prices");
  await keys.type("Buns: 2.50");
  await waitUntil(
    async () => (await api("GET", "/api/pages?q=Prices&includeContent=true")).pages,
    (pages) => pages.some(({ contentMd }) => contentMd === "Buns: 2.50"),
  );
});

test("a line becomes an item, which opens from the page", async (t) => {
  const { api, line, page, read, text } = await openPage(t, "- [ ] Order the ovens\n- [ ] Paint");
  await clickAfter(line("Order the ovens"));
  await page.getByRole("button", { name: "Make an item" }).click();
  await page.getByText("Made “Order the ovens” an item").waitFor();
  assert.match(
    (await read()).contentMd,
    /^- \[ \] Order the ovens \[Order the ovens\]\(b4work:\/\/item\/[0-9a-f-]{36}\)\n- \[ \] Paint$/,
  );

  await text.getByRole("button", { name: "Item", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Item", exact: true });
  await panel.waitFor();
  await shows(() => panel.getByLabel("Item title").inputValue(), "Order the ovens");
  await panel.getByRole("button", { name: "Close the item" }).click();

  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await waitUntil(read, ({ contentMd }) => contentMd === "- [ ] Order the ovens\n- [ ] Paint");
  await waitUntil(
    () => api("GET", "/api/items"),
    ({ items }) => !items.some(({ title }) => title === "Order the ovens"),
  );
});

test("a picture from another site only loads once someone wants to see it", async (t) => {
  const { context, open, page, text } = await openPage(
    t,
    "![A plan](https://example.com/plan.png)",
  );
  const requested = [];
  await context.route("https://example.com/**", (route) => {
    requested.push(route.request().headers().referer ?? null);
    const pixel =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==";
    return route.fulfill({ contentType: "image/png", body: Buffer.from(pixel, "base64") });
  });
  await open();
  await text.getByText("A plan").waitFor();
  assert.deepEqual(requested, []);

  await text.getByRole("button", { name: "Show pictures from example.com" }).click();
  const isShown = () =>
    page.waitForFunction(
      () => document.querySelector(".ProseMirror .picture img")?.naturalWidth === 1,
    );
  await isShown();
  // The site does not hear which page the picture is on
  assert.deepEqual(requested, [null]);
  await open();
  await isShown();
});

test("what an agent writes shows up, and the cursor stays where it was", async (t) => {
  const app = await openPage(t, "One\n\nTwo");
  const { isSaved, keys, line, made, text } = app;
  await clickAfter(line("One"));
  await asAgent(app, "codex")("/api/commands/pages.update", {
    id: made.id,
    contentMd: "Before\n\nOne\n\nTwo\n\nAfter",
  });
  await text.getByText("After").waitFor();
  await keys.type("!");
  await isSaved("Before\n\nOne!\n\nTwo\n\nAfter");
});

/** Holds back what the page saves, until the test calls the function that this returns. */
async function holdSaves(page) {
  let goOn;
  const go = new Promise((resolve) => {
    goOn = resolve;
  });
  await page.route("**/api/pages/*", async (route) => {
    if (route.request().method() === "PATCH") await go;
    await route.continue();
  });
  return goOn;
}

test("you choose which line stays when an agent changes the one you are typing in", async (t) => {
  const app = await openPage(t, "Flour\n\nSugar");
  const { isSaved, keys, line, made, page } = app;
  const goOn = await holdSaves(page);
  await clickAfter(line("Sugar"));
  await keys.type(" and honey");
  await asAgent(app, "codex")("/api/commands/pages.update", {
    id: made.id,
    contentMd: "Rye flour\n\nSalt",
  });
  goOn();
  const problem = page.getByRole("alert");
  await problem.getByText(/^Codex has changed the same lines as you\./).waitFor();
  await keys.type("!"); // The cursor is still there

  await problem.getByRole("button", { name: "Choose..." }).click();
  const dialog = page.getByRole("dialog", { name: "Which lines do you want to keep?" });
  await dialog.getByRole("region", { name: "Codex wrote" }).getByText("Salt").waitFor();
  await dialog.getByRole("button", { name: "Keep mine" }).click();
  await isSaved("Rye flour\n\nSugar and honey!");
  await problem.waitFor({ state: "detached" });
});

test("a new page takes what someone types at once, also when the window closes then", async (t) => {
  const { api, keys, page } = await openPage(t, "Open on Monday");
  await page.route("**/api/pages", async (route) => {
    if (route.request().method() === "POST") await new Promise((done) => setTimeout(done, 300));
    await route.continue();
  });
  await page.getByRole("button", { name: "New page" }).click();
  await page.waitForFunction(() => document.activeElement?.value === "Untitled");
  await keys.type("Shopping");
  await keys.press("Enter");
  await keys.type("Flour and sugar", { delay: 20 });
  await page.close({ runBeforeUnload: true });
  await waitUntil(
    async () => (await api("GET", "/api/pages?includeContent=true")).pages,
    (pages) => {
      const texts = pages.map(({ title, contentMd }) => `${title}: ${contentMd}`).sort();
      return texts.join("\n") === "Second bakery: Open on Monday\nShopping: Flour and sugar";
    },
  );
});

test("the browser asks before it closes a page that is not saved yet", async (t) => {
  const { isSaved, keys, line, page } = await openPage(t, "Flour");
  const goOn = await holdSaves(page);
  await clickAfter(line("Flour"));
  const saves = page.waitForRequest((request) => request.method() === "PATCH");
  await keys.type(" and sugar");
  await saves;
  await keys.type(", and salt");
  const question = page.waitForEvent("dialog");
  await page.close({ runBeforeUnload: true });
  assert.equal((await question).type(), "beforeunload");
  await (await question).dismiss();
  goOn();
  await isSaved("Flour and sugar, and salt");
});

test("the picture of linked pages leads to them", async (t) => {
  const { api, page, text } = await openPage(t, "First the [[Recipe ideas]], then the [[Costs]]");
  await api("POST", "/api/pages", { title: "Recipe ideas", contentMd: "Cinnamon buns" });
  await api("POST", "/api/pages", { title: "Costs", contentMd: "See [[Recipe ideas]]" });
  await page.getByRole("button", { name: "How pages are linked" }).click();
  const dialog = page.getByRole("dialog", { name: "How pages are linked" });
  const pages = dialog.getByRole("button", { name: /^(Second bakery|Recipe ideas|Costs)$/ });
  await waitUntil(
    () => pages.count(),
    (count) => count === 3,
  );
  const list = dialog.getByRole("list", { name: "Linked pages" });
  const picture = await list.locator("..").boundingBox();
  for (const name of ["Second bakery", "Recipe ideas", "Costs"]) {
    const box = await dialog.getByText(name, { exact: true }).boundingBox();
    assert.ok(box.x >= picture.x && box.x + box.width <= picture.x + picture.width, name);
    assert.ok(box.y >= picture.y && box.y + box.height <= picture.y + picture.height, name);
  }
  await dialog.getByRole("button", { name: "Recipe ideas" }).click();
  await dialog.waitFor({ state: "detached" });
  await text.getByText("Cinnamon buns").waitFor();
});

test("the Markdown is one click away, at the same place", async (t) => {
  const lines = Array.from({ length: 80 }, (_, index) => `Line **${index + 1}** is here`);
  const { isSaved, keys, line, page } = await openPage(t, lines.join("\n\n"));
  const button = page.getByRole("button", { name: "Markdown", exact: true });

  await clickAfter(line("Line 60 is"));
  await button.click();
  await keys.type(", really");
  await button.click();
  await waitUntil(
    async () => ({ box: await line("Line 60").boundingBox(), window: page.viewportSize() }),
    ({ box, window }) => box.y > 0 && box.y + box.height < window.height,
  );
  await keys.type("!");
  lines[59] = "Line **60** is here, really!";
  await isSaved(lines.join("\n\n"));
});

test("the keyboard gets in and out, and finds the toolbar", async (t) => {
  const { isSaved, keys, line, page } = await openPage(t, "The rent");
  const focused = () =>
    page.evaluate(() => {
      const { activeElement: element } = document;
      return element.getAttribute("aria-label") ?? element.textContent;
    });
  await clickAfter(line("The rent"));
  await keys.press("Tab");
  assert.notEqual(await focused(), "Second bakery");
  await keys.press("Shift+Tab");
  assert.equal(await focused(), "Second bakery");
  await keys.press("ControlOrMeta+a");
  await keys.press("Shift+Tab");
  assert.equal(await focused(), "Text style: Text");
  await keys.press("ArrowRight");
  await keys.press("Enter");
  await isSaved("**The rent**");
  assert.equal(await focused(), "Second bakery");

  // With text selected this makes a link, and without it opens the search of the app
  await keys.press("ControlOrMeta+k");
  await page.getByRole("dialog", { name: "Add a link" }).waitFor();
  await keys.type("example.com");
  await keys.press("Enter");
  await isSaved("[**The rent**](https://example.com)");
});

test("a page fits on a phone", async (t) => {
  const { isSaved, line, page, text } = await openPage(
    t,
    [
      "| What | When | Euro | Who |",
      "| --- | --- | --- | --- |",
      "| Paint and signs, with everything that goes with them | March | 800 | Someone |",
      "",
      "https://example.com/a/very/long/address/that/does/not/fit/on/the/screen/of/a/phone",
      "",
      "- [ ] Order the ovens",
    ].join("\n"),
    { phone: true },
  );
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  assert.equal(width, 390);
  const bold = await page.getByRole("button", { name: /^Bold/ }).boundingBox();
  assert.ok(bold.height >= 36 && bold.width >= 36);

  await line("Order the ovens").tap();
  await text.getByRole("checkbox", { name: "Order the ovens" }).tap();
  await waitUntil(
    async () => text.getByRole("checkbox", { name: "Order the ovens" }).isChecked(),
    (isChecked) => isChecked,
  );
  await isSaved(
    [
      "| What | When | Euro | Who |",
      "| --- | --- | --- | --- |",
      "| Paint and signs, with everything that goes with them | March | 800 | Someone |",
      "",
      "https://example.com/a/very/long/address/that/does/not/fit/on/the/screen/of/a/phone",
      "",
      "- [x] Order the ovens",
    ].join("\n"),
  );
});

test("a phone shows either the list or one page", async (t) => {
  const { baseUrl, page, text } = await openPage(t, "Open on Monday", { phone: true });
  const row = page.getByRole("link", { name: /^Second bakery/ });
  const isPage = () => text.getByText("Open on Monday").waitFor();
  assert.equal(await row.isVisible(), false);
  await page.getByRole("button", { name: "More actions" }).tap();
  const menu = await page.getByRole("menu").boundingBox();
  assert.ok(menu.x >= 0 && menu.x + menu.width <= 390, JSON.stringify(menu));
  await page.getByRole("menuitem", { name: "Versions" }).tap();
  const versions = page.getByRole("dialog", { name: "Versions" });
  await versions.getByText("Open on Monday").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await versions.getByRole("button", { name: "Close" }).tap();

  await page.getByRole("link", { name: "All pages" }).tap();
  await row.waitFor();
  await shows(() => page.url(), `${baseUrl}/pages`);
  await shows(() => text.count(), 0);
  await row.tap();
  await isPage();
  await page.goBack();
  await row.waitFor();
  await page.goForward();
  await isPage();
});

test("a click on the daily log starts writing right there", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "builder_pm" });
  const { todayDateKey: dateKey } = await api("GET", "/api/bootstrap");
  await api("POST", "/api/pages/daily", { dateKey, contentMd: "Slept well\n\nBaked bread" });
  await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });

  await clickAfter(page.getByText("Slept well"));
  await page.locator(".ProseMirror").waitFor();
  await page.keyboard.type(" and long");

  await waitUntil(
    async () => (await api("GET", `/api/pages?dateKey=${dateKey}&includeContent=true`)).pages[0],
    (log) => log.contentMd === "Slept well and long\n\nBaked bread",
  );
});
