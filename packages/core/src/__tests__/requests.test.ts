import { type CreateItemInput, nextRequestDates, type RepeatRule } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { buildWorkspaceJsonExport } from "../backup.ts";
import { CommandRegistry } from "../commands.ts";
import type { MutationOptions } from "../context.ts";
import { commitWorkspaceImport } from "../importer.ts";

const AGENT: MutationOptions = { actor: { type: "agent", id: "claude-code" } };
const REQUESTS = { arrived: "arrived", leadDays: "lead", target: "target", lastArrived: "last" };

const every = (interval: number, frequency: RepeatRule["frequency"] = "monthly"): RepeatRule => ({
  frequency,
  interval,
  from: "scheduled",
});
const dueOn = (dateKey: string) => `${dateKey}T23:59:59.000Z`;

describe("repeating requests", () => {
  let today: string;
  let core: B4WorkCore;
  let spaceId: string;

  beforeEach(() => {
    today = "2026-12-23";
    core = new B4WorkCore(":memory:", { clock: () => new Date(`${today}T10:00:00`) });
    spaceId = createRequestSpace("Requests");
  });

  afterEach(() => core.close());

  /** A Space with four fields for the dates and one for anything else. */
  function createRequestSpace(name: string) {
    const { space } = core.createSpace({ name, template: "project" });
    for (const [key, type] of [
      ["arrived", "date"],
      ["lead", "number"],
      ["target", "date"],
      ["last", "date"],
      ["fee", "text"],
    ] as const) {
      core.createFieldDefinition({ spaceId: space.id, key, label: key, type });
    }
    core.updateSpace(space.id, { settings: { requests: REQUESTS } });
    return space.id;
  }

  function createRequest(more: Partial<CreateItemInput> = {}) {
    return core.createItem({
      spaceId,
      title: "Water quality report",
      repeatRule: every(2),
      dueAt: dueOn("2026-12-20"),
      fields: { lead: 12, fee: "$45", last: "2026-10-05" },
      ...more,
    });
  }

  const status = (group: string) =>
    core.listStatuses(spaceId).find((s) => s.group === group)?.id ?? "none";
  const open = () => core.listItems({ spaceId, includeCompleted: false, topLevelOnly: true });
  const onlyOpen = () => {
    const [item, ...others] = open();
    if (!item || others.length > 0) throw new Error(`Expected one open item, got ${open().length}`);
    return item;
  };
  const complete = (id: string, options?: MutationOptions) =>
    core.updateItem(id, { completedAt: new Date(`${today}T10:00:00`).toISOString() }, options);

  it.each([
    // The 1st of a month, a little early or a little late
    [2, "2026-12-28", 17, "2027-02-01", "2027-01-15"],
    [2, "2026-12-30", 17, "2027-03-01", "2027-02-12"],
    [3, "2026-12-23", 19, "2027-03-01", "2027-02-10"],
    [6, "2026-12-23", 7, "2027-06-01", "2027-05-25"],
    // The 1st would be too soon after the last one, or leave no time to ask
    [1, "2026-12-23", 3, "2027-01-22", "2027-01-19"],
    [1, "2026-12-10", 29, "2027-01-09", "2026-12-11"],
    [3, "2026-12-23", 75, "2027-03-23", "2027-01-07"],
    // Never asked for before the last one arrived
    [1, "2026-12-23", 45, "2027-01-22", "2026-12-24"],
  ])("every %i months, arrived %s with %i lead days", (months, arrived, lead, target, ask) => {
    const item = { repeatRule: every(months), fields: { arrived, lead } };
    expect(nextRequestDates(item, REQUESTS, arrived)).toEqual({
      arrivedOn: arrived,
      target,
      requestOn: ask,
    });
  });

  it("goes from the 1st to the 1st, however many days the months in between have", () => {
    const first = (month: number) => new Date(Date.UTC(2027, month, 1)).toISOString().slice(0, 10);
    for (let months = 1; months <= 24; months++) {
      for (let month = 0; month < 24; month++) {
        const item = { repeatRule: every(months), fields: { arrived: first(month) } };
        const { target } = nextRequestDates(item, REQUESTS, first(month));
        expect([months, first(month), target]).toEqual([
          months,
          first(month),
          first(month + months),
        ]);
      }
    }
  });

  it("asks on the target date itself without usable lead days", () => {
    for (const lead of [undefined, null, 0, -5, "a week"]) {
      const item = { repeatRule: every(2), fields: { arrived: today, lead } };
      expect(nextRequestDates(item, REQUESTS, today).requestOn).toBe("2027-02-01");
    }
    const mistyped = { repeatRule: every(2), fields: { arrived: today, lead: 19e12 } };
    expect(nextRequestDates(mistyped, REQUESTS, today).requestOn).toBe("2026-12-24");
  });

  it("asks today once the last one is older than the longest gap", () => {
    const next = (arrived: string) =>
      nextRequestDates({ repeatRule: every(2), fields: { arrived, lead: 19 } }, REQUESTS, today);
    expect(next("2026-10-22").requestOn).toBe("2026-11-12");
    expect(next("2026-10-21")).toMatchObject({ target: "2027-01-11", requestOn: "2026-12-23" });
  });

  it("creates the next request when one is done, dated from the day it arrived", () => {
    const label = core.createLabel({ name: "Form", spaceId });
    const links = [{ id: "form", url: "https://example.com/form", kind: "doc" as const }];
    const request = createRequest({
      statusId: status("in_progress"),
      priority: "high",
      description: "Use the online form",
      scheduledFor: today,
      labelIds: [label.id],
      waitingOn: "other",
      meta: { links },
    });
    core.createItem({ spaceId, parentId: request.id, title: "Pay the fee" });

    const done = complete(request.id);
    expect(done.fields).toEqual({ ...request.fields, arrived: "2026-12-23" });

    const next = onlyOpen();
    expect(next).toMatchObject({
      title: "Water quality report",
      description: "Use the online form",
      labelIds: [label.id],
      repeatRule: every(2),
      dueAt: dueOn("2027-01-20"),
      fields: { lead: 12, fee: "$45", target: "2027-02-01", last: "2026-12-23" },
      statusId: status("backlog"),
      priority: "none",
      scheduledFor: null,
      waitingOn: null,
    });
    expect(next.fields).not.toHaveProperty("arrived");
    // Links stay with the round they were added in (like comments) rather than bleeding into the next round.
    expect(done.meta.links).toEqual(links);
    expect(next.meta).toEqual({
      recurrenceSeriesId: request.id,
      spawnedFromItemId: request.id,
      requestOn: "2027-01-20",
    });
    expect(core.listSubtasks(next.id).map((s) => s.title)).toEqual(["Pay the fee"]);

    core.undoLatestUserAction();
    expect(onlyOpen()).toMatchObject({ id: request.id, fields: request.fields });
  });

  it("counts from the arrival date when it was filled in first", () => {
    const filledIn = createRequest({ fields: { arrived: "2026-12-15", lead: 12 } });
    expect(complete(filledIn.id).fields.arrived).toBe("2026-12-15");
    expect(onlyOpen()).toMatchObject({
      dueAt: dueOn("2027-01-20"),
      fields: { target: "2027-02-01", last: "2026-12-15" },
    });

    expect(() => createRequest({ fields: { arrived: "2026-02-31" } })).toThrow(
      '"arrived" is a date, such as 2026-12-24.',
    );

    // A legacy item whose stored arrival date isn't a valid calendar date still heals to today on complete.
    const notADate = createRequest();
    core.conn.db
      .prepare("UPDATE items SET fields_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...notADate.fields, arrived: "2026-02-31" }), notADate.id);
    expect(complete(notADate.id).fields.arrived).toBe(today);
  });

  it("puts the next request in the default status when it is time to ask already", () => {
    complete(createRequest({ fields: { arrived: "2026-06-11", lead: 12 } }).id);
    expect(onlyOpen()).toMatchObject({ dueAt: dueOn(today), statusId: status("todo") });
  });

  it("moves the next request when the arrival date is corrected", () => {
    const request = createRequest();
    complete(request.id);
    const next = onlyOpen();
    expect(next.dueAt).toBe(dueOn("2027-01-20"));

    today = "2027-01-04";
    core.updateItem(request.id, { fields: { arrived: "2026-12-30" } }, AGENT);
    const moved = onlyOpen();
    expect(moved).toMatchObject({
      id: next.id,
      dueAt: dueOn("2027-02-17"),
      fields: { target: "2027-03-01", last: "2026-12-30" },
    });

    core.updateItem(request.id, { fields: { arrived: "2026-12-28" } });
    expect(onlyOpen()).toMatchObject({
      dueAt: dueOn("2027-01-20"),
      fields: { target: "2027-02-01", last: "2026-12-28" },
    });

    core.undoLatestUserAction();
    expect(core.getItem(request.id)?.fields.arrived).toBe("2026-12-30");
    expect(onlyOpen()).toMatchObject({ dueAt: moved.dueAt, fields: moved.fields });
  });

  it("leaves dates alone that a correction should not move", () => {
    const request = createRequest();
    complete(request.id);
    const next = onlyOpen();

    // The user picked another day to ask
    core.updateItem(next.id, { dueAt: dueOn("2027-01-25") });
    core.updateItem(request.id, { fields: { arrived: "2026-12-30" } });
    expect(onlyOpen()).toMatchObject({
      dueAt: dueOn("2027-01-25"),
      fields: { target: "2027-02-01", last: "2026-12-30" },
    });

    // The arrival date was cleared
    core.updateItem(request.id, { fields: { arrived: null } });
    expect(onlyOpen().fields.last).toBe("2026-12-30");

    // The next request is done too
    complete(next.id);
    core.updateItem(request.id, { fields: { arrived: "2026-12-28" } });
    expect(core.getItem(next.id)?.fields.last).toBe("2026-12-30");
  });

  it("starts over when a request marked done by mistake is reopened", () => {
    const request = createRequest();
    complete(request.id);
    const next = onlyOpen();

    const reopened = core.updateItem(request.id, { completedAt: null });
    expect(reopened.fields).toEqual(request.fields);

    today = "2027-01-04";
    expect(complete(request.id).fields.arrived).toBe("2027-01-04");
    expect(onlyOpen()).toMatchObject({
      id: next.id,
      dueAt: dueOn("2027-02-17"),
      fields: { target: "2027-03-01", last: "2027-01-04" },
    });
  });

  it("leaves every other repeating item as it was", () => {
    const usualNext = { scheduledFor: "2027-02-20", dueAt: dueOn("2027-02-20"), priority: "high" };
    const completeOne = (more: Partial<CreateItemInput> = {}) => {
      const item = createRequest({ priority: "high", ...more });
      expect(complete(item.id).fields).toEqual(item.fields);
      return core.listItems({ spaceId: item.spaceId, includeCompleted: false })[0];
    };

    // Not a monthly repeat
    expect(completeOne({ repeatRule: every(2, "weekly") })).toMatchObject({
      dueAt: dueOn("2027-01-03"),
    });
    // The Custom Fields module is off
    spaceId = createRequestSpace("Fields off");
    core.setModuleConfig("custom_fields", { spaceId, enabled: false });
    expect(completeOne()).toMatchObject(usualNext);
    // The arrival field is not a date
    spaceId = createRequestSpace("Not a date");
    core.updateSpace(spaceId, { settings: { requests: { arrived: "fee" } } });
    expect(completeOne()).toMatchObject(usualNext);
    // The arrival field was deleted
    spaceId = createRequestSpace("No arrival field");
    const arrived = core.listFieldDefinitions(spaceId).find((f) => f.key === "arrived");
    core.deleteFieldDefinition(arrived?.id ?? "");
    expect(completeOne()).toMatchObject(usualNext);
    // The Space never set it up
    spaceId = core.createSpace({ name: "Plain", template: "project" }).space.id;
    expect(completeOne()).toMatchObject(usualNext);
  });

  it("cannot skip a request, since its dates count from an arrival", () => {
    const request = createRequest();
    expect(() => core.skipRecurringOccurrence(request.id)).toThrow(/cannot be skipped/);
    expect(() =>
      new CommandRegistry(core).validateProposalCommand("items.skip_occurrence", {
        id: request.id,
      }),
    ).toThrow(/cannot be skipped/);

    const weekly = createRequest({ repeatRule: every(1, "weekly") });
    expect(core.skipRecurringOccurrence(weekly.id).scheduledFor).toBe("2026-12-27");
  });

  it("copies a request without its arrival date", () => {
    const request = createRequest();
    complete(request.id);
    const { item: copy } = core.duplicateItem({ id: request.id, includeSubtasks: false });
    expect(copy.fields).toEqual(request.fields);
  });

  it("checks the setting and keeps it in a workspace export", () => {
    const save = (requests: unknown, options?: MutationOptions) =>
      core.updateSpace(spaceId, { settings: { requests } }, options);
    expect(() => save({ ...REQUESTS, target: "arrived" })).toThrow(/its own field/);
    expect(() => save({ target: "target" })).toThrow();
    expect(() => save({ arrived: "arrived" }, AGENT)).toThrow(/Agents cannot/);

    const content = JSON.stringify(buildWorkspaceJsonExport(core));
    const imported = new B4WorkCore(":memory:");
    const importIt = () => {
      commitWorkspaceImport(imported, { format: "b4work_json", content });
      const [space, ...others] = imported.listSpaces();
      expect(others).toEqual([]);
      return space;
    };
    try {
      const space = importIt();
      expect(space?.settings.requests).toEqual(REQUESTS);
      // Importing into a Space that has its own setting leaves that alone
      const own = { requests: { arrived: "arrived" } };
      imported.updateSpace(space?.id ?? "", { settings: own });
      expect(importIt()?.settings).toEqual(own);
    } finally {
      imported.close();
    }
  });
});
