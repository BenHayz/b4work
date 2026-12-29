import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "./support/app.mjs";

function utcTodayKey() {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

async function readStyles(locator) {
  return locator.evaluate((el) => {
    const s = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      outlineStyle: s.outlineStyle,
      outlineWidth: s.outlineWidth,
      outlineColor: s.outlineColor,
      backgroundColor: s.backgroundColor,
      color: s.color,
      borderTopStyle: s.borderTopStyle,
      borderTopWidth: s.borderTopWidth,
      borderBottomStyle: s.borderBottomStyle,
      borderBottomWidth: s.borderBottomWidth,
      borderBottomColor: s.borderBottomColor,
      display: s.display,
      x: rect.x,
      width: rect.width,
      height: rect.height,
    };
  });
}

function assertNoOutline(styles, label) {
  assert.ok(
    styles.outlineStyle === "none" || Number.parseFloat(styles.outlineWidth) === 0,
    `${label} should have no outline when unfocused, got ${styles.outlineWidth} ${styles.outlineStyle}`,
  );
}

function assertVisibleOutline(styles, label) {
  assert.ok(
    styles.outlineStyle !== "none" && Number.parseFloat(styles.outlineWidth) >= 2,
    `${label} should have a visible outline on keyboard focus, got ${styles.outlineWidth} ${styles.outlineStyle}`,
  );
}

