import assert from "node:assert/strict";
import { test } from "node:test";
import { asAgent } from "./support/agents.mjs";
import { startApp } from "./support/app.mjs";
import { shows } from "./support/lists.mjs";

const TODAY = "2026-12-22";
const YESTERDAY = "2026-12-21";

/** Items that were finished on these days, some of them by an agent. */
async function finishItems(app) {
  const { api } = app;
  const { space } = await api("POST", "/api/spaces", { name: "Bakery", template: "project" });
  const finish = async (title, dateKey, isByAgent = false) => {
    const { item } = await api("POST", "/api/items", { title, spaceId: space.id });
    const patch = { id: item.id, completedAt: new Date(`${dateKey}T10:00:00Z`).toISOString() };
    const send = isByAgent ? asAgent(app, "codex") : (...input) => api("POST", ...input);
    await send("/api/commands/items.update", patch);
  };
  await finish("Order the ovens", YESTERDAY);
  await finish("Compare flour prices", YESTERDAY, true);
  await finish("Paint the door", TODAY);
}

test("the numbers lead to the days and items behind them", async (t) => {
  const app = await startApp(t, { preset: "life_os" });
  const { baseUrl, page } = app;
  await finishItems(app);
  await page.goto(`${baseUrl}/metrics`);
  await page.getByRole("radio", { name: "Items done 3 in the last 2 weeks" }).waitFor();

  // Pointing at a day tells more about it, and there is a table for those who can't
  const chart = page.getByRole("region", { name: "Each day" });
  await chart.getByText("You 2").waitFor();
  const yesterday = chart.getByText("2 items");
  await yesterday.locator("xpath=../..").hover();
  await yesterday.waitFor();
  await chart.getByText("As a table").click();
  await chart.getByRole("row", { name: "Yesterday 1 1" }).waitFor();

  await page.getByRole("button", { name: "Compare flour prices" }).click();
  const panel = page.getByRole("complementary", { name: "Item", exact: true });
  await panel.waitFor();
  await shows(() => panel.getByLabel("Item title").inputValue(), "Compare flour prices");
  await panel.getByRole("button", { name: "Close the item" }).click();

  // Time can be added for the days before, and what someone picked stays picked
  await page.getByRole("radio", { name: /^Focus time/ }).click();
  await page.getByRole("button", { name: "Add time by hand" }).click();
  const dialog = page.getByRole("dialog", { name: "Add focus time" });
  await dialog.getByLabel("Day").fill(YESTERDAY);
  await dialog.getByLabel("Minutes").fill("75");
  await dialog.getByLabel("Minutes").press("Enter");
  await page.getByRole("radio", { name: /^Focus time 1h 15m/ }).waitFor();
  await page.getByRole("radio", { name: "12 weeks" }).click();
  await page.getByRole("region", { name: "Each week" }).waitFor();
  await page.reload();
  await page.getByRole("radio", { name: /^Focus time 1h 15m/, checked: true }).waitFor();
  await page.getByRole("region", { name: "Each week" }).waitFor();
});

test("the metrics fit on a phone, where a tap tells more about a day", async (t) => {
  const app = await startApp(t, { preset: "life_os", phone: true });
  const { baseUrl, page } = app;
  await finishItems(app);
  await page.goto(`${baseUrl}/metrics`);
  const today = page.getByRole("region", { name: "Each day" }).getByText("1 item", { exact: true });
  await today.locator("xpath=../..").tap();
  await today.waitFor();
  for (const topic of ["Habits", "Focus time", "Items done"]) {
    await page.getByRole("radio", { name: new RegExp(`^${topic}`) }).tap();
    const width = await page.evaluate(() => document.querySelector("main").scrollWidth);
    assert.ok(width <= 390, `${topic} is ${width} pixels wide`);
  }
});
