import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "./support/app.mjs";

async function startWithWorkItems(t, count, extra = []) {
  const app = await startApp(t, { preset: "builder_pm" });
  const { spaces } = await app.api("GET", "/api/bootstrap");
  const { space, statuses } = spaces.find((s) => s.space.slug === "work");
  const todoId = statuses.find((s) => s.group === "todo")?.id;
  const items = [];
  for (let i = 1; i <= count; i += 1) {
    const { item } = await app.api("POST", "/api/items", {
      spaceId: space.id,
      statusId: todoId,
      title: `Task ${i}`,
    });
    items.push(item);
  }
  for (const input of extra) {
    const { item } = await app.api("POST", "/api/items", {
      spaceId: space.id,
      statusId: todoId,
      ...input,
    });
    items.push(item);
  }
  return { ...app, space, items };
}

test("keyboard triage: J/Tab stays in row, Space selects without opening, Enter focuses item panel, Escape restores row", async (t) => {
  const { api, baseUrl, page, items } = await startWithWorkItems(t, 16);
  await api("POST", "/api/items", {
    title: "Subtask one",
    spaceId: items[0].spaceId,
    parentId: items[0].id,
  });
  await api("POST", "/api/items", {
    title: "Subtask two",
    spaceId: items[0].spaceId,
    parentId: items[0].id,
  });

  await page.goto(`${baseUrl}/s/work?view=list`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Task 16", exact: true }).waitFor();

  const panel = page.getByRole("complementary", { name: "Item", exact: true });

  // 1. J moves real DOM focus to Task 1's title button; Tab stays inside Task 1's row (not sidebar)
  await page.keyboard.press("j");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Task 1");
  await page.keyboard.press("Tab");
  assert.equal(
    await page.evaluate(
      (id) =>
        document.activeElement?.closest("[data-kb-item-id]")?.getAttribute("data-kb-item-id") ===
        id,
      items[0].id,
    ),
    true,
  );
  await page.keyboard.press("Shift+Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Task 1");

  // 2. Space selects the row without clicking the title button or opening the item panel
  await page.keyboard.press("Space");
  await page.getByText("1 selected").waitFor();
  assert.equal(await panel.count(), 0);
  await page.keyboard.press("Space");
  await page.getByText("1 selected").waitFor({ state: "detached" });
  assert.equal(await panel.count(), 0);

  // 3. Enter opens ItemPanel and the very first Tab is inside the open item (not 111 Tabs away)
  await page.keyboard.press("Enter");
  await panel.waitFor();
  await panel.getByLabel("Item title").waitFor();
  await page.keyboard.press("Tab");
  assert.equal(
    await page.evaluate(() => Boolean(document.activeElement?.closest("[data-item-panel]"))),
    true,
  );

  // 4. Focus-loss spots inside the open item: Today, Add link -> Escape, open/delete subtasks
  const todayBtn = panel.getByRole("button", { name: "Today" });
  await todayBtn.focus();
  await page.keyboard.press("Enter");
  await todayBtn.waitFor({ state: "detached" });
  assert.equal(
    await page.evaluate(
      () =>
        document.activeElement !== document.body &&
        Boolean(document.activeElement?.closest("[data-item-panel]")),
    ),
    true,
  );

  const addLinkBtn = panel.getByRole("button", { name: "Add link" });
  await addLinkBtn.focus();
  await page.keyboard.press("Enter");
  await panel.getByLabel("Address").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
    "Add a link",
  );

  // Open a subtask -> focus lands cleanly inside subtask panel -> back to parent -> delete subtasks
  const subtaskOne = panel.getByRole("button", { name: "Subtask one", exact: true });
  await subtaskOne.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () =>
      document.querySelector('[data-item-panel] textarea[aria-label="Item title"]')?.value ===
      "Subtask one",
  );
  await page.keyboard.press("Tab");
  assert.equal(
    await page.evaluate(() => Boolean(document.activeElement?.closest("[data-item-panel]"))),
    true,
  );

  await panel.getByRole("button", { name: /Part of Task 1/ }).click();
  await page.waitForFunction(
    () =>
      document.querySelector('[data-item-panel] textarea[aria-label="Item title"]')?.value ===
      "Task 1",
  );

  const delSubtaskOne = panel.getByRole("button", { name: 'Delete "Subtask one"' });
  await delSubtaskOne.focus();
  await page.keyboard.press("Enter");
  await panel.getByRole("button", { name: "Subtask one", exact: true }).waitFor({
    state: "detached",
  });
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent?.trim()),
    "Subtask two",
  );

  // 5. Escape closes ItemPanel and returns focus cleanly to Task 1's row trigger
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
  assert.equal(
    await page.evaluate(
      (id) =>
        document.activeElement?.hasAttribute("data-kb-item-trigger") &&
        document.activeElement?.closest("[data-kb-item-id]")?.getAttribute("data-kb-item-id") ===
          id,
      items[0].id,
    ),
    true,
  );

  // 6. Finishing an item with its Complete circle keeps focus on the next row's Complete circle
  const finishFirst = page.getByRole("button", { name: 'Mark "Task 1" as complete' });
  await finishFirst.focus();
  await page.keyboard.press("Enter");
  await page.locator(`[data-row-id="${items[0].id}"]`).waitFor({ state: "detached" });
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
    'Mark "Task 2" as complete',
  );
});

