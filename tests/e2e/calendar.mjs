import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "./support/app.mjs";
import { chooseFilters, waitUntil } from "./support/lists.mjs";

const TODAY = "2026-12-22";
const TOMORROW = "2026-12-23";
const THURSDAY = "2026-12-24";

/** Opens the calendar of someone with a Space for their home, and some items in it. */
async function openCalendar(t, items, options = {}) {
  const app = await startApp(t, { preset: "life_os", ...options });
  const { api, baseUrl, page } = app;
  const { space } = await api("POST", "/api/spaces", { name: "House", template: "project" });
  const idOf = {};
  for (const [title, input] of Object.entries(items)) {
    const { item } = await api("POST", "/api/items", { spaceId: space.id, title, ...input });
    idOf[title] = item.id;
  }
  await page.goto(`${baseUrl}/calendar`);
  await page.getByRole("heading", { name: "December 2026" }).waitFor();

  const day = (dateKey) => page.locator(`[data-date-key="${dateKey}"]`);
  /** An item on a day. */
  const on = (dateKey, title) => day(dateKey).getByRole("listitem").filter({ hasText: title });
  const read = async (title) => (await api("GET", `/api/items/${idOf[title]}`)).item;
  const undo = (message) =>
    page
      .getByRole("status")
      .filter({ hasText: message })
      .getByRole("button", { name: "Undo" })
      .click();
  /** Takes something with the mouse and lets it go in the middle of another place. */
  async function drag(from, to) {
    const [start, end] = [await from.boundingBox(), await to.boundingBox()];
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 10 });
    await page.mouse.up();
  }
  return { ...app, day, drag, on, read, space, undo };
}

test("items get a day by dragging them onto it, and lose it in the list", async (t) => {
  const { day, drag, on, page, read, undo } = await openCalendar(t, {
    "Paint the hall": {},
    "Call the bank": { scheduledFor: TODAY, dueAt: `${THURSDAY}T23:59:59.000Z` },
  });
  await on(TODAY, "Call the bank").waitFor();
  const list = page.getByRole("complementary", { name: "Items without a day" });
  assert.equal(await list.count(), 0, "The list is closed at first");
  await page.getByRole("button", { name: "Plan items" }).click();
  const paint = list.getByRole("listitem").filter({ hasText: "Paint the hall" });
  await paint.waitFor();
  await drag(paint, day(TOMORROW));
  await page.getByText('Scheduled "Paint the hall" for tomorrow').waitFor();
  await on(TOMORROW, "Paint the hall").waitFor();
  await list.getByText("All your items have a day already.").waitFor();
  assert.equal((await read("Paint the hall")).scheduledFor, TOMORROW);

  // From day to day, and back with one click
  await drag(on(TOMORROW, "Paint the hall"), day(THURSDAY));
  await on(THURSDAY, "Paint the hall").waitFor();
  await undo('Scheduled "Paint the hall" for Thu, Dec 24');
  await on(TOMORROW, "Paint the hall").waitFor();

  // What is due moves the due date. The day it is planned for stays.
  await drag(on(THURSDAY, "Call the bank"), day("2026-12-31"));
  await page.getByText('Moved the due date of "Call the bank" to Thu, Dec 31').waitFor();
  await on("2026-12-31", "Call the bank").waitFor();
  const bank = await read("Call the bank");
  assert.deepEqual([bank.scheduledFor, bank.dueAt.slice(0, 10)], [TODAY, "2026-12-31"]);

  // Only what is planned loses its day in the list, so the first of these two changes nothing
  await drag(on("2026-12-31", "Call the bank"), list);
  await drag(on(TODAY, "Call the bank"), list);
  await list.getByText("Call the bank").waitFor();
  await on(TODAY, "Call the bank").waitFor({ state: "detached" });
  const unplanned = await read("Call the bank");
  assert.deepEqual([unplanned.scheduledFor, unplanned.dueAt], [null, bank.dueAt]);
  assert.equal(unplanned.version, bank.version + 1);

  // A click still opens an item, and the circle next to it marks it as done
  await on(TOMORROW, "Paint the hall")
    .getByRole("button", { name: "Paint the hall" })
    .last()
    .click();
  await page.getByRole("complementary", { name: "Item", exact: true }).waitFor();
  await page.getByRole("button", { name: "Close the item" }).click();
  await page.getByRole("button", { name: 'Mark "Paint the hall" as complete' }).click();
  await waitUntil(
    () => read("Paint the hall"),
    (item) => item.completedAt !== null,
  );
  await page.getByText("1 of 2 done").waitFor();
});

