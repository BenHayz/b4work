import { type Actor, readSuggestedAnswers, type SpaceWithMeta } from "@b4work/contracts";
import { B4WorkCore, getItemChats } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDataFile } from "../mcp/api.ts";
import { Names } from "../mcp/names.ts";
import { toLogHabitCommand } from "../mcp/spaceTools.ts";
import { type Agent, connectAgent } from "./agent.ts";

type Input = Record<string, unknown>;

const TODAY = "2026-12-22";
const USER: { actor: Actor } = { actor: { type: "user", id: "local" } };

const shortId = ({ id }: { id: string }) => id.slice(0, 8);

describe("What agents change in B4Work", () => {
  let core: B4WorkCore;
  let agent: Agent;
  let website: SpaceWithMeta;

  beforeEach(async () => {
    core = new B4WorkCore(":memory:");
    website = core.createSpace({ name: "Website", template: "project" });
    const spaceId = website.space.id;
    core.createLabel({ spaceId, name: "bug", color: "#ef4444" });
    core.createLabel({ spaceId, name: "design", color: "#8b5cf6" });
    core.createLabel({ spaceId: null, name: "quick", color: "#22c55e" });
    core.createCycle({ spaceId, name: "Launch", startDate: TODAY, endDate: "2027-01-03" });
    agent = await connectAgent(await openDataFile(core));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await agent.close();
    core.close();
  });

  const inWebsite = (title: string) => core.createItem({ spaceId: website.space.id, title });
  const read = ({ id }: { id: string }) => agent.use("get_item", { itemId: id });

  describe("adding an item", () => {
    it("takes names for everything that has one", async () => {
      core.createFieldDefinition({ spaceId: website.space.id, label: "Page", type: "text" });
      const font = inWebsite("Choose a font");
      const { batchId, ...item } = await agent.use("create_item", {
        title: "Fix the menu",
        space: "website",
        description: "It stays open.",
        status: "in progress",
        priority: "urgent",
        labels: ["BUG", "quick"],
        cycle: "Launch",
        scheduledFor: "2026-12-23",
        daySlot: "morning",
        dueOn: "2026-12-24",
        estimatedMinutes: 45,
        repeatRule: { frequency: "weekly", interval: 2 },
        blockedBy: shortId(font),
        fields: { page: "Home" },
      });
      expect(item).toEqual({
        id: expect.stringMatching(/^[0-9a-f]{8}$/),
        title: "Fix the menu",
        space: "Website",
        list: "General",
        status: "In Progress",
        priority: "urgent",
        labels: ["quick", "bug"],
        cycle: "Launch",
        scheduledFor: "2026-12-23",
        daySlot: "morning",
        dueOn: "2026-12-24",
        estimatedMinutes: 45,
        repeatRule: { inWords: "Every 2 weeks", frequency: "weekly", interval: 2 },
        fields: { Page: "Home" },
        hasDescription: true,
      });
      expect(batchId).toMatch(/^[0-9a-f]{8}$/);
      expect(await read(item)).toMatchObject({ blockedBy: [{ title: "Choose a font" }] });
    });

    it("leaves it to the user where something without a Space and a day goes", async () => {
      expect(await agent.use("create_item", { title: "An idea" })).toMatchObject({ intake: true });
      const milk = await agent.use("create_item", { title: "Buy milk", scheduledFor: TODAY });
      expect(milk).not.toHaveProperty("intake");
    });

    it("puts a subtask into the Space of its item and accepts plain status kinds (#148)", async () => {
      const page = inWebsite("Build the page");
      const header = await agent.use("create_item", { title: "Header", parentId: page.id });
      expect(header).toMatchObject({ space: "Website", parentId: shortId(page), status: "To do" });

      // In a Space with custom stages, creating/updating subtasks accepts plain kinds and reports plain kinds
      const { space: catering, statuses: blankStatuses } = core.createSpace({
        name: "Catering",
        template: "blank",
      });
      const [todo, doing, done] = blankStatuses;
      if (!todo || !doing || !done) throw new Error("Expected statuses");
      core.updateStatus(todo.id, { name: "Offer sent" });
      core.updateStatus(doing.id, { name: "Booked" });
      core.updateStatus(done.id, { name: "Paid" });
      const event = core.createItem({ spaceId: catering.id, title: "Museum gala" });

      const step = await agent.use("create_item", {
        title: "Pack the van",
        parentId: event.id,
        status: "In progress",
      });
      expect(step).toMatchObject({ space: "Catering", status: "In progress" });

      const reset = await agent.use("update_item", { itemIds: step.id, status: "To do" });
      expect(reset).toMatchObject({ status: "To do" });

      const finished = await agent.use("update_item", { itemIds: step.id, status: "Done" });
      expect(finished).toMatchObject({ status: "Done" });

      expect(await agent.fail("update_item", { itemIds: step.id, status: "Canceled" })).toBe(
        'Error: There is no status called "Canceled" in Catering. Use To do, In progress, or Done.',
      );

      // Refuses creating or updating a subtask in a different Space from its parent (#66)
      expect(
        await agent.fail("create_item", {
          title: "Wrong Space step",
          space: "Website",
          parentId: event.id,
        }),
      ).toBe('Error: A subtask has to stay in the same Space as its parent item ("Catering").');

      const websiteTask = inWebsite("Website task");
      expect(
        await agent.fail("update_item", {
          itemIds: websiteTask.id,
          parentId: event.id,
        }),
      ).toBe('Error: A subtask has to stay in the same Space as its parent item ("Catering").');

      expect(
        await agent.fail("update_item", {
          itemIds: step.id,
          space: "Website",
          parentId: event.id,
        }),
      ).toBe('Error: A subtask has to stay in the same Space as its parent item ("Catering").');

      // Moving the item into the parent's Space at the same time is allowed
      const moved = await agent.use("update_item", {
        itemIds: websiteTask.id,
        space: "Catering",
        parentId: event.id,
      });
      expect(moved).toMatchObject({ space: "Catering", parentId: shortId(event) });
    });

    it("starts from a template, or from another item", async () => {
      core.createSpaceItemTemplate({
        spaceId: website.space.id,
        name: "Release",
        title: "Release the website",
        subtasks: ["Back it up", "Tell everyone"],
      });
      const release = await agent.use("create_item", {
        template: "release",
        space: "Website",
        title: "Release 2.0",
        dueOn: "2026-12-24",
      });
      expect(release).toMatchObject({
        title: "Release 2.0",
        space: "Website",
        dueOn: "2026-12-24",
        subtasks: [{ title: "Back it up" }, { title: "Tell everyone" }],
      });
      const copy = await agent.use("create_item", { copyOf: release.id, title: "Release 2.1" });
      expect(copy.title).toBe("Release 2.1");
      expect(copy.subtasks).toHaveLength(2);

      const fail = (input: Input) => agent.fail("create_item", input);
      expect(await fail({ template: "Release" })).toBe("Error: Say which Space has this template.");
      expect(await fail({ template: "Launch", space: "Website" })).toBe(
        'Error: There is no template called "Launch" in Website. Use Release.',
      );
      expect(await fail({ copyOf: release.id, priority: "low", dueOn: TODAY })).toBe(
        "Error: Change these with b4work_update_item, once there is a copy: priority, dueOn.",
      );
    });

    it("says what there is instead, when there is nothing with a name", async () => {
      const fail = (input: Input) => agent.fail("create_item", { title: "Try", ...input });
      expect(await fail({ space: "Garden" })).toBe(
        'Error: There is no Space called "Garden". Use Website.',
      );
      expect(await fail({ space: "Website", status: "Doing" })).toBe(
        'Error: There is no status called "Doing" in Website. Use Backlog, Todo, In Progress, Done, or Canceled.',
      );
      expect(await fail({ space: "Website", labels: ["bugs"] })).toBe(
        'Error: There is no label called "bugs" in Website. Use bug, design, or quick.',
      );
      expect(await fail({ labels: ["bug"] })).toBe(
        'Error: There is no label called "bug" for items without a Space. Use quick.',
      );
      expect(await fail({ space: "Website", cycle: "Lunch" })).toBe(
        'Error: There is no cycle called "Lunch" in Website. Use Launch.',
      );
      expect(await fail({ status: "Todo" })).toBe("Error: Items without a Space have no status.");
      expect(await fail({ space: "Website", fields: { Page: "Home" } })).toBe(
        'Error: There is no custom field called "Page" in Website. There are none yet.',
      );
      expect(await agent.fail("create_item")).toBe("Error: Give the item a title.");
      expect(core.listItems()).toEqual([]);
    });

    it("takes only the kind of value that a custom field has", async () => {
      const fields = [
        ["Browser", "select", "Safari", ["Safari", "Firefox"]],
        ["Size", "number", 3],
        ["Checked", "checkbox", true],
        ["Seen on", "date", TODAY],
        ["Stars", "rating", 4],
        ["Address", "url", "https://example.com"],
      ] as const;
      for (const [label, type, , options = []] of fields) {
        const spaceId = website.space.id;
        core.createFieldDefinition({ spaceId, label, type, options: [...options] });
      }
      const values = Object.fromEntries(fields.map(([label, , value]) => [label, value]));
      const add = { title: "Try", space: "Website" };
      expect(await agent.use("create_item", { ...add, fields: values })).toMatchObject({
        fields: values,
      });
      const lower = { browser: "firefox", "seen on": null };
      expect(await agent.use("create_item", { ...add, fields: lower })).toMatchObject({
        fields: { Browser: "Firefox" },
      });

      for (const [given, problem] of [
        [
          { Browser: "Opera" },
          'There is no option called "Opera" for "Browser". Use Safari or Firefox.',
        ],
        [{ Size: "3" }, '"Size" is a number.'],
        [{ Checked: "yes" }, '"Checked" is true or false.'],
        [{ "Seen on": "today" }, '"Seen on" is a date, such as 2026-12-24.'],
        [{ Stars: 6 }, '"Stars" is a number from 1 to 5.'],
        [{ Address: 5 }, '"Address" is a text.'],
      ] as const) {
        expect(await agent.fail("create_item", { ...add, fields: given })).toBe(
          `Error: ${problem}`,
        );
      }
    });

    it("matches custom fields by name across all fields before falling back to key", async () => {
      const spaceId = website.space.id;
      const original = core.createFieldDefinition({ spaceId, label: "Cost", type: "number" });
      core.updateFieldDefinition(original.id, { label: "Fee" });
      const newer = core.createFieldDefinition({ spaceId, label: "Cost", type: "number" });
      expect(original.key).toBe("cost");
      expect(newer.key).toBe("cost_2");

      const first = await agent.use("create_item", {
        title: "Lowercase name hits new Cost",
        space: "Website",
        fields: { cost: 5 },
      });
      expect(first.fields).toEqual({ Cost: 5 });

      const second = await agent.use("create_item", {
        title: "Capitalized name hits new Cost",
        space: "Website",
        fields: { Cost: 7 },
      });
      expect(second.fields).toEqual({ Cost: 7 });

      const feeItem = await agent.use("create_item", {
        title: "Fee updates renamed field",
        space: "Website",
        fields: { Fee: 9 },
      });
      expect(feeItem.fields).toEqual({ Fee: 9 });
    });

    it("tells apart two Spaces with the same name", async () => {
      const { space } = core.createSpace({ name: "Website", template: "blank" });
      expect(await agent.fail("create_item", { title: "Try", space: "Website" })).toBe(
        `Error: Several Spaces are called "Website". Use website or ${space.slug}.`,
      );
      const { items } = await agent.use("list_items", { space: space.slug });
      expect(items).toBeUndefined();
      const item = await agent.use("create_item", { title: "Try", space: space.slug });
      // So that the agent can use what it reads
      expect(item.space).toBe(space.slug);
    });
  });

  describe("changing items", () => {
    it("changes only what is given, and null empties a field", async () => {
      const menu = await agent.use("create_item", {
        title: "Fix the menu",
        space: "Website",
        labels: ["bug"],
        priority: "high",
        cycle: "Launch",
        scheduledFor: TODAY,
        dueOn: "2026-12-24",
      });
      const change = (input: Input) => agent.use("update_item", { itemIds: menu.id, ...input });
      expect(await change({ scheduledFor: null, cycle: null, status: "In Progress" })).toEqual({
        id: menu.id,
        title: "Fix the menu",
        space: "Website",
        list: "General",
        status: "In Progress",
        labels: ["bug"],
        priority: "high",
        dueOn: "2026-12-24",
        batchId: expect.any(String),
      });
      expect((await change({ addLabels: "design", removeLabels: ["bug"] })).labels).toEqual([
        "design",
      ]);
      expect((await change({ labels: ["bug", "quick"] })).labels).toEqual(["quick", "bug"]);
      expect(await change({ waitingOn: "user", waitingNote: "Which color?" })).toMatchObject({
        waitingOn: "user",
        waitingNote: "Which color?",
      });
      expect(await change({ completed: true })).toMatchObject({
        status: "Done",
        completedAt: "2026-12-22 12:00",
      });
      expect(await change({ completed: false })).not.toHaveProperty("completedAt");
      expect(await change({ archived: true })).toHaveProperty("archivedAt");
      expect(await agent.fail("update_item", { itemIds: menu.id, space: null })).toMatch(
        /Every item must belong to a Space/i,
      );
    });

    it("keeps a planned day and Later mutually exclusive while preserving waiting on people or agents", async () => {
      // Planning an item from Later clears waitingOn="later"
      const parked = core.createItem({
        spaceId: website.space.id,
        title: "Rework footer",
        waitingOn: "date",
      });
      const scheduled = await agent.use("update_item", {
        itemIds: parked.id,
        scheduledFor: TODAY,
      });
      expect(scheduled.scheduledFor).toBe(TODAY);
      expect(scheduled.waitingOn).toBeUndefined();

      // Undo the agent's batch restores both fields cleanly (back to Later, unscheduled)
      await agent.use("undo_batch", { batchId: scheduled.batchId });
      expect(await read(parked)).toMatchObject({ waitingOn: "later" });
      expect((await read(parked)).scheduledFor).toBeUndefined();

      // Putting a scheduled item into Later clears scheduledFor
      core.updateItem(parked.id, { scheduledFor: TODAY });
      const putOff = await agent.use("update_item", {
        itemIds: parked.id,
        waitingOn: "later",
      });
      expect(putOff.waitingOn).toBe("later");
      expect(putOff.scheduledFor).toBeUndefined();

      // Passing both scheduledFor and waitingOn="later" lets the day count
      const createdBoth = await agent.use("create_item", {
        title: "Launch banner",
        space: "Website",
        scheduledFor: "2026-12-25",
        waitingOn: "later",
      });
      expect(createdBoth.scheduledFor).toBe("2026-12-25");
      expect(createdBoth.waitingOn).toBeUndefined();

      // Waiting on someone else, an agent, or the user keeps its scheduled day
      for (const who of ["other", "agent", "user"] as const) {
        const kept = await agent.use("update_item", {
          itemIds: createdBoth.id,
          waitingOn: who,
        });
        expect(kept.scheduledFor).toBe("2026-12-25");
        expect(kept.waitingOn).toBe(who);
      }

      // Multi-item update: scheduling a Later item and an "other" item together
      const laterOne = await agent.use("create_item", {
        title: "Try new font",
        space: "Website",
        waitingOn: "later",
      });
      const personOne = await agent.use("create_item", {
        title: "Ask photographer",
        space: "Website",
        waitingOn: "other",
      });
      const bulkSched = await agent.use("update_item", {
        itemIds: [laterOne.id, personOne.id],
        scheduledFor: TODAY,
      });
      expect(bulkSched.updated).toBe(2);
      expect(await read(laterOne)).toMatchObject({ scheduledFor: TODAY });
      expect((await read(laterOne)).waitingOn).toBeUndefined();
      expect(await read(personOne)).toMatchObject({
        scheduledFor: TODAY,
        waitingOn: "other",
      });

      // Multi-item update to Later clears scheduledFor on all of them
      await agent.use("update_item", {
        itemIds: [laterOne.id, personOne.id],
        waitingOn: "later",
      });
      expect(await read(laterOne)).toMatchObject({ waitingOn: "later" });
      expect((await read(laterOne)).scheduledFor).toBeUndefined();
      expect(await read(personOne)).toMatchObject({ waitingOn: "later" });
      expect((await read(personOne)).scheduledFor).toBeUndefined();
    });

    it("adds, deduplicates, and clears links on an item while preserving other metadata", async () => {
      const task = await agent.use("create_item", {
        title: "Ship release",
        space: "Website",
        waitingOn: "user",
        waitingNote: "Check the PR",
        links: [{ url: "https://github.com/acme/shop/issues/10", title: "Issue 10" }],
      });
      // Adds a new link and updates the title of an existing one without clobbering existing links or waitingSince
      await agent.use("update_item", {
        itemIds: task.id,
        links: [
          { url: "https://github.com/acme/shop/issues/10", title: "Tracking issue 10" },
          { url: "https://github.com/acme/shop/pull/14", title: "Pull request 14" },
        ],
      });
      const detail = await read(task);
      expect(detail.links).toEqual([
        { url: "https://github.com/acme/shop/issues/10", title: "Tracking issue 10" },
        { url: "https://github.com/acme/shop/pull/14", title: "Pull request 14" },
      ]);
      // Preserves waitingSince metadata
      const stored = core
        .listItems({ spaceId: website.space.id })
        .find((i) => i.title === "Ship release");
      expect(typeof stored?.meta.waitingSince).toBe("string");

      // Rejects unsafe link schemes and multi-item link edits
      expect(
        await agent.fail("update_item", {
          itemIds: task.id,
          links: [{ url: "javascript:alert(1)" }],
        }),
      ).toMatch(/^Error: Only http:\/\/ and https:\/\/ URLs are allowed/);
      const other = inWebsite("Other task");
      expect(
        await agent.fail("update_item", {
          itemIds: [task.id, other.id],
          links: [{ url: "https://example.com/a" }],
        }),
      ).toBe("Error: These can only be changed for one item at a time: links.");

      // Clears links with null while keeping waitingSince intact
      await agent.use("update_item", { itemIds: task.id, links: null });
      expect((await read(task)).links).toBeUndefined();
      const afterClear = core
        .listItems({ spaceId: website.space.id })
        .find((i) => i.title === "Ship release");
      expect(typeof afterClear?.meta.waitingSince).toBe("string");

      // Preserves distinct URLs differing only in path/query case, while deduplicating scheme/host/default-port
      const caseTask = await agent.use("create_item", {
        title: "Check case-sensitive docs",
        space: "Website",
        links: [
          { url: "HTTPS://Example.COM:443/Docs/ab?Q=a", title: "Lower ab" },
          { url: "https://example.com/Docs/Ab?Q=a", title: "Upper Ab" },
          { url: "https://example.com/Docs/ab?Q=a", title: "Dup lower" },
        ],
      });
      expect((await read(caseTask)).links).toEqual([
        { url: "HTTPS://Example.COM:443/Docs/ab?Q=a", title: "Lower ab" },
        { url: "https://example.com/Docs/Ab?Q=a", title: "Upper Ab" },
      ]);
      await agent.use("update_item", {
        itemIds: caseTask.id,
        links: [
          { url: "https://example.com/Docs/ab?Q=a", title: "Updated lower ab" },
          { url: "https://example.com/Docs/ab?Q=A", title: "Upper query A" },
        ],
      });
      expect((await read(caseTask)).links).toEqual([
        { url: "HTTPS://Example.COM:443/Docs/ab?Q=a", title: "Updated lower ab" },
        { url: "https://example.com/Docs/Ab?Q=a", title: "Upper Ab" },
        { url: "https://example.com/Docs/ab?Q=A", title: "Upper query A" },
      ]);
      // finish_work (core agentWork.withLinks) also preserves case-sensitive paths
      await agent.use("finish_work", {
        itemId: caseTask.id,
        summary: "Reviewed docs",
        links: [
          { url: "https://example.com/Docs/AB?Q=a", title: "All caps AB" },
          { url: "HTTPS://EXAMPLE.COM/Docs/Ab?Q=a", title: "Dup host case" },
        ],
      });
      expect((await read(caseTask)).links).toEqual([
        { url: "HTTPS://Example.COM:443/Docs/ab?Q=a", title: "Updated lower ab" },
        { url: "https://example.com/Docs/Ab?Q=a", title: "Upper Ab" },
        { url: "https://example.com/Docs/ab?Q=A", title: "Upper query A" },
        { url: "https://example.com/Docs/AB?Q=a", title: "All caps AB" },
      ]);
    });

    it("moves a repeating item to its next day", async () => {
      const plants = core.createItem({
        title: "Water the plants",
        scheduledFor: TODAY,
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      });
      const skip = { itemIds: plants.id, skipOccurrence: true };
      expect(await agent.use("update_item", skip)).toMatchObject({ scheduledFor: "2026-12-23" });
      expect(await agent.fail("update_item", { ...skip, priority: "low" })).toBe(
        "Error: Skipping goes on its own, without: priority.",
      );
    });

    it("changes several items at once, with the names of each Space", async () => {
      const garden = core.createSpace({ name: "Garden", template: "project" });
      const items = [
        inWebsite("Fix the menu"),
        inWebsite("Choose a font"),
        core.createItem({ spaceId: garden.space.id, title: "Plant a tree" }),
      ];
      const itemIds = [...items, items[0]].map((item) => (item as { id: string }).id);
      const done = await agent.use("update_item", { itemIds, status: "Done", addLabels: "quick" });
      expect(done).toEqual({ updated: 3, batchId: expect.any(String) });
      for (const item of items) {
        expect(await read(item)).toMatchObject({ status: "Done", labels: ["quick"] });
      }
      expect((await agent.use("undo_batch", { batchId: done.batchId })).undone).toHaveLength(3);
      expect(core.listItems({ includeCompleted: false })).toHaveLength(3);
    });

    it("says what only works for one item, and when nothing would change", async () => {
      const itemIds = [inWebsite("One"), inWebsite("Two")].map(({ id }) => id);
      const fail = (input: Input) => agent.fail("update_item", input);
      expect(await fail({ itemIds, title: "Three", priority: "low", description: "" })).toBe(
        "Error: These can only be changed for one item at a time: title, description.",
      );
      expect(await fail({ itemIds })).toBe("Error: Say what to change.");
      expect(await fail({ itemIds: [], priority: "low" })).toBe(
        "Error: Say which items to change.",
      );
      expect(await fail({ itemIds: ["ffffff"], priority: "low" })).toBe(
        "Error: There is no item with the ID ffffff.",
      );
    });

    it("changes nothing when there is a newer version than the one that was read", async () => {
      const menu = inWebsite("Fix the menu");
      const { version } = await read(menu);
      core.updateItem(menu.id, { description: "Only on phones" }, USER);
      const change = { itemIds: menu.id, description: "Mine", expectedVersion: version };
      expect(await agent.fail("update_item", change)).toBe(
        'Error: "Fix the menu" has changed since you read it. Read it again, then make your change.',
      );
      expect((await read(menu)).description).toBe("Only on phones");
      await agent.use("update_item", { ...change, expectedVersion: version + 1 });
      expect((await read(menu)).description).toBe("Mine");
    });
  });

  describe("undoing", () => {
    it("undoes what was changed in one go, and then what came before", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
      const first = await agent.use("create_item", { title: "One", scheduledFor: TODAY });
      vi.advanceTimersByTime(3 * 60_000);
      const second = await agent.use("create_item", { title: "Two", scheduledFor: TODAY });
      vi.advanceTimersByTime(60_000);
      const comment = await agent.use("add_comment", { itemId: second.id, text: "On it" });
      expect(comment).toEqual({ added: true, batchId: second.batchId });
      expect(second.batchId).not.toBe(first.batchId);

      expect(await agent.use("undo_batch")).toEqual({
        batchId: second.batchId,
        undone: ['Commented on "Two": On it', 'Created task "Two"'],
      });
      expect(core.listItems().map(({ title }) => title)).toEqual(["One"]);
      await agent.use("undo_batch");
      expect(core.listItems()).toEqual([]);
      expect(await agent.fail("undo_batch")).toBe(
        "Error: You made no changes in this chat. The user can undo older ones in B4Work, under History.",
      );
    });

    it("only undoes the changes of this chat", async () => {
      const { batchId } = await agent.use("create_item", { title: "Mine" });
      const another = await connectAgent(await openDataFile(core));
      expect(await another.fail("undo_batch", { batchId })).toBe(
        `Error: You made no changes with the ID ${batchId} in this chat. The user can undo older ones in B4Work, under History.`,
      );
      await another.close();
      expect(core.listItems()).toHaveLength(1);
    });
  });

  describe("writing pages", () => {
    it("adds a page, writes below what is there, and replaces it when told to", async () => {
      const menu = inWebsite("Fix the menu");
      const page = await agent.use("write_page", {
        title: "Menu notes",
        text: "First idea",
        space: "Website",
        itemId: shortId(menu),
      });
      expect(page).toMatchObject({
        title: "Menu notes",
        space: "Website",
        itemId: shortId(menu),
        version: 1,
      });
      const write = (input: Input) => agent.use("write_page", { pageId: page.id, ...input });
      const text = async () => (await agent.use("get_page", { pageId: page.id })).text;
      await write({ text: "Second idea" });
      expect(await text()).toBe("First idea\n\nSecond idea");
      expect(
        await agent.fail("write_page", { pageId: page.id, text: "Only this", replace: true }),
      ).toBe(
        "Error: To replace the text, read the page and give its version as expectedVersion. Someone may have written on it.",
      );
      await write({ text: "Only this", replace: true, expectedVersion: 2 });
      expect(await text()).toBe("Only this");
      expect(await write({ title: "Ideas", itemId: null })).toEqual({
        id: page.id,
        title: "Ideas",
        space: "Website",
        updatedAt: expect.any(String),
        version: 4,
        batchId: page.batchId,
      });
      expect(await agent.fail("write_page", { pageId: page.id, space: null })).toMatch(
        /Every page must belong to a Space/i,
      );
      expect(await text()).toBe("Only this");

      const late = { pageId: page.id, text: "Too late", expectedVersion: 1 };
      expect(await agent.fail("write_page", late)).toMatch(
        /^Error: "Ideas" has changed since you read it\./,
      );
      expect(await agent.fail("write_page", { text: "Where?" })).toBe(
        "Error: Give the new page a title, or say which page to write.",
      );
    });

    it("keeps what the user has written in the daily log", async () => {
      core.upsertDailyLog({ dateKey: TODAY, contentMd: "Slept well" }, USER);
      await agent.use("write_page", { dailyLog: TODAY, text: "Fixed the menu" });
      const read = async () => (await agent.use("get_page", { dailyLog: TODAY })).text;
      expect(await read()).toBe("Slept well\n\nFixed the menu");
      expect((await agent.use("undo_batch")).undone).toHaveLength(1);
      expect(await read()).toBe("Slept well");
      expect(await agent.fail("write_page", { dailyLog: TODAY, title: "Log" })).toBe(
        "Error: A daily log only takes space, text, replace, find, replaceWith, everywhere and expectedVersion.",
      );
      const { version } = await agent.use("get_page", { dailyLog: TODAY });
      core.upsertDailyLog({ dateKey: TODAY, contentMd: "Slept very well" }, USER);
      const replacement = { dailyLog: TODAY, text: "Slept", replace: true };
      expect(await agent.fail("write_page", { ...replacement, expectedVersion: version })).toMatch(
        /has changed since you read it/,
      );
      expect(await read()).toBe("Slept very well");
    });

    it("scopes dailyLog reads and writes to the workspace by default and supports optional space consistently", async () => {
      // Only a Space daily log exists for TODAY -> default get_page({ dailyLog }) must NOT read it
      core.upsertDailyLog(
        { spaceId: website.space.id, dateKey: TODAY, contentMd: "Website deploy notes" },
        USER,
      );
      expect(await agent.fail("get_page", { dailyLog: TODAY })).toBe(
        `Error: There is no daily log for ${TODAY} yet.`,
      );

      // Reading and writing with space: "Website" targets Website's daily log exclusively
      const spaceRead = await agent.use("get_page", { dailyLog: TODAY, space: "Website" });
      expect(spaceRead).toMatchObject({
        dailyLog: TODAY,
        space: "Website",
        text: "Website deploy notes",
        version: 1,
      });

      // Now create a workspace daily log too (also version 1) and update Website's daily log newer
      core.upsertDailyLog(
        { spaceId: null, dateKey: TODAY, contentMd: "Personal workspace log" },
        USER,
      );
      core.upsertDailyLog(
        {
          spaceId: website.space.id,
          dateKey: TODAY,
          contentMd: "Website deploy notes (updated)",
        },
        USER,
      );

      // Default get_page({ dailyLog }) reads the workspace log in Personal (not the newer Website log)
      const workspaceRead = await agent.use("get_page", { dailyLog: TODAY });
      expect(workspaceRead).toMatchObject({
        dailyLog: TODAY,
        space: "Personal",
        text: "Personal workspace log",
        version: 1,
      });

      // Replacing Website's daily log via space: "Website" leaves the workspace log untouched
      const spaceRead2 = await agent.use("get_page", { dailyLog: TODAY, space: "Website" });
      expect(spaceRead2.version).toBe(2);
      await agent.use("write_page", {
        dailyLog: TODAY,
        space: "Website",
        text: "Website deploy complete",
        replace: true,
        expectedVersion: spaceRead2.version,
      });
      expect((await agent.use("get_page", { dailyLog: TODAY, space: "Website" })).text).toBe(
        "Website deploy complete",
      );
      expect((await agent.use("get_page", { dailyLog: TODAY })).text).toBe(
        "Personal workspace log",
      );

      // Passing space with pageId is refused clearly
      expect(await agent.fail("get_page", { pageId: workspaceRead.id, space: "Website" })).toBe(
        "Error: Give space with dailyLog, not with pageId.",
      );

      // In per_space agents mode: default dailyLog refuses outside-of-Spaces even when a Space log
      // exists, while open Space daily logs work for both read and write and closed Spaces refuse
      core.setModuleConfig("agents", { globalMode: "per_space" });
      core.setModuleConfig("agents", { spaceId: website.space.id, enabled: true });
      const closed = core.createSpace({ name: "Private", template: "project" });
      core.setModuleConfig("agents", { spaceId: closed.space.id, enabled: false });
      core.upsertDailyLog(
        { spaceId: closed.space.id, dateKey: TODAY, contentMd: "Private log" },
        USER,
      );

      expect(await agent.fail("get_page", { dailyLog: TODAY })).toContain("outside of Spaces");
      expect(await agent.fail("write_page", { dailyLog: TODAY, text: "Blocked" })).toContain(
        "outside of Spaces",
      );
      expect((await agent.use("get_page", { dailyLog: TODAY, space: "Website" })).text).toBe(
        "Website deploy complete",
      );
      await agent.use("write_page", {
        dailyLog: TODAY,
        space: "Website",
        find: "complete",
        replaceWith: "verified",
      });
      expect((await agent.use("get_page", { dailyLog: TODAY, space: "Website" })).text).toBe(
        "Website deploy verified",
      );
      expect(await agent.fail("get_page", { dailyLog: TODAY, space: "Private" })).toContain(
        'There is no Space called "Private" that agents can use.',
      );
      expect(
        await agent.fail("write_page", { dailyLog: TODAY, space: "Private", text: "Blocked" }),
      ).toContain('There is no Space called "Private" that agents can use.');
    });
  });

  describe("working on items", () => {
    it("starts with the user's instructions, asks, and hands in", async () => {
      const { space } = website;
      const settings = { ...space.settings, agentInstructions: "Work on a branch." };
      core.updateSpace(space.id, { settings });
      const menu = inWebsite("Fix the menu");
      const started = await agent.use("start_work", {
        itemId: shortId(menu),
        note: "I'll look at the styles first",
        agentRef: "fix/menu",
      });
      expect(started).toMatchObject({
        title: "Fix the menu",
        status: "In Progress",
        waitingOn: "agent",
        agentRef: "fix/menu",
        instructions: "Work on a branch.",
        comments: [{ from: "Claude Code", text: expect.stringContaining("the styles first") }],
      });

      const asked = await agent.use("ask_human", {
        itemId: menu.id,
        question: "Which color?",
        details: "Blue or green",
        answers: ["Blue (Recommended)", "Green"],
      });
      expect(asked).toMatchObject({ waitingOn: "user", waitingNote: "Which color?" });
      expect(core.listItems({ waitingOn: "me" }).map(readSuggestedAnswers)).toEqual([
        [
          { text: "Blue", isRecommended: true },
          { text: "Green", isRecommended: false },
        ],
      ]);
      core.replyToItem({ itemId: menu.id, body: "Blue", handback: "agent" }, USER);
      expect((await read(menu)).comments.slice(1)).toMatchObject([
        { from: "Claude Code", kind: "question", text: "Which color?\n\nBlue or green" },
        { from: "user", kind: "answer", text: "Blue" },
      ]);

      const finished = await agent.use("finish_work", {
        itemId: menu.id,
        summary: "The menu closes now",
        details: "Tried it on a phone",
        links: [{ url: "https://example.com/pull/7", title: "PR 7" }],
      });
      expect(finished).toMatchObject({ waitingOn: "user", status: "In Progress" });
      expect(await read(menu)).toMatchObject({
        links: [{ url: "https://example.com/pull/7", title: "PR 7" }],
        comments: [{}, {}, {}, { text: "The menu closes now\n\nTried it on a phone" }],
      });
      const done = { itemId: menu.id, summary: "Checked", needsReview: false };
      expect(await agent.use("finish_work", done)).toMatchObject({ status: "Done" });
    });

    it("closes an item when a pull request takes over", async () => {
      const menu = inWebsite("Fix the menu");
      await agent.use("start_work", { itemId: menu.id });
      const links = [{ url: "https://example.com/pull/7", title: "PR 7" }];
      const finish = { itemId: menu.id, summary: "It's in PR 7 now", links, needsReview: false };
      const finished = await agent.use("finish_work", finish);
      expect(finished).toMatchObject({ status: "Done" });
      expect(finished).not.toHaveProperty("waitingOn");
      expect(await read(menu)).toMatchObject({ links });
      expect(await agent.use("get_briefing")).not.toHaveProperty("waitingForUser");
    });

    it("leaves the chat that it works in, if that is known", async () => {
      const inChat = await connectAgent(await openDataFile(core), { threadId: "t3:chat-1" });
      const menu = inWebsite("Fix the menu");
      await inChat.use("start_work", { itemId: menu.id });
      await inChat.use("ask_human", { itemId: menu.id, question: "Which color?" });
      await inChat.close();
      const threads = core.listItemComments(menu.id).map(({ threadId }) => threadId);
      expect(threads).toEqual(["t3:chat-1", "t3:chat-1"]);
    });

    it("asks about something that isn't an item yet, with priority and links", async () => {
      const prUrl = "https://git.example.com/alex/site/pulls/7";
      const ask = {
        title: "Pick a name",
        space: "Website",
        priority: "high" as const,
        question: "Which one?",
        links: [{ url: prUrl, title: "PR 7" }],
      };
      const created = await agent.use("ask_human", ask);
      expect(created).toMatchObject({
        title: "Pick a name",
        space: "Website",
        priority: "high",
        waitingOn: "user",
        waitingNote: "Which one?",
      });
      const detail = await agent.use("get_item", { itemId: created.id as string });
      expect(detail).toMatchObject({ links: [{ url: prUrl, title: "PR 7" }] });
      const { waitingForUser } = await agent.use("get_briefing");
      expect(waitingForUser).toMatchObject([{ title: "Pick a name", priority: "high" }]);
    });

    it("links the T3 chat when creating a waiting-on-user item with links", async () => {
      const inChat = await connectAgent(await openDataFile(core), { threadId: "t3:chat-2" });
      const prUrl = "https://git.example.com/alex/site/pulls/12";
      await agent.use("ask_human", {
        title: "Lower priority question",
        space: "Website",
        priority: "low",
        question: "Later?",
      });
      const created = await inChat.use("create_item", {
        title: "Merge PR 12",
        space: "Website",
        priority: "urgent",
        waitingOn: "user",
        waitingNote: "CI is green",
        links: [{ url: prUrl }],
      });
      await inChat.close();
      const item = core
        .listItems({ spaceId: website.space.id })
        .find(({ title }) => title === "Merge PR 12");
      expect(item).toBeDefined();
      expect(item && getItemChats(core, [item]).get(item.id)).toBe("chat-2");
      expect(created).toMatchObject({
        title: "Merge PR 12",
        priority: "urgent",
        waitingOn: "user",
      });
      const detail = await agent.use("get_item", { itemId: created.id as string });
      expect(detail).toMatchObject({ links: [{ url: prUrl }] });
      const { waitingForUser } = await agent.use("get_briefing");
      expect((waitingForUser as Array<{ title: string }>).map(({ title }) => title)).toEqual([
        "Merge PR 12",
        "Lower priority question",
      ]);
    });

    it("leaves alone what another agent has, or what isn't ready", async () => {
      const menu = inWebsite("Fix the menu");
      const publish = inWebsite("Publish it");
      core.updateItem(publish.id, { blockedByIds: [menu.id] });
      const codex = await connectAgent(await openDataFile(core), { name: "codex-mcp-client" });
      expect(await codex.fail("start_work", { itemId: publish.id })).toMatch(
        /^Error: "Publish it" is blocked by "Fix the menu"/,
      );
      await codex.use("start_work", { itemId: menu.id });
      expect(await agent.fail("start_work", { itemId: menu.id })).toMatch(
        /^Error: Codex has been working on "Fix the menu" since 2026-12-22 12:00\. Pass takeover: true only if/,
      );
      const taken = await agent.use("start_work", { itemId: menu.id, takeover: true });
      expect(taken.agentRef).toBe("claude-code");
      await codex.close();
    });

    it("says so when agents are off in a Space", async () => {
      const menu = inWebsite("Fix the menu");
      core.setModuleConfig("agents", { spaceId: website.space.id, enabled: false });
      expect(await agent.fail("start_work", { itemId: menu.id })).toMatch(/^Error: .+/);
      expect(await agent.fail("get_space_context", { space: "Website" })).toBe(
        'Error: There is no Space called "Website" that agents can use. There are none yet.',
      );
      expect(await agent.fail("update_item", { itemIds: [menu.id], priority: "high" })).toMatch(
        /^Error: .+/i,
      );
      expect(core.getItem(menu.id)?.priority).toBe("none");
    });

    it("updates lastSign on MCP writes across windows and reclaims a silent-returned item automatically (#91)", async () => {
      let now = new Date(2026, 11, 25, 22, 25, 0);
      const timedCore = new B4WorkCore(":memory:", { clock: () => now });
      timedCore.completeOnboarding({ presetId: "builder_pm" });
      const workshop = timedCore.createSpace({ name: "Workshop", template: "project" }).space;
      const blades = timedCore.createItem({
        spaceId: workshop.id,
        title: "Sharpen the saw blades",
      });
      const sub = timedCore.createItem({
        spaceId: workshop.id,
        parentId: blades.id,
        title: "Blade 1",
      });

      const win1 = await connectAgent(await openDataFile(timedCore), { name: "claude-code" });
      const win2 = await connectAgent(await openDataFile(timedCore), { name: "Claude Code" });
      try {
        await win1.use("start_work", { itemId: blades.id });
        const startedIso = now.toISOString();

        // Advance 25h and return due to silence
        now = new Date(now.getTime() + 25 * 60 * 60 * 1000);
        timedCore.returnSilentAgentItems();
        expect(timedCore.getItem(blades.id)?.waitingOn).toBe("me");
        expect(timedCore.getItem(blades.id)?.meta.agentSilentSince).toBe(startedIso);

        // Window 2 writes a comment on the subtask via MCP -> automatically reclaims parent item!
        now = new Date(now.getTime() + 15 * 60 * 1000);
        const reclaimIso = now.toISOString();
        await win2.use("add_comment", { itemId: sub.id, text: "Finished blade 1" });

        const reclaimed = timedCore.getItem(blades.id);
        expect(reclaimed?.waitingOn).toBe("agent");
        expect(reclaimed?.waitingNote).toBeNull();
        expect(reclaimed?.meta.agentStartedAt).toBe(startedIso);
        expect(reclaimed?.meta.agentLastSignAt).toBe(reclaimIso);
        expect(reclaimed?.meta.agentSilentSince).toBeUndefined();
      } finally {
        await win1.close();
        await win2.close();
        timedCore.close();
      }
    });

    it("tells the agent when canceling or archiving a repeating item ends its repeat, and refuses skipOccurrence on closed items (#32)", async () => {
      const weekly = { frequency: "weekly" as const, interval: 1, from: "scheduled" as const };
      const plants = core.createItem({
        spaceId: website.space.id,
        title: "Water the plants",
        scheduledFor: TODAY,
        repeatRule: weekly,
      });

      // Single cancel reports endedRepeat and a clear note, and spawns no next occurrence
      const canceled = await agent.use("update_item", {
        itemIds: plants.id,
        status: "Canceled",
      });
      expect(canceled).toMatchObject({
        status: "Canceled",
        endedRepeat: true,
        note: "It won't come back; no next occurrence was made.",
      });
      expect(
        core
          .listItems({ spaceId: website.space.id, includeCompleted: true, includeArchived: true })
          .filter((i) => i.title === "Water the plants"),
      ).toHaveLength(1);

      // Refuses skipOccurrence on the canceled item
      expect(await agent.fail("update_item", { itemIds: plants.id, skipOccurrence: true })).toMatch(
        /canceled item/i,
      );

      // Archiving the already-canceled item does NOT report endedRepeat again
      const archiveCanceled = await agent.use("update_item", {
        itemIds: plants.id,
        archived: true,
      });
      expect(archiveCanceled).not.toHaveProperty("endedRepeat");
      expect(archiveCanceled).not.toHaveProperty("note");

      // Single archive on an open repeating item reports endedRepeat + note, and refuses skipOccurrence
      const cat = core.createItem({
        spaceId: website.space.id,
        title: "Feed the cat",
        scheduledFor: TODAY,
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      });
      const archived = await agent.use("update_item", { itemIds: cat.id, archived: true });
      expect(archived).toMatchObject({
        endedRepeat: true,
        note: "It won't come back; no next occurrence was made.",
      });
      expect(await agent.fail("update_item", { itemIds: cat.id, skipOccurrence: true })).toMatch(
        /archived item/i,
      );

      // Archiving an already-done repeating item does NOT report endedRepeat
      const doneRep = core.createItem({
        spaceId: website.space.id,
        title: "Check backups",
        scheduledFor: TODAY,
        repeatRule: weekly,
      });
      await agent.use("update_item", { itemIds: doneRep.id, completed: true });
      const archivedDone = await agent.use("update_item", {
        itemIds: doneRep.id,
        archived: true,
      });
      expect(archivedDone).not.toHaveProperty("endedRepeat");
      expect(archivedDone).not.toHaveProperty("note");

      // Bulk archive reports endedRepeatCount and note accurately
      const b1 = core.createItem({
        spaceId: website.space.id,
        title: "Weekly A",
        repeatRule: weekly,
      });
      const b2 = core.createItem({
        spaceId: website.space.id,
        title: "Weekly B",
        repeatRule: weekly,
      });
      const b3 = core.createItem({ spaceId: website.space.id, title: "One-off C" });
      const bulkRes = await agent.use("update_item", {
        itemIds: [b1.id, b2.id, b3.id],
        archived: true,
      });
      expect(bulkRes).toMatchObject({
        updated: 3,
        endedRepeatCount: 2,
        note: "2 of them repeat and won't come back; no next occurrence was made.",
      });
    });

    it("refuses another chat from hijacking, closing, or clearing a question via b4work_update_item (#61)", async () => {
      const chatA = await connectAgent(await openDataFile(core), {
        name: "claude-code",
        threadId: "chat-a",
      });
      const chatB = await connectAgent(await openDataFile(core), {
        name: "claude-code",
        threadId: "chat-b",
      });
      try {
        // Rows 1-3: Chat A works on "Water the tomatoes"
        const tomatoes = inWebsite("Water the tomatoes");
        await chatA.use("start_work", { itemId: tomatoes.id });

        expect(
          await chatB.fail("update_item", {
            itemIds: [tomatoes.id],
            waitingOn: "agent",
            agentRef: "chat-b",
          }),
        ).toMatch(
          /^Error: Claude Code has been working on "Water the tomatoes" since .+\. Start work with takeover: true first only if that was you, or if the user wants you to take over\.$/,
        );
        expect(
          await chatB.fail("update_item", {
            itemIds: [tomatoes.id],
            waitingOn: "user",
            waitingNote: "Look at this",
          }),
        ).toMatch(/^Error: Claude Code has been working on "Water the tomatoes"/);
        expect(
          await chatB.fail("update_item", { itemIds: [tomatoes.id], completed: true }),
        ).toMatch(/^Error: Claude Code has been working on "Water the tomatoes"/);
        expect(await chatB.fail("update_item", { itemIds: [tomatoes.id], status: "Done" })).toMatch(
          /^Error: Claude Code has been working on "Water the tomatoes"/,
        );
        expect(
          await chatB.fail("update_item", { itemIds: [tomatoes.id], status: "Canceled" }),
        ).toMatch(/^Error: Claude Code has been working on "Water the tomatoes"/);
        expect(await chatB.fail("update_item", { itemIds: [tomatoes.id], archived: true })).toMatch(
          /^Error: Claude Code has been working on "Water the tomatoes"/,
        );

        // Non-ownership changes and comments from Chat B stay allowed
        expect(
          await chatB.use("update_item", { itemIds: [tomatoes.id], priority: "high" }),
        ).toMatchObject({ priority: "high", waitingOn: "agent" });
        expect(
          await chatB.use("add_comment", { itemId: tomatoes.id, text: "Check the drip line too" }),
        ).toMatchObject({ added: true });

        // Same chat (Chat A) can still update its own item
        expect(
          await chatA.use("update_item", { itemIds: [tomatoes.id], waitingNote: "Checking soil" }),
        ).toMatchObject({ waitingOn: "agent", waitingNote: "Checking soil" });

        // Row 4: Chat A handed in "Mow the lawn"
        const lawn = inWebsite("Mow the lawn");
        await chatA.use("start_work", { itemId: lawn.id });
        await chatA.use("finish_work", { itemId: lawn.id, summary: "Mowed and edged" });
        expect(await chatB.fail("update_item", { itemIds: [lawn.id], waitingOn: "agent" })).toMatch(
          /^Error: "Mow the lawn" waits for the user to check work from Claude Code\. Start work with takeover: true first only if the user wants you to go on\.$/,
        );

        // Rows 5-6: Chat A asked "20 or 30 metres?" with answers
        const hose = inWebsite("Buy a garden hose");
        await chatA.use("start_work", { itemId: hose.id });
        await chatA.use("ask_human", {
          itemId: hose.id,
          question: "20 or 30 metres?",
          answers: ["20m", "30m"],
        });
        expect(
          await chatB.fail("update_item", {
            itemIds: [hose.id],
            waitingNote: "Never mind...",
          }),
        ).toMatch(
          /^Error: "Buy a garden hose" waits for the user to answer a question from Claude Code\. Start work with takeover: true first only if the user answered it or wants you to go on\.$/,
        );
        expect(await chatB.fail("update_item", { itemIds: [hose.id], waitingOn: null })).toMatch(
          /^Error: "Buy a garden hose" waits for the user to answer a question from Claude Code\./,
        );

        // Bulk update across a free item + Chat A's item refuses cleanly and changes neither
        const free = inWebsite("Wash the pots");
        expect(
          await chatB.fail("update_item", {
            itemIds: [free.id, tomatoes.id],
            completed: true,
          }),
        ).toMatch(/^Error: Claude Code has been working on "Water the tomatoes"/);
        expect(core.getItem(free.id)?.completedAt).toBeNull();
      } finally {
        await chatA.close();
        await chatB.close();
      }
    });

    it("surfaces multiple consecutive open questions in b4work_get_briefing and b4work_get_item (#61)", async () => {
      const roses = inWebsite("Prune the roses");
      await agent.use("start_work", { itemId: roses.id });
      const first = await agent.use("ask_human", {
        itemId: roses.id,
        question: "Cut them back to knee height?",
        answers: ["Yes (Recommended)", "No"],
      });
      expect(first).not.toHaveProperty("openQuestions");

      const second = await agent.use("ask_human", {
        itemId: roses.id,
        question: "And the climbing rose on the shed?",
      });
      expect(second.openQuestions).toEqual([
        { question: "Cut them back to knee height?", answers: ["Yes (Recommended)", "No"] },
        { question: "And the climbing rose on the shed?" },
      ]);

      const detail = await read(roses);
      expect(detail.openQuestions).toEqual([
        { question: "Cut them back to knee height?", answers: ["Yes (Recommended)", "No"] },
        { question: "And the climbing rose on the shed?" },
      ]);

      const briefing = await agent.use("get_briefing");
      expect(briefing.waitingForUser).toContainEqual(
        expect.objectContaining({
          title: "Prune the roses",
          openQuestions: [
            { question: "Cut them back to knee height?", answers: ["Yes (Recommended)", "No"] },
            { question: "And the climbing rose on the shed?" },
          ],
        }),
      );
    });

    it("lets agents set and read richer repeat rules in words and rejects completion-based weekdays (#100)", async () => {
      const bins = await agent.use("create_item", {
        title: "Take out the bins",
        space: "website",
        scheduledFor: "2027-01-04",
        repeatRule: {
          frequency: "weekly",
          interval: 2,
          weekdays: ["thu", "mon"],
          until: "2027-06-30",
          breaks: [{ from: "2027-03-08", to: "2027-03-14" }],
        },
      });
      expect(bins.repeatRule).toEqual({
        inWords: "Every 2 weeks on Mon and Thu, until Jun 30, 2027, not Mar 8–14, 2027",
        frequency: "weekly",
        interval: 2,
        weekdays: ["mon", "thu"],
        until: "2027-06-30",
        breaks: [{ from: "2027-03-08", to: "2027-03-14" }],
      });

      const bookClub = await agent.use("create_item", {
        title: "Book club",
        space: "website",
        scheduledFor: "2027-01-05",
        repeatRule: {
          frequency: "monthly",
          monthWeekday: { week: 1, weekday: "tue" },
        },
      });
      expect(bookClub.repeatRule).toEqual({
        inWords: "Monthly on the first Tuesday",
        frequency: "monthly",
        monthWeekday: { week: 1, weekday: "tue" },
      });

      const birthday = await agent.use("create_item", {
        title: "Birthday",
        space: "website",
        scheduledFor: "2027-05-01",
        repeatRule: { frequency: "yearly", count: 1 },
      });
      expect(birthday.repeatRule).toEqual({
        inWords: "Yearly, last time",
        frequency: "yearly",
        count: 1,
      });

      // Completing the last occurrence reports lastOccurrence and "That was the last time."
      const finished = await agent.use("update_item", {
        itemIds: [birthday.id],
        completed: true,
      });
      expect(finished).toMatchObject({
        lastOccurrence: true,
        note: "That was the last time.",
      });

      // Specific weekdays counted from completion is refused with a plain sentence
      expect(
        await agent.fail("create_item", {
          title: "Invalid rule",
          space: "website",
          repeatRule: {
            frequency: "weekly",
            weekdays: ["mon", "thu"],
            from: "completion",
          },
        }),
      ).toBe(
        "Error: Specific days of the week can't be counted from the day an item is done. Count them from the planned day instead.",
      );
    });
  });

  describe("logging habits", () => {
    it("rejects empty dates lists in b4work_log_habit, b4work_propose_action, and toLogHabitCommand without mutating today", async () => {
      const stretch = core.createHabit({ title: "Stretch", targetPerWeek: 5 });

      const directErr = await agent.fail("log_habit", {
        habitId: stretch.id,
        dates: [],
        done: true,
      });
      expect(directErr).toContain('Give at least one date in "dates".');

      const proposalErr = await agent.fail("propose_action", {
        action: "log_habit",
        title: "Log stretch",
        input: {
          habitId: stretch.id,
          dates: [],
          done: true,
        },
      });
      expect(proposalErr).toContain('Give at least one date in "dates".');

      const api = await openDataFile(core);
      const names = await Names.load(api);
      await expect(
        toLogHabitCommand({ habitId: stretch.id, dates: [], done: true }, names, api),
      ).rejects.toThrow('Give at least one date in "dates".');

      // Nothing was logged for today and no proposal was queued
      expect(core.listHabits()[0]?.completedToday).toBe(false);
      expect(core.listProposals()).toEqual([]);

      // Non-empty dates array and single-string dates still work cleanly
      const logged = await agent.use("log_habit", {
        habitId: stretch.id,
        dates: ["2026-12-21", TODAY],
        done: true,
      });
      expect(logged).toMatchObject({
        dates: ["2026-12-21", TODAY],
        done: true,
      });

      const singleString = await agent.use("log_habit", {
        habitId: stretch.id,
        dates: "2026-12-20",
        done: true,
      });
      expect(singleString).toMatchObject({
        date: "2026-12-20",
        done: true,
      });
    });
  });

  describe("no-op updates, undo recovery, and header sanitization", () => {
    it("rejects links: [] with null guidance and rejects empty delta-only updates while keeping labels: [] and blockedBy: []", async () => {
      const blocker = inWebsite("Finish spec");
      const task = await agent.use("create_item", {
        title: "Build header",
        space: "Website",
        labels: ["bug"],
        blockedBy: [blocker.id],
        links: [{ url: "https://example.com/pr/1", title: "PR 1" }],
      });

      // links: [] is always rejected with guidance to pass links: null
      expect(await agent.fail("update_item", { itemIds: task.id, links: [] })).toBe(
        "Error: To clear all links, pass links: null. To add links, give at least one link.",
      );
      expect(
        await agent.fail("update_item", { itemIds: task.id, title: "Renamed", links: [] }),
      ).toBe("Error: To clear all links, pass links: null. To add links, give at least one link.");
      expect((await read(task)).links).toEqual([
        { url: "https://example.com/pr/1", title: "PR 1" },
      ]);

      // Empty additive/subtractive deltas and skipOccurrence: false alone are rejected
      for (const noOp of [
        { addLabels: [] },
        { removeLabels: [] },
        { removeLinks: [] },
        { skipOccurrence: false },
        { addLabels: [], removeLabels: [], removeLinks: [], skipOccurrence: false },
      ]) {
        expect(await agent.fail("update_item", { itemIds: task.id, ...noOp })).toBe(
          "Error: Say what to change.",
        );
      }

      // labels: [] and blockedBy: [] remain valid replace-all clears
      expect((await agent.use("update_item", { itemIds: task.id, labels: [] })).labels).toBe(
        undefined,
      );
      await agent.use("update_item", { itemIds: task.id, blockedBy: [] });
      expect((await read(task)).blockedBy).toBeUndefined();
    });

    it("does not let no-op mutations poison Changes.#made when calling b4work_undo_batch", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
      const created = await agent.use("create_item", {
        title: "Real task",
        space: "Website",
        priority: "high",
      });
      // Advance past batch window so the no-op mutation creates a fresh empty batch
      vi.advanceTimersByTime(3 * 60_000);
      const noop1 = await agent.use("update_item", { itemIds: created.id, priority: "high" });
      expect(noop1.batchId).not.toBe(created.batchId);

      // Explicit undo of the no-op batch fails cleanly without touching the real batch, and splices it out
      expect(await agent.fail("undo_batch", { batchId: noop1.batchId })).toContain(
        "That group of changes wasn't found.",
      );

      // Add another no-op batch and verify bare undo_batch skips it and undoes the real batch
      vi.advanceTimersByTime(3 * 60_000);
      const noop2 = await agent.use("update_item", { itemIds: created.id, priority: "high" });
      expect(noop2.batchId).not.toBe(created.batchId);

      const undone = await agent.use("undo_batch");
      expect(undone.batchId).toBe(created.batchId);
      expect(core.listItems({ spaceId: website.space.id })).toEqual([]);
    });

    it("sanitizes actor, batch, and thread headers on mutations and proposals", async () => {
      const baseApi = await openDataFile(core);
      const seenHeaders: Array<Record<string, string>> = [];
      const observedApi: typeof baseApi = {
        ...baseApi,
        run(command, by) {
          seenHeaders.push({
            agentId: by.agentId,
            batchId: by.batchId,
            threadId: by.threadId,
          });
          return baseApi.run(command, by);
        },
        propose(command, request, by) {
          seenHeaders.push({
            agentId: by.agentId,
            batchId: by.batchId,
            threadId: by.threadId,
          });
          return baseApi.propose(command, request, by);
        },
        withIdentity(getIdentity) {
          const inner = baseApi.withIdentity?.(getIdentity) ?? baseApi;
          return {
            ...inner,
            run(command, by) {
              seenHeaders.push({
                agentId: by.agentId,
                batchId: by.batchId,
                threadId: by.threadId,
              });
              return inner.run(command, by);
            },
            propose(command, request, by) {
              seenHeaders.push({
                agentId: by.agentId,
                batchId: by.batchId,
                threadId: by.threadId,
              });
              return inner.propose(command, request, by);
            },
          };
        },
      };

      const oddAgent = await connectAgent(observedApi, {
        agentId: "Agent α\r\nName",
        threadId: "thread 1\r\nβγ",
      });
      try {
        const created = await oddAgent.use("create_item", {
          title: "Header-safe item",
          space: "Website",
        });
        expect(created.title).toBe("Header-safe item");
        const proposed = await oddAgent.use("propose_action", {
          action: "delete_items",
          input: { itemIds: [created.id] },
          title: "Delete header-safe item",
        });
        expect(proposed.status).toBe("waiting");
        expect(seenHeaders.length).toBeGreaterThanOrEqual(2);
        for (const h of seenHeaders) {
          expect(h.agentId).toMatch(/^[\x21-\x7e]+$/);
          expect(h.batchId).toMatch(/^[\x21-\x7e]+$/);
          expect(h.threadId).toMatch(/^[\x21-\x7e]+$/);
        }
        // Also verify openDataFile itself accepts unsanitized ChangeBy values directly without throwing
        const direct = await baseApi.run(
          { commandId: "items.create", payload: { spaceId: website.space.id, title: "Direct" } },
          { agentId: "bad \r\n id", batchId: "batch \n 1", threadId: "thread \r\n α" },
        );
        expect(direct.result).toMatchObject({ title: "Direct" });
      } finally {
        await oddAgent.close();
      }
    });
  });
});
