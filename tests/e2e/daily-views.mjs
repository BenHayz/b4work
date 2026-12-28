import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "./support/app.mjs";
import { chooseFilters, shows } from "./support/lists.mjs";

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

test("colored labels, Intake keyboard triage, dependencies, pins, and Space item templates", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);

  // Colored labels + filter auto-attaches label on create + chip removal in Table
  await api("POST", "/api/labels", {
    spaceId: workSpace.space.id,
    name: "v05-bug",
    color: "#ef4444",
  });
  await page.goto(`${baseUrl}/s/work?view=list`, { waitUntil: "networkidle" });
  await chooseFilters(page, "v05-bug");
  await page.getByLabel("Add item to Work").fill("Labeled v05 Task");
  await page.getByRole("button", { name: "Add item", exact: true }).click();
  await page.getByText("Labeled v05 Task").waitFor();
  await page.getByRole("button", { name: "Table", exact: true }).click();
  await page.getByRole("button", { name: "Remove filter: Label" }).click();

  // Keyboard triage in Intake (`j` then `t` schedules for Today)
  await page.goto(`${baseUrl}/intake`, { waitUntil: "networkidle" });
  await page.getByLabel("Add something to Intake").fill("Keyboard Triage Target");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByText("Keyboard Triage Target").waitFor();
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await page.keyboard.press("j");
  await page.keyboard.press("t");
  await page.getByText(/Scheduled ".*" for Today/i).waitFor();

  // Dependencies ("Blocked By"), Pin/Unpin in sidebar, Without blocked filter, and Template + Undo
  const { item: prereq } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v06 Prereq Task",
  });
  await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v06 Dependent Task",
  });
  await page.goto(`${baseUrl}/s/work?view=list`, { waitUntil: "networkidle" });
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

  await depPanel.getByRole("button", { name: "Keep in the sidebar", pressed: false }).click();
  const navSidebar = page.getByRole("navigation", { name: "Workspace navigation" });
  await navSidebar.getByText("Pinned", { exact: true }).waitFor();
  await navSidebar.getByRole("button", { name: "v06 Dependent Task", exact: true }).waitFor();
  await depPanel.getByRole("button", { name: "Keep in the sidebar", pressed: true }).click();
  await shows(() => navSidebar.getByText("Pinned", { exact: true }).count(), 0);

  await depPanel.getByRole("button", { name: "Close the item" }).click();
  await page.getByText("Blocked (1)").first().waitFor();
  await chooseFilters(page, "Without blocked");
  await shows(() => page.getByText("v06 Dependent Task").count(), 0);
  await page.getByRole("button", { name: "Remove filter: Without blocked" }).click();
  await page.getByText("v06 Dependent Task").waitFor();

  await api("PATCH", `/api/items/${prereq.id}`, { completedAt: new Date().toISOString() });
  await page.reload({ waitUntil: "networkidle" });
  await page.getByText("v06 Dependent Task").waitFor();
  await shows(() => page.getByText("Blocked (1)").count(), 0);

  await api("POST", `/api/spaces/${workSpace.space.id}/item-templates`, {
    name: "v06 Release",
    title: "Ship v0.6 Release",
    subtasks: ["Run full verification", "Publish changelog"],
  });
  await page.reload({ waitUntil: "networkidle" });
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
});