test("the list stays in sight in a small window, and covers days without giving them items", async (t) => {
  const { day, drag, on, page, read } = await openCalendar(t, {
    "Paint the hall": {},
    "Call the bank": { scheduledFor: THURSDAY },
  });
  await page.setViewportSize({ width: 1000, height: 640 });
  await page.getByRole("button", { name: "Plan items" }).click();
  const list = page.getByRole("complementary", { name: "Items without a day" });
  const paint = list.getByRole("listitem").filter({ hasText: "Paint the hall" });
  await paint.waitFor();
  await page.evaluate(() => {
    const main = document.querySelector("main");
    main.scrollTo(0, main.scrollHeight);
  });
  const [covering, covered] = [await list.boundingBox(), await day("2026-12-08").boundingBox()];
  assert.ok(covering.y + covering.height > covered.y, "The list is over the first weeks");

  await drag(paint, day("2026-12-30"));
  await on("2026-12-30", "Paint the hall").waitFor();
  await drag(on(THURSDAY, "Call the bank"), list);
  await list.getByText("Call the bank").waitFor();
  assert.equal((await read("Call the bank")).scheduledFor, null);
});

test("the keyboard goes from day to day, and takes an item along", async (t) => {
  const { day, on, page, read, undo } = await openCalendar(t, {
    "Call the bank": { scheduledFor: TODAY },
    "Pick up the parcel": { scheduledFor: "2026-12-29" },
  });
  const focused = () => page.evaluate(() => document.activeElement?.textContent);
  await on(TODAY, "Call the bank").getByRole("button").last().focus();
  await page.keyboard.press("ArrowDown");
  assert.equal(await focused(), "Pick up the parcel");
  await page.keyboard.press("ArrowUp");
  assert.equal(await focused(), "Call the bank");
  // An empty day has the button that adds something
  await page.keyboard.press("ArrowRight");
  const label = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
  assert.equal(label, "Add an item for tomorrow");
  await page.keyboard.press("ArrowLeft");

  // Two days and a week in one go, and undone in one go
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowDown");
  await on("2026-12-31", "Call the bank").waitFor();
  await waitUntil(
    () => read("Call the bank"),
    ({ scheduledFor }) => scheduledFor === "2026-12-31",
  );
  assert.equal(await focused(), "Call the bank");
  await undo('Scheduled "Call the bank" for Thu, Dec 31');
  await on(TODAY, "Call the bank").waitFor();
  assert.equal((await read("Call the bank")).scheduledFor, TODAY);

  // Past the last week of the month, the calendar follows
  await page.keyboard.press("t");
  await on("2026-12-29", "Pick up the parcel").getByRole("button").last().focus();
  await page.keyboard.press("Shift+ArrowDown");
  await page.getByRole("heading", { name: "January 2027" }).waitFor();
  await on("2027-01-05", "Pick up the parcel").waitFor();
  await day("2027-01-05").getByRole("link", { name: "Open Tue, Jan 5" }).click();
  await page.waitForURL("**/today?date=2027-01-05");
  await page.getByText("Pick up the parcel").first().waitFor();
});

