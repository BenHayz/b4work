import assert from "node:assert/strict";
import { test } from "node:test";
import { startApp } from "./support/app.mjs";
import { waitUntil } from "./support/lists.mjs";

test("a backup can be restored in the app, and other open tabs follow", async (t) => {
  const { api, baseUrl, context, page } = await startApp(t, { preset: "custom" });
  const { spaces } = await api("GET", "/api/bootstrap");
  const work = spaces.find((s) => s.space.slug === "work").space;
  const { item } = await api("POST", "/api/items", { spaceId: work.id, title: "Order the paint" });

  await page.goto(`${baseUrl}/settings/backups`);
  await page.getByRole("button", { name: "Back up now" }).click();
  await page.getByText("Backup saved").waitFor();

  await api("PATCH", `/api/items/${item.id}`, { title: "Order the wallpaper" });
  await api("POST", "/api/items", { spaceId: work.id, title: "Added after the backup" });
  const otherTab = await context.newPage();
  await otherTab.goto(`${baseUrl}/s/work?view=list`);
  await otherTab.getByText("Order the wallpaper").first().waitFor();

  // The first one is the newest. B4Work made another one when it started.
  await page
    .getByRole("button", { name: /^Restore the backup from / })
    .first()
    .click();
  const dialog = page.getByRole("dialog", { name: /^Go back to / });
  await dialog.getByText(/^This backup has 2 Spaces and 1 item\.$/).waitFor();
  await dialog.getByRole("button", { name: "Restore this backup" }).click();
  await page.getByText(/^Last restore: /).waitFor();

  await otherTab.getByText("Order the paint").first().waitFor();
  assert.equal(await otherTab.getByText("Order the wallpaper").count(), 0);
  assert.equal(await otherTab.getByText("Added after the backup").count(), 0);

  // What was there until then is a backup too, so the restore can be taken back
  const safetyCopy = page.getByRole("listitem").filter({ hasText: "Before a restore" });
  await safetyCopy.getByRole("button", { name: /^Restore the backup from / }).click();
  await dialog.getByText(/^This backup has 2 Spaces and 2 items\.$/).waitFor();
  await dialog.getByRole("button", { name: "Restore this backup" }).click();
  await otherTab.getByText("Added after the backup").first().waitFor();
  assert.equal((await api("GET", `/api/items/${item.id}`)).item.title, "Order the wallpaper");
});

test("the history says what a change did, and undoes it", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "custom" });
  const { item } = await api("POST", "/api/items", { title: "Water the plants", priority: "low" });
  await api("PATCH", `/api/items/${item.id}`, { priority: "high" });

  await page.goto(`${baseUrl}/today`);
  await page.getByRole("link", { name: "History" }).click();
  await page.getByText("Priority: low → high").waitFor();
  await page.getByRole("button", { name: 'Undo: Updated "Water the plants"' }).click();
  await page
    .getByText(/^Undid: /)
    .first()
    .waitFor();
  assert.equal((await api("GET", `/api/items/${item.id}`)).item.priority, "low");
});

test("links to screens that moved still work", async (t) => {
  const { baseUrl, page } = await startApp(t, { preset: "custom" });
  for (const [path, heading, address] of [
    ["/settings", "Theme", "/settings/general"],
    ["/settings/modules", "Modules", "/settings/modules"],
    ["/settings/nothing-here", "Theme", "/settings/general"],
    ["/activity", "History", "/activity"],
    ["/activity?section=trash", "History", "/activity?section=trash"],
  ]) {
    await page.goto(`${baseUrl}${path}`);
    await page.getByRole("heading", { name: heading, exact: true }).waitFor();
    assert.equal(page.url(), `${baseUrl}${address}`);
  }
  await page.getByText("The trash is empty.").waitFor();
});

test("Settings About shows the bundled changelog, 1-click update flow, and keeps auto-checks off by default", async (t) => {
  const { baseUrl, page } = await startApp(t, { preset: "custom" });
  await page.goto(`${baseUrl}/settings/about`);
  await page.getByRole("heading", { name: "What's new" }).waitFor();
  await page.getByRole("button", { name: "Check for updates" }).waitFor();

  const autoCheck = page.getByRole("switch", { name: "Check for updates automatically" });
  assert.equal(await autoCheck.getAttribute("aria-checked"), "false");
  await autoCheck.click();
  await waitUntil(
    () => autoCheck.getAttribute("aria-checked"),
    (checked) => checked === "true",
  );

  await page.reload();
  await page.getByRole("heading", { name: "What's new" }).waitFor();
  assert.equal(
    await page
      .getByRole("switch", { name: "Check for updates automatically" })
      .getAttribute("aria-checked"),
    "true",
  );

  // Mock a newer release and 1-click install start to verify the UI flow end-to-end without touching GitHub
  const mockRelease = {
    state: "update_available",
    currentVersion: "1.7.0",
    repository: "example/b4work",
    repositorySource: "package",
    autoCheck: true,
    checkedAt: "2027-01-12T15:00:00.000Z",
    latestVersion: "1.8.0",
    tag: "v1.8.0",
    releaseUrl: "https://github.com/example/b4work/releases/tag/v1.8.0",
    publishedAt: "2027-01-12T15:00:00.000Z",
    notesMd: "- **One-click updates:** update B4Work right from Settings",
    installCommand:
      "npx --yes https://github.com/example/b4work/releases/download/v1.8.0/b4work.tgz install",
    message: null,
    install: {
      supported: true,
      unsupportedReason: null,
      phase: "idle",
      targetVersion: null,
      progressPercent: null,
      error: null,
      updatedAt: null,
    },
  };
  let installing = false;
  await page.route("**/api/about/check-updates", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ update: mockRelease }),
    }),
  );
  await page.route("**/api/about/install-update", (route) => {
    installing = true;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        update: {
          ...mockRelease,
          install: {
            supported: true,
            unsupportedReason: null,
            phase: "downloading",
            targetVersion: "1.8.0",
            progressPercent: 64,
            error: null,
            updatedAt: "2027-01-12T15:00:05.000Z",
          },
        },
      }),
    });
  });
  await page.route("**/api/about", async (route) => {
    if (!installing) return route.continue();
    const response = await route.fetch();
    const payload = await response.json();
    payload.update = {
      ...mockRelease,
      install: {
        supported: true,
        unsupportedReason: null,
        phase: "downloading",
        targetVersion: "1.8.0",
        progressPercent: 64,
        error: null,
        updatedAt: "2027-01-12T15:00:05.000Z",
      },
    };
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(payload),
    });
  });

  await page.getByRole("button", { name: "Check for updates" }).click();
  await page.getByText("B4Work 1.8.0 is available").waitFor();
  await page.getByText("update B4Work right from Settings").waitFor();
  await page.getByRole("button", { name: "Update to v1.8.0" }).click();
  await page.getByText("Downloading v1.8.0 (64%)…").first().waitFor();
});
