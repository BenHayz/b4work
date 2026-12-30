import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "./support/app.mjs";
import { chooseFilters, pickFromRowMenu, shows, waitUntil } from "./support/lists.mjs";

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

test("moving items to the same status assigns distinct positions, persists ?view=kanban, and drags downward", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);

  await page.goto(`${baseUrl}/s/work?view=list`, { waitUntil: "networkidle" });
  await page.getByLabel("Add item to Work").fill("Task Alpha");
  await page.getByRole("button", { name: "Add item", exact: true }).click();
  await page.getByRole("button", { name: "Task Alpha", exact: true }).waitFor();
  await page.getByLabel("Add item to Work").fill("Task Beta");
  await page.getByRole("button", { name: "Add item", exact: true }).click();
  await page.getByRole("button", { name: "Task Beta", exact: true }).waitFor();

  for (const title of ["Task Alpha", "Task Beta"]) {
    await pickFromRowMenu(page, title, "In Progress");
    await page.getByText(`Moved "${title}" to In Progress`).waitFor();
  }
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await page.waitForURL("**/s/work?view=kanban");
  await page.getByRole("button", { name: 'Drag "Task Alpha"' }).waitFor();
  await page.getByRole("button", { name: 'Drag "Task Beta"' }).waitFor();
  const { items } = await api("GET", "/api/items");
  const alpha = items.find((i) => i.title === "Task Alpha");
  const beta = items.find((i) => i.title === "Task Beta");
  assert.notEqual(
    alpha.position,
    beta.position,
    "Items moved to same status must have distinct positions",
  );

  // ?view=kanban persists on reload, and collapsing empty columns persists too
  await page.reload({ waitUntil: "networkidle" });
  await shows(() => page.url().includes("view=kanban"), true);
  const collapseEmptyBtn = page.getByRole("button", { name: "Collapse empty" });
  if (await collapseEmptyBtn.isVisible().catch(() => false)) {
    await collapseEmptyBtn.click();
    await page.reload({ waitUntil: "networkidle" });
    await shows(async () => (await page.locator('[data-collapsed="true"]').count()) >= 1, true);
    await page.getByRole("button", { name: "Expand all" }).click();
  }

  // Same-column downward drag in Todo column
  const { item: kbTop } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "Kanban Down Top",
    statusId: workSpace.statuses[0].id,
  });
  const { item: kbBottom } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "Kanban Down Bottom",
    statusId: workSpace.statuses[0].id,
  });
  await page.reload({ waitUntil: "networkidle" });

  const topDragHandle = page.getByRole("button", { name: 'Drag "Kanban Down Top"' });
  const bottomCard = page.locator(`[data-card-id="${kbBottom.id}"]`);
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
  await page.waitForTimeout(80);
  await page.mouse.up();

  await waitUntil(
    async () => {
      const [tItem, bItem] = await Promise.all([
        api("GET", `/api/items/${kbTop.id}`),
        api("GET", `/api/items/${kbBottom.id}`),
      ]);
      return [tItem.item.position, bItem.item.position];
    },
    ([topPos, botPos]) => topPos > botPos,
  );
});

