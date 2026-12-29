import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { asAgent } from "./support/agents.mjs";
import { startApp } from "./support/app.mjs";
import { shows, waitUntil } from "./support/lists.mjs";

/** A project of its own, with ways to add items to it, also some that nobody has touched since. */
async function addSpace({ api, dataDir }) {
  const { space } = await api("POST", "/api/spaces", { name: "Website", template: "project" });
  const add = async (title, input) =>
    (await api("POST", "/api/items", { spaceId: space.id, title, ...input })).item;
  const addOld = async (title, input) => {
    const item = await add(title, input);
    const db = new DatabaseSync(join(dataDir, "e2e.sqlite"));
    db.prepare("UPDATE items SET updated_at = '2026-12-10T09:00:00.000Z' WHERE id = ?").run(
      item.id,
    );
    db.close();
    return item;
  };
  return { space, add, addOld };
}

test("the weekly review has every decision in one place, and keeps notes about the week", async (t) => {
  const app = await startApp(t, { preset: "builder_pm" });
  const { api, baseUrl, page } = app;
  const { add, addOld } = await addSpace(app);
  const logo = await add("Draw the logo");
  await api("PATCH", `/api/items/${logo.id}`, { completedAt: "2026-12-16T09:00:00.000Z" });
  const name = await add("Buy a name");
  await add("Pay the host", { dueAt: "2026-12-24T23:59:59.000Z" });
  await addOld("Get the contract", { waitingOn: "other" });
  const part = (title) => page.getByRole("region", { name: title, exact: true });

  // On a Tuesday it is about the week before
  await page.goto(`${baseUrl}/today`);
  await page.getByRole("link", { name: "Weekly review", exact: true }).click();
  await part("Done last week").getByText("1 item done", { exact: true }).waitFor();

  // An item opens next to the review, and what an agent asks meanwhile shows by itself
  await part("Done last week").getByRole("button", { name: "Draw the logo" }).click();
  await page.getByRole("complementary", { name: "Item", exact: true }).waitFor();
  await asAgent(app, "claude-code")("/api/commands/agents.ask_human", {
    itemId: name.id,
    question: "Is .com fine?",
  });
  const waiting = part("Needs me");
  await waiting.getByRole("button", { name: 'Reply to "Buy a name"' }).click();
  await page.keyboard.type("Yes, take it.");
  await waiting.getByRole("button", { name: "Reply to the agent" }).click();
  await waiting.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Close the item" }).click();

  await part("No change for a week")
    .getByRole("button", { name: 'Leave "Get the contract" as it is' })
    .click();
  await page.getByText(/^None\. Nobody waits for you/).waitFor();

  await page.getByRole("radio", { name: "This week" }).click();
  await part("Done this week").getByText("Nothing yet.").waitFor();
  await page.getByRole("button", { name: 'Mark "Pay the host" as complete' }).click();
  await part("Done this week").getByRole("button", { name: "Pay the host" }).waitFor();

  // Notes stay while somebody looks something up, and then go on the page of the week
  const notes = page.getByRole("textbox", { name: "Notes about the week" });
  await notes.fill("The logo took long.");
  await page.getByRole("link", { name: "Open Metrics" }).click();
  await page.getByRole("heading", { name: "Metrics", exact: true }).waitFor();
  await page.goBack();
  await part("Done this week").waitFor();
  await shows(() => notes.inputValue(), "The logo took long.");
  await page.getByRole("button", { name: "Save and open the page" }).click();
  await page.waitForURL("**/pages?page=*");
  const text = page.locator(".ProseMirror");
  await text.getByText("Pay the host").waitFor();
  await text.locator("[data-summary-mark]").first().waitFor();
  await text.getByText("The logo took long.").waitFor();

  // Own words on it stay when the review comes back to the page
  await text.getByText("The logo took long.").click();
  await page.waitForFunction(() => getSelection().anchorNode !== null);
  await page.keyboard.press("End");
  await page.keyboard.type(" Next time I ask Sam.");
  const readPage = async () => {
    const { review } = await api("GET", "/api/weekly-review?date=2026-12-22");
    return (await api("GET", `/api/pages/${review.page.id}`)).page.contentMd;
  };
  await waitUntil(readPage, (markdown) => markdown.includes("Sam."));
  await page.goBack();
  await part("Notes").getByRole("button", { name: "Open the page" }).click();
  await text.getByText("The logo took long. Next time I ask Sam.").waitFor();
});

test("the weekly review fits on a phone, with everything it can have", async (t) => {
  const app = await startApp(t, { preset: "life_os", phone: true });
  const { api, baseUrl, page } = app;
  const { space, add, addOld } = await addSpace(app);
  const long = "Compare what the three hosts from last week offer for sites with a shop";
  await api("POST", "/api/habits", { title: long });
  await api("POST", `/api/spaces/${space.id}/cycles`, {
    spaceId: space.id,
    name: long,
    startDate: "2026-12-14",
    endDate: "2026-12-31",
  });
  await add("Which photo?", { waitingOn: "me", waitingNote: long });
  await add(long, { spaceId: null, type: "intake" });
  await add(long, { priority: "high", dueAt: "2026-12-21T23:59:59.000Z" });
  await addOld(long, { waitingOn: "other", waitingNote: long });
  const { id } = await add(long);
  await api("PATCH", `/api/items/${id}`, { completedAt: "2026-12-22T09:00:00.000Z" });

  await page.goto(`${baseUrl}/review?view=this-week`);
  const part = (name) => page.getByRole("region", { name, exact: true });
  for (const name of [
    "Done this week",
    "Needs me",
    "Not sorted yet",
    "No change for a week",
    "Overdue, or due in the next 7 days",
    "Habits",
    "Cycles",
    "Notes",
  ]) {
    await part(name).waitFor();
  }
  const width = await page.evaluate(() => document.querySelector("main").scrollWidth);
  assert.ok(width <= 390, `The page is ${width} pixels wide`);

  await part("Not sorted yet").getByRole("button", { name: "Today" }).tap();
  await part("Not sorted yet").waitFor({ state: "detached" });
  await part("No change for a week")
    .getByRole("button", { name: /^Move ".*" to today$/ })
    .tap();
  await part("No change for a week").waitFor({ state: "detached" });
});
