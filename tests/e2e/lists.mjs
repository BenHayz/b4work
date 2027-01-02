import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "./support/app.mjs";
import { chooseFilters, pickFromRowMenu, waitUntil } from "./support/lists.mjs";

/** Starts the app with these items in the Work Space, the first one on top. */
async function startWithItems(t, items, options = {}) {
  const app = await startApp(t, { preset: "builder_pm", ...options });
  const { spaces } = await app.api("GET", "/api/bootstrap");
  const { space, statuses } = spaces.find((s) => s.space.slug === "work");
  const ids = [];
  for (const item of items) {
    const created = await app.api("POST", "/api/items", { spaceId: space.id, ...item });
    ids.push(created.item.id);
  }
  return {
    ...app,
    ids,
    statusId: (name) => statuses.find((status) => status.name === name).id,
    readItem: async (id) => (await app.api("GET", `/api/items/${id}`)).item,
    open: (view) =>
      app.page.goto(`${app.baseUrl}/s/work?view=${view}`, { waitUntil: "networkidle" }),
  };
}

test("a search also finds items that are not loaded yet", async (t) => {
  const many = Array.from({ length: 200 }, (_, i) => ({ title: `Task ${i + 1}` }));
  const { open, page } = await startWithItems(t, [...many, { title: "Plant the tulips" }]);
  await open("list");
  await page.getByRole("button", { name: "Load more (1 remaining)" }).waitFor();
  assert.equal(await page.getByText("Plant the tulips").count(), 0);

  await page.getByLabel("Search items").fill("tulip");
  await page.getByText("Plant the tulips").waitFor();
  await page.getByText("1 open", { exact: true }).waitFor();

  await page.getByRole("button", { name: "Clear search" }).click();
  await page.getByText("201 open", { exact: true }).waitFor();
});

test("the menu of the lowest row stays on the screen, and changes the status", async (t) => {
  const items = Array.from({ length: 30 }, (_, i) => ({ title: `Task ${i + 1}` }));
  const { ids, open, page, readItem, statusId } = await startWithItems(t, items);
  await open("list");
  const button = page.getByRole("button", { name: 'Actions for "Task 20"' });
  // Right at the lower edge of the screen
  await button.evaluate((el) => el.scrollIntoView({ block: "end" }));
  await button.click();
  const menu = await page.getByRole("menu").boundingBox();
  const { y } = await button.boundingBox();
  assert.ok(menu.y >= 0, `The menu starts above the screen: ${menu.y}`);
  assert.ok(menu.y + menu.height <= y, "The menu hides its own button");
  await page.keyboard.press("Escape");

  await pickFromRowMenu(page, "Task 20", "In Progress");
  await page.getByText('Moved "Task 20" to In Progress').waitFor();
  assert.equal((await readItem(ids[19])).statusId, statusId("In Progress"));
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await waitUntil(
    () => readItem(ids[19]),
    (item) => item.statusId === statusId("Todo"),
  );
});

test("several items change together, without the mouse", async (t) => {
  const { ids, open, page, readItem } = await startWithItems(t, [
    { title: "Paint the fence" },
    { title: "Oil the gate" },
    { title: "Mow the lawn" },
  ]);
  await open("list");
  await page.keyboard.press("j");
  await page.keyboard.press("Space");
  await page.keyboard.press("j");
  await page.keyboard.press("Space");
  const bar = page.getByRole("region", { name: "Bulk actions" });
  await bar.getByText("2 selected").waitFor();
  await bar.getByRole("button", { name: "Bulk set status" }).click();
  await page
    .getByRole("listbox", { name: "Bulk set status" })
    .getByRole("option", { name: "Done" })
    .click();
  await page.getByText("Set status to Done (2 items)").waitFor();
  const completed = async () => {
    const items = await Promise.all(ids.map(readItem));
    return items.filter((item) => item.completedAt !== null).map((item) => item.title);
  };
  assert.deepEqual(await completed(), ["Paint the fence", "Oil the gate"]);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await waitUntil(completed, (titles) => titles.length === 0);
});