test("Kanban drops onto collapsed rails, column headers, and below last card, plus deleting saved view resets filters", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const { space, statuses } = await api("POST", "/api/spaces", {
    name: "Kanban Drops",
    template: "project",
  });
  const todo = statuses.find((s) => s.group === "todo");
  const inProg = statuses.find((s) => s.group === "in_progress");
  assert.ok(todo && inProg);

  // 1. Collapsed 44px rail drop lands in In Progress
  const { item: railCard } = await api("POST", "/api/items", {
    spaceId: space.id,
    title: "v115 Rail Drop Card",
    statusId: todo.id,
  });
  await page.goto(`${baseUrl}/s/${space.slug}?view=kanban`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: `Collapse ${inProg.name} column` }).click();
  const inProgRail = page.locator(`section[data-status-id="${inProg.id}"][data-collapsed="true"]`);
  await inProgRail.waitFor();
  const cardLoc = page.getByRole("button", { name: 'Drag "v115 Rail Drop Card"' });
  await cardLoc.waitFor();
  const cardBox = await cardLoc.boundingBox();
  const railBox = await inProgRail.boundingBox();
  assert.ok(cardBox && railBox);
  await page.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    railBox.x + railBox.width / 2,
    Math.max(
      railBox.y + 32,
      Math.min(cardBox.y + cardBox.height / 2, railBox.y + railBox.height - 32),
    ),
    { steps: 14 },
  );
  await page.waitForTimeout(80);
  await page.mouse.up();
  await shows(async () => (await api("GET", `/api/items/${railCard.id}`)).item.statusId, inProg.id);
  await page.getByRole("button", { name: "Expand all" }).click();

  // 2. Column header drop inserts FIRST
  await api("POST", "/api/items", { spaceId: space.id, title: "Order B", statusId: inProg.id });
  const { item: cardTop } = await api("POST", "/api/items", {
    spaceId: space.id,
    title: "Order Top",
    statusId: todo.id,
  });
  await page.reload({ waitUntil: "networkidle" });
  const topHandle = page.getByRole("button", { name: 'Drag "Order Top"' });
  const inProgHeader = page.locator(`section[data-status-id="${inProg.id}"] header`);
  await topHandle.waitFor();
  await inProgHeader.waitFor();
  const thBox = await topHandle.boundingBox();
  const ihBox = await inProgHeader.boundingBox();
  assert.ok(thBox && ihBox);
  await page.mouse.move(thBox.x + thBox.width / 2, thBox.y + thBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(ihBox.x + ihBox.width / 2, ihBox.y + ihBox.height / 2, { steps: 14 });
  await page.waitForTimeout(80);
  await page.mouse.up();
  await shows(async () => {
    const { items } = await api("GET", `/api/items?spaceId=${space.id}`);
    return items
      .filter((i) => i.statusId === inProg.id)
      .sort((a, b) => (a.position < b.position ? -1 : 1))[0]?.id;
  }, cardTop.id);

  // 3. Cross-column drop below last card appends at BOTTOM, and deleting active saved view resets filters
  const { space: kbSpace, statuses: kbStatuses } = await api("POST", "/api/spaces", {
    name: "Kanban Bottom Drop Lab",
    template: "project",
  });
  const todoSt = kbStatuses.find((s) => s.name === "Todo");
  const progSt = kbStatuses.find((s) => s.name === "In Progress");
  await api("POST", "/api/items", {
    spaceId: kbSpace.id,
    statusId: todoSt.id,
    title: "KB Card Top",
    priority: "high",
  });
  await api("POST", "/api/items", {
    spaceId: kbSpace.id,
    statusId: todoSt.id,
    title: "KB Card Second",
    priority: "low",
  });
  await api("POST", "/api/items", {
    spaceId: kbSpace.id,
    statusId: progSt.id,
    title: "KB Card Incoming",
    priority: "high",
  });
  await api("POST", "/api/items", {
    spaceId: kbSpace.id,
    statusId: progSt.id,
    title: "KB Spacer 1",
  });
  await api("POST", "/api/items", {
    spaceId: kbSpace.id,
    statusId: progSt.id,
    title: "KB Spacer 2",
  });

  await page.goto(`${baseUrl}/s/${kbSpace.slug}?view=kanban`, { waitUntil: "networkidle" });
  const dragSrc = page.getByRole("button", { name: 'Drag "KB Card Incoming"' });
  const secondCardDiv = page
    .locator(`section[data-status-id="${todoSt.id}"] [data-card-id]`)
    .nth(1);
  const todoColLoc = page.locator(`section[data-status-id="${todoSt.id}"]`);
  await dragSrc.waitFor();
  await secondCardDiv.waitFor();
  const srcBox = await dragSrc.boundingBox();
  const secondBox = await secondCardDiv.boundingBox();
  const colBox = await todoColLoc.boundingBox();
  assert.ok(srcBox && secondBox && colBox);
  const kbTargetY = Math.min(colBox.y + colBox.height - 12, secondBox.y + secondBox.height + 45);
  assert.ok(kbTargetY > secondBox.y + secondBox.height);
  await page.mouse.move(srcBox.x + srcBox.width / 2, srcBox.y + srcBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(srcBox.x + srcBox.width / 2 + 12, srcBox.y + srcBox.height / 2, {
    steps: 4,
  });
  await page.mouse.move(colBox.x + colBox.width / 2, kbTargetY, { steps: 12 });
  await page.waitForTimeout(80);
  await page.mouse.up();

  await shows(async () => {
    const { items } = await api("GET", `/api/items?spaceId=${kbSpace.id}&includeCompleted=true`);
    return items
      .filter((i) => i.statusId === todoSt.id)
      .sort((a, b) => (a.position < b.position ? -1 : 1))
      .map((i) => i.title);
  }, ["KB Card Top", "KB Card Second", "KB Card Incoming"]);

  await page.getByRole("button", { name: "Table", exact: true }).click();
  await chooseFilters(page, "High");
  await page.getByRole("button", { name: "Save view" }).click();
  await page.getByLabel("Name of the view").fill("High Only");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: "High Only", exact: true }).waitFor();
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await page.getByText("KB Card Top").waitFor();
  await shows(() => page.getByText("KB Card Second").count(), 0);
  await page.getByRole("button", { name: 'Delete saved view "High Only"' }).click();
  await page.getByText("KB Card Second").waitFor();
});

