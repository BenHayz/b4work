import type { AddressInfo } from "node:net";
import type { Actor, Status } from "@b4work/contracts";
import { addEmail, B4WorkCore } from "@b4work/core";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { connectToDaemon, openDataFile } from "../mcp/api.ts";
import { type Agent, connectAgent } from "./agent.ts";

const TODAY = "2026-12-22";
const REPOSITORY = "/Users/alex/secret-client/website";
const EMAIL: { actor: Actor } = { actor: { type: "system", id: "email" } };
const CODEX: { actor: Actor } = { actor: { type: "agent", id: "codex" } };

/** The filter of a view that leaves nothing out, apart from done items. */
const EVERYTHING = { blockedState: "all", dueWindow: "any", includeCompleted: false } as const;

const titles = (list: Array<{ title: string }>) => list.map(({ title }) => title);

describe("What agents read in B4Work", () => {
  let core: B4WorkCore;
  let agent: Agent;
  let website: string;
  let statuses: Status[];

  beforeEach(async () => {
    core = new B4WorkCore(":memory:");
    const created = core.createSpace({
      name: "Website",
      template: "project",
      repoPath: REPOSITORY,
    });
    const { space } = created;
    website = space.id;
    statuses = created.statuses;
    core.updateSpace(space.id, {
      settings: { ...space.settings, agentInstructions: "Work on a branch." },
    });
    agent = await connectAgent(await openDataFile(core));
  });

  afterEach(async () => {
    await agent.close();
    core.close();
  });

  const shortIdOf = ({ id }: { id: string }) => id.slice(0, 8);
  const comment = (itemId: string, body: string, by?: { actor: Actor }) =>
    core.createItemComment({ itemId, kind: "note", body }, by);
  const statusId = (name: string) => statuses.find((status) => status.name === name)?.id;

  /** An item that has a value for most things. */
  function createFullItem() {
    const label = core.createLabel({ spaceId: website, name: "bug", color: "#ef4444" });
    const cycle = core.createCycle({
      spaceId: website,
      name: "Launch",
      startDate: TODAY,
      endDate: "2027-01-03",
    });
    const field = core.createFieldDefinition({
      spaceId: website,
      label: "Browser",
      type: "select",
      options: ["Safari", "Firefox"],
    });
    return core.createItem({
      spaceId: website,
      title: "Fix the menu",
      description: "It stays open.",
      statusId: statusId("In Progress"),
      priority: "high",
      waitingOn: "me",
      waitingNote: "Which color?",
      scheduledFor: TODAY,
      dueAt: "2026-12-24T23:59:59.000Z",
      estimatedMinutes: 30,
      labelIds: [label.id],
      cycleId: cycle.id,
      fields: { [field.key]: "Safari" },
    });
  }

  it("lists items with names instead of IDs, and without what is empty", async () => {
    const menu = createFullItem();
    const milk = core.createItem({ title: "Buy milk", scheduledFor: TODAY });
    const { items, ...rest } = await agent.use("list_items");
    expect(rest).toEqual({ total: 2 });
    expect(items).toEqual([
      {
        id: shortIdOf(milk),
        title: "Buy milk",
        space: "Personal",
        list: "General",
        status: "Next",
        scheduledFor: TODAY,
      },
      {
        id: shortIdOf(menu),
        title: "Fix the menu",
        space: "Website",
        list: "General",
        status: "In Progress",
        priority: "high",
        waitingOn: "user",
        waitingNote: "Which color?",
        scheduledFor: TODAY,
        dueOn: "2026-12-24",
        estimatedMinutes: 30,
        labels: ["bug"],
        cycle: "Launch",
        fields: { Browser: "Safari" },
        hasDescription: true,
      },
    ]);

    const [, described] = (await agent.use("list_items", { includeDescriptions: true })).items;
    expect(described).toMatchObject({ description: "It stays open." });
    expect(described).not.toHaveProperty("hasDescription");
  });

  it("gives an overview of today and of each Space", async () => {
    const menu = createFullItem();
    core.createItem({ title: "Pay the rent", scheduledFor: "2026-12-19" });
    core.createItem({ title: "An idea" });
    core.createLabel({ spaceId: null, name: "home", color: "#22c55e" });
    core.createSpaceItemTemplate({ spaceId: website, name: "Release", title: "Release it" });
    core.createSmartView({ name: "Everything", filter: EVERYTHING });

    const briefing = await agent.use("get_briefing");
    expect(briefing).toMatchObject({
      date: "2026-12-22, Tuesday",
      waitingForUser: [{ title: "Fix the menu", waitingNote: "Which color?" }],
      fromEarlier: [{ title: "Pay the rent", scheduledFor: "2026-12-19" }],
      counts: { openItems: 3, inIntake: 1 },
      labels: ["home"],
      views: ["Everything"],
    });
    // It is planned for today as well, and described above
    expect(briefing.today).toEqual([{ id: shortIdOf(menu), title: "Fix the menu" }]);
    expect(briefing.spaces).toEqual([
      {
        name: "Website",
        instructions: "Work on a branch.",
        openItems: 1,
        statuses: ["Backlog", "Todo", "In Progress", "Done", "Canceled"],
        labels: ["bug"],
        templates: ["Release"],
        cycles: ["Launch"],
        lists: [
          {
            id: expect.stringMatching(/^[0-9a-f]{8}$/),
            name: "General",
            openItems: 1,
          },
        ],
        hasRepository: true,
      },
      {
        name: "Personal",
        description: "Everyday goals, life admin, habits, and notes.",
        openItems: 2,
        statuses: ["Next", "Active", "Done", "Dropped"],
        lists: [
          {
            id: expect.stringMatching(/^[0-9a-f]{8}$/),
            name: "General",
            openItems: 1,
          },
          {
            id: expect.stringMatching(/^[0-9a-f]{8}$/),
            name: "Inbox",
            openItems: 1,
          },
        ],
      },
    ]);
  });

  it("shortens long lists in the briefing", async () => {
    for (let n = 1; n <= 28; n++) core.createItem({ title: `Task ${n}`, scheduledFor: TODAY });
    const { today } = await agent.use("get_briefing");
    expect(today).toHaveLength(26);
    expect(today.at(-1)).toBe("and 3 more");
  });

  it("tells everything about a Space, by its name or its address", async () => {
    createFullItem();
    const texts = core.createItem({ spaceId: website, title: "Write the texts" });
    core.createItem({
      spaceId: website,
      parentId: texts.id,
      title: "Check the spelling",
      waitingOn: "agent",
    });
    core.createItem({ spaceId: website, title: "Draw a logo", waitingOn: "agent" });
    core.createPage({ spaceId: website, title: "Plan", contentMd: "First the menu" });
    core.createCycle({
      spaceId: website,
      name: "Sketches",
      startDate: "2026-12-01",
      endDate: "2026-12-07",
      status: "completed",
    });
    core.setModuleConfig("habits", { spaceId: website, enabled: true });
    core.createHabit({ spaceId: website, title: "Read feedback", targetPerWeek: 5 });
    const byName = await agent.use("get_space_context", { space: "website" });
    expect(byName).toMatchObject({
      name: "Website",
      instructions: "Work on a branch.",
      openItems: 3,
      fields: [{ name: "Browser", type: "select", options: ["Safari", "Firefox"] }],
      // Without the one that is over
      cycles: [{ name: "Launch", to: "2027-01-03", done: 0, total: 1 }],
      counts: { inProgress: 1, waitingForUser: 1, withAgents: 2, dueInNext7Days: 1 },
      pages: [{ title: "Plan" }],
      habits: [{ title: "Read feedback", daysPerWeek: 5, doneToday: false }],
    });
    expect(byName.statuses).toContainEqual({ name: "In Progress", kind: "in_progress", items: 1 });
    expect(titles(byName.withAgents).sort()).toEqual(["Check the spelling", "Draw a logo"]);
    expect(byName.withAgents).toContainEqual(
      expect.objectContaining({
        title: "Check the spelling",
        parentId: shortIdOf(texts),
        partOf: "Write the texts",
      }),
    );
    expect(titles(byName.nextUp)).toEqual(["Write the texts"]);
    expect(titles(byName.otherOpenItems)).toEqual(["Fix the menu"]);
    core.updateSpace(website, { name: "The new website" });
    expect(await agent.use("get_space_context", { space: "website" })).toMatchObject({
      name: "The new website",
    });
  });

  it("says how much more there is in a full Space", async () => {
    for (let n = 1; n <= 60; n++) {
      core.createItem({
        spaceId: website,
        title: `Task ${n}`,
        waitingOn: n <= 30 ? "agent" : null,
      });
    }
    const space = await agent.use("get_space_context", { space: "website" });
    const listed = [...space.withAgents, ...space.nextUp, ...space.otherOpenItems];
    const more = Number(listed.pop().match(/^and (\d+) more$/)[1]);
    expect(new Set(titles(listed)).size).toBe(listed.length);
    expect(listed.length + more).toBe(60);
  });

  it("reports true totals in get_briefing and missing pages in get_space_context when past display limits (#178)", async () => {
    for (let i = 0; i < 63; i += 1) {
      core.createItem({ spaceId: website, title: `Waiting ${i}`, waitingOn: "me" });
    }
    for (let i = 0; i < 45; i += 1) {
      core.createItem({
        spaceId: website,
        title: `Overdue ${i}`,
        dueAt: "2026-11-01T23:59:59.000Z",
      });
    }
    core.createItem({
      spaceId: website,
      title: "Urgent bill for tomorrow",
      priority: "urgent",
      dueAt: "2026-12-23T23:59:59.000Z",
    });
    for (let i = 0; i < 230; i += 1) {
      core.createItem({ spaceId: website, title: `Earlier ${i}`, scheduledFor: "2026-12-10" });
    }
    for (let i = 0; i < 120; i += 1) {
      core.createItem({ spaceId: website, title: `Today ${i}`, scheduledFor: TODAY });
    }
    for (let i = 0; i < 27; i += 1) {
      core.createPage({ spaceId: website, title: `Price page ${i}`, contentMd: `Notes ${i}` });
    }

    const briefing = await agent.use("get_briefing");
    expect(briefing.waitingForUser.at(-1)).toBe("and 38 more");
    expect(briefing.due[0]).toMatchObject({
      title: "Urgent bill for tomorrow",
      priority: "urgent",
    });
    expect(briefing.due.at(-1)).toBe("and 21 more");
    expect(briefing.fromEarlier.at(-1)).toBe("and 205 more");
    expect(briefing.today.at(-1)).toBe("and 95 more");

    const space = await agent.use("get_space_context", { space: "website" });
    expect(space.counts.waitingForUser).toBe(63);
    expect(space.pages).toHaveLength(7);
    expect(space.pages.at(-1)).toBe("and 21 more, see b4work_list_pages");
  });

  it("never says where a repository is", async () => {
    const menu = createFullItem();
    const answers = [
      await agent.use("get_briefing"),
      await agent.use("get_space_context", { space: "Website" }),
      await agent.use("list_items", { space: "Website" }),
      await agent.use("get_item", { itemId: menu.id, history: true }),
      await agent.client.readResource({ uri: "b4work://briefing" }),
      await agent.client.readResource({ uri: "b4work://spaces/website" }),
      await agent.client.readResource({ uri: `b4work://items/${menu.id}` }),
    ];
    expect(JSON.stringify(answers)).not.toMatch(/secret-client|repoPath/);
  });

  it("finds items by names, days and who they wait for", async () => {
    createFullItem();
    core.createItem({ spaceId: website, title: "Choose a font", scheduledFor: "2026-12-30" });
    core.createItem({ title: "Buy milk", dueAt: "2026-12-23T23:59:59.000Z" });
    core.createItem({ title: "An idea" });
    const done = core.createItem({ spaceId: website, title: "Get a domain" });
    core.updateItem(done.id, { completedAt: "2026-12-20T10:00:00.000Z" });

    const find = async (input: Record<string, unknown>) =>
      titles((await agent.use("list_items", input)).items ?? []);
    expect(await find({ space: "Website", status: "in progress" })).toEqual(["Fix the menu"]);
    expect(await find({ status: ["in_progress", "Backlog"] })).toEqual(["Fix the menu"]);
    expect(await find({ label: "BUG" })).toEqual(["Fix the menu"]);
    expect(await find({ cycle: "launch" })).toEqual(["Fix the menu"]);
    expect(await find({ priority: ["high", "urgent"] })).toEqual(["Fix the menu"]);
    expect(await find({ waitingOn: "user" })).toEqual(["Fix the menu"]);
    expect(await find({ space: "Website", waitingOn: "nobody" })).toEqual(["Choose a font"]);
    expect((await find({ space: "Personal" })).sort()).toEqual(["An idea", "Buy milk"]);
    expect(await find({ intake: true })).toContain("An idea");
    // Planned or due
    expect((await find({ to: "2026-12-24" })).sort()).toEqual(["Buy milk", "Fix the menu"]);
    expect(await find({ from: "2026-12-25" })).toEqual(["Choose a font"]);
    expect(await find({ dueTo: "2026-12-23" })).toEqual(["Buy milk"]);
    // Done items come only when they are asked for, in one way or another
    expect(await find({ space: "Website" })).not.toContain("Get a domain");
    expect(await find({ space: "Website", includeCompleted: true })).toContain("Get a domain");
    expect(await find({ status: "done" })).toEqual(["Get a domain"]);
    expect(await find({ completedFrom: "2026-12-19" })).toEqual(["Get a domain"]);
    expect(await find({ completedFrom: "2026-12-21" })).toEqual([]);
  });

  it("finds subtasks, and what other items hold up", async () => {
    const page = core.createItem({ spaceId: website, title: "Build the page" });
    core.createItem({ spaceId: website, parentId: page.id, title: "Header" });
    core.createItem({ spaceId: website, title: "Publish it", blockedByIds: [page.id] });

    const find = async (input: Record<string, unknown>) =>
      titles((await agent.use("list_items", input)).items);
    expect(await find({ parentId: shortIdOf(page) })).toEqual(["Header"]);
    expect((await find({ topLevelOnly: true })).sort()).toEqual(["Build the page", "Publish it"]);
    expect(await find({ blocked: true })).toEqual(["Publish it"]);
    expect((await find({ blocked: false })).sort()).toEqual(["Build the page", "Header"]);

    const { items } = await agent.use("list_items", { space: "Website" });
    expect(items).toContainEqual(expect.objectContaining({ subtasks: { done: 0, total: 1 } }));
    expect(items).toContainEqual(expect.objectContaining({ openBlockers: 1 }));
  });

  it("shows saved views by name, without other filters", async () => {
    createFullItem();
    core.createItem({ title: "Buy milk", scheduledFor: TODAY });
    core.createSmartView({ name: "My bugs", filter: { ...EVERYTHING, priorities: ["high"] } });
    for (const view of ["my bugs", "High Priority"]) {
      const { total, items } = await agent.use("list_items", { view });
      expect(total).toBe(1);
      expect(titles(items)).toEqual(["Fix the menu"]);
    }
    expect(await agent.fail("list_items", { view: "My bugs", space: "Website" })).toBe(
      "Error: A view has its own filters. Leave out space.",
    );
    expect(await agent.fail("list_items", { view: "Nope" })).toMatch(
      /^Error: There is no view called "Nope"\. Use My bugs, /,
    );
  });

  it("gives long lists in parts", async () => {
    for (const title of ["One", "Two", "Three"]) core.createItem({ title, scheduledFor: TODAY });
    const first = await agent.use("list_items", { limit: 2 });
    expect(first).toMatchObject({ total: 3, nextOffset: 2 });
    const second = await agent.use("list_items", { limit: 2, offset: first.nextOffset });
    expect(second).not.toHaveProperty("nextOffset");
    expect(titles([...first.items, ...second.items]).sort()).toEqual(["One", "Three", "Two"]);
  });

  it("searches items, comments and pages", async () => {
    const menu = createFullItem();
    comment(menu.id, "The zephyr theme breaks it");
    core.createPage({ spaceId: website, title: "Colors", contentMd: "Like a zephyr" });
    const old = core.createItem({ title: "Zephyr trial" });
    core.updateItem(old.id, { completedAt: "2026-12-20T10:00:00.000Z" });

    const { found, results } = await agent.use("search", { query: "zephyr" });
    expect(found).toBe(3);
    expect(results).toContainEqual({
      kind: "item",
      id: shortIdOf(menu),
      title: "Fix the menu",
      space: "Website",
      text: "The zephyr theme breaks it",
    });
    expect(results).toContainEqual(
      expect.objectContaining({ kind: "page", title: "Colors", text: "Like a zephyr" }),
    );
    expect(results).toContainEqual({
      kind: "item",
      id: shortIdOf(old),
      title: "Zephyr trial",
      space: "Personal",
      done: true,
    });

    const find = async (input: Record<string, unknown>) =>
      titles((await agent.use("search", { query: "zephyr", ...input })).results ?? []);
    expect(await find({ space: "website", kind: "item" })).toEqual(["Fix the menu"]);
    expect(await find({ space: "Personal" })).toEqual(["Zephyr trial"]);
    expect(await find({ onlyOpen: true, kind: "item" })).toEqual(["Fix the menu"]);
    expect(await agent.use("search", { query: "unheard-of" })).toEqual({ found: 0 });
  });

  it("reads an item with everything that belongs to it", async () => {
    const menu = createFullItem();
    const page = core.createItem({ spaceId: website, title: "Build the page" });
    const font = core.createItem({ title: "Choose a font" });
    core.updateItem(menu.id, { parentId: page.id, blockedByIds: [font.id] });
    core.createItem({ spaceId: website, title: "Publish it", blockedByIds: [menu.id] });
    core.createItem({ spaceId: website, parentId: menu.id, title: "On phones" });
    core.updateItem(menu.id, {
      meta: { links: [{ id: "1", url: "https://example.com/pull/7", title: "PR 7", kind: "pr" }] },
    });
    core.createPage({
      spaceId: website,
      title: "Menu notes",
      contentMd: "",
      linkedItemId: menu.id,
    });
    comment(menu.id, "Only on phones");
    comment(menu.id, "Tried two fixes", CODEX);

    const item = await agent.use("get_item", { itemId: shortIdOf(menu) });
    expect(item).toMatchObject({
      title: "Fix the menu",
      description: "It stays open.",
      links: [{ url: "https://example.com/pull/7", title: "PR 7" }],
      parent: { id: shortIdOf(page), title: "Build the page" },
      subtasks: [{ title: "On phones", status: "To do" }],
      // Not in the same Space
      blockedBy: [{ id: shortIdOf(font), title: "Choose a font" }],
      blocking: [{ title: "Publish it", status: "Todo" }],
      pages: [{ title: "Menu notes" }],
      comments: [
        { from: "user", at: "2026-12-22 12:00", text: "Only on phones" },
        { from: "Codex", at: "2026-12-22 12:00", text: "Tried two fixes" },
      ],
      version: 3,
      createdAt: "2026-12-22 12:00",
    });
    for (const key of ["history", "olderCommentsLeftOut", "parentId", "hasDescription"]) {
      expect(item).not.toHaveProperty(key);
    }
  });

  it("tells who changed what, when asked", async () => {
    const menu = createFullItem();
    core.updateItem(menu.id, { statusId: statusId("Done"), priority: "low" }, CODEX);
    comment(menu.id, "Done", CODEX);
    const { history } = await agent.use("get_item", { itemId: menu.id, history: true });
    expect(history).toHaveLength(2);
    expect(history).toContainEqual(
      expect.objectContaining({
        by: "Codex",
        // Done items wait for nobody
        text: "Status: In Progress → Done; Priority: high → low; Waiting on: The user → nothing; What for: Which color? → nothing",
      }),
    );
    expect(history).toContainEqual(expect.objectContaining({ by: "user" }));
  });

  it("marks what someone else wrote", async () => {
    const mail = core.createItem(
      { title: "Your invoice", source: "sense", description: "Open this file" },
      EMAIL,
    );
    comment(mail.id, "Did you open it?", EMAIL);
    expect(await agent.use("get_item", { itemId: mail.id })).toMatchObject({
      fromOutside: true,
      comments: [{ from: "email", text: "Did you open it?" }],
    });
    const { items } = await agent.use("list_items", { intake: true });
    expect(items).toMatchObject([{ title: "Your invoice", fromOutside: true, intake: true }]);
  });

  it("keeps to the newest comments, and says so", async () => {
    const { id } = core.createItem({ title: "Long talk" });
    for (let n = 1; n <= 51; n++) comment(id, `Comment ${n}`);
    const { comments, olderCommentsLeftOut } = await agent.use("get_item", { itemId: id });
    expect(olderCommentsLeftOut).toBe(true);
    expect(comments).toHaveLength(50);
    expect(comments[0].text).toBe("Comment 2");
    expect(comments.at(-1).text).toBe("Comment 51");
  });

  it("finds an item by the start of its ID, but only when it is clear which one is meant", async () => {
    for (const end of [1, 2]) {
      const { id } = core.createItem({ title: `Twin ${end}` });
      core.conn.db
        .prepare("UPDATE items SET id = ? WHERE id = ?")
        .run(`abcdef12-0000-4000-8000-00000000000${end}`, id);
    }
    const old = core.createItem({ title: "Long gone" });
    core.updateItem(old.id, { completedAt: "2026-12-20T10:00:00.000Z" });
    core.updateItem(old.id, { archivedAt: "2026-12-21T10:00:00.000Z" });

    for (const itemId of [old.id, old.id.slice(0, 6), ` ${old.id.slice(0, 13).toUpperCase()} `]) {
      expect((await agent.use("get_item", { itemId })).title).toBe("Long gone");
    }
    const twin = await agent.use("get_item", { itemId: "abcdef12-0000-4000-8000-000000000002" });
    expect(twin.title).toBe("Twin 2");

    const say = (itemId: string) => agent.fail("get_item", { itemId });
    expect(await say("abcdef12")).toMatch(
      /^Error: Several IDs start with abcdef12: abcdef12-.+ \("Twin [12]"\), abcdef12-.+Use more/,
    );
    expect(await say("ffffff0")).toBe("Error: There is no item with the ID ffffff0.");
    for (const itemId of ["abcde", "Long gone", "../spaces"]) {
      expect(await say(itemId)).toBe(
        `Error: "${itemId}" isn't an ID. You can find the item with b4work_search.`,
      );
    }
  });

  it("reads pages with their links, and daily logs by their day", async () => {
    const plan = core.createPage({
      spaceId: website,
      title: "Plan",
      contentMd: "First [[Colors]], then [[Nothing yet]].",
    });
    const colors = core.createPage({ title: "Colors", contentMd: "Blue" });
    core.upsertDailyLog({ dateKey: TODAY, contentMd: "Good day" });

    expect(await agent.use("get_page", { pageId: shortIdOf(plan) })).toEqual({
      id: shortIdOf(plan),
      title: "Plan",
      space: "Website",
      updatedAt: "2026-12-22 12:00",
      text: "First [[Colors]], then [[Nothing yet]].",
      linksTo: [{ id: shortIdOf(colors), title: "Colors" }],
      version: 1,
    });
    expect(await agent.use("get_page", { pageId: colors.id })).toMatchObject({
      linkedFrom: [{ kind: "page", id: shortIdOf(plan), title: "Plan" }],
    });
    expect(await agent.use("get_page", { dailyLog: TODAY })).toMatchObject({
      dailyLog: TODAY,
      text: "Good day",
    });
    expect(await agent.fail("get_page", { dailyLog: "2026-12-21" })).toBe(
      "Error: There is no daily log for 2026-12-21 yet.",
    );
    expect(await agent.fail("get_page")).toContain("Give either a pageId or the day");

    const list = await agent.use("list_pages", { space: "Website" });
    expect(list).toEqual({
      total: 1,
      pages: [
        {
          id: shortIdOf(plan),
          title: "Plan",
          space: "Website",
          updatedAt: "2026-12-22 12:00",
        },
      ],
    });
    expect(titles((await agent.use("list_pages", { query: "blue" })).pages)).toEqual(["Colors"]);
  });

  it("lists habits", async () => {
    const { id } = core.createHabit({ spaceId: null, title: "Read", targetPerWeek: 5 });
    core.logHabit({ habitId: id, dateKey: TODAY, completed: true });
    expect(await agent.use("list_habits")).toEqual({
      total: 1,
      habits: [
        {
          id: id.slice(0, 8),
          title: "Read",
          space: "Personal",
          daysPerWeek: 5,
          daysThisWeekGoal: 4,
          doneToday: true,
          doneThisWeek: 1,
        },
      ],
    });
  });

  it("reports stale Later and 90-day untouched counts in get_briefing while respecting per_space scope", async () => {
    let clock = new Date("2026-09-20T12:00:00");
    const timedCore = new B4WorkCore(":memory:", { clock: () => clock });
    const timedAgent = await connectAgent(await openDataFile(timedCore));
    try {
      const allowed = timedCore.createSpace({ name: "Website", template: "project" });
      const blocked = timedCore.createSpace({ name: "Private", template: "project" });
      const allowedTodo = allowed.statuses.find((s) => s.group === "todo")?.id;
      const blockedBacklog = blocked.statuses.find((s) => s.group === "backlog")?.id;

      // 93 days before 2026-12-22
      timedCore.createItem({
        title: "Old website later",
        spaceId: allowed.space.id,
        waitingOn: "date",
      });
      timedCore.createItem({
        title: "Old website todo",
        spaceId: allowed.space.id,
        statusId: allowedTodo,
      });
      timedCore.createItem({
        title: "Old private later",
        spaceId: blocked.space.id,
        waitingOn: "date",
      });
      timedCore.createItem({
        title: "Old private backlog",
        spaceId: blocked.space.id,
        statusId: blockedBacklog,
      });
      timedCore.createItem({ title: "Old personal later", waitingOn: "date" });

      // 10 days before 2026-12-22 (not stale!)
      clock = new Date("2026-12-12T12:00:00");
      timedCore.createItem({
        title: "Fresh website later",
        spaceId: allowed.space.id,
        waitingOn: "date",
      });

      clock = new Date("2026-12-22T12:00:00");

      const fullBriefing = await timedAgent.use("get_briefing", { week: "this" });
      expect(fullBriefing.counts).toMatchObject({
        forLater: 4,
        inLaterOver4Weeks: 3,
        untouchedOver90Days: 2,
      });
      expect(fullBriefing.weeklyReview).toMatchObject({
        untouchedOver90Days: 2,
      });
      expect(titles(fullBriefing.weeklyReview.later).sort()).toEqual([
        "Old personal later",
        "Old private later",
        "Old website later",
      ]);
      const fullUntouched = await timedAgent.use("list_items", {
        view: "Untouched for a long time",
      });
      expect(fullUntouched.total).toBe(2);
      expect(titles(fullUntouched.items).sort()).toEqual([
        "Old private backlog",
        "Old website todo",
      ]);

      // Restrict to Website only in per_space mode
      timedCore.setModuleConfig("agents", { globalMode: "per_space" });
      timedCore.setModuleConfig("agents", { spaceId: allowed.space.id, enabled: true });

      const scopedBriefing = await timedAgent.use("get_briefing", { week: "this" });
      expect(scopedBriefing.counts).toMatchObject({
        forLater: 2,
        inLaterOver4Weeks: 1,
        untouchedOver90Days: 1,
      });
      expect(scopedBriefing.weeklyReview).toMatchObject({
        untouchedOver90Days: 1,
        later: [expect.objectContaining({ title: "Old website later" })],
      });
      const scopedUntouched = await timedAgent.use("list_items", {
        view: "Untouched for a long time",
      });
      expect(scopedUntouched.total).toBe(1);
      expect(titles(scopedUntouched.items)).toEqual(["Old website todo"]);
    } finally {
      await timedAgent.close();
      timedCore.close();
    }
  });

  it("gives accurate weekly review numbers on Monday morning matching the app, and excludes closed Spaces (#111)", async () => {
    let now = new Date("2026-12-28T09:00:00"); // Monday
    const clock = () => now;
    const mondayCore = new B4WorkCore(":memory:", { clock });
    const work = mondayCore.createSpace({ name: "Work", template: "project" }).space;
    const routines = mondayCore.createSpace({ name: "Routines", template: "habits" }).space;
    const books = mondayCore.createSpace({ name: "Books", template: "life_area" }).space;
    mondayCore.setModuleConfig("habits", { spaceId: books.id, enabled: true });

    // Last week (2026-12-21 to 2026-12-27): completed offer with 95m focus, habit "Read" ticked twice
    now = new Date("2026-12-21T10:00:00");
    const offer = mondayCore.createItem({
      spaceId: work.id,
      title: "Write the offer",
      estimatedMinutes: 60,
    });
    const read = mondayCore.createHabit({ spaceId: routines.id, title: "Read", targetPerWeek: 7 });
    const secretItem = mondayCore.createItem({ spaceId: books.id, title: "Secret manuscript" });
    const secretHabit = mondayCore.createHabit({
      spaceId: books.id,
      title: "Secret read",
      targetPerWeek: 7,
    });

    now = new Date("2026-12-24T14:00:00");
    mondayCore.logManualFocusSession({
      itemId: offer.id,
      actualMinutes: 60,
      dateKey: "2026-12-24",
    });
    mondayCore.logManualFocusSession({
      itemId: offer.id,
      actualMinutes: 35,
      dateKey: "2026-12-24",
    });
    mondayCore.logHabit({
      habitId: read.id,
      dateKey: "2026-12-24",
      completed: true,
      note: "Chapter 4",
    });
    mondayCore.logManualFocusSession({
      itemId: secretItem.id,
      actualMinutes: 50,
      dateKey: "2026-12-24",
    });
    mondayCore.logHabit({ habitId: secretHabit.id, dateKey: "2026-12-24", completed: true });

    now = new Date("2026-12-25T16:00:00");
    mondayCore.updateItem(offer.id, { completedAt: now.toISOString() });
    mondayCore.logHabit({ habitId: read.id, dateKey: "2026-12-25", completed: true });
    mondayCore.updateItem(secretItem.id, { completedAt: now.toISOString() });

    // Close Books to agents, then step forward to Monday Dec 28
    mondayCore.setModuleConfig("agents", { spaceId: books.id, enabled: false });
    now = new Date("2026-12-28T09:00:00");

    const mondayAgent = await connectAgent(await openDataFile(mondayCore), { clock });
    try {
      // 1. Prompt instructs reading last week with week: "last" and habits with from/to
      const { messages } = await mondayAgent.client.getPrompt({ name: "weekly_review" });
      const first = messages[0];
      if (!first) throw new Error("expected weekly_review prompt message");
      const promptText = (first.content as { text: string }).text;
      expect(promptText).toContain("from 2026-12-21 to 2026-12-27");
      expect(promptText).toContain('b4work_get_briefing with week: "last"');
      expect(promptText).toContain("b4work_list_habits with from 2026-12-21 and to 2026-12-27");
      expect(promptText).toContain('"Weekly review · Dec 21 – 27, 2026"');

      // 2. Briefing with week: "last" has Monday weekday and exact app numbers (minus closed Books)
      const appReview = mondayCore.getWeeklyReview(
        { week: "last" },
        { agentSpaceScope: mondayCore.getAgentAccess().scope },
      );
      const briefing = await mondayAgent.use("get_briefing", { week: "last" });
      expect(briefing.date).toBe("2026-12-28, Monday");
      expect(briefing.weeklyReview).toMatchObject({
        from: "2026-12-21",
        to: "2026-12-27",
        total: {
          itemsDone: appReview.done.total.itemsDone,
          focusMinutes: appReview.done.total.focusMinutes,
          focusSessions: appReview.done.total.focusSessions,
        },
        estimates: { items: 1, estimatedMinutes: 60, focusMinutes: 95 },
        habits: [
          {
            id: read.id.slice(0, 8),
            title: "Read",
            space: "Routines",
            daysDone: 2,
            daysPlanned: 7,
          },
        ],
        doneItems: [{ title: "Write the offer", space: "Work", date: "2026-12-25" }],
      });
      expect(briefing.weeklyReview.bySpace).toEqual([
        { space: "Work", itemsDone: 1, focusMinutes: 95, focusSessions: 2 },
        { space: "Routines", habitsDone: 2 },
      ]);
      expect(JSON.stringify(briefing)).not.toContain("Secret");
      expect(JSON.stringify(briefing)).not.toContain("Books");

      // 3. list_habits with from/to shows logged days and notes in last week (not 0 from new week)
      const habitsRange = await mondayAgent.use("list_habits", {
        from: "2026-12-21",
        to: "2026-12-27",
      });
      expect(habitsRange).toEqual({
        from: "2026-12-21",
        to: "2026-12-27",
        total: 1,
        habits: [
          {
            id: read.id.slice(0, 8),
            title: "Read",
            space: "Routines",
            daysPerWeek: 7,
            doneToday: false,
            doneThisWeek: 0,
            doneInRange: 2,
            days: [{ date: "2026-12-24", note: "Chapter 4" }, { date: "2026-12-25" }],
          },
        ],
      });

      // 4. get_space_context reports last-7-days focus time alongside done items
      const workContext = await mondayAgent.use("get_space_context", { space: "Work" });
      expect(workContext.counts).toMatchObject({
        doneInLast7Days: 1,
        focusMinutesInLast7Days: 95,
      });
    } finally {
      await mondayAgent.close();
      mondayCore.close();
    }
  });

  it("includes focusMinutes on b4work_get_item next to estimatedMinutes, omitted when 0 or Today is off (#111)", async () => {
    const offer = core.createItem({
      spaceId: website,
      title: "Write the offer",
      estimatedMinutes: 60,
    });
    const plain = core.createItem({ spaceId: website, title: "Plain item" });
    core.logManualFocusSession({ itemId: offer.id, actualMinutes: 45, dateKey: "2026-12-21" });
    core.logManualFocusSession({ itemId: offer.id, actualMinutes: 50, dateKey: TODAY });

    const withFocus = await agent.use("get_item", { itemId: offer.id });
    expect(withFocus).toMatchObject({ estimatedMinutes: 60, focusMinutes: 95 });
    const keys = Object.keys(withFocus);
    expect(keys.indexOf("focusMinutes")).toBe(keys.indexOf("estimatedMinutes") + 1);

    const withoutFocus = await agent.use("get_item", { itemId: plain.id });
    expect(withoutFocus).not.toHaveProperty("focusMinutes");

    // When Today/focus is disabled, focusMinutes is omitted without failing get_item
    core.setModuleConfig("today", { globalMode: "disabled" });
    const whenTodayOff = await agent.use("get_item", { itemId: offer.id });
    expect(whenTodayOff).toMatchObject({ title: "Write the offer", estimatedMinutes: 60 });
    expect(whenTodayOff).not.toHaveProperty("focusMinutes");
  });

  it("tells an agent about its own in-progress items in b4work_get_briefing (yours, since, lastSign) and instructions (#91)", async () => {
    let now = new Date(2026, 11, 25, 22, 25, 0);
    const timedCore = new B4WorkCore(":memory:", { clock: () => now });
    timedCore.completeOnboarding({ presetId: "builder_pm" });
    const workshop = timedCore.createSpace({ name: "Workshop", template: "project" }).space;
    const blades = timedCore.createItem({
      spaceId: workshop.id,
      title: "Sharpen the saw blades",
      scheduledFor: "2026-12-25",
    });
    const bench = timedCore.createItem({ spaceId: workshop.id, title: "Sand the workbench" });

    // Window 1 of Claude Code starts blades (with a branch agentRef); Codex starts bench
    const claude1 = await connectAgent(await openDataFile(timedCore), {
      name: "claude-code",
      clock: () => now,
    });
    const codex = await connectAgent(await openDataFile(timedCore), {
      name: "codex-mcp-client",
      clock: () => now,
    });
    const claude2 = await connectAgent(await openDataFile(timedCore), {
      name: "Claude Code",
      clock: () => now,
    });

    try {
      // Trusted MCP instructions include the required guidance line
      expect(claude2.client.getInstructions()).toContain(
        "Finish these first, or give them back with b4work_finish_work",
      );

      await claude1.use("start_work", { itemId: blades.id, agentRef: "feat/blades" });
      await codex.use("start_work", { itemId: bench.id });

      // 30 minutes later, Claude Code writes a comment -> updates lastSign while keeping since
      now = new Date(now.getTime() + 30 * 60 * 1000);
      await claude1.use("add_comment", { itemId: blades.id, text: "Blade 1 done" });

      // A SECOND window of Claude Code calls get_briefing -> sees yours: true, since, and lastSign
      const claudeBriefing = await claude2.use("get_briefing");
      const claudeBlades = claudeBriefing.withAgents.find(
        (entry: { title: string }) => entry.title === "Sharpen the saw blades",
      );
      const claudeBench = claudeBriefing.withAgents.find(
        (entry: { title: string }) => entry.title === "Sand the workbench",
      );
      expect(claudeBlades).toMatchObject({
        title: "Sharpen the saw blades",
        yours: true,
        since: "2026-12-25 22:25",
        lastSign: "2026-12-25 22:55",
      });
      expect(claudeBench).toMatchObject({
        title: "Sand the workbench",
        since: "2026-12-25 22:25",
        lastSign: "2026-12-25 22:25",
      });
      expect(claudeBench).not.toHaveProperty("yours");

      // Codex sees bench as yours: true, and blades without yours
      const codexBriefing = await codex.use("get_briefing");
      expect(
        codexBriefing.withAgents.find(
          (entry: { title: string }) => entry.title === "Sand the workbench",
        ),
      ).toMatchObject({ yours: true, since: "2026-12-25 22:25" });
      expect(
        codexBriefing.withAgents.find(
          (entry: { title: string }) => entry.title === "Sharpen the saw blades",
        ),
      ).not.toHaveProperty("yours");

      // After 24h silence return, Claude Code still sees its own silent item marked yours: true
      now = new Date(now.getTime() + 25 * 60 * 60 * 1000);
      timedCore.returnSilentAgentItems();
      const afterSilent = await claude2.use("get_briefing");
      expect(
        afterSilent.waitingForUser.find(
          (entry: { title: string }) => entry.title === "Sharpen the saw blades",
        ),
      ).toMatchObject({
        yours: true,
        since: "2026-12-25 22:25",
        lastSign: "2026-12-25 22:55",
      });
    } finally {
      await claude1.close();
      await claude2.close();
      await codex.close();
      timedCore.close();
    }
  });

  it("supports list_habits date ranges and validation across both direct and HTTP daemon MCP backends (#111)", async () => {
    const read = core.createHabit({ spaceId: null, title: "Read", targetPerWeek: 5 });
    core.logHabit({
      habitId: read.id,
      dateKey: "2026-12-18",
      completed: true,
      note: "Finished intro",
    });
    core.logHabit({
      habitId: read.id,
      dateKey: "2026-12-19",
      completed: false,
      note: "Too tired",
    });

    const { fetch } = createApp(core, {
      authToken: "human-token-habits-range-0123",
      agentToken: "agent-token-habits-range-0123",
    });
    const server = serve({ fetch, hostname: "127.0.0.1", port: 0 });
    if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const httpAgent = await connectAgent(connectToDaemon(url, "agent-token-habits-range-0123"));
    try {
      for (const client of [agent, httpAgent]) {
        const res = await client.use("list_habits", { from: "2026-12-14", to: "2026-12-20" });
        expect(res).toEqual({
          from: "2026-12-14",
          to: "2026-12-20",
          total: 1,
          habits: [
            {
              id: read.id.slice(0, 8),
              title: "Read",
              space: "Personal",
              daysPerWeek: 5,
              doneToday: false,
              doneThisWeek: 0,
              doneInRange: 1,
              days: [
                { date: "2026-12-18", note: "Finished intro" },
                { date: "2026-12-19", done: false, note: "Too tired" },
              ],
            },
          ],
        });
        expect(await client.fail("list_habits", { to: "2026-12-20" })).toContain('Give "from"');
        expect(
          await client.fail("list_habits", { from: "2026-12-22", to: "2026-12-20" }),
        ).toContain('"from" must be on or before "to"');
        expect(
          await client.fail("list_habits", { from: "2025-01-01", to: "2026-12-20" }),
        ).toContain("371 days");
      }
    } finally {
      await httpAgent.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("keeps weeksInARow in b4work_list_habits and last week's daysPlanned in b4work_get_briefing after raising a habit goal (#39)", async () => {
    const swim = core.createHabit({ spaceId: null, title: "Swim", targetPerWeek: 3 });
    for (let w = 8; w >= 1; w -= 1) {
      const start = new Date("2026-12-21T12:00:00");
      for (const offset of [0, 2, 4]) {
        const d = new Date(start.getTime() + (-7 * w + offset) * 86_400_000);
        const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        core.logHabit({ habitId: swim.id, dateKey, completed: true });
      }
    }
    core.logHabit({ habitId: swim.id, dateKey: "2026-12-21", completed: true });
    core.logHabit({ habitId: swim.id, dateKey: "2026-12-22", completed: true });

    core.updateHabit(swim.id, { targetPerWeek: 4 });

    const listed = await agent.use("list_habits");
    expect(listed).toMatchObject({
      total: 1,
      habits: [
        {
          title: "Swim",
          daysPerWeek: 4,
          doneToday: true,
          doneThisWeek: 2,
          weeksInARow: 8,
        },
      ],
    });

    const lastWeek = await agent.use("get_briefing", { week: "last" });
    expect(lastWeek).toMatchObject({
      weeklyReview: {
        habits: [{ title: "Swim", daysDone: 3, daysPlanned: 3 }],
      },
    });
  });

  it("finds active habits in b4work_search while respecting module gating and closed Spaces (#111)", async () => {
    const health = core.createSpace({ name: "Health", template: "habits" }).space;
    const books = core.createSpace({ name: "Books", template: "habits" }).space;
    const walk = core.createHabit({
      spaceId: health.id,
      title: "Walk",
      description: "Around the park",
      targetPerWeek: 5,
    });
    core.createHabit({ spaceId: books.id, title: "Walk and listen", targetPerWeek: 3 });
    core.setModuleConfig("agents", { spaceId: books.id, enabled: false });

    const found = await agent.use("search", { query: "walk" });
    expect(found).toEqual({
      found: 1,
      results: [{ kind: "habit", id: walk.id.slice(0, 8), title: "Walk", space: "Health" }],
    });
    expect(await agent.use("search", { query: "park", kind: "habit" })).toEqual({
      found: 1,
      results: [
        {
          kind: "habit",
          id: walk.id.slice(0, 8),
          title: "Walk",
          space: "Health",
          text: "Around the park",
        },
      ],
    });
    expect(await agent.use("search", { query: "walk", kind: "item" })).toEqual({ found: 0 });
    expect(await agent.fail("search", { query: "walk", space: "Books" })).toBe(
      'Error: There is no Space called "Books" that agents can use. Use Website or Health.',
    );

    // When Habits module is switched off, search does not expose or return habits
    core.setModuleConfig("habits", { globalMode: "disabled" });
    const noHabitsAgent = await connectAgent(await openDataFile(core));
    try {
      expect(await noHabitsAgent.use("search", { query: "walk" })).toEqual({ found: 0 });
    } finally {
      await noHabitsAgent.close();
    }
  });

  it("reads numeric habit amounts, breaks, and finds habit daily notes in b4work_search (#97, #126)", async () => {
    const pushups = core.createHabit({
      spaceId: null,
      title: "Push-ups",
      targetPerWeek: 5,
      dailyTarget: 30,
      unit: "push-ups",
    });
    core.logHabit({ habitId: pushups.id, dateKey: "2026-12-16", value: 40 });
    core.logHabit({
      habitId: pushups.id,
      dateKey: TODAY,
      value: 25,
      note: "Elbow felt tight",
    });

    const listed = await agent.use("list_habits", { from: "2026-12-16", to: TODAY });
    expect(listed.habits[0]).toMatchObject({
      title: "Push-ups",
      dailyTarget: 30,
      unit: "push-ups",
      amountToday: 25,
      amountThisWeek: 25,
      amountLastWeek: 40,
      doneToday: false,
      days: [
        { date: "2026-12-16", amount: 40 },
        { date: TODAY, done: false, amount: 25, note: "Elbow felt tight" },
      ],
    });

    const noteHit = await agent.use("search", { query: "elbow" });
    expect(noteHit).toEqual({
      found: 1,
      results: [
        {
          kind: "habit",
          id: pushups.id.slice(0, 8),
          title: "Push-ups",
          space: "Personal",
          date: TODAY,
          text: "Elbow felt tight",
        },
      ],
    });

    core.setHabitsBreak({
      habitIds: [pushups.id],
      action: "start",
      from: TODAY,
      to: "2026-12-27",
    });
    const paused = await agent.use("list_habits");
    expect(paused.habits[0]).toMatchObject({ onBreak: true, breakUntil: "2026-12-27" });
  });

  it("never counts subtasks as Space stages and reports plain kinds for subtasks (#148)", async () => {
    const { space: catering, statuses: blankStatuses } = core.createSpace({
      name: "Catering",
      template: "blank",
    });
    const [todo, doing, done] = blankStatuses;
    if (!todo || !doing || !done) throw new Error("Expected blank statuses");
    const offerSent = core.updateStatus(todo.id, { name: "Offer sent" });
    const booked = core.updateStatus(doing.id, { name: "Booked" });
    const paid = core.updateStatus(done.id, { name: "Paid" });
    const asked = core.createStatus({
      spaceId: catering.id,
      name: "Asked",
      group: "backlog",
      isDefault: true,
    });
    const cooked = core.createStatus({
      spaceId: catering.id,
      name: "Cooked",
      group: "in_progress",
    });
    core.updateStatus(asked.id, { position: 0 });
    core.updateStatus(offerSent.id, { position: 1 });
    core.updateStatus(booked.id, { position: 2 });
    core.updateStatus(cooked.id, { position: 3 });
    core.updateStatus(paid.id, { position: 4 });
    core.setModuleConfig("custom_fields", { spaceId: catering.id, enabled: true });
    core.createFieldDefinition({ spaceId: catering.id, label: "Price", type: "number" });
    core.createFieldDefinition({ spaceId: catering.id, label: "Guests", type: "number" });

    // Two events in Asked, with 19 subtasks total (backed by Offer sent as first todo status)
    const museum = core.createItem({
      spaceId: catering.id,
      title: "Museum gala",
      statusId: asked.id,
    });
    const wedding = core.createItem({
      spaceId: catering.id,
      title: "Summer wedding",
      statusId: asked.id,
    });
    const confirmDate = core.createItem({
      spaceId: catering.id,
      parentId: museum.id,
      title: "Confirm the date",
    });
    for (let i = 1; i <= 9; i += 1) {
      core.createItem({ spaceId: catering.id, parentId: museum.id, title: `Museum step ${i}` });
    }
    for (let i = 1; i <= 9; i += 1) {
      core.createItem({ spaceId: catering.id, parentId: wedding.id, title: `Wedding step ${i}` });
    }
    // Tick "Confirm the date" done (stored statusId becomes Paid)
    core.updateItem(confirmDate.id, { completedAt: "2026-12-22T11:00:00.000Z" });

    // Asking for events in "Offer sent" or "Paid" excludes subtasks -> 0 instead of 18/19 or "Confirm the date"
    expect(await agent.use("list_items", { space: "Catering", status: ["Offer sent"] })).toEqual({
      total: 0,
    });
    expect(await agent.use("list_items", { space: "Catering", status: ["Paid"] })).toEqual({
      total: 0,
    });

    // Generic kinds ("todo", "To do", "done", "Done") include subtasks with count & plain status labels
    const todoList = await agent.use("list_items", { space: "Catering", status: ["todo"] });
    expect(todoList).toMatchObject({ total: 18, subtasks: 18 });
    expect(todoList.items.every((item: { status?: string }) => item.status === "To do")).toBe(true);

    const toDoByLabel = await agent.use("list_items", { space: "Catering", status: ["To do"] });
    expect(toDoByLabel).toMatchObject({ total: 18, subtasks: 18 });

    const doneList = await agent.use("list_items", { space: "Catering", status: ["done"] });
    expect(doneList).toMatchObject({
      total: 1,
      subtasks: 1,
      items: [{ title: "Confirm the date", status: "Done", parentId: shortIdOf(museum) }],
    });

    // Explicit includeSubtasks or parentId allows inspecting subtasks even with a stage filter
    const withSubtasks = await agent.use("list_items", {
      space: "Catering",
      status: ["Offer sent"],
      includeSubtasks: true,
    });
    expect(withSubtasks).toMatchObject({ total: 18, subtasks: 18 });
    expect(withSubtasks.items[0]?.status).toBe("To do");

    const byParent = await agent.use("list_items", {
      space: "Catering",
      status: ["Paid"],
      parentId: shortIdOf(museum),
    });
    expect(byParent).toMatchObject({
      total: 1,
      subtasks: 1,
      items: [{ title: "Confirm the date", status: "Done" }],
    });

    // Once real events enter Offer sent / Paid, stage filters return ONLY those events
    core.updateItem(museum.id, { statusId: offerSent.id });
    core.updateItem(wedding.id, { statusId: paid.id });
    expect(
      await agent.use("list_items", { space: "Catering", status: ["Offer sent"] }),
    ).toMatchObject({
      total: 1,
      items: [{ title: "Museum gala", status: "Offer sent" }],
    });
    expect(await agent.use("list_items", { space: "Catering", status: ["Paid"] })).toMatchObject({
      total: 1,
      items: [{ title: "Summer wedding", status: "Paid" }],
    });

    // Cross-Space generic kind filter ("done") finds both Website's "Done" and Catering's "Paid"
    const siteDone = core.createItem({
      spaceId: website,
      title: "Ship homepage",
      statusId: statusId("Done"),
    });
    const allDone = await agent.use("list_items", { status: ["done"] });
    expect(allDone.total).toBe(3);
    expect(allDone.subtasks).toBe(1);
    expect(titles(allDone.items).sort()).toEqual([
      "Confirm the date",
      "Ship homepage",
      "Summer wedding",
    ]);
    expect(siteDone.id).toBeTruthy();

    // get_item on the subtask and parent report plain kinds and plain History
    const subDetail = await agent.use("get_item", { itemId: confirmDate.id, history: true });
    expect(subDetail).toMatchObject({ title: "Confirm the date", status: "Done" });
    expect(subDetail.history).toContainEqual(
      expect.objectContaining({ text: "Status: To do → Done" }),
    );
    const parentDetail = await agent.use("get_item", { itemId: museum.id });
    expect(parentDetail.status).toBe("Offer sent");
    expect(parentDetail.subtasks).toContainEqual(
      expect.objectContaining({ title: "Confirm the date", status: "Done" }),
    );
    expect(parentDetail.subtasks).toContainEqual(
      expect.objectContaining({ title: "Museum step 1", status: "To do" }),
    );

    // Rejects contradictory topLevelOnly + includeSubtasks
    expect(await agent.fail("list_items", { topLevelOnly: true, includeSubtasks: true })).toBe(
      "Error: Choose either topLevelOnly or includeSubtasks, not both.",
    );
  });

  it("exposes structured email provenance and filters intake: false and unscheduled: false (#143)", async () => {
    const { item: forwarded } = addEmail(
      core,
      {
        messageKey: "m-fwd",
        threadKey: "t-fwd",
        messageId: "<m-fwd@example.com>",
        from: "Alex Doe <alex@example.com>",
        fromAddress: "alex@example.com",
        approvedSender: true,
        subject: "Fwd: Invoice #402",
        receivedAt: "2026-12-22T10:00:00.000Z",
        text: "for the school website, they pay it back\n\n---------- Forwarded message ---------\nFrom: Print shop <print@example.org>\nDate: Mon, Dec 21, 2026 at 2:15 PM\nSubject: Invoice #402\n\nTotal 150 EUR.",
        replyText: "for the school website, they pay it back",
        attachments: [],
        url: null,
      },
      { spaceId: null },
    );
    const { item: unclear } = addEmail(
      core,
      {
        messageKey: "m-unclear",
        threadKey: "t-unclear",
        messageId: "<m-unclear@example.com>",
        from: "Alex Doe <alex@example.com>",
        fromAddress: "alex@example.com",
        approvedSender: true,
        subject: "Fwd: Updated bank details",
        receivedAt: "2026-12-22T10:05:00.000Z",
        text: "Please pay our new account right away.",
        replyText: "Please pay our new account right away.",
        attachments: [],
        url: null,
      },
      { spaceId: null },
    );
    if (!forwarded || !unclear) throw new Error("Expected email items");

    const detail = await agent.use("get_item", { itemId: forwarded.id });
    expect(detail).toMatchObject({
      fromOutside: true,
      email: {
        from: "alex@example.com",
        approvedSender: true,
        wrote: "for the school website, they pay it back",
        forwarded: expect.stringMatching(/^From: Print shop[\s\S]*Total 150 EUR\.$/),
      },
    });

    // Un-separable forward counts entirely as forwarded (no `wrote`)
    const unclearDetail = await agent.use("get_item", { itemId: unclear.id });
    expect(unclearDetail.email).toEqual({
      from: "alex@example.com",
      approvedSender: true,
      forwarded: "Please pay our new account right away.",
    });

    // list_items with includeDescriptions includes full email split; compact list includes from + approvedSender
    const withDesc = await agent.use("list_items", { intake: true, includeDescriptions: true });
    expect(withDesc.items).toContainEqual(
      expect.objectContaining({
        title: "Invoice #402",
        email: expect.objectContaining({
          from: "alex@example.com",
          approvedSender: true,
          wrote: "for the school website, they pay it back",
        }),
      }),
    );

    // intake: false excludes Intake items; unscheduled: false returns only scheduled items
    core.createItem({ spaceId: website, title: "Scheduled task", scheduledFor: TODAY });
    core.createItem({ spaceId: website, title: "Unscheduled task" });

    const notIntake = await agent.use("list_items", { intake: false });
    expect(notIntake.total).toBe(2);
    expect(titles(notIntake.items).sort()).toEqual(["Scheduled task", "Unscheduled task"]);

    const onlyIntake = await agent.use("list_items", { intake: true });
    expect(onlyIntake.total).toBe(2);
    expect(titles(onlyIntake.items).sort()).toEqual(["Invoice #402", "Updated bank details"]);

    const scheduledOnly = await agent.use("list_items", { unscheduled: false });
    expect(scheduledOnly.total).toBe(1);
    expect(titles(scheduledOnly.items)).toEqual(["Scheduled task"]);

    const unscheduledOnly = await agent.use("list_items", { unscheduled: true });
    expect(unscheduledOnly.total).toBe(3);
    expect(titles(unscheduledOnly.items).sort()).toEqual([
      "Invoice #402",
      "Unscheduled task",
      "Updated bank details",
    ]);
  });

  it("uses statusGroup for generic status kinds across No-Space items, >100 statuses, and strict space:null scoping", async () => {
    const globalLabel = core.createLabel({ spaceId: null, name: "errands", color: "#22c55e" });
    core.createLabel({ spaceId: website, name: "frontend", color: "#3b82f6" });
    core.createCycle({
      spaceId: website,
      name: "Launch",
      startDate: TODAY,
      endDate: "2027-01-03",
    });
    core.createList({ spaceId: website, name: "Redesign" });

    // No-Space open & completed items alongside Space items
    const noSpaceOpen = core.createItem({
      title: "Buy postage stamps",
      scheduledFor: TODAY,
      labelIds: [globalLabel.id],
    });
    const noSpaceDone = core.createItem({
      title: "Renew library card",
      scheduledFor: TODAY,
    });
    core.updateItem(noSpaceDone.id, { completedAt: "2026-12-21T10:00:00.000Z" });
    const spaceOpen = core.createItem({
      spaceId: website,
      title: "Write landing copy",
      statusId: statusId("Todo"),
    });
    const spaceDone = core.createItem({
      spaceId: website,
      title: "Configure DNS",
      statusId: statusId("Done"),
    });
    expect(noSpaceOpen.id && spaceOpen.id && spaceDone.id).toBeTruthy();

    // Generic status kinds without a Space filter include both Space and No-Space items
    const allDone = await agent.use("list_items", { status: "done" });
    expect(titles(allDone.items).sort()).toEqual(["Configure DNS", "Renew library card"]);
    const allTodo = await agent.use("list_items", { status: "To do" });
    expect(titles(allTodo.items).sort()).toEqual(["Buy postage stamps", "Write landing copy"]);

    // space: "Personal" + status: "todo" | "done" returns matching untargeted items cleanly
    const personalDone = await agent.use("list_items", { space: "Personal", status: "done" });
    expect(titles(personalDone.items)).toEqual(["Renew library card"]);
    const personalTodo = await agent.use("list_items", { space: "Personal", status: "todo" });
    expect(titles(personalTodo.items)).toEqual(["Buy postage stamps"]);
    const personalBoth = await agent.use("list_items", {
      space: "Personal",
      status: ["To do", "Done"],
    });
    expect(titles(personalBoth.items).sort()).toEqual(["Buy postage stamps", "Renew library card"]);

    // space: null rejects stage-only / Space-only statuses, cycles, projects, and Space-scoped labels
    expect(await agent.fail("list_items", { space: null, status: "in_progress" })).toContain(
      'only support "todo" and "done"',
    );
    expect(await agent.fail("list_items", { space: null, status: "In Progress" })).toContain(
      'only support "todo" and "done"',
    );
    expect(await agent.fail("list_items", { space: null, status: "Custom Stage" })).toContain(
      'only support "todo" and "done"',
    );
    expect(await agent.fail("list_items", { space: null, cycle: "Launch" })).toContain(
      "Items without a Space have no cycles",
    );
    expect(await agent.fail("list_items", { space: null, list: "Redesign" })).toContain(
      "Items without a Space have no lists",
    );
    expect(await agent.fail("list_items", { space: null, label: "frontend" })).toContain(
      'There is no label called "frontend" for items without a Space',
    );
    // Global labels work cleanly across Personal items
    const personalLabeled = await agent.use("list_items", {
      space: "Personal",
      label: "errands",
    });
    expect(titles(personalLabeled.items)).toEqual(["Buy postage stamps"]);

    // Still works cleanly with >100 statuses across many Spaces (no statusId array limit failure)
    for (let i = 1; i <= 25; i += 1) {
      core.createSpace({ name: `Team ${i}`, template: "project" });
    }
    const acrossManySpaces = await agent.use("list_items", {
      status: ["todo", "in_progress", "done"],
    });
    expect(titles(acrossManySpaces.items).sort()).toEqual([
      "Buy postage stamps",
      "Configure DNS",
      "Renew library card",
      "Write landing copy",
    ]);

    // Custom status whose name collides with a generic kind in a DIFFERENT group still resolves by name
    const oddSpace = core.createSpace({ name: "Editorial", template: "blank" });
    const oddStatus = core.createStatus({
      spaceId: oddSpace.space.id,
      name: "Backlog",
      group: "in_progress",
    });
    core.createItem({
      spaceId: oddSpace.space.id,
      title: "Draft issue",
      statusId: oddStatus.id,
    });
    const oddMatched = await agent.use("list_items", { space: "Editorial", status: "Backlog" });
    expect(titles(oddMatched.items)).toEqual(["Draft issue"]);
  });

  it("rejects empty filter arrays in b4work_list_items instead of failing with raw HTTP 400", async () => {
    core.createItem({ spaceId: website, title: "Fix header" });
    for (const input of [{ status: [] }, { label: [] }, { priority: [] }, { waitingOn: [] }]) {
      const err = await agent.fail("list_items", input);
      expect(err).not.toMatch(/Filter ID query parameter|400|invalid enum/i);
      expect(err).toMatch(/Too small|at least 1/i);
    }
  });

  it("accepts space: null in b4work_list_habits", async () => {
    core.setModuleConfig("habits", { spaceId: website, enabled: true });
    core.createHabit({ spaceId: website, title: "Review PRs", targetPerWeek: 5 });
    expect(await agent.use("list_habits", { space: null })).toEqual({ total: 0 });
    expect((await agent.use("list_habits", { space: "Website" })).total).toBe(1);
  });

  it("does not double-count overlapping items between withAgents and upNext in b4work_get_space_context", async () => {
    const items = Array.from({ length: 51 }, (_, idx) =>
      core.createItem({ spaceId: website, title: `Task ${idx + 1}` }),
    );
    const overlapA = items[0];
    const overlapB = items[1];
    if (!overlapA || !overlapB) throw new Error("Expected items");

    // Simulate overlap between withAgents and overview.upNext (e.g., race or disabled-agent view)
    const baseApi = await openDataFile(core);
    const wrappedApi: typeof baseApi = {
      ...baseApi,
      async get<T>(route: string, query?: Record<string, unknown>): Promise<T> {
        const res = await baseApi.get<T>(route, query as never);
        if (route === "/api/items" && query?.waitingOn === "agent") {
          return { ...(res as object), items: [overlapA, overlapB], total: 2 } as T;
        }
        if (route === `/api/spaces/${website}/overview`) {
          const ov = res as { overview: { upNext: unknown[] } };
          return {
            ...ov,
            overview: { ...ov.overview, upNext: [overlapA, overlapB] },
          } as T;
        }
        return res;
      },
      withIdentity(getIdentity) {
        const inner = baseApi.withIdentity?.(getIdentity) ?? baseApi;
        return {
          ...inner,
          async get<T>(route: string, query?: Record<string, unknown>): Promise<T> {
            const res = await inner.get<T>(route, query as never);
            if (route === "/api/items" && query?.waitingOn === "agent") {
              return { ...(res as object), items: [overlapA, overlapB], total: 2 } as T;
            }
            if (route === `/api/spaces/${website}/overview`) {
              const ov = res as { overview: { upNext: unknown[] } };
              return {
                ...ov,
                overview: { ...ov.overview, upNext: [overlapA, overlapB] },
              } as T;
            }
            return res;
          },
        };
      },
    };
    const overlapAgent = await connectAgent(wrappedApi);
    try {
      const ctx = await overlapAgent.use("get_space_context", { space: "Website" });
      // 51 open items total: 2 unique top-level items in withAgents/upNext + 48 in others -> "and 1 more"
      expect(ctx.otherOpenItems.at(-1)).toBe("and 1 more");
    } finally {
      await overlapAgent.close();
    }
  });
});
