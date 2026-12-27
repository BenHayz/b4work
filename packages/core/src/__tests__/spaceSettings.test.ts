import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

const VIEW = { id: "mine", name: "Mine" };
const REQUESTS = { arrived: "arrived" };

describe("The settings of a Space", () => {
  let core: B4WorkCore;
  let spaceId = "";

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    spaceId = core.createSpace({ name: "Garden", template: "project" }).space.id;
  });
  afterEach(() => core.close());

  const settings = () => core.getSpace(spaceId)?.settings ?? {};
  const save = (changes: Record<string, unknown>) =>
    core.updateSpace(spaceId, { settings: changes });
  const lastChange = () => core.listEvents({ limit: 1 })[0]?.id ?? "";

  it("change one by one, and the others stay", () => {
    save({ agentInstructions: "Measure twice.", requests: REQUESTS });
    save({ savedViews: [VIEW] });
    core.createSpaceItemTemplate({ spaceId, name: "Plant", title: "Plant a tree" });
    expect(settings()).toMatchObject({
      agentInstructions: "Measure twice.",
      requests: REQUESTS,
      savedViews: [VIEW],
      itemTemplates: [{ name: "Plant" }],
    });

    save({ requests: null, agentInstructions: "  " });
    expect(Object.keys(settings()).sort()).toEqual(["itemTemplates", "savedViews"]);
  });

  it("write nothing to the history when they stay as they were", () => {
    save({ agentInstructions: "Measure twice." });
    const before = lastChange();
    save({ agentInstructions: " Measure twice.\r\n", requests: null });
    save({});
    expect(lastChange()).toBe(before);
  });

  it("are undone one by one too", () => {
    save({ agentInstructions: "Measure twice." });
    const instructions = lastChange();
    save({ savedViews: [VIEW] });
    core.updateSpace(spaceId, { name: "Garden and yard" });

    core.undoEvent(instructions);
    expect(settings()).toMatchObject({ savedViews: [VIEW] });
    expect(settings().agentInstructions).toBeUndefined();
    core.undoEvent(lastChange());
    expect(settings()).toMatchObject({
      savedViews: [VIEW],
      agentInstructions: "Measure twice.",
    });

    save({ agentInstructions: "Measure three times." });
    expect(() => core.undoEvent(instructions)).toThrow(
      `Can't undo this: "Instructions for agents" on "Garden and yard" was changed again later. Undo that first.`,
    );
  });

  it("can be undone when an older version logged all of them with every change", () => {
    save({ agentInstructions: "Measure twice.", requests: REQUESTS });
    save({ agentInstructions: null, savedViews: [VIEW] });
    const change = lastChange();
    const [before, after] = [
      { agentInstructions: "Measure twice.", requests: REQUESTS },
      { requests: REQUESTS, savedViews: [VIEW] },
    ].map((all) => JSON.stringify({ settings: all }));
    core.conn.db
      .prepare("UPDATE event_log SET patch_before_json = ?, patch_after_json = ? WHERE id = ?")
      .run(before as string, after as string, change);
    // It has nothing to do with the change that is undone
    save({ requests: null });

    core.undoEvent(change);
    expect(settings()).toEqual({ agentInstructions: "Measure twice." });
    core.undoEvent(lastChange());
    expect(settings()).toMatchObject({ savedViews: [VIEW] });
    expect(Object.keys(settings())).toEqual(["savedViews"]);
  });

  it("are checked before they are saved", () => {
    const refused = (changes: Record<string, unknown>, message: string) =>
      expect(() => save(changes)).toThrow(message);
    refused(
      { agentInstructions: "a".repeat(4001) },
      "Instructions for agents can have at most 4,000 letters",
    );
    refused({ agentInstructions: "Run\0this" }, "Instructions for agents can only hold text");
    refused(JSON.parse('{ "__proto__": { "polluted": true } }'), "Forbidden settings key");
    refused({ savedViews: [{ id: "mine", name: "" }] }, "too_small");
    refused({ requests: { target: "target" } }, "arrived");
    expect(settings()).toEqual({});

    const agent = { actor: { type: "agent", id: "codex" } } as const;
    expect(() => core.updateSpace(spaceId, { settings: {} }, agent)).toThrow(
      "Agents cannot modify Space settings",
    );
  });
});
