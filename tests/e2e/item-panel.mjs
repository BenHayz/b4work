import assert from "node:assert/strict";
import { test } from "node:test";
import { asAgent } from "./support/agents.mjs";
import { startApp } from "./support/app.mjs";
import { shows, waitUntil } from "./support/lists.mjs";

/** Opens a new item of the Work Space in the panel. */
async function openPanel(t, item, { preset = "custom", phone } = {}) {
  const app = await startApp(t, { preset, phone });
  const { spaces } = await app.api("GET", "/api/bootstrap");
  const space = spaces.find((s) => s.space.slug === "work").space;
  const created = await app.api("POST", "/api/items", { spaceId: space.id, ...item });
  const readItem = async () => (await app.api("GET", `/api/items/${created.item.id}`)).item;
  const open = () =>
    app.page.goto(`${app.baseUrl}/s/work?view=list&item=${created.item.id}`, {
      waitUntil: "networkidle",
    });
  await open();
  const panel = app.page.getByRole(phone ? "dialog" : "complementary", {
    name: "Item",
    exact: true,
  });
  await panel.waitFor();
  return { ...app, item: created.item, open, panel, readItem };
}

test("a long title shows in full", async (t) => {
  const { page, panel, readItem } = await openPanel(t, {
    title: "Compare the three quotes for the roof repair and pick one before the winter storms",
  });
  const title = panel.getByLabel("Item title");
  const height = () => title.evaluate((el) => ({ all: el.scrollHeight, shown: el.clientHeight }));
  const long = await height();
  assert.equal(long.all, long.shown);

  await title.fill("Pick a roofer");
  await title.press("Enter");
  assert.equal((await waitUntil(readItem, (item) => item.version > 1)).title, "Pick a roofer");
  assert.ok((await height()).shown < long.shown);

  // A title is one line, also when a pasted one was not
  await title.focus();
  await page.keyboard.press("End");
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData("text/plain", " by\nFriday");
    document.execCommand("insertText", false, data.getData("text/plain"));
  });
  await title.press("Enter");
  await waitUntil(readItem, (item) => item.title === "Pick a roofer by Friday");
});

test("notes are formatted, and a click starts editing right there", async (t) => {
  const requested = [];
  const { page, panel, readItem } = await openPanel(t, {
    title: "Plan the trip",
    description: [
      "## Before we go",
      "",
      "- [ ] Book the **ferry**",
      "- [ ] Pack the tent",
      "",
      "![Map](https://example.com/map.png)",
    ].join("\n"),
  });
  page.on("request", (req) => requested.push(req.url()));
  await page.reload({ waitUntil: "networkidle" });

  await panel.getByRole("heading", { name: "Before we go" }).waitFor();
  await panel.getByRole("checkbox").first().click();
  const ticked = await waitUntil(readItem, (item) => item.description.includes("[x]"));
  assert.match(ticked.description, /- \[x\] Book the \*\*ferry\*\*\n- \[ \] Pack the tent/);

  // A picture on another site would tell that site you looked, so it is a link
  assert.equal(await panel.getByRole("link", { name: "Map" }).count(), 1);
  assert.deepEqual(
    requested.filter((url) => url.includes("example.com")),
    [],
  );

  const box = await panel.getByText("Pack the tent").boundingBox();
  await page.mouse.click(box.x + box.width - 1, box.y + box.height / 2);
  const notes = panel.getByRole("textbox", { name: "Notes" });
  await notes.and(page.locator(":focus")).waitFor();
  await page.keyboard.press("Enter");
  await page.keyboard.type("Buy gas");
  await waitUntil(readItem, (item) =>
    item.description.includes("- [ ] Pack the tent\n- [ ] Buy gas\n"),
  );

  // The first Escape goes back to the formatted notes, the second one closes the panel
  await page.keyboard.press("Escape");
  await notes.waitFor({ state: "detached" });
  await panel.getByText("Buy gas").waitFor();
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
});