test("Table inline edits, due dates, saved views across Table/Board, and Field columns popover", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);
  const { item: alpha } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "Task Alpha",
  });
  await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "Conflict Guard Item",
    priority: "low",
  });
  const { item: urgentItem } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "Audit launch notes",
    priority: "urgent",
  });
  for (let n = 1; n <= 5; n += 1) {
    await api("POST", `/api/spaces/${workSpace.space.id}/fields`, {
      key: `v09_col_${n}`,
      label: `v09 Col ${n}`,
      type: "text",
    });
  }

  await page.goto(`${baseUrl}/s/work?view=table`, { waitUntil: "networkidle" });
  await page.waitForSelector("table");

  // Rapid serialized edits (no 409) + schedule & due date fields
  const prioSel = page.getByLabel('Table priority for "Task Alpha"');
  const waitSel = page.getByLabel('Table waiting for "Task Alpha"');
  await prioSel.selectOption("high");
  await waitSel.selectOption("agent");
  await waitUntil(
    async () => (await api("GET", `/api/items/${alpha.id}`)).item,
    (item) => item.priority === "high" && item.waitingOn === "agent",
  );
  await shows(() => prioSel.inputValue(), "high");
  await shows(() => waitSel.inputValue(), "agent");

  const schedInput = page.getByLabel('Table schedule for "Task Alpha"');
  await schedInput.fill("2026-12-25");
  await schedInput.blur();
  await shows(
    async () => (await api("GET", `/api/items/${alpha.id}`)).item.scheduledFor,
    "2026-12-25",
  );

  const dueField = page.getByLabel('Table due date for "Audit launch notes"');
  await dueField.focus();
  await dueField.fill("2026-12-30");
  await page.keyboard.press("Enter");
  await shows(
    async () => (await api("GET", `/api/items/${urgentItem.id}`)).item.dueAt?.slice(0, 10),
    "2026-12-30",
  );

  // Field columns popover shows 5th custom field column
  await page.getByRole("button", { name: /^Fields \(/ }).click();
  await page.getByRole("dialog", { name: "Field columns" }).getByLabel("v09 Col 5").click();
  await page.getByRole("columnheader", { name: "v09 Col 5" }).waitFor();
  await page.keyboard.press("Escape");

  // Saved views persist across reloads and across Table -> Board switches
  await chooseFilters(page, "Urgent");
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  await page.getByLabel("Name of the view").fill("Urgent Focus");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText('Saved view "Urgent Focus"').waitFor();
  const savedViews = page.getByRole("group", { name: "Saved views" });
  await savedViews.getByRole("button", { name: "All", exact: true }).click();
  await page.getByText("Conflict Guard Item").waitFor();
  await page.reload({ waitUntil: "networkidle" });
  await savedViews.getByRole("button", { name: "Urgent Focus", exact: true }).click();
  await page.getByText("Audit launch notes").waitFor();
  await shows(() => page.getByText("Conflict Guard Item").count(), 0);
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await page.waitForURL(/view=kanban/);
  await shows(
    () =>
      savedViews
        .getByRole("button", { name: "Urgent Focus", exact: true })
        .getAttribute("aria-pressed"),
    "true",
  );
});

