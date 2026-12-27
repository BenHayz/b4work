import assert from "node:assert/strict";
import { test } from "node:test";
import { shiftClock } from "../setup/clock.mts";
import { startApp } from "./support/app.mjs";
import { waitUntil } from "./support/lists.mjs";

test("the app has an icon and can be installed", async (t) => {
  const { baseUrl, page } = await startApp(t, { preset: "custom" });
  await page.goto(`${baseUrl}/today`);
  const manifestUrl = await page.locator('link[rel="manifest"]').getAttribute("href");
  const manifestRes = await fetch(`${baseUrl}${manifestUrl}`);
  assert.match(manifestRes.headers.get("content-type"), /^application\/manifest\+json/);
  const manifest = await manifestRes.json();

  const icons = [
    ...manifest.icons.map((icon) => icon.src),
    await page.locator('link[rel="icon"]').first().getAttribute("href"),
    await page.locator('link[rel="apple-touch-icon"]').getAttribute("href"),
  ];
  for (const icon of icons) {
    const res = await fetch(`${baseUrl}${icon}`);
    assert.match(res.headers.get("content-type"), /^image\//, `${icon} is not an image`);
  }

  // Chrome's own list of what stops a page from being installed as an app
  const devtools = await page.context().newCDPSession(page);
  const { installabilityErrors } = await devtools.send("Page.getInstallabilityErrors");
  const errors = installabilityErrors.map((e) => e.errorId);
  assert.deepEqual(
    errors.filter((id) => id !== "in-incognito"),
    [],
  );
});

test("the theme follows the computer until you choose one, and so does the title bar", async (t) => {
  const { baseUrl, page } = await startApp(t, { preset: "custom" });
  const colors = () =>
    page.evaluate(() => {
      const titleBar = document.querySelector('meta[name="theme-color"]').content;
      const { theme, palette } = document.documentElement.dataset;
      return `${theme} ${palette} ${titleBar}`;
    });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(`${baseUrl}/settings/general`);
  assert.equal(await colors(), "light default #ffffff");
  await page.emulateMedia({ colorScheme: "dark" });
  await waitUntil(colors, (now) => now === "dark default #111111");

  await page.getByRole("radio", { name: "Grove" }).click();
  assert.equal(await colors(), "dark grove #0f1512");
  await page.reload();
  assert.equal(await colors(), "dark grove #0f1512");

  await page.getByRole("radio", { name: "Light" }).click();
  assert.equal(await colors(), "light grove #ffffff");
  await page.reload();
  assert.equal(await colors(), "light grove #ffffff");
});

test("browsers from when everything was dark stay dark", async (t) => {
  const { baseUrl, page } = await startApp(t, { preset: "custom" });
  await page.emulateMedia({ colorScheme: "light" });
  await page.addInitScript(() => localStorage.setItem("b4work-sidebar-collapsed", "0"));
  await page.goto(`${baseUrl}/today`);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
});

test("a link can start a capture, which saves nothing until Enter", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "custom" });
  await page.goto(`${baseUrl}/?capture=${encodeURIComponent("Call the plumber !high")}`);
  const input = page.getByRole("combobox");
  await input.waitFor();
  assert.equal(await input.inputValue(), "Call the plumber !high");
  await page.waitForURL(`${baseUrl}/today`);
  assert.equal((await api("GET", "/api/items")).total, 0);

  await page.getByText("Call the plumber", { exact: false }).first().waitFor();
  await input.press("Enter");
  await input.waitFor({ state: "detached" });
  const { items } = await api("GET", "/api/items");
  assert.deepEqual(
    items.map((item) => [item.title, item.priority]),
    [["Call the plumber", "high"]],
  );

  // Reloading, or opening Capture again, starts empty
  await page.reload();
  await page.getByRole("heading", { name: /^Today/ }).waitFor();
  assert.equal(await page.getByRole("combobox").count(), 0);
  await page.keyboard.press("c");
  await input.waitFor();
  assert.equal(await input.inputValue(), "");
});

test("closing a window gives the keyboard back to where it was", async (t) => {
  const { baseUrl, page } = await startApp(t, { preset: "custom" });
  await page.goto(`${baseUrl}/today`);
  const opener = page.getByRole("button", { name: /^Shortcuts/ });
  await opener.focus();
  await page.keyboard.press("Enter");
  const window = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await window.waitFor();
  await page.keyboard.press("Escape");
  await window.waitFor({ state: "detached" });
  assert.equal(await opener.evaluate((button) => button === document.activeElement), true);
});

test("a tab left open overnight shows the next day, and keeps your place in a text", async (t) => {
  const { api, baseUrl, page } = await startApp(t, { preset: "custom" });
  const { item } = await api("POST", "/api/items", {
    title: "Call the plumber",
    scheduledFor: "2026-12-22",
  });
  await page.goto(`${baseUrl}/today?item=${item.id}`);
  const panel = page.getByRole("complementary", { name: "Item", exact: true });
  await panel.getByRole("button", { name: "Add notes" }).click();
  await panel.getByRole("textbox", { name: "Notes" }).click();
  await page.keyboard.type("Ask about the tap");
  const leftovers = page.getByRole("region", { name: "Left from earlier" });
  assert.equal(await leftovers.count(), 0);

  await page.evaluate(shiftClock, 20 * 60 * 60 * 1000);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await leftovers.getByText("Call the plumber").waitFor();
  await page.keyboard.type(" and the bill");
  await waitUntil(
    async () => (await api("GET", `/api/items/${item.id}`)).item.description,
    (notes) => notes === "Ask about the tap and the bill",
  );
});

test("many open tabs don't get in each other's way", async (t) => {
  const { api, baseUrl, context } = await startApp(t, { preset: "custom" });
  // Tabs under test all say that someone sees them, so they are told which one it is
  await context.addInitScript(() => {
    let isSeen = true;
    Object.defineProperty(document, "visibilityState", {
      get: () => (isSeen ? "visible" : "hidden"),
    });
    window.setSeen = (now) => {
      if (now === isSeen) return;
      isSeen = now;
      document.dispatchEvent(new Event("visibilitychange"));
    };
  });
  const tabs = [];
  const see = async (tab) => {
    for (const other of tabs) await other.evaluate((now) => window.setSeen(now), other === tab);
  };
  // Browsers open six connections to one address, and every live one counts
  for (let n = 0; n < 8; n++) {
    const tab = await context.newPage();
    await tab.goto(`${baseUrl}/intake`);
    await tab.getByRole("heading", { name: "Intake" }).waitFor();
    tabs.push(tab);
    await see(tab);
  }

  // The second one has missed this in the background, and has it when someone looks at it
  await api("POST", "/api/items", { title: "Call the plumber" });
  await tabs[7].getByText("Call the plumber").waitFor();
  await see(tabs[1]);
  await tabs[1].getByText("Call the plumber").waitFor();
  await api("POST", "/api/items", { title: "Paint the hall" });
  await tabs[1].getByText("Paint the hall").waitFor();
});