test("a full day shows how much more there is, and new items go where someone clicked", async (t) => {
  const { api, day, on, page, space } = await openCalendar(t, {});
  for (let n = 1; n <= 12; n++) {
    const input = { spaceId: space.id, title: `Box ${n}`, scheduledFor: TODAY };
    await api("POST", "/api/items", input);
  }
  const boxes = day(TODAY).getByRole("listitem");
  const more = day(TODAY).getByRole("button", { name: /^Show \d+ more for today$/ });
  await more.waitFor();
  await page.getByText("0 of 12 done").waitFor();
  assert.ok((await boxes.count()) < 12);
  await more.click();
  assert.equal(await boxes.count(), 12);
  await day(TODAY).getByRole("button", { name: "Show less for today" }).click();
  await more.waitFor();

  // An empty place in a day opens a field, which stays for the next item
  const box = await day(THURSDAY).boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 12);
  const field = page.getByLabel("New item for Thu, Dec 24");
  await field.fill("Wrap the presents ~45m @evening");
  await page.keyboard.press("Enter");
  await on(THURSDAY, "Wrap the presents").waitFor();
  await field.fill("Bake a cake");
  await page.keyboard.press("Enter");
  await on(THURSDAY, "Bake a cake").waitFor();
  await page.keyboard.press("Escape");
  await field.waitFor({ state: "detached" });

  // A week has room for the whole title, the time of day and how much work there is
  await page.getByRole("radio", { name: "Week" }).click();
  await page.getByRole("heading", { name: /^Dec 21/ }).waitFor();
  await day(THURSDAY).getByRole("heading", { name: "Evening" }).waitFor();
  await day(THURSDAY).getByText("~45m").first().waitFor();

  // The address and the browser remember what someone was looking at
  await page.keyboard.press("]");
  await page.getByRole("heading", { name: /^Dec 28/ }).waitFor();
  await page.reload();
  await page.getByRole("heading", { name: /^Dec 28/ }).waitFor();
  assert.equal(new URL(page.url()).search, "?date=2026-12-28");
  await page.getByRole("button", { name: "Back to today" }).click();
  await page.getByRole("heading", { name: /^Dec 21/ }).waitFor();
  assert.equal(new URL(page.url()).search, "");
});

test("a Space has a calendar of its own, which follows the filters of the Space", async (t) => {
  const { api, baseUrl, day, on, page, read } = await openCalendar(t, {
    "Call the bank": { scheduledFor: TODAY, priority: "high" },
    "Buy milk": { scheduledFor: TODAY },
    "Paint the hall": { priority: "high" },
    "Sort the photos": {},
  });
  await api("POST", "/api/items", { title: "In no Space", scheduledFor: TODAY });
  await page.goto(`${baseUrl}/s/house`);
  await page.getByRole("button", { name: "Calendar", exact: true }).click();
  await page.getByRole("heading", { name: "December 2026" }).waitFor();
  await on(TODAY, "Buy milk").waitFor();
  assert.equal(await day(TODAY).getByRole("listitem").count(), 2);
  await chooseFilters(page, "High");
  await on(TODAY, "Buy milk").waitFor({ state: "detached" });
  await page.getByText("0 of 1 done").waitFor();

  // The list has the same filters, and so does what someone adds
  await page.getByRole("button", { name: "Plan items" }).click();
  const list = page.getByRole("complementary", { name: "Items without a day" });
  await list.getByText("Paint the hall").waitFor();
  assert.equal(await list.getByRole("listitem").count(), 1);
  await day(THURSDAY)
    .getByRole("button", { name: /^Add an item/ })
    .click();
  await page.getByLabel("New item for Thu, Dec 24").fill("Order the tiles");
  await page.keyboard.press("Enter");
  await on(THURSDAY, "Order the tiles").waitFor();
  const { items } = await api("GET", "/api/items?titleContains=tiles");
  assert.deepEqual([items[0].priority, items[0].scheduledFor], ["high", THURSDAY]);
  assert.equal((await read("Sort the photos")).scheduledFor, null);

  // Another tab forgets the month, but not the filters
  await page.keyboard.press("Escape");
  await page.keyboard.press("]");
  await page.waitForURL(/date=2027-01-01/);
  await page.getByRole("button", { name: "List", exact: true }).click();
  await page.waitForURL(/view=list/);
  assert.doesNotMatch(page.url(), /date=/);
  await page.getByText("Order the tiles").first().waitFor();
  assert.equal(await page.getByText("Buy milk").count(), 0);
});