test("subtasks, inline expand, duplicate + Undo, recurring auto-spawn, and skip without notes race", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);
  const todayKey = getTodayKey();

  // Subtasks progress, cascade delete + 1-click Undo, and weekly recurring auto-spawn
  await page.goto(`${baseUrl}/s/work?view=list`, { waitUntil: "networkidle" });
  await page.getByLabel("Add item to Work").fill("Launch v0.2");
  await page.getByRole("button", { name: "Add item", exact: true }).click();
  await page.getByRole("button", { name: "Launch v0.2", exact: true }).click();
  await page.getByRole("button", { name: "Add subtask" }).click();
  await page.getByRole("textbox", { name: "Add subtask to Launch v0.2" }).fill("Verify MCP server");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Verify MCP server", exact: true }).waitFor();
  await page.getByRole("button", { name: 'Mark "Verify MCP server" as complete' }).click();
  await page.getByText("1 of 1 done").waitFor();

  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByText(/and 1 subtask/).waitFor();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await page.getByRole("button", { name: "Launch v0.2", exact: true }).waitFor();

  await page.getByRole("button", { name: "Launch v0.2", exact: true }).click();
  const launchPanel = page.getByRole("complementary", { name: "Item", exact: true });
  await launchPanel.getByRole("button", { name: "Add repeat" }).click();
  await launchPanel.getByLabel("Repeat", { exact: true }).selectOption("1 weekly");
  await waitUntil(
    async () => (await api("GET", "/api/items?titleContains=Launch+v0.2")).items[0],
    (item) => item?.repeatRule?.frequency === "weekly",
  );
  await launchPanel.getByRole("button", { name: 'Mark "Launch v0.2" as complete' }).click();
  await shows(
    async () =>
      (await api("GET", "/api/items")).items.filter((i) => i.title === "Launch v0.2").length,
    2,
  );
  await page.keyboard.press("Escape");

  // Inline expandable subtask checklist, atomic Duplicate + Undo, and Snooze popover on Today
  const { item: v08Parent } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v08 Launch Task",
    scheduledFor: todayKey,
  });
  await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    parentId: v08Parent.id,
    title: "v08 Sub A",
  });
  await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    parentId: v08Parent.id,
    title: "v08 Sub B",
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

  await page.getByRole("button", { name: "v08 Launch Task", exact: true }).click();
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Duplicate" }).click();
  const duplicated = page.getByRole("status").filter({ hasText: 'Duplicated "v08 Launch Task"' });
  await duplicated.getByRole("button", { name: "Undo" }).click();
  await page.getByRole("button", { name: "Close the item" }).click();

  await page.getByRole("button", { name: 'Snooze "v08 Launch Task"' }).click();
  await page.getByRole("menuitem", { name: /^Next Monday/ }).click();
  await page.getByText(/^Scheduled "v08 Launch Task" for /).waitFor();

  // Notes edit + immediate Skip this time -> no conflict, both notes and skipped date persisted
  const { item: raceRec } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "Race Skip Item",
    description: "Initial note",
    scheduledFor: todayKey,
    repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
  });
  await page.goto(`${baseUrl}/s/work?view=list`, { waitUntil: "networkidle" });
  await page.getByText("Race Skip Item").first().click();
  await page.getByRole("button", { name: "Edit notes" }).click();
  await page
    .getByRole("textbox", { name: "Notes" })
    .fill("Initial note + unsaved edit before skip");
  await page.getByRole("button", { name: /^Skip this time/ }).click();
  await page.getByText('Skipped "Race Skip Item" until ').waitFor();
  await waitUntil(
    async () => (await api("GET", `/api/items/${raceRec.id}`)).item,
    (item) =>
      item.description === "Initial note + unsaved edit before skip" &&
      item.scheduledFor !== todayKey &&
      item.completedAt === null,
  );
  assert.equal(
    await page.getByRole("alert").count(),
    0,
    "Skipping right after editing the notes is no conflict",
  );
});

