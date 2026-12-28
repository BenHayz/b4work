import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "../../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StdioClientTransport } from "../../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";
import { asAgent } from "./support/agents.mjs";
import { startApp } from "./support/app.mjs";
import { shows } from "./support/lists.mjs";

test("an agent that is connected in the settings can work in B4Work", async (t) => {
  const { baseUrl, home, page } = await startApp(t, { preset: "builder_pm" });
  mkdirSync(join(home, ".cursor")); // Someone used it here
  const servers = () => JSON.parse(readFileSync(join(home, ".cursor/mcp.json"), "utf8")).mcpServers;

  await page.goto(`${baseUrl}/agents`);
  await page.getByRole("button", { name: "Connect Cursor" }).click();
  await page.getByText(/^Restart Cursor, /).waitFor();

  // Starts B4Work the way the agent does
  const agent = new Client({ name: "cursor", version: "1.0.0" });
  await agent.connect(new StdioClientTransport(servers().b4work));
  const { content } = await agent.callTool({
    name: "b4work_ask_human",
    arguments: { title: "Paint the fence", question: "Green or blue?" },
  });
  assert.equal(JSON.parse(content[0].text).waitingOn, "user");
  await agent.close();
  await page.getByText("Green or blue?").first().waitFor();

  await page.getByRole("link", { name: "Connect an agent" }).click();
  await page.getByRole("heading", { name: "AI agents" }).waitFor();
  await page.getByRole("button", { name: "Disconnect Cursor" }).click();
  await page.getByText("Once you restart Cursor, it can't use B4Work anymore.").waitFor();
  assert.deepEqual(servers(), {});
});

test("a person answers what agents want to do, and undoes what they did", async (t) => {
  const app = await startApp(t, { preset: "builder_pm" });
  const { api, baseUrl, page } = app;
  const codex = asAgent(app, "codex");
  const { spaces } = await api("GET", "/api/spaces");
  const spaceId = spaces[0].space?.id ?? spaces[0].id;
  const { item: fence } = await api("POST", "/api/items", { spaceId, title: "Paint the fence" });
  const titles = async () =>
    (await api("GET", `/api/items?spaceId=${spaceId}`)).items.map(({ title }) => title).sort();

  await page.goto(`${baseUrl}/today`);
  const request = (title, commandId, payload, tainted = false) =>
    codex("/api/proposals", { title, commandId, payload, tainted });
  await request("Tidy up", "items.delete", { id: fence.id });
  const invoice = { spaceId, title: "Pay the invoice" };
  await request("From an email", "items.create", invoice, true);
  await request("Add the gate", "items.create", { spaceId, title: "Paint the gate" });
  // Today has them too, without a reload
  await page.getByRole("region", { name: "Needs me" }).getByRole("article").nth(2).waitFor();
  await page.getByRole("link", { name: /^Agents/ }).click();

  // Once the first one is gone, the next one is right under the pointer
  await page.getByRole("button", { name: "Approve: Add the gate", exact: true }).dblclick();
  await page.getByRole("status").getByText('Added "Paint the gate"').waitFor();
  await page.waitForTimeout(800);
  assert.deepEqual(await titles(), ["Paint the fence", "Paint the gate"]);

  // The next one is based on an email, so it asks once more, and not in the same double click
  const email = page.getByRole("article", { name: "From an email" });
  await email.getByText("This is based on text from outside, such as an email.").waitFor();
  await email.getByRole("button", { name: "Approve: From an email", exact: true }).dblclick();
  await page.waitForTimeout(800);
  assert.deepEqual(await titles(), ["Paint the fence", "Paint the gate"]);
  await email.getByRole("button", { name: "Yes, approve: From an email" }).click();
  await email.waitFor({ state: "detached" });
  await shows(titles, ["Paint the fence", "Paint the gate", "Pay the invoice"]);

  // Whatever the agent calls it, the card says what it does
  const tidyUp = page.getByRole("article", { name: "Tidy up" });
  await tidyUp.getByText("Deletes the item").waitFor();
  await tidyUp.getByRole("button", { name: "Paint the fence" }).click();
  const itemPanel = page.getByRole("complementary", { name: "Item", exact: true });
  await itemPanel.waitFor();
  await page.keyboard.press("Escape");
  await itemPanel.waitFor({ state: "detached" });
  // Wait past useApprovals' intentional 700ms double-click cooldown after the previous approval
  await page.waitForTimeout(800);
  await tidyUp.getByRole("button", { name: "Reject: Tidy up" }).click();
  await page.getByText("Nothing needs you right now.").waitFor();

  await page.getByRole("button", { name: 'Undo all: Created task "Paint the gate"' }).click();
  await page.getByText("Undid 1 change").waitFor();
  await shows(titles, ["Paint the fence", "Pay the invoice"]);
});

test("a request can be auto-approved once a rule is saved", async (t) => {
  const app = await startApp(t, { preset: "builder_pm" });
  const { baseUrl, page } = app;
  const codex = asAgent(app, "codex");
  const addTask = async (title) =>
    (await codex("/api/proposals", { title, commandId: "intake.capture", payload: { title } }))
      .proposal.status;

  assert.equal(await addTask("Buy paint"), "pending");
  await page.goto(`${baseUrl}/agents`);
  await page.getByRole("button", { name: "Auto-approve: Buy paint" }).click();
  const dialog = page.getByRole("dialog", { name: "Approve requests like this?" });
  await dialog
    .getByText("When Codex asks to add things to Intake, B4Work says yes for you.")
    .waitFor();
  await dialog.getByRole("button", { name: "Auto-approve and approve" }).click();
  await page.getByRole("status").getByText('Added "Buy paint"').waitFor();

  assert.equal(await addTask("Buy a brush"), "executed");
  await page.getByText(/ · Used 1 time, last /).waitFor();
  await page.getByRole("switch", { name: "When Codex asks to add things to Intake" }).click();
  await page.getByText("Off, so B4Work asks you").waitFor();
  assert.equal(await addTask("Buy tape"), "pending");
  await page.getByRole("article", { name: "Buy tape" }).waitFor();
});
