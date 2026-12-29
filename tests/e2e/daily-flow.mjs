import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { startApp, startServer } from "./support/app.mjs";
import { shows, waitUntil } from "./support/lists.mjs";

function getDaysAgoKey(daysAgo) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - daysAgo);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

async function getWorkSpace(api) {
  const boot = await api("GET", "/api/bootstrap");
  const work = boot.spaces.find((s) => s.space.slug === "work");
  assert.ok(work, "Expected work Space in bootstrap");
  return work;
}

test("spoofed Host on GET / returns 403 and leaks no auth cookie", async (t) => {
  const { port } = await startServer(t);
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
});

test("onboarding defaults to Simple and daily log flushes nested lists on navigation", async (t) => {
  const { api, baseUrl, page } = await startApp(t);

  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.getByRole("heading", { name: "Welcome to B4Work" }).waitFor();
  await shows(() => page.getByRole("radio", { name: /^Simple/ }).isChecked(), true);
  await page.getByRole("radio", { name: /^Everything/ }).check();
  await page.getByRole("button", { name: "Get started" }).click();
  await page.waitForURL("**/today");
  await page.getByText("Nothing planned for today yet.").waitFor();

  // Daily log: lazy-hydrate + Shift+Enter + indented `# note` + nested list + autosave on navigation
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

  // Navigate away immediately without clicking Save (tests flush-on-unmount)
  await page.getByRole("link", { name: /^Pages/ }).click();
  await page.waitForURL("**/pages");
  const todayKey = getDaysAgoKey(0);
  await waitUntil(
    async () => (await api("GET", `/api/pages?dateKey=${todayKey}&includeContent=true`)).pages[0],
    (log) =>
      Boolean(
        log?.contentMd.includes("Morning focus line") &&
          log.contentMd.includes("indented note") &&
          log.contentMd.includes("Nested child bullet"),
      ),
  );
  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".ProseMirror").waitFor();
  await shows(async () => {
    const text = await page.locator(".ProseMirror").innerText();
    return (
      text.includes("Morning focus line") &&
      text.includes("indented note") &&
      text.includes("Nested child bullet")
    );
  }, true);
  await shows(async () => (await page.locator(".ProseMirror ul ul").count()) >= 1, true);
});

test("item panel saves notes on Escape and rollover items move to Later", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });

  await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
  await page.getByLabel("Add something for today").fill("Review PR #42");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("button", { name: "Review PR #42", exact: true }).click();
  await page.getByRole("button", { name: "Add notes" }).click();
  await page.getByRole("textbox", { name: "Notes" }).fill("Needs benchmark verification");
  // Immediately press Escape without blurring: once for the notes, once for the panel
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  const panel = page.getByRole("complementary", { name: "Item", exact: true });
  await panel.waitFor({ state: "detached" });
  await waitUntil(
    async () => (await api("GET", "/api/items?titleContains=Review+PR+%2342")).items[0],
    (item) => item?.description === "Needs benchmark verification",
  );
  await page.getByRole("button", { name: "Review PR #42", exact: true }).click();
  await panel.getByText("Needs benchmark verification", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });

  // "Later" keeps what is left from earlier visible in Intake -> Later tab
  await api("POST", "/api/items", { title: "Call dentist", scheduledFor: getDaysAgoKey(1) });
  await page.reload({ waitUntil: "networkidle" });
  const leftovers = page.getByRole("region", { name: "Left from earlier" });
  await leftovers.getByRole("button", { name: 'Snooze "Call dentist"' }).click();
  await leftovers.getByRole("menuitem", { name: /^Later/ }).click();
  await leftovers.waitFor({ state: "detached" });
  await page.getByRole("link", { name: /^Intake/ }).click();
  await page.waitForURL("**/intake");
  await page.getByRole("button", { name: /Later \(1\)/ }).click();
  await page.getByRole("button", { name: "Call dentist", exact: true }).waitFor();
});