test("cross-Space Views, pinned views, group/sort, Archive recovery, and panel archive", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);
  const todayKey = getTodayKey();

  const { item: prereq } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v07 Blocking Prereq",
    priority: "urgent",
    scheduledFor: todayKey,
  });
  await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v07 Waiting Dependent",
    priority: "high",
    blockedByIds: [prereq.id],
  });
  const { item: archTreasure } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v09 Archived Treasure",
  });
  await api("PATCH", `/api/items/${archTreasure.id}`, {
    archivedAt: new Date().toISOString(),
    expectedVersion: archTreasure.version,
  });
  const { item: bulkArch } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v13 Archived Restore Target",
    priority: "high",
  });
  await api("PATCH", `/api/items/${bulkArch.id}`, { archivedAt: new Date().toISOString() });

  await page.goto(`${baseUrl}/views`, { waitUntil: "networkidle" });
  await page.getByRole("heading", { name: "Views", exact: true }).waitFor();
  await page.getByText("v07 Blocking Prereq").waitFor();
  await page.getByText("Unblocks 1").first().waitFor();

  // Pin built-in view, test Group-By & Sort, create custom view
  await page.getByRole("button", { name: "Keep in the sidebar" }).click();
  const sidebarNav = page.locator("aside").first();
  const pinnedViewBtn = sidebarNav.getByRole("button", {
    name: "View High priority",
    exact: true,
  });
  await pinnedViewBtn.waitFor();
  await page.getByLabel("Group view items by").selectOption("space");
  await page.getByLabel("Sort view items by").selectOption("priority");

  await page.getByRole("button", { name: "Blocked", exact: true }).click();
  await page.getByText("v07 Waiting Dependent").waitFor();
  await page.getByRole("button", { name: "New view", exact: true }).click();
  await page.getByLabel("View name").fill("v07 Urgent Slice");
  await page.getByRole("button", { name: "Save view", exact: true }).click();
  await page.getByText('Created view "v07 Urgent Slice"').waitFor();

  // Archived lens: single restore in panel + bulk restore
  await page.getByRole("button", { name: "Archived", exact: true }).click();
  await page.getByText("v09 Archived Treasure").waitFor();
  await page.getByText("v09 Archived Treasure", { exact: true }).click();
  const archivedPanel = page.getByRole("complementary", { name: "Item", exact: true });
  await archivedPanel.getByText(/^Archived on /).waitFor();
  await archivedPanel.getByRole("button", { name: "Restore", exact: true }).click();
  await page.getByText('Restored "v09 Archived Treasure"').waitFor();
  await page.getByRole("button", { name: "Close the item" }).click();

  await page.getByLabel('Select "v13 Archived Restore Target"').click();
  await page
    .getByLabel("Bulk actions")
    .getByRole("button", { name: "Restore 1 selected items" })
    .click();
  await page.getByText(/Restored \(1 item\)/i).waitFor();
  await shows(async () => (await api("GET", `/api/items/${bulkArch.id}`)).item.archivedAt, null);

  await pinnedViewBtn.click();
  await page.waitForURL(
    (url) => url.pathname === "/views" && url.searchParams.get("view") === "builtin:high_priority",
  );

  // Deep-linking to a built-in view sets aria-pressed
  await page.goto(`${baseUrl}/views?view=builtin:due_soon`, { waitUntil: "networkidle" });
  await shows(
    () =>
      page
        .getByRole("button", { name: "Due in the next 7 days", exact: true })
        .getAttribute("aria-pressed"),
    "true",
  );

  // Space List Group-By + Board selection + Archiving clears waitingOn & waitingNote
  await page.goto(`${baseUrl}/s/${workSpace.space.slug}?view=list`, { waitUntil: "networkidle" });
  await page.getByLabel("Group by").selectOption("priority");
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await page.getByLabel('Select "v13 Archived Restore Target"').click();
  await page.getByLabel("Bulk actions").getByText("1 selected").waitFor();
  await page.getByRole("button", { name: "Clear selection" }).click();

  const { item: archHeader } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v10 Archive Target",
    waitingOn: "me",
    waitingNote: "Review me",
  });
  await page.goto(`${baseUrl}/today?item=${archHeader.id}`, { waitUntil: "networkidle" });
  await page.getByText(/· \d+ of \d+ done/).waitFor();
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  await page.getByText('Archived "v10 Archive Target"').waitFor();
  await shows(async () => {
    const { item } = await api("GET", `/api/items/${archHeader.id}`);
    return [Boolean(item.archivedAt), item.waitingOn, item.waitingNote];
  }, [true, null, null]);
});

test("global Cmd/Ctrl+Z and Shift+Z undo/redo respects inputs and guards double-redo", async (t) => {
  const { api, baseUrl, page, token } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);
  const { item: target } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v09 CmdZ Target",
  });
  const itemStatus = async () =>
    (
      await fetch(`${baseUrl}/api/items/${target.id}`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status;

  const modUndo = process.platform === "darwin" ? "Meta+z" : "Control+z";
  const modRedo = process.platform === "darwin" ? "Meta+Shift+z" : "Control+Shift+z";

  await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
  const quickInput = page.getByLabel("Add something for today");
  await quickInput.click();
  await page.keyboard.press(modUndo);
  await quickInput.blur();
  assert.equal(await itemStatus(), 200, "Cmd+Z inside input must NOT undo workspace items");

  await page.keyboard.press(modUndo);
  await page.getByText(/Undid:.*v09 CmdZ Target/i).waitFor();
  await shows(itemStatus, 404);

  await page.keyboard.press(modRedo);
  await page.getByText(/Redid:.*v09 CmdZ Target/i).waitFor();
  await shows(itemStatus, 200);

  await page.keyboard.press(modRedo);
  await page.getByText("Nothing to redo").waitFor();
  assert.equal(
    await itemStatus(),
    200,
    "Second Cmd+Shift+Z must NEVER silently revert redone item",
  );
});

