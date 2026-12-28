import assert from "node:assert/strict";
import { cpSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startApp } from "./support/app.mjs";
import { shows, waitUntil } from "./support/lists.mjs";

const welcome = (page) => page.getByRole("dialog", { name: "Welcome to B4Work" });
const firstSteps = (page) => page.getByRole("region", { name: /^First steps/ });

test("a newcomer looks around in the sample project, and keeps their own work when it goes", async (t) => {
  const { api, baseUrl, page } = await startApp(t);
  const failed = [];
  page.on("response", (res) => {
    if (res.status() >= 400) failed.push(`${res.status()} ${res.url()}`);
  });

  await page.goto(baseUrl);
  await welcome(page)
    .getByRole("radio", { name: /^Everything/ })
    .check();
  await welcome(page).getByLabel("Add a sample project").check();
  await welcome(page).getByRole("button", { name: "Get started" }).click();
  await firstSteps(page).getByText("0 of 6 done").waitFor();
  await page.getByText("Compare two ways to show the opening hours").first().waitFor();

  await firstSteps(page)
    .getByRole("link", { name: /Open a Space/ })
    .click();
  await page.waitForURL("**/s/sample-project*");
  await page.getByLabel("Add item to Sample Project").fill("Buy more flour");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Buy more flour", exact: true }).waitFor();

  await page.getByRole("link", { name: /^Today/ }).click();
  await firstSteps(page).getByText("2 of 6 done").waitFor();
  await page.getByRole("button", { name: "Remove the sample project" }).click();
  await page.getByText(/^Removed the examples\. Sample Project stays/).waitFor();
  const titles = async () => (await api("GET", "/api/items")).items.map((item) => item.title);
  assert.deepEqual(await titles(), ["Buy more flour"]);

  await page.getByRole("button", { name: "Undo", exact: true }).click();
  const all = await waitUntil(titles, (now) => now.length > 1);
  assert.ok(all.includes("Buy more flour") && all.includes("Write the text for the homepage"));
  await page.getByRole("button", { name: "Remove the sample project" }).waitFor();
  assert.deepEqual(failed, []);
});

test("the first steps and the sample project can come and go later", async (t) => {
  const { baseUrl, page } = await startApp(t, { preset: "custom" });
  await page.goto(`${baseUrl}/today`);
  await firstSteps(page).getByRole("button", { name: "Hide" }).click();
  await firstSteps(page).waitFor({ state: "detached" });

  await page.getByRole("link", { name: "Settings" }).click();
  await page.getByRole("switch", { name: "Show the first steps on Today" }).click();
  await page.getByRole("button", { name: "Add a sample project" }).click();
  await page.getByRole("button", { name: "Open it" }).click();
  await page.getByRole("heading", { name: "Sample Project" }).waitFor();
  await page.getByRole("button", { name: "Remove the sample project" }).click();
  await firstSteps(page).waitFor();
  await page.getByRole("link", { name: /^Sample Project/ }).waitFor({ state: "detached" });
});

test("someone with a new computer starts from the backup of the old one", async (t) => {
  const newComputer = await startApp(t);
  const oldComputer = await startApp(t, { preset: "custom" });
  await oldComputer.api("POST", "/api/items", { title: "Water the plants" });
  await oldComputer.api("POST", "/api/backups", {});
  const backupsOf = (app) => join(app.dataDir, "backups");
  cpSync(backupsOf(oldComputer), backupsOf(newComputer), { recursive: true });

  const { api, baseUrl, page } = newComputer;
  await page.goto(baseUrl);
  await welcome(page).getByRole("link", { name: "Restore a backup instead" }).click();
  await page
    .getByRole("button", { name: /^Restore the backup from / })
    .first()
    .click();
  await page.getByRole("button", { name: "Restore this backup" }).click();
  await page.getByText(/^Last restore: /).waitFor();

  await page.getByRole("link", { name: /^Today/ }).click();
  await page.getByRole("heading", { name: /^Today/ }).waitFor();
  await shows(() => welcome(page).count(), 0);
  const { items } = await api("GET", "/api/items");
  assert.deepEqual(
    items.map((item) => item.title),
    ["Water the plants"],
  );
});
