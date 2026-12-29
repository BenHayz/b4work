import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "./support/app.mjs";
import { pickFromRowMenu, waitUntil } from "./support/lists.mjs";

test("a habit is made, checked off, changed and archived", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os" });
  const saved = async () => (await api("GET", "/api/habits?includeArchived=true")).habits[0];
  await page.goto(`${baseUrl}/habits`);

  // An idea fills in the form, and Enter adds the habit
  await page.getByRole("button", { name: "Walk 20 minutes" }).click();
  const added = page.getByRole("dialog", { name: "New habit" });
  await added.getByLabel("How often?").selectOption("4 days a week");
  await added.getByLabel("Green").check();
  await added.getByLabel("Name").press("Enter");
  await added.waitFor({ state: "detached" });
  await page.getByText(/^0 of 3 days this week/).waitFor();

  // Days are checked off with a click or with the keyboard
  await page.getByRole("button", { name: "Walk 20 minutes, today" }).click();
  await page.getByText(/^1 of 3 days this week/).waitFor();
  const yesterday = { name: "Walk 20 minutes, yesterday" };
  await page.getByRole("button", yesterday).press("Space");
  await page.getByRole("button", { ...yesterday, pressed: true }).waitFor();
  await waitUntil(saved, ({ recentDays }) => recentDays.at(-2).completed);
  await page.reload();
  await page.getByRole("button", { ...yesterday, pressed: true }).waitFor();

  await pickFromRowMenu(page, "Walk 20 minutes", "Edit...");
  const edited = page.getByRole("dialog", { name: "Edit habit" });
  await edited.getByLabel("Name").fill("Walk to work");
  await edited.getByLabel("How often?").selectOption("Every day");
  await edited.getByRole("button", { name: "Save" }).click();
  await page.getByText(/of 7 days this week/).waitFor();

  // The archive keeps it with all its days
  await pickFromRowMenu(page, "Walk to work", "Archive");
  await page.getByText("Archived “Walk to work”").waitFor();
  await page.getByText("No habits yet").waitFor();
  await page.getByText("Archived (1)").click();
  await page.getByText("Done on 2 days").waitFor();
  await page.getByRole("button", { name: 'Restore "Walk to work"' }).click();
  await page.getByRole("button", { name: "Walk to work, today", pressed: true }).waitFor();
  const { habit, totalCompletions } = await saved();
  assert.deepEqual(
    [habit.title, habit.targetPerWeek, habit.color, totalCompletions],
    ["Walk to work", 7, "#10b981", 2],
  );
});

test("the last half year of a habit fits on a phone, and every day can be changed", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "life_os", phone: true });
  const { habit } = await api("POST", "/api/habits", { title: "Walk", targetPerWeek: 4 });
  await page.goto(`${baseUrl}/habits`);
  await page.getByRole("button", { name: "Walk", exact: true }).tap();

  // Today is picked to begin with, and the arrow keys move from day to day
  const days = page.getByRole("group", { name: "Day" });
  await days.getByRole("radio", { checked: true }).press("ArrowUp");
  await page.getByRole("group", { name: "Yesterday" }).waitFor();
  const width = await page.evaluate(() => document.querySelector("main").scrollWidth);
  assert.ok(width <= 390, `The page is ${width} pixels wide`);

  await page.getByRole("checkbox", { name: "Done" }).tap();
  await page.getByRole("textbox", { name: "Note" }).fill("Around the lake");
  await page.getByText("Done on 1 day").tap(); // Leaving the field saves the note
  await page.getByRole("button", { name: "Mon, Dec 21 Around the lake" }).waitFor();
  const read = async () =>
    (await api("GET", `/api/habits/${habit.id}/history?days=2`)).days.map(({ completed, note }) => [
      completed,
      note,
    ]);
  await waitUntil(read, ([[completed, note]]) => completed && note === "Around the lake");
});
