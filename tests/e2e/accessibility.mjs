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

test("browser larger text (200%): badges scale proportionally, calendar entries and habit squares grow without clipping", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const { spaces } = await api("GET", "/api/bootstrap");
  const { space, statuses } = spaces.find((s) => s.space.slug === "work");
  const todoId = statuses.find((s) => s.group === "todo")?.id;
  const { label } = await api("POST", "/api/labels", {
    spaceId: space.id,
    name: "Release",
    color: "#346bf1",
  });

  const todayKey = "2026-12-22";
  await api("POST", "/api/items", {
    spaceId: space.id,
    statusId: todoId,
    title: "Invite people to the autumn launch party",
    priority: "urgent",
    scheduledFor: todayKey,
    dueAt: `${todayKey}T23:59:59.000Z`,
    labelIds: [label.id],
    waitingOn: "me",
    waitingNote: "Confirm guest list",
  });
  await api("POST", "/api/items", {
    spaceId: space.id,
    statusId: todoId,
    title: "Confirm catering order",
    scheduledFor: todayKey,
  });
  await api("POST", "/api/items", {
    spaceId: space.id,
    statusId: todoId,
    title: "Print venue signs",
    scheduledFor: todayKey,
  });
  await api("POST", "/api/habits", {
    title: "Go for a walk",
    targetPerWeek: 5,
  });

  const setRootFontSize = async (value) => {
    await page.evaluate(async (size) => {
      document.documentElement.style.fontSize = size;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }, value);
  };

  const measure = (locator) =>
    locator.evaluate((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        fontSize: Number.parseFloat(style.fontSize),
        height: rect.height,
        width: rect.width,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
    });

  const assertNoPageOverflow = async (labelName) => {
    const overflow = await page.evaluate(() => {
      const doc = document.documentElement;
      const main = document.querySelector("main");
      return {
        docOverflow: doc.scrollWidth - doc.clientWidth,
        mainOverflow: main ? main.scrollWidth - main.clientWidth : 0,
      };
    });
    assert.ok(
      overflow.docOverflow <= 2,
      `${labelName}: document overflowed horizontally by ${overflow.docOverflow}px`,
    );
    assert.ok(
      overflow.mainOverflow <= 2,
      `${labelName}: main overflowed horizontally by ${overflow.mainOverflow}px`,
    );
  };

  // 1. Today: badges, labels, sidebar numbers, and keyboard keys scale proportionally at 200%
  await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
  const planSection = page.locator("section", { hasText: "Plan for today" });
  const inviteRow = planSection.locator("[data-row-id]", {
    hasText: "Invite people to the autumn launch party",
  });
  await inviteRow.waitFor();

  const todayTargets = {
    priority: inviteRow.getByText(/^urgent$/i),
    due: inviteRow.getByText("Due today", { exact: true }),
    label: inviteRow.getByText("Release", { exact: true }).locator(".."),
    space: inviteRow.getByText("Work", { exact: true }).locator("../.."),
    key: page.locator("aside kbd").first(),
    navBadge: page.locator("aside nav a span.tabular-nums").first(),
  };

  const at100 = {};
  for (const [name, locator] of Object.entries(todayTargets)) {
    at100[name] = await measure(locator);
    assert.ok(
      at100[name].fontSize >= 11,
      `Today ${name} fontSize at 100% should be >= 11px, got ${at100[name].fontSize}px`,
    );
  }

  await setRootFontSize("200%");
  for (const [name, locator] of Object.entries(todayTargets)) {
    const scaled = await measure(locator);
    assert.ok(
      scaled.fontSize >= at100[name].fontSize * 1.8,
      `Today ${name} fontSize should roughly double at 200% (${at100[name].fontSize}px -> ${scaled.fontSize}px)`,
    );
    assert.ok(
      scaled.height >= at100[name].height * 1.6,
      `Today ${name} height should grow proportionally at 200% (${at100[name].height}px -> ${scaled.height}px)`,
    );
    assert.ok(
      scaled.scrollHeight <= scaled.clientHeight + 2,
      `Today ${name} is vertically clipped (${scaled.scrollHeight}px > ${scaled.clientHeight}px)`,
    );
  }
  await assertNoPageOverflow("Today at 200%");

  // 2. Calendar Month: with sidebar collapsed so the 7-column month grid stays open, entries grow cleanly
  await setRootFontSize("");
  await page.goto(`${baseUrl}/calendar`, { waitUntil: "networkidle" });
  await page.getByRole("heading", { name: "December 2026" }).waitFor();
  await page.getByRole("button", { name: "Collapse sidebar" }).click();

  const monthEntry = page
    .locator(`[data-date-key="${todayKey}"] [data-entry]`, {
      hasText: "Invite people to the autumn launch party",
    })
    .first();
  const plainMonthEntry = page
    .locator(`[data-date-key="${todayKey}"] [data-entry]`, {
      hasText: "Confirm catering order",
    })
    .first();
  await monthEntry.waitFor();
  await plainMonthEntry.waitFor();
  const monthEntryBtn = monthEntry.locator("button[data-item-trigger]");
  const plainEntryBtn = plainMonthEntry.locator("button[data-item-trigger]");

  const entryAt100 = await measure(monthEntry);
  const entryBtnAt100 = await measure(monthEntryBtn);

  await setRootFontSize("200%");
  await monthEntry.waitFor();
  const entryAt200 = await measure(monthEntry);
  const entryBtnAt200 = await measure(monthEntryBtn);
  const plainEntryBtnAt200 = await measure(plainEntryBtn);

  assert.ok(
    entryBtnAt200.fontSize >= entryBtnAt100.fontSize * 1.8,
    `Calendar entry fontSize should double at 200% (${entryBtnAt100.fontSize}px -> ${entryBtnAt200.fontSize}px)`,
  );
  assert.ok(
    entryAt200.height >= entryAt100.height * 1.6,
    `Calendar entry height should grow with text at 200% (${entryAt100.height}px -> ${entryAt200.height}px)`,
  );
  assert.ok(
    entryAt200.scrollHeight <= entryAt200.clientHeight + 2,
    `Calendar entry box is vertically clipped (${entryAt200.scrollHeight}px > ${entryAt200.clientHeight}px)`,
  );
  assert.ok(
    entryBtnAt200.scrollHeight <= entryBtnAt200.clientHeight + 2,
    `Calendar entry text is vertically clipped (${entryBtnAt200.scrollHeight}px > ${entryBtnAt200.clientHeight}px)`,
  );
  assert.ok(
    plainEntryBtnAt200.width >= plainEntryBtnAt200.fontSize * 2.5,
    `Calendar entry title should not be crushed to one letter (width ${plainEntryBtnAt200.width}px at ${plainEntryBtnAt200.fontSize}px font)`,
  );
  await assertNoPageOverflow("Calendar month grid at 200%");

  // Re-expanding the sidebar at 200% switches Calendar cleanly to the readable day-list layout
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  await page
    .getByRole("region", { name: "Today" })
    .getByRole("button", { name: "Invite people to the autumn launch party", exact: true })
    .waitFor();
  await assertNoPageOverflow("Calendar narrow layout with sidebar at 200%");

  // 3. Habits: half-year squares and labels grow cleanly at 200% without horizontal overflow
  await setRootFontSize("");
  await page.goto(`${baseUrl}/habits`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Go for a walk", exact: true }).click();
  const habitSquare = page.locator('fieldset[aria-label="Day"] input[type="radio"]:checked');
  const habitWeekday = page
    .locator('fieldset[aria-label="Day"] > div')
    .first()
    .locator("span")
    .first();
  await habitSquare.waitFor();
  const squareAt100 = await measure(habitSquare);
  const weekdayAt100 = await measure(habitWeekday);
  assert.ok(
    weekdayAt100.fontSize >= 11,
    `Habit weekday label at 100% should be >= 11px, got ${weekdayAt100.fontSize}px`,
  );

  await setRootFontSize("200%");
  const squareAt200 = await measure(habitSquare);
  const weekdayAt200 = await measure(habitWeekday);
  assert.ok(
    squareAt200.height >= squareAt100.height * 1.8 && squareAt200.width >= squareAt100.width * 1.8,
    `Habit square should scale proportionally at 200% (${squareAt100.width}x${squareAt100.height} -> ${squareAt200.width}x${squareAt200.height})`,
  );
  assert.ok(
    weekdayAt200.fontSize >= weekdayAt100.fontSize * 1.8,
    `Habit weekday label should double at 200% (${weekdayAt100.fontSize}px -> ${weekdayAt200.fontSize}px)`,
  );
  await assertNoPageOverflow("Habits at 200%");

  // 4. Smoke check: Intake, Space List, Board, Metrics, and Settings stay free of horizontal page overflow at 200%
  for (const [name, path] of [
    ["Intake", "/intake"],
    ["Space List", "/s/work?view=list"],
    ["Space Board", "/s/work?view=kanban"],
    ["Metrics", "/metrics"],
    ["Settings", "/settings/general"],
  ]) {
    await page.goto(`${baseUrl}${path}`, { waitUntil: "networkidle" });
    await setRootFontSize("200%");
    await assertNoPageOverflow(`${name} at 200%`);
  }
});
