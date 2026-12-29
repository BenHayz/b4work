import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "./support/app.mjs";
import { shows, waitUntil } from "./support/lists.mjs";

/** The parts of the search window. */
function searchOf(page) {
  const search = page.getByRole("dialog", { name: "Search", exact: true });
  return {
    search,
    field: search.getByRole("combobox"),
    option: (name) => search.getByRole("option", { name }),
    open: async () => {
      await page.keyboard.press("ControlOrMeta+k");
      await search.getByRole("option", { name: /^Today/ }).waitFor();
    },
  };
}

test("the search finds things, goes to places, and adds what isn't there yet", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "custom" });
  const { space } = await api("POST", "/api/spaces", { name: "Website", template: "project" });
  const add = async (title) => (await api("POST", "/api/items", { title, spaceId: space.id })).item;
  const logo = await add("Draw the logo");
  await add("Buy a name");
  await api("POST", `/api/items/${logo.id}/comments`, {
    kind: "note",
    body: "In **teal**, please",
  });
  const { search, field, option, open } = searchOf(page);
  await page.goto(`${baseUrl}/s/website`);
  await page.getByRole("button", { name: "Draw the logo", exact: true }).waitFor();

  // Someone who types fast and presses Enter gets what they typed, not what showed before it
  await open();
  await field.pressSequentially("teal");
  await page.keyboard.press("Enter");
  await page.waitForURL(`**/s/website?*item=${logo.id}`);
  await search.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Close the item" }).click();

  // What was open is the first thing to go back to
  await open();
  await shows(() => search.getByRole("option").first().innerText(), /Draw the logo/);
  await field.fill("teal");
  await search.getByText("In a comment: In teal, please").waitFor();
  await shows(() => search.locator("mark").innerText(), "teal");

  await page.keyboard.press("ControlOrMeta+Enter");
  const planned = page.getByRole("status").filter({ hasText: 'Scheduled "Draw the logo"' });
  await planned.waitFor();
  const dayOfLogo = async () => (await api("GET", `/api/items/${logo.id}`)).item.scheduledFor;
  assert.equal(await dayOfLogo(), "2026-12-22");
  await planned.getByRole("button", { name: "Undo" }).click();
  await waitUntil(dayOfLogo, (day) => day === null);

  await open();
  await field.pressSequentially("today");
  await page.keyboard.press("Enter");
  await page.waitForURL("**/today");

  await open();
  await field.fill("Call the printer");
  await option("Add “Call the printer” for today").waitFor();
  await page.keyboard.press("Enter");
  await page.getByRole("status").filter({ hasText: 'Added "Call the printer"' }).waitFor();
  await page.getByRole("button", { name: 'Mark "Call the printer" as complete' }).waitFor();
  const { items } = await api("GET", "/api/items");
  assert.deepEqual(items.map(({ title }) => title).sort(), [
    "Buy a name",
    "Call the printer",
    "Draw the logo",
  ]);
});

test("the search leaves everything as it was when someone closes it", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const { page: plan } = await api("POST", "/api/pages", { title: "Plan", contentMd: "Paint" });
  const { search, field, open } = searchOf(page);
  await page.goto(`${baseUrl}/pages?page=${plan.id}`);
  await page.locator(".ProseMirror").click();
  await page.waitForFunction(() => getSelection().anchorNode !== null);
  await page.keyboard.press("End");
  await open();
  await page.keyboard.type("nothing like this");
  await search.getByText("No items, pages or habits with these words.").waitFor();
  await page.keyboard.press("Escape");
  await search.waitFor({ state: "detached" });
  // The cursor is back in the text
  await page.keyboard.type(" the fence");
  await page.getByText("Paint the fence").waitFor();

  await open();
  await shows(() => field.inputValue(), "");
  await page.mouse.click(20, 400);
  await search.waitFor({ state: "detached" });
  await open();
  await page.keyboard.press("ControlOrMeta+k");
  await search.waitFor({ state: "detached" });
});

test("C adds something to the page that is open", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "custom" });
  const { space } = await api("POST", "/api/spaces", { name: "Website", template: "project" });
  await page.goto(`${baseUrl}/s/website`);
  await page.getByRole("heading", { name: "Website" }).waitFor();
  await page.keyboard.press("c");
  const window = page.getByRole("dialog", { name: "Add an item" });
  await window.getByText("press Enter to add it to Website.").waitFor();
  await page.keyboard.type("Draw the logo tomorrow !high");
  await window
    .getByRole("option", { name: /^Add “Draw the logo” to Website for tomorrow/ })
    .waitFor();
  await page.keyboard.press("Enter");
  await window.getByText("Added “Draw the logo” to Website for tomorrow").waitFor();
  await page.waitForFunction(
    () => document.querySelector('dialog[open] input[role="combobox"]')?.value === "",
  );
  await page.keyboard.press("Escape");
  await window.waitFor({ state: "detached" });
  // It shows up on the page at once
  await page.getByRole("button", { name: "Draw the logo", exact: true }).waitFor();
  const { items } = await api("GET", "/api/items");
  assert.deepEqual(
    items.map((item) => [item.title, item.spaceId, item.priority, item.scheduledFor]),
    [["Draw the logo", space.id, "high", "2026-12-23"]],
  );
});