test("per-Space habits, bulk rollover cleanup, and daily log recap work together on Today", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const todayKey = getDaysAgoKey(0);
  await api("POST", "/api/pages/daily", { dateKey: todayKey, contentMd: "Morning focus line" });
  await api("POST", "/api/items", { title: "Review PR #42", scheduledFor: todayKey });
  for (const staleTitle of ["Old sprint cleanup", "Stale errands"]) {
    await api("POST", "/api/items", { title: staleTitle, scheduledFor: getDaysAgoKey(5) });
  }

  await page.goto(`${baseUrl}/settings/modules`, { waitUntil: "networkidle" });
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
  await page.getByText(/^1 of 6 days this week/).waitFor();

  await page.getByRole("link", { name: /^Today/ }).click();
  await page.waitForURL("**/today");
  const walk = page
    .getByRole("region", { name: "Habits" })
    .getByRole("button", { name: /20m walk/ });
  await walk.getByText(/^1 of \d$/).waitFor();
  await shows(() => walk.getAttribute("aria-pressed"), "true");

  // Clear everything left from earlier days in one go
  const leftovers = page.getByRole("region", { name: "Left from earlier" });
  await leftovers.getByText("Stale errands").waitFor();
  await leftovers.getByRole("button", { name: "More for everything from earlier" }).click();
  await leftovers.getByRole("menuitem", { name: "Move all to Later" }).click();
  await page.getByText("Moved 2 items to Later").waitFor();
  await leftovers.waitFor({ state: "detached" });

  // Draft a recap below what is already in the daily log
  await page.getByRole("button", { name: 'Mark "Review PR #42" as complete' }).click();
  await waitUntil(
    async () => (await api("GET", "/api/items?titleContains=Review+PR+%2342")).items[0],
    (item) => item?.completedAt !== null,
  );
  await page.getByRole("button", { name: "Draft a recap" }).click();
  await page.getByText("Added a recap of the day").waitFor();
  const dailyLog = page.getByRole("region", { name: "Daily log" });
  await shows(async () => {
    const text = await dailyLog.innerText();
    return (
      text.includes("Morning focus line") &&
      text.includes("Recap") &&
      text.includes("Review PR #42") &&
      text.includes("20m walk")
    );
  }, true);
});

test("quick capture, time-of-day drag with Undo, and planning tomorrow work cleanly", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);
  const todayKey = getDaysAgoKey(0);

  // Global `c` shortcut + natural-language Quick Capture (`#work tomorrow p1 @me`) + linked page
  await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
  await page.keyboard.press("c");
  const newItem = page.getByRole("combobox", { name: "Add an item" });
  await newItem.fill("Audit launch notes #work tomorrow p1 @me");
  await page.getByRole("option", { name: /^Add “Audit launch notes” to Work for/ }).click();
  await page.getByText(/Added [“"]Audit launch notes[”"] to Work/).waitFor();
  await page.keyboard.press("Escape");
  const smartList = await api("GET", `/api/items?spaceId=${workSpace.space.id}`);
  const smartItem = smartList.items.find((i) => i.title === "Audit launch notes");
  assert.ok(smartItem, "Expected smart-captured item in Work");
  assert.equal(smartItem.priority, "urgent");
  assert.equal(smartItem.waitingOn, "me");
  assert.equal(smartItem.scheduledFor, getDaysAgoKey(-1));

  await page.goto(`${baseUrl}/s/work?item=${smartItem.id}`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Add page" }).click();
  await page.waitForURL(/\/pages\?page=/);
  await shows(() => page.getByLabel("Page title").inputValue(), "Audit launch notes · Notes");

  // Quick Capture v2 (~45m @morning due:tomorrow) + Time of day drag + Undo + panel edit
  await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
  const todayInput = page.getByLabel("Add something for today");
  await todayInput.fill("v13 DayPlan Spec ~45m @morning due:tomorrow");
  await page.getByText("~45m", { exact: true }).waitFor();
  await page.getByText("In the morning", { exact: true }).waitFor();
  await page.getByText("Due: tomorrow", { exact: true }).waitFor();
  await todayInput.press("Enter");
  await page.getByText("v13 DayPlan Spec").first().waitFor();

  await page.getByRole("radio", { name: "Time of day" }).check();
  const morning = page.getByRole("region", { name: "Morning" });
  const afternoon = page.getByRole("region", { name: "Afternoon" });
  await morning.getByText("v13 DayPlan Spec").waitFor();

  const dpDragHandle = morning.getByRole("button", { name: 'Drag "v13 DayPlan Spec"' });
  await afternoon.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const dpBox = await dpDragHandle.boundingBox();
  const aftBox = await afternoon.boundingBox();
  assert.ok(dpBox && aftBox, "Expected drag handle in morning and afternoon region");
  await page.mouse.move(dpBox.x + dpBox.width / 2, dpBox.y + dpBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(aftBox.x + 200, aftBox.y + aftBox.height / 2, { steps: 14 });
  await page.waitForTimeout(80);
  await page.mouse.up();
  await afternoon.getByText("v13 DayPlan Spec").waitFor();
  const slotToast = page
    .getByRole("status")
    .filter({ hasText: 'Planned "v13 DayPlan Spec" for the afternoon' });
  await slotToast.waitFor();
  await page.waitForTimeout(100); // Right after a drop, clicks are briefly ignored
  await slotToast.getByRole("button", { name: "Undo" }).click();
  await morning.getByText("v13 DayPlan Spec").waitFor();

  await morning.getByText("v13 DayPlan Spec").click();
  const plannedPanel = page.getByRole("complementary", { name: "Item", exact: true });
  await shows(
    () => plannedPanel.getByRole("combobox", { name: "Time of day" }).inputValue(),
    "morning",
  );
  await plannedPanel.getByRole("combobox", { name: "Estimate" }).selectOption("60");
  await plannedPanel.getByRole("button", { name: "Close the item" }).click();
  await morning.getByTitle("Estimate").getByText("~1h").waitFor();
  await page.getByRole("radio", { name: "List", exact: true }).check();

  // Plan tomorrow from items without a day + Undo
  const { item: planItem } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v15 Plan Day Candidate",
    priority: "high",
  });
  await page.getByRole("button", { name: "Next day" }).click();
  await page.getByRole("button", { name: "Back to today" }).waitFor();
  await shows(() => page.url().includes("date="), true);
  await page.getByRole("button", { name: "Plan the day", exact: true }).click();
  await page.getByRole("radio", { name: "Time of day" }).check();
  await page.getByLabel("Search items without a day").fill("v15 Plan Day");
  await page.getByRole("button", { name: 'Plan "v15 Plan Day Candidate" for the morning' }).click();
  const planToast = page
    .getByRole("status")
    .filter({ hasText: 'Added "v15 Plan Day Candidate" to the plan' });
  await planToast.waitFor();
  await waitUntil(
    async () => (await api("GET", `/api/items/${planItem.id}`)).item,
    (item) => item.daySlot === "morning" && item.scheduledFor && item.scheduledFor !== todayKey,
  );
  await planToast.getByRole("button", { name: "Undo", exact: true }).click();
  await waitUntil(
    async () => (await api("GET", `/api/items/${planItem.id}`)).item,
    (item) => item.scheduledFor === null,
  );
  await page.getByRole("button", { name: "Back to today" }).click();
  await shows(() => !new URL(page.url()).searchParams.has("date"), true);
});

