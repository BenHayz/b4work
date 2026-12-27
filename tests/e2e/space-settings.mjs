import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { startApp } from "./support/app.mjs";
import { pickFromRowMenu, waitUntil } from "./support/lists.mjs";

async function addSpace(api, name = "Website") {
  const { space, statuses } = await api("POST", "/api/spaces", { name, template: "project" });
  const add = async (title, input) =>
    (await api("POST", "/api/items", { spaceId: space.id, title, ...input })).item;
  return { space, statuses, add };
}

const undo = (page, message) =>
  page
    .getByRole("status")
    .filter({ hasText: message })
    .getByRole("button", { name: "Undo" })
    .click();

test("a Space gets the name, the folder and the statuses that fit the work", async (t) => {
  const { api, baseUrl, dataDir, page } = await startApp(t, { preset: "builder_pm" });
  const { statuses, add } = await addSpace(api);
  const inProgress = statuses.find((status) => status.group === "in_progress");
  const photos = await add("Choose photos", { statusId: inProgress.id });
  const folder = join(dataDir, "website");
  execFileSync("git", ["init", "--initial-branch", "redesign", folder], { stdio: "ignore" });

  await page.goto(`${baseUrl}/s/website`);
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await page.getByRole("link", { name: "Settings of Website" }).click();
  await page.waitForURL("**/s/website/settings/general");
  await page.getByLabel("Folder on this computer").fill(folder);
  await page.keyboard.press("Enter");
  await page.getByText("There are no commits in it yet.").waitFor();

  // The sidebar has the new name at once, and links to the Space still work
  await page.getByLabel("Name", { exact: true }).fill("Shop");
  await page.keyboard.press("Enter");
  await page.getByText("Renamed the Space to “Shop”").waitFor();
  await page.getByRole("navigation").getByRole("link", { name: /^Shop/ }).waitFor();
  assert.equal(await page.title(), "Settings · Shop · B4Work");

  await page.getByRole("link", { name: "Statuses", exact: true }).click();
  const row = page.getByRole("button", { name: /^In Progress/ });
  await row.click();
  const dialog = page.getByRole("dialog", { name: "Edit status" });
  await dialog.getByLabel("Name").fill("Doing");
  await dialog.getByRole("radio", { name: "Pink" }).check();
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "detached" });
  await page.getByText("Changed the status “Doing”").waitFor();

  // Its items get another one when it goes, and it again when it is back
  const statusOf = async () => (await api("GET", `/api/items/${photos.id}`)).item.statusId;
  await pickFromRowMenu(page, "Doing", "Delete...");
  const question = page.getByRole("dialog", { name: "Delete “Doing”?" });
  await question.getByLabel("Its 1 item needs another status").selectOption("Backlog");
  await question.getByRole("button", { name: "Delete" }).click();
  await question.waitFor({ state: "detached" });
  const backlog = statuses.find((status) => status.group === "backlog");
  assert.equal(await statusOf(), backlog.id);
  await undo(page, "Deleted the status “Doing”");
  await waitUntil(statusOf, (id) => id === inProgress.id);

  // The board has it too, and the folder shows above it
  await page.getByRole("main").getByRole("link", { name: "Shop", exact: true }).click();
  await page.waitForURL("**/s/website?view=kanban");
  await page
    .getByRole("region", { name: /^Doing/ })
    .getByText("Choose photos")
    .waitFor();
  await page.getByRole("button", { name: /^redesign/ }).waitFor();
});

test("the history also gives a deleted label back to the items that had it", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "builder_pm" });
  const { space, add } = await addSpace(api);
  const { label } = await api("POST", "/api/labels", {
    spaceId: space.id,
    name: "design",
    color: "#ec4899",
  });
  const labelIds = [label.id];
  const items = [
    await add("Choose photos", { labelIds }),
    await add("Draw the logo", { labelIds }),
  ];
  const howMany = async () => {
    const all = (await api("GET", `/api/items?spaceId=${space.id}`)).items;
    return all.filter((item) => item.labelIds.includes(label.id)).length;
  };

  await page.goto(`${baseUrl}/s/website/settings/labels`);
  await pickFromRowMenu(page, "design", "Delete");
  await page.getByText("No labels yet.").waitFor();
  assert.equal(await howMany(), 0);

  // Someone changed their mind only later, and one of the items got another title by then
  await api("PATCH", `/api/items/${items[0].id}`, { title: "Choose five photos" });
  await page.getByRole("link", { name: "History", exact: true }).click();
  await page.getByRole("button", { name: 'Undo: Deleted the label "design"' }).click();
  await page.getByText('Undid: Deleted the label "design"').first().waitFor();
  assert.equal(await howMany(), 2);
});

test("the settings of a Space fit on a phone, also with long names", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "builder_pm", phone: true });
  const long = "Compare what the three hosts from last week offer for shops";
  const { space } = await addSpace(api, long);
  const send = (path, body) => api("POST", `/api/spaces/${space.id}/${path}`, body);
  await api("PATCH", "/api/modules/custom_fields", { spaceId: space.id, enabled: true });
  await api("POST", "/api/labels", { spaceId: null, name: long.slice(0, 48), color: "#ec4899" });
  await send("statuses", { name: long.slice(0, 48), group: "in_progress", color: "#ec4899" });
  await send("fields", { label: long, type: "select", options: [long, "Small", "Medium"] });
  await send("fields", { label: "The day it came", type: "date" });
  await send("item-templates", { name: long, title: long, subtasks: [long, "Pay"] });

  const checkWidth = async (what) => {
    const width = await page.evaluate(() => document.querySelector("main").scrollWidth);
    assert.ok(width <= 390, `${what} is ${width} pixels wide`);
  };
  await page.goto(`${baseUrl}/s/${space.slug}/settings/general`);
  const sections = page.getByRole("navigation", { name: "Settings sections" });
  for (const name of ["Modules", "Statuses", "Labels", "Custom fields", "Templates", "Agents"]) {
    await sections.getByRole("link", { name }).tap();
    await sections.getByRole("link", { name }).and(page.locator("[aria-current=page]")).waitFor();
    await page.getByRole("main").getByRole("heading", { level: 2 }).first().waitFor();
    await checkWidth(name);
  }

  await sections.getByRole("link", { name: "Templates" }).tap();
  await page.getByRole("button", { name: `Actions for "${long}"` }).tap();
  await page.getByRole("menuitem", { name: "Edit..." }).tap();
  const dialog = page.getByRole("dialog", { name: "Edit template" });
  await dialog.getByLabel("Name of the template").fill("Host");
  await dialog.getByRole("button", { name: "Save" }).tap();
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("button", { name: /^Host/ }).waitFor();
});
