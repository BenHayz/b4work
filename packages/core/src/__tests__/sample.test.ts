import type { ModuleId } from "@b4work/contracts";
import { shiftDateKey } from "@b4work/contracts/date";
import { ONBOARDING_PRESETS } from "@b4work/modules";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

describe("The sample project", () => {
  let core: B4WorkCore;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    core.completeOnboarding({ presetId: "life_os", seedStarterSpaces: true });
  });

  afterEach(() => core.close());

  const allItems = () => core.listItems({ includeCompleted: true });
  const titled = (title: string) => {
    const item = allItems().find((candidate) => candidate.title === title);
    if (!item) throw new Error(`There is no item "${title}"`);
    return item;
  };
  const sampleSpace = () => {
    const id = core.getBootstrap().sample?.spaceId;
    const space = id ? core.getSpace(id) : null;
    if (!space) throw new Error("There is no sample Space");
    return space;
  };

  /** How many things of each kind there are, whatever is switched on. */
  const countAll = () =>
    Object.fromEntries(
      ["spaces", "items", "pages", "habits", "cycles", "labels", "field_definitions"].map(
        (table) => [
          table,
          core.conn.db.prepare(`SELECT id FROM ${table} WHERE deleted_at IS NULL`).all().length,
        ],
      ),
    );

  it.each(ONBOARDING_PRESETS.map((preset) => [preset.name, preset] as const))(
    "shows only what is on with the setup “%s”, and leaves nothing behind",
    (_name, preset) => {
      core.applyPreset(preset.id);
      const before = countAll();
      core.addSample();

      const isOn = (id: ModuleId) => preset.enabledModules.includes(id);
      const added = countAll();
      expect(added.spaces).toBe(3);
      expect(added.items).toBeGreaterThan(8);
      expect(added.pages).toBe(isOn("pages") ? 1 : 0);
      expect(added.habits).toBe(isOn("habits") ? 2 : 0);
      expect(added.cycles).toBe(isOn("cycles") ? 1 : 0);
      expect(added.field_definitions).toBe(isOn("custom_fields") ? 1 : 0);
      expect(allItems().some((item) => item.source === "agent")).toBe(isOn("agents"));

      core.removeSample();
      expect(countAll()).toEqual(before);
      expect(core.getBootstrap().sample).toBeNull();
    },
  );

  it("has something for Today, Intake, Later and Needs Me", () => {
    core.addSample();
    const { counts } = core.getBootstrap();
    expect(counts).toMatchObject({ intake: 2, later: 1, needsMe: 1 });
    const { scheduledItems, dueItems } = core.getTodaySummary();
    expect(scheduledItems.map((item) => item.daySlot)).toEqual(["morning", "afternoon"]);
    expect(dueItems?.map((item) => item.title)).toEqual(["Renew the web address"]);
    expect(core.listItems({ spaceId: sampleSpace().id, blockedOnly: true })).toHaveLength(1);
  });

  it("can only be there once, and can be added again after it was removed", () => {
    core.addSample();
    expect(() => core.addSample()).toThrow(/already there/);
    core.removeSample();
    expect(() => core.removeSample()).toThrow(/no sample project/);
    core.addSample();
    expect(core.listSpaces().filter((space) => space.name === "Sample Project")).toHaveLength(1);
  });

  it("comes back with Undo after it was removed", () => {
    core.addSample();
    const before = countAll();
    const titles = allItems().map((item) => item.title);
    const { batchId } = core.removeSample();

    core.undoBatch(batchId);
    expect(countAll()).toEqual(before);
    expect(allItems().map((item) => item.title)).toEqual(titles);
    expect(core.getBootstrap().sample?.spaceId).toBe(sampleSpace().id);
    expect(sampleSpace().settings.savedViews).toHaveLength(1);
  });

  it("keeps item list order stable across Undo even when updated_at advances between restored rows", () => {
    let tickMs = Date.parse("2026-12-29T16:00:00.000Z");
    let advanceClock = false;
    const timedCore = new B4WorkCore(":memory:", {
      clock: () => {
        if (advanceClock) tickMs += 1;
        return new Date(tickMs);
      },
    });
    try {
      timedCore.completeOnboarding({ presetId: "life_os", seedStarterSpaces: true });
      timedCore.addSample();
      const before = timedCore.listItems({ includeCompleted: true }).map((item) => item.title);
      const { batchId } = timedCore.removeSample();

      advanceClock = true;
      timedCore.undoBatch(batchId);
      const after = timedCore.listItems({ includeCompleted: true }).map((item) => item.title);
      expect(after).toEqual(before);
    } finally {
      timedCore.close();
    }
  });

  it("goes away completely, also when its modules were switched off since", () => {
    core.addSample();
    core.setModuleConfig("pages", { globalMode: "disabled" });
    core.setModuleConfig("habits", { globalMode: "per_space" });
    core.setModuleConfig("cycles", { globalMode: "disabled" });
    core.setModuleConfig("custom_fields", { spaceId: sampleSpace().id, enabled: false });

    core.removeSample();
    expect(countAll()).toMatchObject({
      spaces: 2,
      items: 0,
      pages: 0,
      habits: 0,
      cycles: 0,
      labels: 0,
      field_definitions: 0,
    });
  });

  it("can be added while Habits is only on for some Spaces", () => {
    core.setModuleConfig("habits", { globalMode: "per_space" });
    core.addSample();
    expect(countAll().habits).toBe(0);
  });

  it("can still be removed after someone deleted its Space", () => {
    core.addSample();
    core.deleteSpace(sampleSpace().id);
    expect(core.getBootstrap().sample).toEqual({ spaceId: null });
    expect(countAll().habits).toBe(2);

    expect(core.removeSample().keptSpaceName).toBeNull();
    expect(core.getBootstrap()).toMatchObject({ sample: null, counts: { intake: 0, later: 0 } });
    expect(countAll().habits).toBe(0);
  });

  it("is gone when someone deleted all of it by hand", () => {
    core.applyPreset("custom");
    core.addSample();
    core.deleteSpace(sampleSpace().id);
    for (const item of allItems()) core.deleteItem(item.id);
    expect(core.getBootstrap().sample).toBeNull();
  });

  it("leaves what you added to it, together with its Space", () => {
    core.addSample();
    const space = sampleSpace();
    const savedViews = space.settings.savedViews as object[];
    core.updateSpace(space.id, {
      settings: { ...space.settings, savedViews: [...savedViews, { id: "mine", name: "Mine" }] },
    });
    const ownItem = core.createItem({ spaceId: space.id, title: "Order more flour" });

    expect(core.removeSample().keptSpaceName).toBe("Sample Project");
    expect(allItems().map((item) => item.id)).toEqual([ownItem.id]);
    const kept = core.getSpace(space.id);
    expect(kept).toMatchObject({ description: "", settings: { savedViews: [{ id: "mine" }] } });
    expect(kept?.settings.agentInstructions).toBeUndefined();
    expect(core.getBootstrap().sample).toBeNull();
  });

  it("does not take your own subtasks along, wherever they are", () => {
    core.addSample();
    const { id: spaceId } = sampleSpace();
    const homepage = titled("Write the text for the homepage");
    const photos = titled("Choose photos of the bread");
    core.updateItem(photos.id, { parentId: homepage.id });
    const underPhotos = core.createItem({ spaceId, title: "Mine", parentId: photos.id });
    const flour = titled("Find out what flour costs elsewhere");
    core.updateItem(flour.id, { spaceId, parentId: underPhotos.id });

    const { batchId } = core.removeSample();
    expect(allItems().map(({ id, parentId }) => ({ id, parentId }))).toEqual([
      { id: underPhotos.id, parentId: null },
    ]);

    core.undoBatch(batchId);
    expect(core.getItem(underPhotos.id)?.parentId).toBe(photos.id);
    expect(core.getItem(flour.id)?.parentId).toBe(underPhotos.id);
  });

  it("does not count as work of yours or of an agent", () => {
    core.addSample();
    expect(core.listBatches({ actorType: "agent" })).toEqual([]);
    expect(core.listBatches({ actorType: "user" })).toEqual([]);
    expect(core.listEvents({ limit: 1 })[0]?.actorType).toBe("system");
  });

  it("is up to the user, not to agents", () => {
    const asAgent = { actor: { type: "agent" as const, id: "helper" } };
    expect(() => core.addSample(asAgent)).toThrow(/Only a human user/);
    core.addSample();
    expect(() => core.removeSample(asAgent)).toThrow(/Only a human user/);
    const fresh = new B4WorkCore(":memory:");
    try {
      expect(() => fresh.completeOnboarding({ presetId: "life_os" }, asAgent)).toThrow(
        /Only a human user/,
      );
    } finally {
      fresh.close();
    }
  });

  describe("keeps examples that a person or an agent made their own", () => {
    const pageTitled = (title: string) => {
      const page = core.listPages().find((candidate) => candidate.title === title);
      if (!page) throw new Error(`There is no page "${title}"`);
      return page;
    };
    const habitTitled = (title: string) => {
      const habit = core.listHabits().find((candidate) => candidate.habit.title === title)?.habit;
      if (!habit) throw new Error(`There is no habit "${title}"`);
      return habit;
    };

    it("keeps a renamed item with notes moved to another Space, and removes the sample Space", () => {
      core.addSample();
      const { space: myShop } = core.createSpace({ name: "My shop" });
      const photos = titled("Choose photos of the bread");
      core.updateItem(photos.id, {
        title: "Choose photos of my bicycles",
        description: "Pick three shots in natural light.",
        spaceId: myShop.id,
      });

      const result = core.removeSample();
      expect(result.keptSpaceName).toBeNull();
      expect(result.kept).toEqual([
        { id: photos.id, type: "item", title: "Choose photos of my bicycles" },
      ]);
      expect(result.removedCount).toBeGreaterThan(0);

      expect(allItems().map((item) => item.id)).toEqual([photos.id]);
      expect(core.getItem(photos.id)).toMatchObject({
        title: "Choose photos of my bicycles",
        description: "Pick three shots in natural light.",
        spaceId: myShop.id,
      });
      expect(core.getBootstrap().sample).toBeNull();
    });

    it("keeps an item edited in Intake", () => {
      core.addSample();
      const flour = titled("Find out what flour costs elsewhere");
      core.updateItem(flour.id, {
        title: "Find out what tyres cost",
        description: "- Shop A: 35\n- Shop B: 42\n- Shop C: 39",
      });

      const result = core.removeSample();
      expect(result.keptSpaceName).toBeNull();
      expect(result.kept).toEqual([
        { id: flour.id, type: "item", title: "Find out what tyres cost" },
      ]);
      expect(allItems().map((item) => item.id)).toEqual([flour.id]);
      expect(core.getItem(flour.id)).toMatchObject({
        spaceId: flour.spaceId,
        listId: core.getInboxSettings().inboxListId,
        title: "Find out what tyres cost",
        description: "- Shop A: 35\n- Shop B: 42\n- Shop C: 39",
      });
    });

    it("keeps a rewritten and renamed page with its Space, without keeping items whose wiki-link was rewritten", () => {
      core.addSample();
      const space = sampleSpace();
      const checklist = pageTitled("Launch checklist");
      core.updatePageWithRefactor(checklist.id, {
        title: "My shop: what is left",
        contentMd: "Order bike stands and print price tags.",
        refactorWikiLinks: true,
      });

      const result = core.removeSample();
      expect(result.keptSpaceName).toBe("Sample Project");
      expect(result.kept).toEqual([
        { id: checklist.id, type: "page", title: "My shop: what is left" },
      ]);
      expect(allItems()).toEqual([]);
      expect(core.listPages().map((page) => page.id)).toEqual([checklist.id]);
      expect(core.getPage(checklist.id)).toMatchObject({
        spaceId: space.id,
        title: "My shop: what is left",
        contentMd: "Order bike stands and print price tags.",
      });
      expect(core.getSpace(space.id)).toMatchObject({ description: "" });
      expect(core.getBootstrap().sample).toBeNull();
    });

    it("keeps a habit with logged days along with all its logged days, and removes the untouched habit", () => {
      core.addSample();
      const walk = habitTitled("Go for a walk");
      const today = core.getTodaySummary().dateKey;
      for (let i = 0; i < 40; i += 1) {
        core.logHabit({ habitId: walk.id, dateKey: shiftDateKey(today, -i), completed: true });
      }

      const result = core.removeSample();
      expect(result.keptSpaceName).toBeNull();
      expect(result.kept).toEqual([{ id: walk.id, type: "habit", title: "Go for a walk" }]);

      const remaining = core.listHabits();
      expect(remaining.map((h) => h.habit.id)).toEqual([walk.id]);
      const loggedDays = core.conn.db
        .prepare("SELECT date_key FROM habit_entries WHERE habit_id = ? AND completed = 1")
        .all(walk.id);
      expect(loggedDays).toHaveLength(40);
    });

    it("keeps a habit whose name or goal was changed, and removes one that was only toggled on and off", () => {
      core.addSample();
      const plan = habitTitled("Plan the day");
      const walk = habitTitled("Go for a walk");
      core.updateHabit(plan.id, { targetPerWeek: 3 });

      const today = core.getTodaySummary().dateKey;
      core.logHabit({ habitId: walk.id, dateKey: today, completed: true });
      core.logHabit({ habitId: walk.id, dateKey: today, completed: false });

      const result = core.removeSample();
      expect(result.kept).toEqual([{ id: plan.id, type: "habit", title: "Plan the day" }]);
      expect(core.listHabits().map((h) => h.habit.id)).toEqual([plan.id]);
    });

    it("keeps all four kinds together and lists them in order", () => {
      core.addSample();
      const { space: myShop } = core.createSpace({ name: "My shop" });
      const photos = titled("Choose photos of the bread");
      core.updateItem(photos.id, {
        title: "Choose photos of my bicycles",
        description: "Outdoor photos.",
        spaceId: myShop.id,
      });
      const flour = titled("Find out what flour costs elsewhere");
      core.updateItem(flour.id, { title: "Tyre prices", description: "Three quotes" });
      const checklist = pageTitled("Launch checklist");
      core.updatePageWithRefactor(checklist.id, {
        title: "My shop: what is left",
        contentMd: "Own plan.",
        refactorWikiLinks: true,
      });
      const walk = habitTitled("Go for a walk");
      core.logHabit({
        habitId: walk.id,
        dateKey: core.getTodaySummary().dateKey,
        completed: true,
      });

      const result = core.removeSample();
      expect(result.keptSpaceName).toBe("Sample Project");
      expect(result.kept).toEqual([
        { id: photos.id, type: "item", title: "Choose photos of my bicycles" },
        { id: flour.id, type: "item", title: "Tyre prices" },
        { id: checklist.id, type: "page", title: "My shop: what is left" },
        { id: walk.id, type: "habit", title: "Go for a walk" },
      ]);
      expect(core.getBootstrap().sample).toBeNull();
    });

    it("still removes untouched items that were only completed or moved on the board", () => {
      core.addSample();
      const statuses = core.listStatuses(sampleSpace().id);
      const doneStatus = statuses.find((s) => s.group === "done");
      const inProgressStatus = statuses.find((s) => s.group === "in_progress");
      if (!doneStatus || !inProgressStatus) throw new Error("Missing statuses");

      const webAddress = titled("Renew the web address");
      core.updateItem(webAddress.id, { statusId: doneStatus.id });

      const customers = titled("Ask three customers what they think");
      core.updateItem(customers.id, { statusId: inProgressStatus.id });
      core.reorderItems({ moves: [{ id: customers.id, position: "a0" }] });

      const result = core.removeSample();
      expect(result.kept).toEqual([]);
      expect(result.keptSpaceName).toBeNull();
      expect(allItems()).toEqual([]);
      expect(core.getBootstrap().sample).toBeNull();
    });

    it("keeps items changed by an agent, commented on, with an attached file, or linked to a page", () => {
      core.addSample();
      const space = sampleSpace();
      const asAgent = { actor: { type: "agent" as const, id: "helper" } };

      const menus = titled("Get a price for new menus");
      core.updateItem(menus.id, { title: "Compare print quotes" }, asAgent);

      const webAddress = titled("Renew the web address");
      core.createItemComment({
        itemId: webAddress.id,
        body: "Renewed for two years",
        kind: "note",
      });

      const customers = titled("Ask three customers what they think");
      core.updateItem(customers.id, {
        description: "![notes](/files/0123456789abcdef0123456789abcdef/notes.png)",
      });

      const online = titled("Put the website online");
      const ownPage = core.createPage({
        spaceId: space.id,
        title: "Deploy runbook",
        linkedItemId: online.id,
      });

      // An edited sample subtask under an unedited sample parent stays too, detached to top level
      const hours = titled("List the opening hours");
      core.updateItem(hours.id, { title: "List my shop hours" });

      const result = core.removeSample();
      expect(result.keptSpaceName).toBe("Sample Project");
      expect(result.kept.map((entry) => entry.id)).toEqual([
        hours.id,
        webAddress.id,
        menus.id,
        online.id,
        customers.id,
      ]);
      expect(core.getItem(hours.id)?.parentId).toBeNull();
      expect(core.getPage(ownPage.id)?.linkedItemId).toBe(online.id);
    });

    it("keeps a sample page moved to another Space or with an attached file, and ignores undone edits", () => {
      core.addSample();
      const { space: myShop } = core.createSpace({ name: "My shop" });
      const checklist = pageTitled("Launch checklist");
      core.updatePage(checklist.id, {
        spaceId: myShop.id,
        contentMd: "![plan](/files/0123456789abcdef0123456789abcdef/plan.png)",
      });

      const webAddress = titled("Renew the web address");
      core.updateItem(webAddress.id, { title: "Temporary rename" });
      const renameEvent = core
        .listEvents({ limit: 5 })
        .find((ev) => ev.entityId === webAddress.id && ev.action === "item.updated");
      if (!renameEvent) throw new Error("Missing rename event");
      core.undoEvent(renameEvent.id);

      const walk = habitTitled("Go for a walk");
      core.logHabit({
        habitId: walk.id,
        dateKey: core.getTodaySummary().dateKey,
        completed: true,
      });
      const logEvent = core
        .listEvents({ limit: 5 })
        .find((ev) => ev.entityId === walk.id && ev.action === "habit.logged");
      if (!logEvent) throw new Error("Missing log event");
      core.undoEvent(logEvent.id);

      const result = core.removeSample();
      expect(result.keptSpaceName).toBeNull();
      expect(result.kept).toEqual([{ id: checklist.id, type: "page", title: "Launch checklist" }]);
      expect(core.getPage(checklist.id)?.spaceId).toBe(myShop.id);
      expect(allItems()).toEqual([]);
      expect(core.listHabits()).toEqual([]);
    });

    it("leaves kept and restored examples out of the sample for good", () => {
      core.addSample();
      const space = sampleSpace();
      const photos = titled("Choose photos of the bread");
      const checklist = pageTitled("Launch checklist");
      const walk = habitTitled("Go for a walk");
      core.updateItem(photos.id, { title: "My own photos" });

      core.removeSample();
      expect(core.getBootstrap().sample).toBeNull();
      expect(() => core.removeSample()).toThrow(/no sample project/);

      // Restoring removed examples from Trash does not bring back "Remove the sample project"
      core.restoreFromTrash({ entityType: "habit", id: walk.id });
      core.restoreFromTrash({ entityType: "page", id: checklist.id });
      expect(core.getBootstrap().sample).toBeNull();
      expect(core.getHabit(walk.id)).not.toBeNull();
      expect(core.getPage(checklist.id)).not.toBeNull();

      // Even if a database from an older version has no removedBatchId, restored examples stay out
      const existingState = JSON.parse(
        (
          core.conn.db.prepare("SELECT value_json FROM app_state WHERE key = 'sample'").get() as {
            value_json: string;
          }
        ).value_json,
      ) as { batchId: string };
      core.conn.db
        .prepare("UPDATE app_state SET value_json = ? WHERE key = 'sample'")
        .run(JSON.stringify({ batchId: existingState.batchId }));
      expect(core.getBootstrap().sample).toBeNull();

      // Adding a new sample project later leaves previously kept and restored work untouched
      core.addSample();
      const newSampleSpaceId = core.getBootstrap().sample?.spaceId;
      expect(newSampleSpaceId).not.toBeNull();
      expect(newSampleSpaceId).not.toBe(space.id);
      core.removeSample();
      expect(core.getItem(photos.id)?.title).toBe("My own photos");
      expect(core.getHabit(walk.id)).not.toBeNull();
      expect(core.getPage(checklist.id)).not.toBeNull();
    });

    it("does not bring back the sample when restoring a deleted sample Space and page from Trash", () => {
      core.addSample();
      const space = sampleSpace();
      const checklist = pageTitled("Launch checklist");

      core.removeSample();
      expect(core.getBootstrap().sample).toBeNull();

      core.restoreFromTrash({ entityType: "space", id: space.id });
      core.restoreFromTrash({ entityType: "page", id: checklist.id });
      expect(core.getBootstrap().sample).toBeNull();
      expect(core.getPage(checklist.id)).not.toBeNull();

      // Even without removedBatchId (upgraded DB), restoring Space + page stays out of the sample
      const existingState = JSON.parse(
        (
          core.conn.db.prepare("SELECT value_json FROM app_state WHERE key = 'sample'").get() as {
            value_json: string;
          }
        ).value_json,
      ) as { batchId: string };
      core.conn.db
        .prepare("UPDATE app_state SET value_json = ? WHERE key = 'sample'")
        .run(JSON.stringify({ batchId: existingState.batchId }));
      expect(core.getBootstrap().sample).toBeNull();
    });

    it("brings back everything that was removed on Undo, and removes it again on Redo", () => {
      core.addSample();
      const space = sampleSpace();
      const photos = titled("Choose photos of the bread");
      core.updateItem(photos.id, { title: "Choose photos of my bicycles" });
      const hours = titled("List the opening hours");
      core.updateItem(hours.id, { title: "List my shop hours" });
      const originalParentId = hours.parentId;
      const before = countAll();

      const { batchId, kept } = core.removeSample();
      expect(kept.map((entry) => entry.id)).toEqual([hours.id, photos.id]);
      expect(core.getBootstrap().sample).toBeNull();
      expect(core.getItem(hours.id)?.parentId).toBeNull();

      core.undoBatch(batchId);
      expect(countAll()).toEqual(before);
      expect(core.getBootstrap().sample?.spaceId).toBe(space.id);
      expect(core.getItem(photos.id)?.title).toBe("Choose photos of my bicycles");
      expect(core.getItem(hours.id)?.parentId).toBe(originalParentId);

      core.redoBatch(batchId);
      expect(core.getBootstrap().sample).toBeNull();
      expect(
        allItems()
          .map((item) => item.id)
          .sort(),
      ).toEqual([hours.id, photos.id].sort());
    });

    it("keeps the Sample Space when customized via name, description, agentInstructions, repoPath, non-sample labels/fields, templates, saved views, or lists", () => {
      const cases: Array<{
        label: string;
        customize: (db: B4WorkCore, spaceId: string) => void;
        verify: (db: B4WorkCore, spaceId: string) => void;
      }> = [
        {
          label: "renamed Space",
          customize: (db, spaceId) => {
            db.updateSpace(spaceId, { name: "My Bakery" });
          },
          verify: (db, spaceId) => {
            const sp = db.getSpace(spaceId);
            expect(sp?.name).toBe("My Bakery");
            expect(sp?.description).toBe("");
            expect(sp?.settings.agentInstructions).toBeUndefined();
          },
        },
        {
          label: "custom description",
          customize: (db, spaceId) => {
            db.updateSpace(spaceId, { description: "Opening notes for our bakery" });
          },
          verify: (db, spaceId) => {
            const sp = db.getSpace(spaceId);
            expect(sp?.description).toBe("Opening notes for our bakery");
            expect(sp?.settings.agentInstructions).toBeUndefined();
          },
        },
        {
          label: "custom agentInstructions",
          customize: (db, spaceId) => {
            db.updateSpace(spaceId, {
              settings: { agentInstructions: "Only draft customer replies." },
            });
          },
          verify: (db, spaceId) => {
            const sp = db.getSpace(spaceId);
            expect(sp?.settings.agentInstructions).toBe("Only draft customer replies.");
            expect(sp?.description).toBe("");
          },
        },
        {
          label: "cleared agentInstructions",
          customize: (db, spaceId) => {
            db.updateSpace(spaceId, { settings: { agentInstructions: null } });
          },
          verify: (db, spaceId) => {
            const sp = db.getSpace(spaceId);
            expect(sp).not.toBeNull();
            expect(sp?.settings.agentInstructions).toBeUndefined();
          },
        },
        {
          label: "repoPath set",
          customize: (db, spaceId) => {
            db.updateSpace(spaceId, { repoPath: "/Users/alex/bakery-site" });
          },
          verify: (db, spaceId) => {
            expect(db.getSpace(spaceId)?.repoPath).toBe("/Users/alex/bakery-site");
          },
        },
        {
          label: "non-sample label added",
          customize: (db, spaceId) => {
            db.createLabel({ spaceId, name: "Suppliers", color: "#f59e0b" });
          },
          verify: (db, spaceId) => {
            expect(db.listLabels({ spaceId }).map((l) => l.name)).toEqual(["Suppliers"]);
          },
        },
        {
          label: "non-sample field definition added",
          customize: (db, spaceId) => {
            db.createFieldDefinition({ spaceId, label: "Budget", type: "number" });
          },
          verify: (db, spaceId) => {
            expect(db.listFieldDefinitions(spaceId).map((f) => f.label)).toEqual(["Budget"]);
          },
        },
        {
          label: "item template added",
          customize: (db, spaceId) => {
            db.createSpaceItemTemplate({
              spaceId,
              name: "Supplier order",
              title: "Order ingredients",
              subtasks: ["Check stock"],
            });
          },
          verify: (db, spaceId) => {
            expect(db.listSpaceItemTemplates(spaceId).map((t) => t.name)).toEqual([
              "Supplier order",
            ]);
          },
        },
        {
          label: "non-sample saved view added",
          customize: (db, spaceId) => {
            const sp = db.getSpace(spaceId);
            const existing = (sp?.settings.savedViews as object[] | undefined) ?? [];
            db.updateSpace(spaceId, {
              settings: { savedViews: [...existing, { id: "my-view", name: "Urgent only" }] },
            });
          },
          verify: (db, spaceId) => {
            const sp = db.getSpace(spaceId);
            const views = (sp?.settings.savedViews as Array<{ id: string; name: string }>) ?? [];
            expect(views.map((v) => v.id)).toEqual(["my-view"]);
          },
        },
        {
          label: "edited sample Quick wins saved view",
          customize: (db, spaceId) => {
            const sp = db.getSpace(spaceId);
            const existing =
              (sp?.settings.savedViews as Array<Record<string, unknown>> | undefined) ?? [];
            db.updateSpace(spaceId, {
              settings: {
                savedViews: existing.map((v) => ({ ...v, name: "My quick wins" })),
              },
            });
          },
          verify: (db, spaceId) => {
            const sp = db.getSpace(spaceId);
            const views = (sp?.settings.savedViews as Array<{ id: string; name: string }>) ?? [];
            expect(views.map((v) => v.name)).toEqual(["My quick wins"]);
          },
        },
        {
          label: "Space list added",
          customize: (db, spaceId) => {
            db.createList({ spaceId, name: "Storefront" });
          },
          verify: (db, spaceId) => {
            expect(db.listLists(spaceId).map((l) => l.name)).toContain("Storefront");
          },
        },
      ];

      for (const testCase of cases) {
        const fresh = new B4WorkCore(":memory:");
        try {
          fresh.completeOnboarding({ presetId: "life_os", seedStarterSpaces: true });
          fresh.addSample();
          const spaceId = fresh.getBootstrap().sample?.spaceId;
          if (!spaceId) throw new Error("Missing sample Space");
          testCase.customize(fresh, spaceId);

          const res = fresh.removeSample();
          expect(res.keptSpaceName, testCase.label).not.toBeNull();
          expect(fresh.getSpace(spaceId), testCase.label).not.toBeNull();
          expect(fresh.listItems({ includeCompleted: true }), testCase.label).toEqual([]);
          testCase.verify(fresh, spaceId);
          expect(fresh.getBootstrap().sample, testCase.label).toBeNull();
        } finally {
          fresh.close();
        }
      }
    });

    it("preserves sample cycles, labels, and field definitions referenced by kept/user items, templates, or views, or edited by a user/agent", () => {
      core.addSample();
      const space = sampleSpace();
      const sampleCycle = core.listCycles({ spaceId: space.id })[0];
      const designLabel = core.listLabels({ spaceId: space.id }).find((l) => l.name === "Design");
      const quickWinLabel = core
        .listLabels({ spaceId: space.id })
        .find((l) => l.name === "Quick win");
      const sizeField = core.listFieldDefinitions(space.id).find((f) => f.label === "Size");
      if (!sampleCycle || !designLabel || !quickWinLabel || !sizeField) {
        throw new Error("Missing sample cycle/label/field");
      }

      // User creates an item using the sample cycle, sample Design label, and sample Size field
      const userItem = core.createItem({
        spaceId: space.id,
        title: "Order bread ovens",
        cycleId: sampleCycle.id,
        labelIds: [designLabel.id],
        fields: { [sizeField.key]: "Large" },
      });

      const { batchId } = core.removeSample();
      expect(core.getItem(userItem.id)).toMatchObject({
        cycleId: sampleCycle.id,
        labelIds: [designLabel.id],
        fields: { [sizeField.key]: "Large" },
      });
      // Referenced cycle, Design label, and Size field stay; unreferenced Quick win label is removed
      expect(core.getCycle(sampleCycle.id)).not.toBeNull();
      expect(core.getLabel(designLabel.id)).not.toBeNull();
      expect(core.getFieldDefinition(sizeField.id)).not.toBeNull();
      expect(core.getLabel(quickWinLabel.id)).toBeNull();
      expect(core.getBootstrap().sample).toBeNull();

      // Undo and redo round-trip cleanly
      core.undoBatch(batchId);
      expect(core.getLabel(quickWinLabel.id)).not.toBeNull();
      core.redoBatch(batchId);
      expect(core.getLabel(quickWinLabel.id)).toBeNull();
      expect(core.getItem(userItem.id)).toMatchObject({
        cycleId: sampleCycle.id,
        labelIds: [designLabel.id],
        fields: { [sizeField.key]: "Large" },
      });
    });

    it("preserves sample cycles, labels, and fields when edited directly or referenced by templates or saved views", () => {
      // 1. Direct user edits to sample cycle, label, and field definition keep them (and the Space)
      core.addSample();
      const space = sampleSpace();
      const sampleCycle = core.listCycles({ spaceId: space.id })[0];
      const designLabel = core.listLabels({ spaceId: space.id }).find((l) => l.name === "Design");
      const sizeField = core.listFieldDefinitions(space.id).find((f) => f.label === "Size");
      if (!sampleCycle || !designLabel || !sizeField) {
        throw new Error("Missing sample cycle/label/field");
      }
      core.updateCycle(sampleCycle.id, { name: "Sprint 1" });
      core.updateLabel(designLabel.id, { name: "Visual design" });
      core.updateFieldDefinition(sizeField.id, { options: ["Small", "Medium", "Large", "XL"] });

      const editedRes = core.removeSample();
      expect(editedRes.keptSpaceName).toBe("Sample Project");
      expect(core.getCycle(sampleCycle.id)?.name).toBe("Sprint 1");
      expect(core.getLabel(designLabel.id)?.name).toBe("Visual design");
      expect(core.getFieldDefinition(sizeField.id)?.options).toEqual([
        "Small",
        "Medium",
        "Large",
        "XL",
      ]);
      expect(core.getBootstrap().sample).toBeNull();

      // 2. Template and saved view references keep referenced sample cycle & labels
      const fresh = new B4WorkCore(":memory:");
      try {
        fresh.completeOnboarding({ presetId: "life_os", seedStarterSpaces: true });
        fresh.addSample();
        const freshSpaceId = fresh.getBootstrap().sample?.spaceId;
        if (!freshSpaceId) throw new Error("Missing fresh sample Space");
        const freshCycle = fresh.listCycles({ spaceId: freshSpaceId })[0];
        const freshQuickWin = fresh
          .listLabels({ spaceId: freshSpaceId })
          .find((l) => l.name === "Quick win");
        const freshDesign = fresh
          .listLabels({ spaceId: freshSpaceId })
          .find((l) => l.name === "Design");
        if (!freshCycle || !freshQuickWin || !freshDesign) {
          throw new Error("Missing fresh sample cycle/labels");
        }
        fresh.createSpaceItemTemplate({
          spaceId: freshSpaceId,
          name: "Quick fix",
          title: "Small task",
          labelIds: [freshQuickWin.id],
        });
        const sp = fresh.getSpace(freshSpaceId);
        const existingViews = (sp?.settings.savedViews as object[] | undefined) ?? [];
        fresh.updateSpace(freshSpaceId, {
          settings: {
            savedViews: [
              ...existingViews,
              {
                id: "sprint-design",
                name: "Sprint design",
                cycleIds: [freshCycle.id],
                labelIds: [freshDesign.id],
              },
            ],
          },
        });

        const res2 = fresh.removeSample();
        expect(res2.keptSpaceName).toBe("Sample Project");
        expect(fresh.getCycle(freshCycle.id)).not.toBeNull();
        expect(fresh.getLabel(freshQuickWin.id)).not.toBeNull();
        expect(fresh.getLabel(freshDesign.id)).not.toBeNull();
        expect(fresh.listFieldDefinitions(freshSpaceId)).toEqual([]);
        expect(fresh.getBootstrap().sample).toBeNull();
      } finally {
        fresh.close();
      }
    });

    it("keeps sample habits customized with dailyTarget, unit, partial numeric logs, breaks, or archive state", () => {
      const today = core.getTodaySummary().dateKey;

      // 1. Numeric dailyTarget + unit + partial numeric log (completed: false, note: "")
      core.addSample();
      const plan = habitTitled("Plan the day");
      const walk = habitTitled("Go for a walk");
      core.updateHabit(plan.id, { dailyTarget: 30, unit: "min" });
      core.updateHabit(walk.id, { dailyTarget: 20, unit: "min" });
      core.logHabit({ habitId: walk.id, dateKey: today, value: 10 });
      // Even if dailyTarget is later cleared back to null, the positive numeric entry keeps walk owned
      core.updateHabit(walk.id, { dailyTarget: null });

      const res1 = core.removeSample();
      expect(res1.kept.map((entry) => entry.id)).toEqual([plan.id, walk.id]);
      expect(core.getHabit(plan.id)).toMatchObject({ dailyTarget: 30, unit: "min" });
      expect(core.getHabit(walk.id)).not.toBeNull();

      // 2. Breaks and archivedAt each count as user ownership
      const fresh = new B4WorkCore(":memory:");
      try {
        fresh.completeOnboarding({ presetId: "life_os", seedStarterSpaces: true });
        fresh.addSample();
        const habits = fresh.listHabits();
        const plan2 = habits.find((h) => h.habit.title === "Plan the day")?.habit;
        const walk2 = habits.find((h) => h.habit.title === "Go for a walk")?.habit;
        if (!plan2 || !walk2) throw new Error("Missing sample habits");

        fresh.setHabitsBreak({
          habitIds: [plan2.id],
          action: "start",
          from: today,
          to: shiftDateKey(today, 5),
        });
        fresh.updateHabit(walk2.id, { archivedAt: new Date().toISOString() });

        const res2 = fresh.removeSample();
        expect(res2.kept.map((entry) => entry.id)).toEqual([plan2.id, walk2.id]);
        expect(fresh.getHabit(plan2.id)?.breaks).toHaveLength(1);
        expect(fresh.getHabit(walk2.id)?.archivedAt).not.toBeNull();
        expect(fresh.getBootstrap().sample).toBeNull();
      } finally {
        fresh.close();
      }
    });

    it("does not wedge findSample or allow duplicate Sample Projects after a partial Undo of removeSample", () => {
      // Case 1: Partially undo ONLY the Space deletion from a removeSample batch
      core.addSample();
      const firstSpaceId = sampleSpace().id;
      const { batchId } = core.removeSample();
      expect(core.getBootstrap().sample).toBeNull();

      const spaceDeleteEvent = core
        .listEvents({ limit: 100 })
        .find(
          (ev) =>
            ev.batchId === batchId &&
            ev.entityType === "space" &&
            ev.entityId === firstSpaceId &&
            ev.action === "space.deleted",
        );
      if (!spaceDeleteEvent) throw new Error("Missing space.deleted event");
      core.undoEvent(spaceDeleteEvent.id);

      // findSample sees the restored Sample Space -> NOT wedged, addSample refuses duplicates, removeSample cleans it up
      expect(core.getBootstrap().sample).toEqual({ spaceId: firstSpaceId });
      expect(() => core.addSample()).toThrow(/already there/);
      expect(core.listSpaces().filter((s) => s.name === "Sample Project")).toHaveLength(1);

      core.removeSample();
      expect(core.getBootstrap().sample).toBeNull();
      expect(core.getSpace(firstSpaceId)).toBeNull();

      // Case 2: Partially undo ONLY a habit deletion from a removeSample batch
      core.addSample();
      const { batchId: batch2 } = core.removeSample();
      const habitDeleteEvent = core
        .listEvents({ limit: 100 })
        .find((ev) => ev.batchId === batch2 && ev.action === "habit.deleted");
      if (!habitDeleteEvent) throw new Error("Missing habit.deleted event");
      core.undoEvent(habitDeleteEvent.id);

      expect(core.getBootstrap().sample).toEqual({ spaceId: null });
      expect(() => core.addSample()).toThrow(/already there/);
      core.removeSample();
      expect(core.getBootstrap().sample).toBeNull();
      expect(core.listHabits()).toEqual([]);

      // Adding a fresh sample afterward creates exactly one Sample Project
      core.addSample();
      expect(core.listSpaces().filter((s) => s.name === "Sample Project")).toHaveLength(1);
    });
  });
});