test("what someone and an agent write at the same time is kept", async (t) => {
  const { baseUrl, dataDir, item, page, panel, readItem } = await openPanel(
    t,
    { title: "Plan the trip", description: "Take the ferry.\n\nPack the tent." },
    { preset: "builder_pm" },
  );
  const claude = asAgent({ baseUrl, dataDir }, "claude-code");
  const agentWrites = (description) =>
    claude("/api/commands/items.update", { id: item.id, description });
  const isSaved = (text) => waitUntil(readItem, ({ description }) => description === text);

  const last = await panel.getByText("Pack the tent.").boundingBox();
  await page.mouse.click(last.x + last.width - 1, last.y + last.height / 2);
  const notes = panel.getByRole("textbox", { name: "Notes" });
  await notes.and(page.locator(":focus")).waitFor();
  await page.waitForFunction(() => getSelection().anchorNode !== null);
  await page.keyboard.press("End");
  await page.keyboard.type(" Buy gas.");
  await agentWrites("Take the ferry at 8.\n\nPack the tent.");
  await isSaved("Take the ferry at 8.\n\nPack the tent. Buy gas.");
  await notes.getByText("Take the ferry at 8.").waitFor();

  // Only someone who knows can say which one of two sentences is right
  await page.keyboard.type(" And matches.");
  await agentWrites("Take the ferry at 8.\n\nPack the stove.");
  const problem = panel.getByRole("alert");
  await problem.getByText("Claude Code has changed the same lines as you.").waitFor();
  await problem.getByRole("button", { name: "Choose..." }).click();
  const dialog = page.getByRole("dialog", { name: "Which lines do you want to keep?" });
  const theirs = dialog.getByRole("region", { name: "Claude Code wrote" });
  await shows(async () => (await theirs.innerText()).split("\n").at(-1), "Pack the stove.");
  await dialog.getByRole("button", { name: "Keep mine" }).click();
  await isSaved("Take the ferry at 8.\n\nPack the tent. Buy gas. And matches.");
  await problem.waitFor({ state: "detached" });
});

test("a page named in the notes opens, and is created when there is none", async (t) => {
  const { api, page, panel } = await openPanel(
    t,
    { title: "Plan the trip", description: "Everything is in [[Packing list]]." },
    { preset: "builder_pm" },
  );
  await panel.getByRole("button", { name: "Packing list" }).click();
  await page.waitForURL(/\/pages\?page=/);
  await shows(() => page.getByLabel("Page title").inputValue(), "Packing list");
  const { pages } = await api("GET", "/api/pages");
  assert.equal(pages.filter((p) => p.title === "Packing list").length, 1);
});

test("the panel shows what is in use, and the rest is one click away", async (t) => {
  const { open, page, panel, readItem } = await openPanel(t, { title: "Plan the trip" });
  const estimate = panel.getByRole("combobox", { name: "Estimate" });
  assert.equal(await estimate.count(), 0);

  // The keyboard goes along, so one can go on without the mouse
  await panel.getByRole("button", { name: "Add estimate" }).press("Enter");
  await estimate.and(page.locator(":focus")).waitFor();
  await estimate.selectOption({ label: "30m" });
  await waitUntil(readItem, (item) => item.estimatedMinutes === 30);

  await open();
  await estimate.waitFor();
  assert.equal(await panel.getByRole("button", { name: "Add estimate" }).count(), 0);
  assert.equal(await panel.getByRole("button", { name: "Add repeat" }).count(), 1);
});