test("bulk multi-select in List, Intake, and Later clears waitingOn='date' and undoes atomically", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);
  const todayKey = getTodayKey();
  const readItem = async (id) => (await api("GET", `/api/items/${id}`)).item;

  // Shift+click bulk priority in Space List + Undo
  const { item: bulkA } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "Bulk Alpha",
    priority: "low",
  });
  const { item: bulkB } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "Bulk Beta",
    priority: "low",
  });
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
  const bulkToast = page.getByRole("status").filter({ hasText: /Set priority to urgent/ });
  await bulkToast.waitFor();
  for (const item of [bulkA, bulkB]) {
    await shows(async () => (await readItem(item.id)).priority, "urgent");
  }
  await bulkToast.getByRole("button", { name: "Undo", exact: true }).click();
  for (const item of [bulkA, bulkB]) {
    await shows(async () => (await readItem(item.id)).priority, "low");
  }

  // Intake bulk triage -> Today
  await api("POST", "/api/items", { title: "v11 Intake Bulk A", type: "intake", spaceId: null });
  await api("POST", "/api/items", { title: "v11 Intake Bulk B", type: "intake", spaceId: null });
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

  // Intake Later bulk Schedule Today clears waitingOn="date" and mixed Later bulk Undo reverts all
  const { item: laterSpace } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v115 Later Space Bulk Item",
    waitingOn: "date",
    scheduledFor: null,
  });
  const { item: mixDate } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v115 Mix Date",
    waitingOn: "date",
    scheduledFor: null,
  });
  const { item: mixSecond } = await api("POST", "/api/items", {
    spaceId: null,
    type: "task",
    title: "v115 Mix Personal Later",
    waitingOn: "date",
    scheduledFor: null,
  });
  await page.reload({ waitUntil: "networkidle" });
  await page.getByRole("button", { name: /Later \(\d+\)/i }).click();
  await page.getByLabel('Select "v115 Later Space Bulk Item"').click();
  await page.getByRole("button", { name: "Bulk set schedule" }).click();
  await page
    .getByRole("listbox", { name: "Bulk set schedule" })
    .getByRole("option", { name: "Today" })
    .click();
  await page.getByText("Scheduled for today (1 item)").waitFor();
  await waitUntil(
    () => readItem(laterSpace.id),
    (item) => item.scheduledFor === todayKey && item.waitingOn === null,
  );

  await page.getByLabel('Select "v115 Mix Date"').click();
  await page.getByLabel('Select "v115 Mix Personal Later"').click();
  await page.getByRole("button", { name: "Bulk set schedule" }).click();
  await page
    .getByRole("listbox", { name: "Bulk set schedule" })
    .getByRole("option", { name: "Today" })
    .click();
  const mixToast = page.getByRole("status").filter({ hasText: "Scheduled for today (2 items)" });
  await mixToast.waitFor();
  await mixToast.getByRole("button", { name: "Undo" }).click();
  for (const item of [mixDate, mixSecond]) {
    await waitUntil(
      () => readItem(item.id),
      ({ scheduledFor, waitingOn }) => scheduledFor === null && waitingOn === item.waitingOn,
    );
  }
});