test("focus timer, manual focus time, and focus window complete with atomic Undo", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);
  const todayKey = getDaysAgoKey(0);

  // Start focus timer from Today, open window from sidebar, stop and save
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

  const eveningDraft = await api("GET", "/api/today/evening-draft");
  assert.ok(
    eveningDraft.draft.focusSummary.sessionCount >= 1 &&
      eveningDraft.draft.draftMd.includes("### Focus"),
    "The recap says how long someone focused",
  );

  // Add manual focus time
  await page.getByRole("button", { name: "Focus", exact: true }).click();
  await page.getByRole("menuitem", { name: "Add time by hand…" }).click();
  const addTime = page.getByRole("dialog", { name: "Add focus time" });
  await addTime.getByLabel("What did you focus on? (optional)").fill("E2E Deep Work");
  await addTime.getByLabel("Minutes").fill("30");
  await addTime.getByLabel("Note (optional)").fill("Zero distractions");
  await addTime.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByText("Added 30m of focus").waitFor();

  // Focus window of an item: +5 minutes, save & complete item, and 1-click Undo reverts both
  const { item: focusTask } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v15 Deep Focus Task",
    scheduledFor: todayKey,
  });
  await api("POST", "/api/focus/start", { itemId: focusTask.id, plannedMinutes: 25 });
  await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: /^Focus timer: v15 Deep Focus Task, / }).click();
  const focusDialog = page.getByRole("dialog", { name: "v15 Deep Focus Task" });
  await focusDialog.getByRole("button", { name: "+5 minutes" }).click();
  await focusDialog.getByText("30 minutes planned").waitFor();
  await focusDialog.getByRole("button", { name: "Save and complete item" }).click();
  const completeToast = page
    .getByRole("status")
    .filter({ hasText: /of focus and completed "v15 Deep Focus Task"/ });
  await completeToast.waitFor();
  await waitUntil(
    async () => (await api("GET", `/api/items/${focusTask.id}`)).item,
    (item) => item.completedAt !== null,
  );
  await completeToast.getByRole("button", { name: "Undo", exact: true }).click();
  await waitUntil(
    async () => (await api("GET", `/api/items/${focusTask.id}`)).item,
    (item) => item.completedAt === null,
  );
  await waitUntil(
    () => api("GET", `/api/focus?date=${todayKey}`),
    (focus) => Boolean(focus.active),
  );
});