test("a phone shows titles in full, and the filters at the bottom", async (t) => {
  const title = "Compare the three quotes for the roof repair and pick one before winter";
  const { open, page } = await startWithItems(
    t,
    [{ title, priority: "high" }, { title: "Buy screws" }],
    { phone: true },
  );
  await open("list");
  const name = page.getByRole("button", { name: title, exact: true });
  const isCutOff = await name.evaluate((el) =>
    [el, ...el.querySelectorAll("*")].some(
      (part) => part.scrollWidth > part.clientWidth + 1 && part.clientWidth > 0,
    ),
  );
  assert.equal(isCutOff, false, "The title is cut off");
  const { width } = await name.boundingBox();
  assert.ok(width > 200, `The title only gets ${width} pixels`);

  await page.getByRole("button", { name: "Filter", exact: true }).click();
  const filters = page.getByRole("dialog", { name: "Filter items" });
  const box = await filters.boundingBox();
  assert.deepEqual([box.x, box.width, box.y + box.height], [0, 390, 844]);
  await filters.getByRole("button", { name: "High", exact: true }).click();
  await filters.getByRole("button", { name: "Close" }).click();
  await page.getByText("Buy screws").waitFor({ state: "detached" });
  await page.getByText("1 open", { exact: true }).waitFor();

  await chooseFilters(page, "Low");
  await page.getByText("High or Low").waitFor();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.equal(overflow, 0, "The page is wider than the screen");
});

test("a finger that waits on a card moves it, and one that swipes does not", async (t) => {
  const { ids, open, page, readItem, statusId } = await startWithItems(
    t,
    [{ title: "Order tiles" }, { title: "Measure the wall" }],
    { phone: true },
  );
  await open("kanban");
  const devtools = await page.context().newCDPSession(page);
  const touch = (type, points) =>
    devtools.send("Input.dispatchTouchEvent", { type, touchPoints: points });
  /** Puts a finger on a card, waits, and lifts it again over the next column. */
  async function drag(title, waitMs) {
    const nextColumn = page.getByRole("region", { name: "In Progress column" });
    // So that both columns are on the screen
    await nextColumn.evaluate((el) => el.scrollIntoView({ block: "nearest", inline: "center" }));
    const from = await page.locator("[data-card-id]").filter({ hasText: title }).boundingBox();
    const to = await nextColumn.boundingBox();
    const start = { x: from.x + from.width - 20, y: from.y + from.height / 2 };
    const end = { x: to.x + 100, y: to.y + 60 };
    assert.ok(start.x > 0 && end.x < 390, "The columns are not next to each other");
    await touch("touchStart", [start]);
    await page.waitForTimeout(waitMs);
    for (let step = 1; step <= 8; step += 1) {
      const part = (a, b) => a + ((b - a) * step) / 8;
      await touch("touchMove", [{ x: part(start.x, end.x), y: part(start.y, end.y) }]);
      await page.waitForTimeout(16);
    }
    await touch("touchEnd", []);
  }

  await drag("Order tiles", 0);
  await page.waitForTimeout(300);
  assert.equal((await readItem(ids[0])).statusId, statusId("Todo"));

  await page.reload({ waitUntil: "networkidle" });
  await drag("Measure the wall", 350);
  await page.getByText('Moved "Measure the wall" to In Progress').waitFor();
  assert.equal((await readItem(ids[1])).statusId, statusId("In Progress"));
});

