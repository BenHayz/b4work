import type { Proposal } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { CommandRegistry } from "../commands.ts";
import type { MutationOptions } from "../context.ts";

describe("global Undo after approving a proposal", () => {
  let core: B4WorkCore;
  let commands: CommandRegistry;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    commands = new CommandRegistry(core);
  });

  afterEach(() => core.close());

  const run = (proposal: Proposal, options: MutationOptions) =>
    commands.execute(proposal.commandId, proposal.payload, options);

  const proposed = (commandId: string, title: string, payload: Record<string, unknown>) => ({
    kind: "command" as const,
    commandId,
    title,
    payload,
    requestedBy: "claude-code",
  });

  const titles = () =>
    core
      .listItems()
      .map((item) => item.title)
      .sort();

  it("takes back what was approved, not what the user did before it", () => {
    const draft = core.createItem({ title: "Old draft" });
    core.createItem({ title: "My own task" });
    const { id } = core.createProposal(
      proposed("items.delete", "Delete the old draft", { id: draft.id }),
    );
    core.approveProposal(id, run);
    expect(titles()).toEqual(["My own task"]);

    const undone = core.undoLatestUserAction();
    expect(undone?.summary).toBe('Approved "Delete the old draft"');
    expect(titles()).toEqual(["My own task", "Old draft"]);

    core.redoLatestUserAction();
    expect(titles()).toEqual(["My own task"]);
    core.undoLatestUserAction();
    expect(titles()).toEqual(["My own task", "Old draft"]);

    // Nothing is left of the approval, so the next Undo reaches the user's own task
    core.undoLatestUserAction();
    expect(titles()).toEqual(["Old draft"]);
  });

  it("takes back proposals approved together in one step", () => {
    const items = ["First", "Second"].map((title) => core.createItem({ title }));
    const proposalIds = items.map(
      (item) =>
        core.createProposal(
          proposed("items.update", `Raise ${item.title}`, { id: item.id, priority: "high" }),
        ).id,
    );
    core.approveSafeProposals({ proposalIds }, run);
    const priorities = () => items.map((item) => core.getItem(item.id)?.priority);
    expect(priorities()).toEqual(["high", "high"]);

    const undone = core.undoLatestUserAction();
    expect(undone?.summary).toBe('Approved "Raise First" (+1 more)');
    expect(priorities()).toEqual(["none", "none"]);
  });

  it("leaves alone what a standing order approved", () => {
    core.createStandingOrder({
      name: "Agents may set priorities",
      commandId: "items.update",
      maxPerHour: 20,
      enabled: true,
    });
    const theirs = core.createItem({ title: "Agent's task" });
    core.createItem({ title: "My own task" });
    const { autoApproved } = core.submitProposal(
      proposed("items.update", "Raise priority", { id: theirs.id, priority: "high" }),
      run,
    );
    expect(autoApproved).toBe(true);

    core.undoLatestUserAction();
    expect(titles()).toEqual(["Agent's task"]);
    expect(core.getItem(theirs.id)?.priority).toBe("high");
  });
});