test("long board column Shift+Tab reaches cards far below the screen without skipping", async (t) => {
  const { baseUrl, page } = await startWithWorkItems(t, 105);
  await page.goto(`${baseUrl}/s/work?view=kanban`, { waitUntil: "networkidle" });
  await page.getByRole("region", { name: "Todo column" }).waitFor();

  // Focus the first button in the In Progress column (immediately after the long Todo column)
  const nextColBtn = page.getByRole("button", { name: "Collapse In Progress column" });
  await nextColBtn.focus();
  await page.keyboard.press("Shift+Tab");

  // Must land on the last card in Todo (Task 105), NOT skip back to Task 40
  const landed = await page.evaluate(() => ({
    text: document.activeElement?.textContent?.trim(),
    tag: document.activeElement?.tagName,
    inTodo: Boolean(document.activeElement?.closest('section[aria-label="Todo column"]')),
  }));
  assert.equal(landed.inTodo, true);
  assert.equal(landed.tag, "BUTTON");
  assert.equal(landed.text, "Task 105");
});

test("New view + Escape, Today Plan the day, Page title Escape, and TipTap Escape+Tab exit", async (t) => {
  const { api, baseUrl, page } = await startWithWorkItems(t, 2);
  const { page: doc } = await api("POST", "/api/pages", {
    title: "Weekly notes",
    contentMd: "- First line\n- Second line",
  });

  // 1. New view -> Escape returns focus to New view button
  await page.goto(`${baseUrl}/views`, { waitUntil: "networkidle" });
  const newView = page.getByRole("button", { name: "New view" });
  await newView.focus();
  await page.keyboard.press("Enter");
  await page.getByLabel("View name").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "New view");

  // 2. Today -> Plan the day keeps focus on the next row's Add button
  await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Plan the day" }).click();
  const addFirst = page.getByRole("button", { name: 'Add "Task 1" to the plan' });
  await addFirst.waitFor();
  await addFirst.focus();
  await page.keyboard.press("Enter");
  await addFirst.waitFor({ state: "detached" });
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
    'Add "Task 2" to the plan',
  );

  // 3. Pages: Escape in title stays on a control, and Escape then Tab / Shift+Tab leaves a list cleanly
  await page.goto(`${baseUrl}/pages?page=${doc.id}`, { waitUntil: "networkidle" });
  const titleInput = page.getByRole("textbox", { name: "Page title" });
  await titleInput.waitFor();
  await titleInput.focus();
  await page.keyboard.type(" temporary");
  await page.keyboard.press("Escape");
  assert.equal(await titleInput.inputValue(), "Weekly notes");
  assert.equal(await page.evaluate(() => document.activeElement !== document.body), true);
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
    "Keep in the sidebar",
  );

  // Inside the TipTap list: Escape then Shift+Tab leaves the editor without modifying the list
  const editor = page.locator(".ProseMirror");
  await editor.getByText("Second line").click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await page.evaluate(() => !document.activeElement?.closest(".ProseMirror")), true);

  // Inside the TipTap list: Escape then Tab also leaves the editor without indenting the list
  await editor.getByText("Second line").click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => !document.activeElement?.closest(".ProseMirror")), true);

  const savedPage = (await api("GET", `/api/pages/${doc.id}`)).page;
  assert.equal(savedPage.contentMd, "- First line\n- Second line");

  // Shortcuts dialog documents Escape then Tab to leave the text editor
  await page.keyboard.press("?");
  const shortcuts = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await shortcuts.getByText("Leave the text editor").waitFor();
});