test("the item is as wide as you drag it, also the next time", async (t) => {
  const { open, page, panel } = await openPanel(t, {
    title: "Plan the trip",
    description: "Take the ferry.",
  });
  const widthOf = async (part) => (await part.boundingBox()).width;
  const areWide = (main, item) =>
    waitUntil(
      async () => [await widthOf(page.getByRole("main")), await widthOf(panel)],
      (widths) => widths[0] === main && widths[1] === item,
    );
  const edge = page.getByRole("separator", { name: "Width of the item" });
  const drag = async (by) => {
    const { x, y, width, height } = await edge.boundingBox();
    const from = { x: x + width / 2, y: y + height / 2 };
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + by, from.y, { steps: 5 });
    await page.mouse.up();
  };
  await areWide(640, 384);

  // Someone who writes can go on writing
  await panel.getByText("Take the ferry.").click();
  const notes = panel.getByRole("textbox", { name: "Notes" }).and(page.locator(":focus"));
  await notes.waitFor();
  await drag(-100);
  await areWide(540, 484);
  assert.equal(await notes.count(), 1);
  await open();
  await areWide(540, 484);

  // However far someone drags, the page and the item both keep the room that they need
  await drag(-1000);
  await areWide(384, 640);
  await page.setViewportSize({ width: 1100, height: 860 });
  await areWide(384, 460);
  await page.setViewportSize({ width: 1280, height: 860 });
  await drag(1000);
  await areWide(704, 320);

  await edge.dblclick();
  await areWide(640, 384);
  await edge.press("ArrowLeft");
  await areWide(608, 416);
  await edge.press("Enter");
  await areWide(640, 384);
  await edge.press("ArrowLeft");
  await areWide(608, 416);
  await edge.press("Home");
  await areWide(640, 384);
  await edge.press("ArrowLeft");
  await areWide(608, 416);
  await edge.press("ArrowRight");
  await areWide(640, 384);

  await page.evaluate(() => localStorage.setItem("b4work-item-width", "5"));
  await open();
  await areWide(640, 384);
});

test("in a half-screen window, an open item overlays the page and updates its resize bounds", async (t) => {
  const { page, panel } = await openPanel(t, { title: "Plan the trip" });
  const edge = page.getByRole("separator", { name: "Width of the item" });

  // At 1280 with 256px sidebar, room beside sidebar is 1024 -> max item width is 640
  await shows(() => edge.getAttribute("aria-valuemax"), "640");
  await shows(() => edge.getAttribute("aria-valuenow"), "384");

  // At 900 with sidebar open, room is 644 (< 768) -> item overlays as a modal dialog, main keeps full 644px
  await page.setViewportSize({ width: 900, height: 860 });
  const overlayPanel = page.getByRole("dialog", { name: "Item", exact: true });
  await shows(() => overlayPanel.getAttribute("data-overlay"), "true");
  await shows(() => overlayPanel.getAttribute("aria-modal"), "true");
  await shows(() => edge.count(), 0);
  const mainBox = await page.locator("main").boundingBox();
  assert.equal(Math.round(mainBox.width), 644);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  assert.equal(overflow, 0);

  // Collapsing the sidebar at 900 gives 900px room -> switches back to split mode cleanly
  await overlayPanel.getByRole("button", { name: "Close the item" }).click();
  await overlayPanel.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await page.getByRole("button", { name: "Plan the trip", exact: true }).click();
  await panel.waitFor();
  await shows(() => panel.getAttribute("data-overlay"), null);
  await shows(() => edge.getAttribute("aria-valuemax"), "516");
});

test("a day can be typed, and only counts once it is complete", async (t) => {
  const { page, panel, readItem } = await openPanel(t, { title: "Plan the trip" });
  const day = panel.getByLabel("Scheduled");
  await day.focus();
  await page.keyboard.type("0704");
  await page.waitForTimeout(300);
  await page.keyboard.type("2027");
  await page.keyboard.press("Escape");
  await day.and(page.locator(":focus")).waitFor({ state: "detached" });
  await shows(() => day.inputValue(), "");
  assert.equal(await panel.count(), 1);

  await day.focus();
  await page.keyboard.type("12252026");
  await page.keyboard.press("Enter");
  await waitUntil(readItem, (item) => item.scheduledFor === "2026-12-25");
  await panel.getByText("Fri, Dec 25").waitFor();
  assert.equal((await readItem()).version, 2);
});