test("forced colors (Windows high contrast): focus frames, active indicators, switches, and open vs done checks", async (t) => {
  const { api, baseUrl, page } = await startApp(t, {
    preset: "builder_pm",
    forcedColors: "active",
  });
  const todayKey = utcTodayKey();
  const { spaces } = await api("GET", "/api/bootstrap");
  const { space, statuses } = spaces.find((s) => s.space.slug === "work");
  const todoId = statuses.find((s) => s.group === "todo")?.id;
  const doneId = statuses.find((s) => s.group === "done")?.id;

  await api("POST", "/api/items", {
    spaceId: space.id,
    statusId: todoId,
    title: "Open task",
    scheduledFor: todayKey,
  });
  const { item: doneItem } = await api("POST", "/api/items", {
    spaceId: space.id,
    statusId: doneId,
    title: "Finished task",
    scheduledFor: todayKey,
  });
  await api("PATCH", `/api/items/${doneItem.id}`, {
    completedAt: new Date().toISOString(),
  });

  // 1. Today: unfocused links/buttons/inputs have NO outline; keyboard focus gets one;
  //    active sidebar link and SegmentedControl choice are visibly distinct;
  //    open item shows NO checkmark, completed item DOES.
  await page.goto(`${baseUrl}/today`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Open task", exact: true }).waitFor();

  assert.equal(
    await page.evaluate(() => window.matchMedia("(forced-colors: active)").matches),
    true,
    "forced-colors media query should be active",
  );

  const nav = page.getByRole("navigation", { name: "Workspace navigation" });
  const todayLink = nav.getByRole("link", { name: "Today" });
  const intakeLink = nav.getByRole("link", { name: "Intake" });
  const searchBtn = page.getByRole("button", { name: /Search or add an item/ });
  const planBtn = page.getByRole("button", { name: "Plan the day" });

  const todayNavStyles = await readStyles(todayLink);
  const intakeNavStyles = await readStyles(intakeLink);
  assertNoOutline(todayNavStyles, "unfocused Today nav link");
  assertNoOutline(intakeNavStyles, "unfocused Intake nav link");
  assertNoOutline(await readStyles(searchBtn), "unfocused sidebar search button");
  assertNoOutline(await readStyles(planBtn), "unfocused Plan the day button");

  // Active sidebar nav item is visibly distinct from inactive nav items
  assert.notEqual(
    todayNavStyles.backgroundColor,
    intakeNavStyles.backgroundColor,
    "active sidebar item should have a different background from inactive items in forced colors",
  );
  assert.notEqual(
    todayNavStyles.color,
    intakeNavStyles.color,
    "active sidebar item should have a different text color from inactive items in forced colors",
  );

  // Pressing Tab moves keyboard focus and draws a visible forced-colors outline on the focused control
  await page.keyboard.press("Tab");
  const focusedStyles = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return null;
    const s = getComputedStyle(el);
    return {
      tag: el.tagName,
      outlineStyle: s.outlineStyle,
      outlineWidth: s.outlineWidth,
    };
  });
  assert.ok(focusedStyles, "Tab should focus an interactive element");
  assertVisibleOutline(focusedStyles, `Tab-focused ${focusedStyles.tag}`);

  // SegmentedControl on Today ("List" vs "Time of day")
  const viewGroup = page.getByRole("group", { name: "Show the plan as" });
  const listLabel = viewGroup.locator("label", { hasText: "List" });
  const timeLabel = viewGroup.locator("label", { hasText: "Time of day" });
  const listBefore = await readStyles(listLabel);
  const timeBefore = await readStyles(timeLabel);
  assert.notEqual(
    listBefore.backgroundColor,
    timeBefore.backgroundColor,
    "selected SegmentedControl option should differ from unselected option in forced colors",
  );
  await viewGroup.getByRole("radio", { name: "Time of day" }).click();
  await page.waitForFunction(
    ([el, expected]) => getComputedStyle(el).backgroundColor === expected,
    [await timeLabel.elementHandle(), listBefore.backgroundColor],
  );
  const listAfter = await readStyles(listLabel);
  const timeAfter = await readStyles(timeLabel);
  assert.notEqual(timeAfter.backgroundColor, listAfter.backgroundColor);
  assert.equal(timeAfter.backgroundColor, listBefore.backgroundColor);

  // Open CompleteButton has NO visible checkmark SVG (even when hovered); completed item DOES
  const openComplete = page.getByRole("button", { name: 'Mark "Open task" as complete' });
  const openCheckSvg = openComplete.locator("svg");
  assertNoOutline(await readStyles(openComplete), "unfocused open CompleteButton");
  assert.equal(
    await openCheckSvg.isVisible(),
    false,
    "open item circle must not show a checkmark in forced colors",
  );
  await openComplete.hover();
  assert.equal(
    await openCheckSvg.isVisible(),
    false,
    "hovered open item circle must not paint a checkmark in forced colors",
  );

  // Open the item panel and verify its CompleteButton also hides the checkmark when open
  await page.getByRole("button", { name: "Open task", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Item", exact: true });
  await panel.waitFor();
  const panelOpenComplete = panel.getByRole("button", { name: 'Mark "Open task" as complete' });
  assert.equal(
    await panelOpenComplete.locator("svg").isVisible(),
    false,
    "open item panel CompleteButton must not show a checkmark in forced colors",
  );
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });

  // 2. Space tabs: only the active tab gets a bottom border; inactive tabs have none.
  //    Also verify completed vs open CompleteButton in the Space list.
  await page.goto(`${baseUrl}/s/work?view=list`, { waitUntil: "networkidle" });
  const tabBar = page.getByRole("group", { name: "Space views" });
  const listTab = tabBar.getByRole("button", { name: "List" });
  const boardTab = tabBar.getByRole("button", { name: "Board" });
  const overviewTab = tabBar.getByRole("button", { name: "Overview" });
  await listTab.waitFor();

  const listTabStyles = await readStyles(listTab);
  const boardTabStyles = await readStyles(boardTab);
  const overviewTabStyles = await readStyles(overviewTab);
  assertNoOutline(listTabStyles, "unfocused active Space tab");
  assertNoOutline(boardTabStyles, "unfocused inactive Space tab");
  assert.ok(
    listTabStyles.borderBottomStyle !== "none" &&
      Number.parseFloat(listTabStyles.borderBottomWidth) >= 2,
    `active Space tab should have a bottom border, got ${listTabStyles.borderBottomWidth} ${listTabStyles.borderBottomStyle}`,
  );
  assert.ok(
    boardTabStyles.borderBottomStyle === "none" ||
      Number.parseFloat(boardTabStyles.borderBottomWidth) === 0,
    `inactive Board tab should have no bottom border, got ${boardTabStyles.borderBottomWidth} ${boardTabStyles.borderBottomStyle}`,
  );
  assert.ok(
    overviewTabStyles.borderBottomStyle === "none" ||
      Number.parseFloat(overviewTabStyles.borderBottomWidth) === 0,
    `inactive Overview tab should have no bottom border, got ${overviewTabStyles.borderBottomWidth} ${overviewTabStyles.borderBottomStyle}`,
  );

  // Switch to Board tab and verify bottom border follows selection
  await boardTab.click();
  await tabBar.getByRole("button", { name: "Board", pressed: true }).waitFor();
  const boardTabActive = await readStyles(boardTab);
  const listTabInactive = await readStyles(listTab);
  assert.ok(Number.parseFloat(boardTabActive.borderBottomWidth) >= 2);
  assert.equal(Number.parseFloat(listTabInactive.borderBottomWidth), 0);

  // Back to List to compare open vs completed CompleteButton side by side
  await listTab.click();
  await tabBar.getByRole("button", { name: "List", pressed: true }).waitFor();
  await page.getByRole("button", { name: /^Done/ }).click();

  const spaceOpenBtn = page.getByRole("button", { name: 'Mark "Open task" as complete' });
  const spaceDoneBtn = page.getByRole("button", { name: 'Mark "Finished task" as incomplete' });
  await spaceOpenBtn.waitFor();
  await spaceDoneBtn.waitFor();
  assert.equal(await spaceOpenBtn.locator("svg").isVisible(), false);
  assert.equal(
    await spaceDoneBtn.locator("svg").isVisible(),
    true,
    "completed item circle must show its checkmark in forced colors",
  );
  const openCircleBg = (await readStyles(spaceOpenBtn.locator("span").first())).backgroundColor;
  const doneCircleBg = (await readStyles(spaceDoneBtn.locator("span").first())).backgroundColor;
  assert.notEqual(
    doneCircleBg,
    openCircleBg,
    "completed circle background should differ from open circle background in forced colors",
  );

  // 3. Calendar: unfocused day numbers have no frame, today's day number is clearly marked,
  //    and Month / Week segmented control distinguishes the active choice.
  await page.goto(`${baseUrl}/calendar`, { waitUntil: "networkidle" });
  const todayDayLink = page.locator('a[aria-current="date"]').first();
  await todayDayLink.waitFor();
  const otherDayLink = page.locator('td[data-date-key] a:not([aria-current="date"])').first();
  const todayDayStyles = await readStyles(todayDayLink);
  const otherDayStyles = await readStyles(otherDayLink);
  assertNoOutline(todayDayStyles, "unfocused today day link");
  assertNoOutline(otherDayStyles, "unfocused regular calendar day link");
  assert.notEqual(
    todayDayStyles.backgroundColor,
    otherDayStyles.backgroundColor,
    "today marker should differ from regular days in forced colors",
  );
  assert.ok(
    Number.parseFloat(todayDayStyles.borderTopWidth) >= 2 &&
      Number.parseFloat(otherDayStyles.borderTopWidth) === 0,
    "today marker should have a visible ring/border while regular days have none",
  );

  // Calendar open item CompleteButton also has no checkmark
  const calOpenBtn = page.getByRole("button", { name: 'Mark "Open task" as complete' }).first();
  await calOpenBtn.waitFor();
  assert.equal(await calOpenBtn.locator("svg").isVisible(), false);

  // Keyboard focus on a calendar day link draws a visible outline
  await todayDayLink.focus();
  await page.keyboard.press("Tab");
  const calFocusedStyles = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return null;
    const s = getComputedStyle(el);
    return {
      tag: el.tagName,
      outlineStyle: s.outlineStyle,
      outlineWidth: s.outlineWidth,
    };
  });
  assert.ok(calFocusedStyles, "Tab in calendar should focus an interactive element");
  assertVisibleOutline(calFocusedStyles, `calendar Tab-focused ${calFocusedStyles.tag}`);

  // Calendar Month / Week SegmentedControl
  const rangeGroup = page.getByRole("group", { name: "Show a" });
  const monthStyles = await readStyles(rangeGroup.locator("label", { hasText: "Month" }));
  const weekStyles = await readStyles(rangeGroup.locator("label", { hasText: "Week" }));
  assert.notEqual(
    monthStyles.backgroundColor,
    weekStyles.backgroundColor,
    "selected Calendar Month/Week option should differ from unselected option in forced colors",
  );

  // 4. Settings: active section link is distinct, Theme SegmentedControl is distinct,
  //    and ON vs OFF switches have distinct tracks and visible contrasting knobs.
  await page.goto(`${baseUrl}/settings/general`, { waitUntil: "networkidle" });
  const settingsNav = page.getByRole("navigation", { name: "Settings sections" });
  const generalLink = settingsNav.getByRole("link", { name: "General" });
  const modulesLink = settingsNav.getByRole("link", { name: "Modules" });
  await generalLink.waitFor();
  const generalStyles = await readStyles(generalLink);
  const modulesStyles = await readStyles(modulesLink);
  assertNoOutline(generalStyles, "unfocused active Settings section");
  assertNoOutline(modulesStyles, "unfocused inactive Settings section");
  assert.notEqual(
    generalStyles.backgroundColor,
    modulesStyles.backgroundColor,
    "active Settings section should differ from inactive sections in forced colors",
  );

  // Settings Theme SegmentedControl ("System" / "Dark" / "Light")
  const themeGroup = page.getByRole("group", { name: "Theme" });
  const systemStyles = await readStyles(themeGroup.locator("label", { hasText: "System" }));
  const darkStyles = await readStyles(themeGroup.locator("label", { hasText: "Dark" }));
  assert.notEqual(
    systemStyles.backgroundColor,
    darkStyles.backgroundColor,
    "selected Settings theme option should differ from unselected options in forced colors",
  );

  const onSwitch = page.getByRole("switch", { name: "Show the first steps on Today" });
  const offSwitch = page.getByRole("switch", { name: "Show notifications" });
  await onSwitch.waitFor();
  await offSwitch.waitFor();
  assert.equal(await onSwitch.getAttribute("aria-checked"), "true");
  assert.equal(await offSwitch.getAttribute("aria-checked"), "false");

  const onTrack = await readStyles(onSwitch);
  const offTrack = await readStyles(offSwitch);
  const onKnob = await readStyles(onSwitch.locator("span"));
  const offKnob = await readStyles(offSwitch.locator("span"));

  assertNoOutline(onTrack, "unfocused ON switch");
  assertNoOutline(offTrack, "unfocused OFF switch");
  assert.ok(
    onTrack.borderTopStyle !== "none" && Number.parseFloat(onTrack.borderTopWidth) >= 1,
    "ON switch track should have a visible border in forced colors",
  );
  assert.ok(
    offTrack.borderTopStyle !== "none" && Number.parseFloat(offTrack.borderTopWidth) >= 1,
    "OFF switch track should have a visible border in forced colors",
  );
  assert.notEqual(
    onTrack.backgroundColor,
    offTrack.backgroundColor,
    "ON and OFF switch tracks should have distinct backgrounds in forced colors",
  );
  assert.ok(
    onKnob.borderTopStyle !== "none" && Number.parseFloat(onKnob.borderTopWidth) >= 1,
    "ON switch knob should have a visible border in forced colors",
  );
  assert.ok(
    offKnob.borderTopStyle !== "none" && Number.parseFloat(offKnob.borderTopWidth) >= 1,
    "OFF switch knob should have a visible border in forced colors",
  );
  assert.notEqual(
    onKnob.backgroundColor,
    onTrack.backgroundColor,
    "ON switch knob must contrast with its track in forced colors",
  );
  assert.notEqual(
    offKnob.backgroundColor,
    offTrack.backgroundColor,
    "OFF switch knob must contrast with its track in forced colors",
  );
  assert.ok(
    onKnob.x - onTrack.x > offKnob.x - offTrack.x + 6,
    "ON switch knob should be positioned further right inside its track than OFF switch knob",
  );

  // 5. History tabs: only active tab has a bottom border
  await page.goto(`${baseUrl}/activity`, { waitUntil: "networkidle" });
  const historyNav = page.getByRole("navigation", { name: "Kinds of history" });
  const changesTab = historyNav.getByRole("link", { name: "Changes", exact: true });
  const trashTab = historyNav.getByRole("link", { name: "Trash", exact: true });
  await changesTab.waitFor();
  const changesStyles = await readStyles(changesTab);
  const trashStyles = await readStyles(trashTab);
  assert.ok(Number.parseFloat(changesStyles.borderBottomWidth) >= 2);
  assert.equal(Number.parseFloat(trashStyles.borderBottomWidth), 0);
});