test("a card dropped under a short column stays in that column", async (t) => {
  const { api, ids, open, page, readItem, statusId } = await startWithItems(t, [
    ...Array.from({ length: 8 }, (_, i) => ({ title: `Task ${i + 1}` })),
    { title: "Active card" },
    { title: "Done card 1" },
    { title: "Done card 2" },
  ]);
  await api("PATCH", `/api/items/${ids[8]}`, { statusId: statusId("In Progress") });
  await api("PATCH", `/api/items/${ids[9]}`, { statusId: statusId("Done") });
  await api("PATCH", `/api/items/${ids[10]}`, { statusId: statusId("Done") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await open("kanban");

  const dragCardTo = async (title, targetX, targetY) => {
    const card = page.locator("[data-card-id]").filter({ hasText: title });
    const box = await card.boundingBox();
    const startX = box.x + box.width / 2;
    const startY = box.y + box.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(targetX, targetY, { steps: 12 });
    await page.mouse.up();
  };

  // Drag Task 7 straight across to two-thirds across under the short In Progress column
  const task7Box = await page.locator("[data-card-id]").filter({ hasText: "Task 7" }).boundingBox();
  const doingCol = await page.getByRole("region", { name: "In Progress column" }).boundingBox();
  await dragCardTo(
    "Task 7",
    doingCol.x + (doingCol.width * 2) / 3,
    task7Box.y + task7Box.height / 2,
  );
  await page.getByText('Moved "Task 7" to In Progress').waitFor();
  assert.equal((await readItem(ids[6])).statusId, statusId("In Progress"));

  // Drag Task 6 straight across to two-thirds across under Done (must not jump to collapsed Canceled)
  const task6Box = await page.locator("[data-card-id]").filter({ hasText: "Task 6" }).boundingBox();
  const doneCol = await page.getByRole("region", { name: "Done column" }).boundingBox();
  await dragCardTo("Task 6", doneCol.x + (doneCol.width * 2) / 3, task6Box.y + task6Box.height / 2);
  await page.getByText('Moved "Task 6" to Done').waitFor();
  assert.equal((await readItem(ids[5])).statusId, statusId("Done"));
});

test("with more than 200 items, headings show real totals and the table sorts all items", async (t) => {
  const many = Array.from({ length: 205 }, (_, i) => ({
    title: `Open ${String(i + 1).padStart(3, "0")}`,
    dueAt: "2026-12-20T23:59:59.000Z",
  }));
  const { api, open, page, statusId } = await startWithItems(t, [
    ...many,
    { title: "Urgent early deadline", dueAt: "2026-12-01T23:59:59.000Z" },
    { title: "Completed archive task" },
  ]);
  const all = await api("GET", "/api/items?limit=500");
  const doneItem = all.items.find((i) => i.title === "Completed archive task");
  await api("PATCH", `/api/items/${doneItem.id}`, { statusId: statusId("Done") });

  await open("kanban");
  await page.getByText("Showing 200 of 207 items").waitFor();
  const doneCol = page.getByRole("region", { name: "Done column" });
  await doneCol.getByText("0 of 1").waitFor();
  await doneCol.getByRole("button", { name: "1 more" }).click();
  await doneCol.getByText("Completed archive task").waitFor();

  await open("table");
  await page.getByText("Showing 200 of 207 items").waitFor();
  await page.getByRole("button", { name: "Due" }).click();
  await page.getByText("Urgent early deadline").waitFor();
});

test("typing a Space or status name into action pickers waits for Enter and moves focus to the next Intake row (#214)", async (t) => {
  const app = await startApp(t, { preset: "builder_pm" });
  const { api, baseUrl, page } = app;
  const { space: bikeOne } = await api("POST", "/api/spaces", {
    name: "Bike shop",
    template: "project",
  });
  const { space: bikeTwo } = await api("POST", "/api/spaces", {
    name: "Bike shop two",
    template: "project",
  });
  const first = (await api("POST", "/api/items", { title: "Order brake pads", type: "intake" }))
    .item;
  const second = (await api("POST", "/api/items", { title: "Stack", type: "intake" })).item;
  const third = (await api("POST", "/api/items", { title: "Sharpen", type: "intake" })).item;

  await page.goto(`${baseUrl}/intake`, { waitUntil: "networkidle" });
  await page.getByText("Order brake pads").waitFor();

  const moveButton = page.getByRole("button", { name: 'Move "Order brake pads" to Space' });
  await moveButton.focus();
  await page.keyboard.type("bike shop two", { delay: 60 });

  const listbox = page.getByRole("listbox", { name: 'Move "Order brake pads" to Space' });
  await listbox.waitFor();
  assert.deepEqual(await listbox.getByRole("option").allTextContents(), ["Bike shop two"]);
  const inboxListId = first.listId;
  assert.ok(inboxListId);
  // Nothing moved yet before Enter
  assert.equal((await api("GET", `/api/items/${first.id}`)).item.listId, inboxListId);
  assert.equal((await api("GET", `/api/items/${first.id}`)).item.spaceId, first.spaceId);

  await page.keyboard.press("Enter");
  await page.getByText('Moved "Order brake pads" to Bike shop two').waitFor();

  // Only the first item moved, to the second Space; the others stay in Intake untouched
  const afterFirst = (await api("GET", `/api/items/${first.id}`)).item;
  const afterSecond = (await api("GET", `/api/items/${second.id}`)).item;
  const afterThird = (await api("GET", `/api/items/${third.id}`)).item;
  assert.equal(afterFirst.spaceId, bikeTwo.id);
  assert.notEqual(afterFirst.spaceId, bikeOne.id);
  assert.equal(afterSecond.listId, inboxListId);
  assert.equal(afterSecond.archivedAt, null);
  assert.equal(afterSecond.scheduledFor, null);
  assert.equal(afterThird.listId, inboxListId);
  assert.equal(afterThird.archivedAt, null);
  assert.equal(afterThird.scheduledFor, null);

  // Focus moved cleanly to the next remaining Intake row
  await waitUntil(
    () =>
      page.evaluate(() => document.activeElement?.closest("[data-kb-item-id]")?.textContent ?? ""),
    (text) => text.includes("Stack") || text.includes("Sharpen"),
  );

  // Bulk "Status…" typing "in progress" never leaks G+R to navigate to Weekly review
  const { spaces } = await api("GET", "/api/bootstrap");
  const work = spaces.find((s) => s.space.slug === "work");
  const a = (await api("POST", "/api/items", { spaceId: work.space.id, title: "Alpha" })).item;
  const b = (await api("POST", "/api/items", { spaceId: work.space.id, title: "Beta" })).item;
  const c = (await api("POST", "/api/items", { spaceId: work.space.id, title: "Gamma" })).item;

  await page.goto(`${baseUrl}/s/work?view=list`, { waitUntil: "networkidle" });
  await page.getByLabel('Select "Alpha"').click();
  await page.getByLabel('Select "Beta"').click();
  const bar = page.getByRole("region", { name: "Bulk actions" });
  const statusBtn = bar.getByRole("button", { name: "Bulk set status" });
  await statusBtn.focus();
  await page.keyboard.type("in progress", { delay: 60 });
  await page.keyboard.press("Enter");
  await page.getByText("Set status to In Progress (2 items)").waitFor();

  assert.ok(page.url().includes("/s/work"), `Unexpected navigation to ${page.url()}`);
  const inProgressId = work.statuses.find((s) => s.name === "In Progress").id;
  assert.equal((await api("GET", `/api/items/${a.id}`)).item.statusId, inProgressId);
  assert.equal((await api("GET", `/api/items/${b.id}`)).item.statusId, inProgressId);
  assert.notEqual((await api("GET", `/api/items/${c.id}`)).item.statusId, inProgressId);
  assert.equal((await api("GET", `/api/items/${c.id}`)).item.archivedAt, null);
});

test("Back restores scroll position and search text in a long list (#130)", async (t) => {
  const many = Array.from({ length: 120 }, (_, i) => ({
    title: `Crate ${String(i + 1).padStart(3, "0")}`,
  }));
  const { open, page } = await startWithItems(t, many);
  await page.setViewportSize({ width: 1280, height: 800 });
  await open("list");
  await page.getByRole("button", { name: "Crate 001", exact: true }).waitFor();

  const main = page.locator('main[data-scroll-restoration-id="main"]');
  const scrollTop = () => main.evaluate((el) => Math.round(el.scrollTop));
  const isRowInMainView = (title) =>
    page.getByRole("button", { name: title, exact: true }).evaluate((el) => {
      const container = el.closest("main");
      if (!container) return false;
      const row = el.getBoundingClientRect();
      const box = container.getBoundingClientRect();
      return row.bottom > box.top && row.top < box.bottom;
    });

  const rowTopInMain = (title) =>
    page.getByRole("button", { name: title, exact: true }).evaluate((el) => {
      const container = el.closest("main");
      if (!container) return Number.NaN;
      return Math.round(el.getBoundingClientRect().top - container.getBoundingClientRect().top);
    });

  // Scroll down until Crate 060 is near the top of <main>
  const targetRow = page.getByRole("button", { name: "Crate 060", exact: true });
  await targetRow.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await waitUntil(scrollTop, (top) => top > 500);
  const savedRowTop = await rowTopInMain("Crate 060");
  assert.equal(await isRowInMainView("Crate 060"), true);

  // Opening and closing an item beside the list leaves the row pinned where it was (narrowing
  // <main> can wrap the toolbar above the list, so browser scroll anchoring adjusts scrollTop)
  await targetRow.click();
  await page.getByRole("complementary", { name: "Item", exact: true }).waitFor();
  assert.equal(await isRowInMainView("Crate 060"), true);
  assert.ok(Math.abs((await rowTopInMain("Crate 060")) - savedRowTop) <= 16);
  assert.ok((await scrollTop()) > 500);
  await page.keyboard.press("Escape");
  await page
    .getByRole("complementary", { name: "Item", exact: true })
    .waitFor({ state: "detached" });
  assert.equal(await isRowInMainView("Crate 060"), true);
  assert.ok(Math.abs((await rowTopInMain("Crate 060")) - savedRowTop) <= 16);
  const savedTop = await scrollTop();
  assert.ok(savedTop > 500);

  // Go to Today (starts at top), press Back -> same row is visible at the saved scroll offset
  await page.getByRole("navigation").getByRole("link", { name: "Today" }).click();
  await page.getByRole("heading", { name: /^Today/ }).waitFor();
  await waitUntil(scrollTop, (top) => top === 0);

  await page.goBack();
  await page.getByRole("button", { name: "Crate 060", exact: true }).waitFor();
  await waitUntil(scrollTop, (top) => Math.abs(top - savedTop) <= 10);
  assert.equal(await isRowInMainView("Crate 060"), true);

  // Switch to Board (starts at top 0, not 70px), press Back -> same row is visible again
  await page.getByRole("button", { name: "Board", exact: true }).evaluate((el) => el.click());
  await page.getByRole("region", { name: "Todo column" }).waitFor();
  await waitUntil(scrollTop, (top) => top === 0);

  await page.goBack();
  await page.getByRole("button", { name: "Crate 060", exact: true }).waitFor();
  await waitUntil(scrollTop, (top) => Math.abs(top - savedTop) <= 10);
  assert.equal(await isRowInMainView("Crate 060"), true);

  // Reloading preserves scroll position too
  await page.reload({ waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Crate 060", exact: true }).waitFor();
  await waitUntil(scrollTop, (top) => Math.abs(top - savedTop) <= 10);
  assert.equal(await isRowInMainView("Crate 060"), true);

  // Search items text survives Back navigation
  const search = page.getByLabel("Search items");
  await search.fill("Crate 06");
  await waitUntil(
    () => page.url(),
    (url) => new URL(url).searchParams.get("q") === "Crate 06",
  );
  await page.getByText("10 open", { exact: true }).waitFor();

  await page.getByRole("navigation").getByRole("link", { name: "Today" }).click();
  await page.getByRole("heading", { name: /^Today/ }).waitFor();
  await page.goBack();
  await page.getByText("10 open", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Search items").inputValue(), "Crate 06");
});
