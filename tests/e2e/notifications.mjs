import assert from "node:assert/strict";
import { test } from "node:test";
import { asAgent } from "./support/agents.mjs";
import { startApp } from "./support/app.mjs";
import { shows } from "./support/lists.mjs";

test("notifications say what agents need, and a click on one leads there", async (t) => {
  const app = await startApp(t, { preset: "builder_pm" });
  const { api, baseUrl, context, page } = app;
  const claude = asAgent(app, "claude-code");
  await context.grantPermissions(["notifications"]);
  await context.addInitScript(() => {
    // They have no place to appear here, so the page keeps them
    window.shownNotifications = [];
    window.Notification = class extends window.Notification {
      // A browser without windows says "denied" here, whatever the permission
      static permission = "granted";
      constructor(title, options) {
        super(title, options);
        window.shownNotifications.push(this);
      }
    };
    // Tabs under test all think that someone looks at them
    document.hasFocus = () => !window.looksElsewhere;
  });
  /** In all windows together. */
  const listShown = async () => {
    const titles = await Promise.all(
      context
        .pages()
        .map((tab) => tab.evaluate(() => window.shownNotifications.map(({ title }) => title))),
    );
    return titles.flat();
  };
  /** Waits for a notification, and clicks it. */
  const click = async (title) => {
    await page.waitForFunction(
      (wanted) => window.shownNotifications.at(-1)?.title === wanted,
      title,
    );
    await page.evaluate(() => window.shownNotifications.at(-1).onclick());
  };

  await page.goto(`${baseUrl}/settings/general`);
  const toggle = page.getByRole("switch", { name: "Show notifications" });
  const alertsStreamReady = page.waitForResponse(
    (res) => res.url().includes("/api/stream?alerts=1") && res.ok(),
  );
  await toggle.click();
  await page.getByRole("button", { name: "Show an example" }).waitFor();
  await alertsStreamReady;
  assert.deepEqual(await listShown(), ["Notifications are on"]);

  // While someone looks at B4Work, it says so itself
  const { item: gate } = await api("POST", "/api/items", { title: "Fix the gate" });
  const run = (command, input) => claude(`/api/commands/agents.${command}`, input);
  await run("start_work", { itemId: gate.id });
  await run("ask_human", { itemId: gate.id, question: "Blue or green?" });
  const message = page.getByRole("status").filter({ hasText: "Claude Code asks about" });
  await message.getByText('Claude Code asks about "Fix the gate": Blue or green?').waitFor();
  assert.equal((await listShown()).length, 1);

  // Otherwise the computer does. A second window doesn't say it again
  const other = await context.newPage();
  await other.goto(`${baseUrl}/today`);
  await other.getByText("Blue or green?").first().waitFor();
  for (const tab of [page, other]) {
    await tab.evaluate(() => {
      window.looksElsewhere = true;
    });
  }
  await run("finish_work", { itemId: gate.id, summary: "The gate is green now." });
  await shows(listShown, ["Notifications are on", 'Claude Code finished "Fix the gate"']);
  // Give the second tab a brief moment to verify it did not fire a duplicate notification
  await page.waitForTimeout(250);
  assert.deepEqual(await listShown(), [
    "Notifications are on",
    'Claude Code finished "Fix the gate"',
  ]);
  await other.close();

  await run("ask_human", { itemId: gate.id, question: "One coat or two?" });
  await click('Claude Code asks about "Fix the gate"');
  const panel = page.getByRole("complementary", { name: "Item", exact: true });
  await panel.getByText("One coat or two?").first().waitFor();

  await claude("/api/proposals", {
    title: "Delete the gate",
    commandId: "items.delete",
    payload: { id: gate.id },
  });
  await click("Claude Code asks for your approval");
  await page.getByRole("button", { name: "Reject: Delete the gate" }).waitFor();
  await shows(() => new URL(page.url()).pathname, "/agents");
});
