import assert from "node:assert/strict";
import { test } from "node:test";
import { asAgent } from "./support/agents.mjs";
import { startApp } from "./support/app.mjs";
import { waitUntil } from "./support/lists.mjs";

/** A project of its own, and a way to add items to it. */
async function addSpace(api) {
  const { space } = await api("POST", "/api/spaces", { name: "Website", template: "project" });
  const add = async (title, input) =>
    (await api("POST", "/api/items", { spaceId: space.id, title, ...input })).item;
  return { space, add };
}

test("the overview of a Space says what needs someone, and leads to the rest", async (t) => {
  const app = await startApp(t, { preset: "builder_pm" });
  const { api, baseUrl, page } = app;
  const { space, add } = await addSpace(api);
  const name = await add("Buy a name");
  await add("Choose photos");
  await add("Write the text", { dueAt: "2026-12-21T23:59:59.000Z" });
  await page.goto(`${baseUrl}/s/${space.slug}?view=overview`);

  // A number opens the list with the items behind it, and the way back leads here again
  await page.getByRole("button", { name: "Overdue 1", exact: true }).click();
  await page.getByRole("button", { name: "Remove filter: Due" }).waitFor();
  await page.getByRole("button", { name: "Write the text", exact: true }).waitFor();
  await page.getByRole("button", { name: "Choose photos", exact: true }).waitFor({
    state: "detached",
  });
  await page.goBack();
  await page.getByRole("button", { name: "Todo 3", exact: true }).waitFor();

  // What an agent asks shows by itself
  await asAgent(app, "claude-code")("/api/commands/agents.ask_human", {
    itemId: name.id,
    question: "Is .com fine?",
  });
  const waiting = page.getByRole("region", { name: "Needs me" });
  await waiting.getByText("Is .com fine?").waitFor();
  await waiting.getByRole("button", { name: 'Reply to "Buy a name"' }).click();
  await page.keyboard.type("Yes, take it.");
  await waiting.getByRole("button", { name: "Reply to the agent" }).click();
  await waiting.waitFor({ state: "detached" });
  await page.getByRole("button", { name: "With agents 1", exact: true }).waitFor();

  // Finished here, it is part of what got done
  await page.getByRole("button", { name: 'Mark "Write the text" as complete' }).click();
  const done = page.getByRole("region", { name: "In the last 7 days" });
  await done.getByText("1 item done", { exact: true }).waitFor();
  await done.getByRole("button", { name: "Write the text" }).click();
  await page.waitForURL("**item=*");
  await page.goBack();

  // What agents are told is written in the settings of the Space
  await page.getByRole("link", { name: "Write some" }).click();
  await page
    .getByRole("textbox", { name: "Instructions for agents" })
    .fill("Keep the old addresses.");
  await page.getByRole("main").getByRole("link", { name: "Website", exact: true }).click();
  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await page
    .getByRole("region", { name: "Instructions for agents" })
    .getByText("Keep the old addresses.")
    .waitFor();
});

test("the overview fits on a phone, with everything a Space can have", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "builder_pm", phone: true });
  const { space, add } = await addSpace(api);
  const long = "Compare what the three hosts from last week offer for sites with a shop";
  await api("PATCH", "/api/modules/habits", { globalMode: "per_space" });
  await api("PATCH", "/api/modules/habits", { spaceId: space.id, enabled: true });
  await api("POST", "/api/habits", { title: long, spaceId: space.id });
  await api("POST", "/api/pages", { title: long, contentMd: "", spaceId: space.id });
  const { cycle } = await api("POST", `/api/spaces/${space.id}/cycles`, {
    spaceId: space.id,
    name: long,
    startDate: "2026-12-07",
    endDate: "2026-12-20",
  });
  await add(long, { cycleId: cycle.id, priority: "high", dueAt: "2026-12-24T23:59:59.000Z" });
  await add("Which photo?", { waitingOn: "me", waitingNote: long });
  await add("Draw the logo", { waitingOn: "other" });
  const { id } = await add("Buy a name");
  await api("PATCH", `/api/items/${id}`, { completedAt: "2026-12-22T09:00:00.000Z" });

  await page.goto(`${baseUrl}/s/${space.slug}?view=overview`);
  const part = (name) => page.getByRole("region", { name, exact: true });
  for (const name of [
    "Needs me",
    "Up next",
    "In the last 7 days",
    "Cycles",
    "Habits",
    "Pages",
    "Instructions for agents",
  ]) {
    await part(name).waitFor();
  }
  const width = await page.evaluate(() => document.querySelector("main").scrollWidth);
  assert.ok(width <= 390, `The page is ${width} pixels wide`);

  await part("Habits").getByRole("button").tap();
  await waitUntil(
    async () => (await api("GET", `/api/habits?spaceId=${space.id}`)).habits,
    ([entry]) => entry.completedToday,
  );
  await page.getByRole("button", { name: "Waiting on someone else 1" }).tap();
  await page.getByRole("button", { name: "Draw the logo", exact: true }).waitFor();
});