test("clicking a date field lets you type a date, and its calendar button opens the picker", async (t) => {
  const { page, panel, readItem } = await openPanel(t, { title: "Plan the trip" });
  const due = panel.getByLabel("Due date", { exact: true });
  const scheduled = panel.getByLabel("Scheduled", { exact: true });
  const scheduledPicker = scheduled.locator("..").getByRole("button", { name: "Open calendar" });

  // Clicking an empty field and pressing Enter changes nothing (no auto-opened calendar picking today)
  await due.click();
  await page.keyboard.press("Enter");
  await due.and(page.locator(":focus")).waitFor({ state: "detached" });
  assert.equal((await readItem()).dueAt, null);
  assert.equal((await readItem()).version, 1);

  // Clicking Due date, typing digits, and pressing Enter saves the typed date — not today
  await due.click();
  await page.keyboard.type("12312026");
  await page.keyboard.press("Enter");
  await waitUntil(readItem, (item) => item.dueAt?.slice(0, 10) === "2026-12-31");
  await panel.getByText("Thu, Dec 31").waitFor();

  // Clicking over an existing date in words and typing a full date replaces it cleanly
  await due.click({ position: { x: 35, y: 12 } });
  await page.keyboard.type("01202027");
  await page.keyboard.press("Enter");
  await waitUntil(readItem, (item) => item.dueAt?.slice(0, 10) === "2027-01-20");

  // Incomplete dates without a year change nothing
  await scheduled.click();
  await page.keyboard.type("0704");
  await page.keyboard.press("Enter");
  await scheduled.and(page.locator(":focus")).waitFor({ state: "detached" });
  assert.equal((await readItem()).scheduledFor, null);

  // Clicking the calendar button on an empty field opens the browser picker, where Enter picks a day immediately
  await scheduled.hover();
  await scheduledPicker.click();
  await page.waitForTimeout(100);
  await page.keyboard.press("Enter");
  await waitUntil(readItem, (item) => /^\d{4}-\d{2}-\d{2}$/.test(item.scheduledFor ?? ""));
  await scheduled.and(page.locator(":focus")).waitFor({ state: "detached" });

  // Clicking the calendar button on a field with a date opens the picker at that day (ArrowRight -> next day)
  const duePicker = due.locator("..").getByRole("button", { name: "Open calendar" });
  await due.hover();
  await duePicker.click();
  await page.waitForTimeout(100);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await waitUntil(readItem, (item) => item.dueAt?.slice(0, 10) === "2027-01-21");
  await due.and(page.locator(":focus")).waitFor({ state: "detached" });
});

test("the menu with more actions works with the keyboard", async (t) => {
  const { page, panel, readItem } = await openPanel(t, { title: "Plan the trip" });
  const button = panel.getByRole("button", { name: "More actions" });
  const focused = () => page.evaluate(() => document.activeElement.textContent);

  await button.press("Enter");
  await panel.getByRole("menuitem", { name: "Duplicate" }).waitFor();
  await page.waitForFunction(() => document.activeElement.textContent === "Duplicate");
  await page.keyboard.press("ArrowUp");
  await shows(focused, "Delete");
  await page.keyboard.press("ArrowUp");
  await shows(focused, "Archive");

  // Escape closes the menu, and not the panel around it
  await page.keyboard.press("Escape");
  await panel.getByRole("menu").waitFor({ state: "detached" });
  assert.equal(await panel.count(), 1);

  await button.press("Enter");
  await panel.getByRole("menuitem", { name: "Archive" }).press("Enter");
  await waitUntil(readItem, (item) => item.archivedAt !== null);
});

