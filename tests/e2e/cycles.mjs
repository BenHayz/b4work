import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "./support/app.mjs";
import { pickFromRowMenu, waitUntil } from "./support/lists.mjs";

/** A project of its own, with some items in it. */
async function addSpace(api, ...titles) {
  const { space } = await api("POST", "/api/spaces", { name: "Website", template: "project" });
  for (const title of titles) await api("POST", "/api/items", { spaceId: space.id, title });
  /** What is in each cycle, as the server has it. */
  const saved = async () => {
    const { cycles } = await api("GET", `/api/spaces/${space.id}/cycles`);
    const entries = cycles.map(async ({ cycle: { id, name, status } }) => {
      const { items } = await api("GET", `/api/items?spaceId=${space.id}&cycleId=${id}`);
      return [name, [status, ...items.map(({ title }) => title).sort()]];
    });
    return Object.fromEntries(await Promise.all(entries));
  };
  return { space, saved };
}

test("a cycle is planned, worked on and finished, and the next one goes on with the rest", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "builder_pm" });
  const { space, saved } = await addSpace(api, "Choose photos", "Write the text", "Buy a name");
  await page.goto(`${baseUrl}/s/${space.slug}`);
  await page.getByRole("button", { name: "Cycles", exact: true }).click();

  // The keyboard is in the name to begin with, and Enter adds the cycle
  await page.getByRole("button", { name: "New cycle" }).click();
  await page.keyboard.type("Sprint 1");
  await page.keyboard.press("Enter");
  await page.getByText(/^Dec 22\D+Jan 4 · 13 days left · no items yet$/).waitFor();

  await page.getByLabel("Add item to Sprint 1").fill("Draw the logo !high");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Draw the logo", exact: true }).waitFor();
  await page.getByRole("button", { name: "Add existing items" }).click();
  const picker = page.getByRole("region", { name: "Items to add to Sprint 1" });
  await page.keyboard.type("text");
  await picker.getByText("Choose photos").waitFor({ state: "detached" });
  await picker.getByRole("button", { name: 'Add "Write the text" to Sprint 1' }).click();
  await picker.getByText("No items without a cycle match this.").waitFor();
  await picker.getByRole("button", { name: "Clear search" }).click();
  await picker.getByRole("button", { name: 'Add "Choose photos" to Sprint 1' }).click();
  await picker.getByRole("button", { name: "Done" }).click();
  await page.getByRole("button", { name: 'Mark "Draw the logo" as complete' }).click();
  await page.getByText(/ · 1 of 3 done$/).waitFor();

  // The next one is filled in already
  await pickFromRowMenu(page, "Sprint 1", "Finish...");
  const dialog = page.getByRole("dialog", { name: "Finish “Sprint 1”" });
  await dialog.getByText("2 items are still open.").waitFor();
  assert.equal(await dialog.getByLabel("Name").inputValue(), "Sprint 2");
  await dialog.getByRole("button", { name: "Finish cycle" }).click();
  const message = page.getByRole("status").filter({ hasText: "moved 2 items to “Sprint 2”" });
  await message.waitFor();
  await page.getByRole("button", { name: "Sprint 2", expanded: true }).waitFor();
  await page.getByText("Finished (1)").waitFor();
  assert.deepEqual(await saved(), {
    "Sprint 1": ["completed", "Draw the logo"],
    "Sprint 2": ["active", "Choose photos", "Write the text"],
  });

  // One step takes all of it back
  await message.getByRole("button", { name: "Undo" }).click();
  await page.getByRole("button", { name: "Sprint 1", expanded: true }).waitFor();
  assert.deepEqual(await saved(), {
    "Sprint 1": ["active", "Choose photos", "Draw the logo", "Write the text"],
  });

  // Without the cycle, its items can still be changed
  await pickFromRowMenu(page, "Sprint 1", "Delete");
  await page.getByText("No cycles yet.").waitFor();
  await page.getByRole("button", { name: "List", exact: true }).click();
  await page.getByRole("button", { name: "Choose photos", exact: true }).click();
  await page.getByLabel("Priority", { exact: true }).selectOption("urgent");
  const read = async () => (await api("GET", `/api/items?spaceId=${space.id}`)).items;
  await waitUntil(read, (items) =>
    items.some(({ title, priority }) => title === "Choose photos" && priority === "urgent"),
  );
});

test("a cycle whose time is up asks on Today what happens to the rest, also on a phone", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "builder_pm", phone: true });
  const { space, saved } = await addSpace(api);
  const { cycle } = await api("POST", `/api/spaces/${space.id}/cycles`, {
    spaceId: space.id,
    name: "The first version",
    startDate: "2026-12-07",
    endDate: "2026-12-20",
  });
  await api("POST", "/api/items", { spaceId: space.id, cycleId: cycle.id, title: "Choose photos" });

  await page.goto(`${baseUrl}/today`);
  const part = page.getByRole("region", { name: "Cycles to finish" });
  await part.getByRole("link", { name: "The first version" }).tap();
  await page.waitForURL(`**/s/website?view=cycles&cycle=${cycle.id}`);
  await page.getByRole("button", { name: "The first version", expanded: true }).waitFor();
  await page.getByRole("button", { name: "Choose photos", exact: true }).waitFor();
  const width = await page.evaluate(() => document.querySelector("main").scrollWidth);
  assert.ok(width <= 390, `The page is ${width} pixels wide`);

  await page.goBack();
  await part.getByRole("button", { name: 'Finish "The first version"' }).tap();
  const dialog = page.getByRole("dialog", { name: "Finish “The first version”" });
  await dialog.getByRole("radio", { name: "Take it out of the cycle", checked: true }).waitFor();
  await dialog.getByRole("radio", { name: "Move it to a new cycle" }).tap();
  await dialog.getByLabel("Name").fill("Launch");
  await dialog.getByRole("radio", { name: "1 week" }).tap();
  await dialog.getByRole("button", { name: "Finish cycle" }).tap();
  await dialog.waitFor({ state: "detached" });
  await part.waitFor({ state: "detached" });
  assert.deepEqual(await saved(), {
    Launch: ["active", "Choose photos"],
    "The first version": ["completed"],
  });
});
