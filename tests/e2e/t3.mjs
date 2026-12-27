import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { Client } from "../../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StdioClientTransport } from "../../apps/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";
import { startFakeT3 } from "../setup/fakeT3.mts";
import { environmentWithHome, releaseCommand, startApp } from "./support/app.mjs";
import { waitUntil } from "./support/lists.mjs";

/** Puts stand-ins in front of T3 Code and of what opens it, so that nothing real starts. */
async function addT3(t) {
  const programs = mkdtempSync(join(tmpdir(), "b4work-e2e-programs-"));
  const t3 = await startFakeT3(programs);
  const opened = join(programs, "opened.txt");
  writeFileSync(opened, "");
  for (const name of ["open", "xdg-open"]) {
    writeFileSync(join(programs, name), `#!/bin/sh\necho "$1" >> "${opened}"\n`, { mode: 0o755 });
  }
  process.env.PATH = `${programs}${delimiter}${process.env.PATH}`;
  t.after(async () => {
    await t3.close();
    rmSync(programs, { recursive: true, force: true });
  });
  return { t3, readOpened: () => readFileSync(opened, "utf8").trim() };
}

test("a person has an agent in T3 Code work on an item, and answers it", async (t) => {
  const { t3, readOpened } = await addT3(t);
  const { api, baseUrl, dataDir, home, page } = await startApp(t, { preset: "builder_pm" });
  const versions = ["origin/HEAD"];
  t3.projects.push(
    { id: "shop", title: "Shop", workspaceRoot: "/Users/alex/code/shop", versions },
    { id: "blog", title: "Blog", workspaceRoot: "/Users/alex/code/blog", versions },
  );
  const model = {
    instanceId: "codex",
    model: "gpt-6-codex",
    options: [{ id: "effort", value: "high" }],
  };
  t3.addChat({ model });
  const { spaces } = await api("GET", "/api/spaces");
  const spaceId = spaces[0].space?.id ?? spaces[0].id;
  const { item } = await api("POST", "/api/items", { spaceId, title: "Fix the login of the shop" });

  await page.goto(`${baseUrl}/settings/connections`);
  await page.getByRole("switch", { name: "Start agents in T3 Code" }).click();
  await page.getByText("gpt-6-codex, high").waitFor();

  await page.goto(`${baseUrl}/agents?item=${item.id}`);
  const panel = page.getByRole("complementary", { name: "Item", exact: true });
  await panel.getByRole("button", { name: "Work on it" }).click();
  const dialog = page.getByRole("dialog", { name: "Where should the agent work?" });
  await dialog.getByText("/Users/alex/code/shop").waitFor();
  const isFocused = (locator) => locator.evaluate((element) => element === document.activeElement);
  assert.ok(await isFocused(dialog.getByRole("combobox", { name: "Project in T3 Code" })));
  await dialog.getByRole("button", { name: "Start" }).click();
  await page.getByText('Started an agent on "Fix the login of the shop" in Shop').waitFor();
  assert.ok(await isFocused(panel.getByRole("button", { name: "Open in T3" })));
  const chat = t3.chats[1];
  assert.deepEqual(
    [chat.title, chat.projectId, chat.worktree, chat.model],
    ["Fix the login of the shop", "shop", "origin/HEAD", model],
  );
  assert.match(chat.messages[0].text, new RegExp(item.id));
  await panel.getByRole("button", { name: "Open in T3" }).click();
  await page.waitForTimeout(500);
  assert.equal(
    readOpened(),
    `t3code://threads/${t3.environment}/${encodeURIComponent(chat.threadId)}`,
  );

  // The agent reads the item itself, and T3 Code has told it which chat it is in
  const agent = new Client({ name: "codex", version: "1.0.0" });
  await agent.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [releaseCommand, "mcp"],
      env: {
        ...environmentWithHome(home),
        B4WORK_DB_PATH: join(dataDir, "e2e.sqlite"),
        T3CODE_THREAD_ID: chat.threadId,
      },
    }),
  );
  t.after(() => agent.close());
  const use = async (name, input) => {
    const { content, isError } = await agent.callTool({ name, arguments: input });
    assert.ok(!isError, `${name}: ${content[0].text}`);
    return JSON.parse(content[0].text);
  };
  const started = await use("b4work_start_work", { itemId: item.id });
  assert.equal(started.title, "Fix the login of the shop");
  await use("b4work_ask_human", { itemId: item.id, question: "Also for old accounts?" });

  const reply = panel.getByRole("textbox", { name: 'Reply to "Fix the login of the shop"' });
  await reply.fill("Yes, for all of them");
  await panel.getByRole("button", { name: "Reply to the agent" }).click();
  await page.getByText('Sent to the agent that works on "Fix the login of the shop"').waitFor();
  assert.match(chat.messages.at(-1).text, /Yes, for all of them/);

  // One click is enough for an answer, and someone can take it back before the agent gets it
  const { item: offer } = await api("POST", "/api/items", { spaceId, title: "Send the offer" });
  for (const itemId of [item.id, offer.id]) {
    const answers = ["Yes (Recommended)", "Not yet"];
    await use("b4work_ask_human", { itemId, question: "Shall I go on?", answers });
  }
  const needsMe = page.getByRole("region", { name: "Needs me" });
  const yes = needsMe.getByRole("button", { name: /^Yes, recommended: / });
  await yes.nth(1).waitFor();
  const before = chat.messages.length;
  await yes.first().click();
  const answered = page
    .getByRole("status")
    .filter({ hasText: 'Answered "Yes" on "Send the offer"' });
  await answered.getByRole("button", { name: "Undo" }).click();
  await yes.nth(1).waitFor();
  // The next item moves up once one is answered, right under a double click
  await yes.first().hover();
  for (const clickCount of [1, 2]) {
    await page.mouse.down({ clickCount });
    await page.mouse.up({ clickCount });
    await yes.nth(1).waitFor({ state: "detached" });
  }

  await use("b4work_finish_work", {
    itemId: item.id,
    summary: "Long names work now",
    links: [{ url: "https://github.com/acme/shop/pull/7" }],
  });
  await needsMe.getByText("Ready to check: Long names work now").waitFor();
  await needsMe.getByRole("button", { name: 'Open in T3: "Fix the login of the shop"' }).waitFor();
  await needsMe.getByRole("link", { name: "Pull request 7" }).waitFor();
  await needsMe.getByRole("button", { name: 'Looks good: "Fix the login of the shop"' }).click();
  await page.getByText('Completed "Fix the login of the shop"').waitFor();
  const read = () => chat.messages.slice(before).map(({ text }) => text.split("\n")[2]);
  await waitUntil(read, (replies) => replies.length > 0, 15_000);
  // Goes out last, so nothing else is on its way after it
  await api("POST", `/api/items/${offer.id}/reply`, { body: "By Friday", handback: "agent" });
  assert.deepEqual(read(), ["Yes", "By Friday"], "Only one of the three clicks still counts");

  // Data-driven sync: open PRs from T3 Code appear in Needs me and auto-complete once merged
  const prUrl = "https://git.example.com/alex/shop/pulls/42";
  const prChat = t3.addChat({
    projectId: "shop",
    title: "Refactor checkout flow",
    status: "idle",
    model,
    waitsFor: {
      pullRequests: [
        { url: prUrl, number: 42, repository: "alex/shop", state: "open", watching: false },
      ],
    },
  });
  await page.goto(`${baseUrl}/settings/connections`);
  await page.getByRole("switch", { name: "Sync open pull requests and waiting chats" }).click();
  await page.getByRole("button", { name: "Sync now" }).click();
  await page.getByText(/T3 Code sync:/).waitFor();

  await page.goto(`${baseUrl}/agents`);
  await needsMe.getByText("Refactor checkout flow").waitFor();
  await needsMe.getByRole("button", { name: 'Open in T3: "Refactor checkout flow"' }).waitFor();
  await needsMe.getByRole("link", { name: "PR #42" }).waitFor();

  // Merge the PR in T3 Code -> next sync marks the B4Work item done automatically
  prChat.waitsFor.pullRequests = [
    { url: prUrl, number: 42, repository: "alex/shop", state: "merged", watching: false },
  ];
  const syncRes = await api("POST", "/api/t3/sync", {});
  assert.equal(syncRes.result.completed, 1);
  await needsMe.getByText("Refactor checkout flow").waitFor({ state: "detached" });
});