test("due soon, overdue sidebar count, Snooze/Later/Done Undo, and repeating requests work cleanly", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const workSpace = await getWorkSpace(api);
  const todayKey = getDaysAgoKey(0);

  const { item: dueUnscheduled } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "v16 Unscheduled Due Today Task",
    dueAt: `${todayKey}T17:00:00.000Z`,
  });
  const { item: lateItem } = await api("POST", "/api/items", {
    spaceId: workSpace.space.id,
    title: "Late Weekly Report",
    dueAt: `${getDaysAgoKey(7)}T23:59:59.000Z`,
    repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
  });

  await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
  const dueSection = page.getByRole("region", { name: "Due soon" });
  await dueSection
    .getByRole("button", { name: 'Schedule "v16 Unscheduled Due Today Task" for today' })
    .click();
  await page.getByText('Scheduled "v16 Unscheduled Due Today Task" for today').waitFor();
  await shows(
    async () => (await api("GET", `/api/items/${dueUnscheduled.id}`)).item.scheduledFor,
    todayKey,
  );

  // Deadlines: counted in sidebar, cleared by Snooze, Later and Done, and restored by Undo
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
  await shows(async () => {
    const { items } = await api("GET", `/api/items?spaceId=${workSpace.space.id}&limit=200`);
    return items.filter((i) => i.title === "Late Weekly Report").map((i) => [i.id, i.completedAt]);
  }, [[lateItem.id, null]]);

  for (const [view, attr] of [
    ["list", "data-kb-item-id"],
    ["kanban", "data-card-id"],
  ]) {
    await page.goto(`${baseUrl}/s/${workSpace.space.slug}?view=${view}`, {
      waitUntil: "networkidle",
    });
    await page
      .locator(`[${attr}="${lateItem.id}"]`)
      .getByText(/^Overdue · /)
      .waitFor();
  }

  // Repeating requests: dated from the day the last one arrived
  const { space: records } = await api("POST", "/api/spaces", {
    name: "Records",
    template: "project",
  });
  for (const [label, type] of [
    ["Received", "date"],
    ["Days ahead", "number"],
    ["Wanted", "date"],
  ]) {
    await api("POST", `/api/spaces/${records.id}/fields`, { label, type });
  }
  const { item: request } = await api("POST", "/api/items", {
    spaceId: records.id,
    title: "County records",
    repeatRule: { frequency: "monthly", interval: 2, from: "scheduled" },
    fields: { days_ahead: 19 },
  });
  await api("PATCH", `/api/spaces/${records.id}`, {
    settings: { requests: { arrived: "received", leadDays: "days_ahead", target: "wanted" } },
  });
  const nextCard = page
    .locator(`[data-card-id]:not([data-card-id="${request.id}"])`)
    .filter({ hasText: "County records" });
  await page.goto(`${baseUrl}/s/${records.slug}?view=kanban&item=${request.id}`, {
    waitUntil: "networkidle",
  });
  await page
    .getByText(
      "If it arrives today, the next request is due Wed, Jan 13, 2027, for Mon, Feb 1, 2027.",
    )
    .waitFor();
  await page.getByLabel("Status", { exact: true }).selectOption("Done");
  await nextCard.getByText("Due Jan 13").waitFor();
  await nextCard.getByText("Every 2 months").waitFor();
  await shows(() => page.getByLabel("Received").inputValue(), "2026-12-22");

  await page.getByLabel("Received").fill("2026-11-30");
  await page.getByLabel("Received").press("Enter");
  await nextCard.getByText("Overdue · Dec 13").waitFor();
});

test("app restart with a tab open saves typed text and recovers missing lazy routes", async (t) => {
  const { api, baseUrl, page, startDaemon, stopDaemon } = await startApp(t, { preset: "life_os" });
  const { page: restartDoc } = await api("POST", "/api/pages", {
    spaceId: null,
    title: "Open During Update",
    contentMd: "Before",
  });

  // Block Habits asset before opening the tab so idle load-ahead cannot cache HabitsView
  const habitsFile = "**/assets/HabitsView-*.js";
  await page.route(habitsFile, (route) => route.fulfill({ status: 404, body: "Not found" }));
  await page.goto(`${baseUrl}/pages?page=${restartDoc.id}`, { waitUntil: "networkidle" });
  await page.getByText("Connecting…").waitFor({ state: "detached" });
  await page.locator(".ProseMirror").first().click();
  await page.keyboard.press("End");
  await stopDaemon();
  await page.keyboard.type(" and while restarting");
  await page.getByText("Reconnecting…").waitFor();
  await page.getByRole("button", { name: "Saving..." }).waitFor();
  await startDaemon();
  await page.getByRole("button", { name: /^Edited / }).waitFor();
  await page.getByText("Reconnecting…").waitFor({ state: "detached" });
  await shows(
    async () => (await api("GET", `/api/pages/${restartDoc.id}`)).page.contentMd,
    "Before and while restarting",
  );

  await page.getByRole("link", { name: /^Habits/ }).click();
  await page.getByRole("heading", { name: "Reload to open Habits" }).waitFor();
  await page.unroute(habitsFile);
  await page.getByRole("button", { name: "Reload", exact: true }).click();
  await page.getByRole("button", { name: "New habit" }).waitFor();
});