test("Trash search, restore + Undo, and History entity filter with field diffs", async (t) => {
  const { api, baseUrl, page, token } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);
  const { item: trashItem } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v15 Deleted Task",
  });
  const { page: trashPage } = await api("POST", "/api/pages", {
    spaceId: workSpace.space.id,
    title: "v15 Deleted Spec",
    contentMd: "Recover me",
  });
  await api("DELETE", `/api/items/${trashItem.id}`);
  await api("DELETE", `/api/pages/${trashPage.id}`);
  const itemStatus = async () =>
    (
      await fetch(`${baseUrl}/api/items/${trashItem.id}`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status;

  await page.goto(`${baseUrl}/activity?section=trash`, { waitUntil: "networkidle" });
  const trash = page.getByRole("list", { name: "Trash" });
  await trash.getByText("v15 Deleted Task").waitFor();
  await trash.getByText("v15 Deleted Spec").waitFor();
  await page.getByLabel("Search the trash").fill("v15 Deleted Task");
  await trash.getByText("v15 Deleted Spec").waitFor({ state: "detached" });
  await trash.getByRole("button", { name: 'Restore "v15 Deleted Task"' }).click();
  const restoreToast = page.getByRole("status").filter({ hasText: 'Restored "v15 Deleted Task"' });
  await restoreToast.waitFor();
  await shows(itemStatus, 200);

  await restoreToast.getByRole("button", { name: "Undo", exact: true }).click();
  await shows(itemStatus, 404);

  // History filtered to pages shows renamed title diff
  const { page: renamed } = await api("POST", "/api/pages", {
    title: "v15 Source",
    contentMd: "Some text",
  });
  await api("PATCH", `/api/pages/${renamed.id}`, { title: "v15 Renamed Source" });
  await page.goto(`${baseUrl}/activity`, { waitUntil: "networkidle" });
  await page.getByLabel("What was changed").selectOption("page");
  await page.getByText("Title: v15 Source → v15 Renamed Source").waitFor();
  await page.getByText('Restored "v15 Deleted Task"').waitFor({ state: "detached" });
});

test("390px mobile layout has zero overflow across Backups, Space, Intake, Today, and Agents", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);
  await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v115 Mix Date",
    waitingOn: "date",
    scheduledFor: null,
  });

  // Backups create + verify dialog preview
  await page.goto(`${baseUrl}/settings/backups`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Back up now" }).click();
  await page.getByText("Backup saved").waitFor();
  await page
    .getByRole("button", { name: /^Restore the backup from / })
    .first()
    .click();
  const restoreDialog = page.getByRole("dialog", { name: /^Go back to / });
  await restoreDialog.getByText(/This backup has \d+ Spaces(,| and) \d+ item/).waitFor();
  await restoreDialog.getByRole("button", { name: "Cancel" }).click();
  await restoreDialog.waitFor({ state: "detached" });

  // 390px mobile checks
  await page.setViewportSize({ width: 390, height: 844 });
  await shows(async () => {
    const box = await page.locator("main").boundingBox();
    return Boolean(box && box.width >= 350);
  }, true);
  await page.getByRole("button", { name: "Open navigation menu" }).click();
  const closeNavBtn = page.getByRole("button", { name: "Close navigation", exact: true });
  await closeNavBtn.waitFor();
  await closeNavBtn.click();

  // Intake Later row width + Snooze menu stays inside 390x844 viewport
  await page.goto(`${baseUrl}/intake`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: /Later \(\d+\)/i }).click();
  const mobTitleBtn = page.getByRole("button", { name: "v115 Mix Date", exact: true });
  await mobTitleBtn.waitFor();
  const mobTitleBox = await mobTitleBtn.boundingBox();
  assert.ok(
    mobTitleBox && mobTitleBox.width >= 120,
    `Got narrow mobile title: ${mobTitleBox?.width}`,
  );
  await page.getByRole("button", { name: 'Snooze "v115 Mix Date"' }).click();
  const mobMenu = page.getByRole("menu", { name: 'Snooze "v115 Mix Date"' });
  await mobMenu.waitFor();
  const mobMenuBox = await mobMenu.boundingBox();
  assert.ok(
    mobMenuBox && mobMenuBox.x >= 0 && mobMenuBox.y >= 0 && mobMenuBox.y + mobMenuBox.height <= 844,
    `390px Snooze menu overflowed viewport: ${JSON.stringify(mobMenuBox)}`,
  );

  for (const route of [`/s/${workSpace.space.slug}?view=list`, "/today", "/agents"]) {
    await page.goto(`${baseUrl}${route}`, { waitUntil: "networkidle" });
    await shows(async () => {
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      return overflow <= 4;
    }, true);
  }
});