test("on a phone, a tap on a day shows what is on it", async (t) => {
  const { page, read } = await openCalendar(
    t,
    { "Call the bank": { scheduledFor: TODAY }, "Paint the hall": {} },
    { phone: true },
  );
  const fits = async () => {
    const width = await page.evaluate(() => document.querySelector("main").scrollWidth);
    assert.ok(width <= 390, `The page is ${width} px wide`);
  };
  const shown = (name) => page.getByRole("region", { name, exact: true });
  await shown("Today").getByText("Call the bank").waitFor();
  await fits();

  await page.getByRole("button", { name: "Thu, Dec 24", exact: true }).tap();
  await shown("Thu, Dec 24").getByText("Nothing planned.").waitFor();
  await page.getByRole("button", { name: "Pick items for Thu, Dec 24" }).tap();
  await page.getByRole("button", { name: 'Plan "Paint the hall" for Thu, Dec 24' }).tap();
  await page.getByText('Scheduled "Paint the hall" for Thu, Dec 24').waitFor();
  assert.equal((await read("Paint the hall")).scheduledFor, THURSDAY);
  await page.getByRole("button", { name: "Add an item for Thu, Dec 24" }).tap();
  await page.getByLabel("New item for Thu, Dec 24").fill("Bake a cake");
  await page.keyboard.press("Enter");
  await shown("Thu, Dec 24").getByText("Bake a cake").waitFor();
  await page.getByRole("button", { name: "Thu, Dec 24, 2 items" }).waitFor();
  await fits();

  await page.getByRole("radio", { name: "Week" }).tap();
  await shown("Sun, Dec 27").waitFor();
  await shown("Today").getByText("Call the bank").waitFor();
  await fits();
});

test("a calendar app can follow what is planned, until the link is replaced", async (t) => {
  const { baseUrl, page } = await openCalendar(t, {
    "Call the bank": { scheduledFor: TODAY, description: "Ask for Alex" },
  });
  await page.getByRole("button", { name: "More for the calendar" }).click();
  await page.getByRole("menuitem", { name: "Show in a calendar app..." }).click();
  const dialog = page.getByRole("dialog", { name: "Show in a calendar app" });
  const link = async () =>
    waitUntil(
      () => dialog.getByLabel("Calendar link").inputValue(),
      (value) => value.includes("token="),
    );
  /** What a calendar app gets, which knows nothing but the link. */
  const follow = async (url) => {
    const answer = await fetch(url);
    return [answer.status, answer.ok ? await answer.text() : ""];
  };
  const [status, events] = await follow(await link());
  assert.equal(status, 200);
  assert.match(events, /BEGIN:VCALENDAR\r\n/);
  assert.match(events, /Call the bank/);
  assert.doesNotMatch(events, /Ask for Alex/);

  await dialog.getByLabel("Include notes").check();
  const old = await link();
  assert.match((await follow(old))[1], /Ask for Alex/);
  await dialog.getByRole("button", { name: "Make a new link" }).click();
  await dialog.getByRole("button", { name: "Replace it" }).click();
  await dialog.getByText("This is a new link. The old one no longer works.").waitFor();
  assert.equal((await follow(old))[0], 401);
  assert.equal((await follow(await link()))[0], 200);

  // The settings give out the same link
  const { searchParams } = new URL(await link());
  await page.goto(`${baseUrl}/settings/connections`);
  await page.getByRole("button", { name: "Get the link" }).click();
  assert.equal(new URL(await link()).searchParams.get("token"), searchParams.get("token"));
});