test("a phone shows the item instead of the list, and nothing sticks out", async (t) => {
  const { api, item, page, panel, readItem } = await openPanel(
    t,
    {
      title: "Compare the three quotes for the roof repair, and pick one before the winter storms",
      description:
        "https://example.com/a/very/long/address/that/does/not/fit/on/the/screen/of/a/phone",
    },
    { preset: "builder_pm", phone: true },
  );
  await api("POST", "/api/labels", { name: "Before winter", color: "#ef4444" });
  await page.reload({ waitUntil: "networkidle" });
  const { x, y, width, height } = await panel.boundingBox();
  assert.deepEqual([x, y, width, height], [0, 0, 390, page.viewportSize().height]);

  const isInside = async (thing) => {
    const box = await thing.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
  };
  await panel.getByRole("button", { name: "More actions" }).tap();
  await isInside(page.getByRole("menu"));
  await page.keyboard.press("Escape");

  await panel.getByRole("button", { name: "Add labels" }).tap();
  const label = page.getByRole("checkbox", { name: "Before winter" });
  await isInside(label);
  await label.tap();
  await waitUntil(readItem, ({ labelIds }) => labelIds.length === 1);
  await page.keyboard.press("Escape");

  for (const part of ["Subtask", "Link", "Estimate", "Time of day", "Repeat"]) {
    await panel.getByRole("button", { name: `Add ${part.toLowerCase()}`, exact: true }).tap();
  }
  await panel.getByRole("textbox", { name: `Add subtask to ${item.title}` }).fill("Call them");
  await page.keyboard.press("Enter");
  await panel.getByText("0 of 1 done").waitFor();
  const wide = await panel.evaluate((element) =>
    [element, ...element.querySelectorAll("*")]
      .filter((each) => each.getBoundingClientRect().right > 390 + 1)
      .map((each) => each.outerHTML.slice(0, 200)),
  );
  assert.deepEqual(wide, []);

  await panel.getByRole("button", { name: "Close the item" }).tap();
  await panel.waitFor({ state: "detached" });
  await page.getByRole("button", { name: item.title, exact: true }).waitFor();
});

test("typing on after an open item is deleted elsewhere runs no shortcuts, keeps it deleted, and Restore saves notes (#28)", async (t) => {
  const {
    api,
    item: fence,
    page,
    panel,
    readItem,
  } = await openPanel(t, {
    title: "Paint the fence",
  });
  const { spaces } = await api("GET", "/api/bootstrap");
  const workId = spaces.find((s) => s.space.slug === "work").space.id;
  const others = [];
  for (const title of [
    "Sweep the floor",
    "Oil the hinges",
    "Fix the latch",
    "Stack the firewood",
    "Check the gutters",
    "Clear the drain",
  ]) {
    others.push(
      (await api("POST", "/api/items", { title, spaceId: workId, scheduledFor: "2026-12-22" }))
        .item,
    );
  }

  await panel.getByRole("button", { name: "Add notes" }).click();
  const notes = panel.getByRole("textbox", { name: "Notes" });
  await notes.and(page.locator(":focus")).waitFor();
  await page.keyboard.type("Start by sanding it do", { delay: 30 });

  // Delete the item from outside while the user is still typing
  await api("DELETE", `/api/items/${fence.id}`);
  const deletedNotice = panel.getByText(
    "“Paint the fence” was deleted while you were writing. Restore it, and your text is saved.",
  );
  await deletedNotice.waitFor();

  // Keep typing prose containing "g t", "k", "e", "c", "x", "1", and spaces
  await page.keyboard.type(
    "wn. Then I think going to the timber yard for the next box makes sense.",
    { delay: 80 },
  );

  // Wait past autosave/retry windows: panel must STAY deleted (never resurrected with "Item not found")
  await page.waitForTimeout(1200);
  assert.match(page.url(), /\/s\/work/);
  assert.equal(await page.getByRole("dialog", { name: "Add an item" }).count(), 0);
  await deletedNotice.waitFor();
  assert.equal(await panel.getByText(/Item not found/).count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("role")), "status");

  // None of the other items were archived, completed, or changed
  for (const other of others) {
    const fresh = (await api("GET", `/api/items/${other.id}`)).item;
    assert.equal(fresh.archivedAt, null, `"${other.title}" should not be archived`);
    assert.equal(fresh.completedAt, null, `"${other.title}" should not be completed`);
    assert.equal(fresh.priority, "none", `"${other.title}" should not change priority`);
  }

  // Clicking Restore brings the item back and saves what the user wrote before deletion
  await panel.getByRole("button", { name: "Restore" }).click();
  await waitUntil(
    async () => {
      try {
        return await readItem();
      } catch {
        return null;
      }
    },
    (item) => Boolean(item?.description.includes("Start by sanding it do")),
  );
  await panel.getByText("Start by sanding it do").waitFor();
});