test("C takes a second title cleanly and closing C never runs list shortcuts before moving the cursor (#28)", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "custom" });
  const { space } = await api("POST", "/api/spaces", { name: "Shed", template: "project" });
  const existing = [];
  for (const title of ["Wire the lamp", "Lay the boards", "Fit the hatch"]) {
    existing.push((await api("POST", "/api/items", { title, spaceId: space.id })).item);
  }
  await page.goto(`${baseUrl}/s/shed?view=list`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Fit the hatch", exact: true }).waitFor();

  // Put cursor on the second item, press C, add a first title, pause, then type more titles
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await page.keyboard.press("c");
  const dialog = page.getByRole("dialog", { name: "Add an item" });
  const field = dialog.getByRole("combobox", { name: "Add an item" });
  await field.and(page.locator(":focus")).waitFor();

  await page.keyboard.type("Buy nails");
  await page.keyboard.press("Enter");
  await dialog.getByText("Added “Buy nails” to Shed").waitFor();
  await page.waitForFunction(
    () => document.querySelector('dialog[open] input[role="combobox"]')?.value === "",
  );

  // Pause like someone thinking of the next task, then type three more titles (including C-initial)
  await page.waitForTimeout(1200);
  for (const title of ["Get the extra timber", "Take the bins out", "Check the fuses"]) {
    await page.keyboard.type(title);
    await page.keyboard.press("Enter");
    await dialog.getByText(`Added “${title}” to Shed`).waitFor();
    await page.waitForFunction(
      () => document.querySelector('dialog[open] input[role="combobox"]')?.value === "",
    );
  }

  // Close with Escape, pause past the 1s disappearing-field window, then type without pressing J/K:
  // list shortcuts must still stay quiet until the cursor moves
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await page.waitForTimeout(1200);
  await page.keyboard.type("Get the extra timber");

  assert.equal(await page.getByRole("complementary", { name: "Item" }).count(), 0);
  const { items } = await api("GET", `/api/items?spaceId=${space.id}&includeCompleted=true`);
  const titles = items.map((item) => item.title);
  for (const expected of [
    "Buy nails",
    "Get the extra timber",
    "Take the bins out",
    "Check the fuses",
  ]) {
    assert.ok(
      titles.includes(expected),
      `Missing added item "${expected}" in ${JSON.stringify(titles)}`,
    );
  }
  assert.ok(!titles.includes("heck the fuses"), "Leading C must not be eaten by shortcut");

  for (const original of existing) {
    const fresh = (await api("GET", `/api/items/${original.id}`)).item;
    assert.equal(fresh.archivedAt, null, `"${original.title}" should not be archived`);
    assert.equal(fresh.completedAt, null, `"${original.title}" should not be completed`);
    assert.equal(fresh.scheduledFor, null, `"${original.title}" should not be scheduled`);
    assert.equal(fresh.priority, "none", `"${original.title}" should not change priority`);
  }
});

test("the keyboard leads to every place", async (t) => {
  const { baseUrl, page } = await startApp(t, { preset: "custom" });
  await page.goto(`${baseUrl}/today`);
  await page.getByRole("heading", { name: /^Today/ }).waitFor();
  await page.keyboard.press("g");
  await page.keyboard.press("r");
  await page.waitForURL("**/review");

  await page.keyboard.press("Shift+?");
  const list = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await list.getByText("Weekly review").waitFor();
  await page.keyboard.press("Shift+?");
  await list.waitFor({ state: "detached" });

  const sidebar = page.getByRole("navigation", { name: "Workspace navigation" });
  await sidebar.waitFor();
  await page.keyboard.press("ControlOrMeta+\\");
  await sidebar.waitFor({ state: "hidden" });
  await page.reload();
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  await sidebar.waitFor();
});

test("searching, adding and a new Space work on a phone", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "custom", phone: true });
  const title = "Ask the neighbors whether the old fence between the gardens can go";
  const { item } = await api("POST", "/api/items", { title });
  await page.goto(`${baseUrl}/today`);
  await page.getByRole("button", { name: "Search or add an item" }).tap();
  const search = page.getByRole("dialog", { name: "Search", exact: true });
  await search.getByRole("combobox").and(page.locator(":focus")).waitFor();
  await search.getByRole("combobox").fill("garden");
  const found = search.getByRole("option", { name: title });
  await found.waitFor();
  // The word is in the second line of a long title
  await shows(() => found.locator("mark").isVisible(), true);
  const { width } = await search.boundingBox();
  assert.ok(width <= 390, `The window is ${width}px wide`);
  await search.getByRole("button", { name: "Close" }).tap();
  await search.waitFor({ state: "detached" });

  await page.getByRole("button", { name: "Open navigation menu" }).tap();
  await page.getByRole("button", { name: "Search or add an item" }).first().tap();
  await search.getByRole("combobox").fill("garden");
  await found.tap();
  await page.waitForURL(`**item=${item.id}`);
  await page.getByRole("button", { name: "Close the item" }).tap();

  await page.getByRole("button", { name: "Open navigation menu" }).tap();
  await page.getByRole("button", { name: "New Space" }).tap();
  const dialog = page.getByRole("dialog", { name: "New Space" });
  await dialog.getByLabel("Name").fill("Garden");
  await dialog.getByRole("radio", { name: /^Life area/ }).tap();
  await dialog.getByRole("button", { name: "Create" }).tap();
  await page.waitForURL("**/s/garden");
  await page.getByRole("heading", { name: "Garden" }).waitFor();
  // Neither the window nor the menu is in the way
  await dialog.waitFor({ state: "detached" });
  await page
    .getByRole("button", { name: "Close navigation", exact: true })
    .waitFor({ state: "hidden" });
});
