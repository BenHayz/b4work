import type { SlimEventNotification } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addEmail } from "../email.ts";
import { B4WorkCore, B4WorkError, CommandRegistry } from "../index.ts";
import { describeAffectedItems, describeProposalNotes } from "../proposalAffected.ts";

const CANARY = "zanzibar";
const TODAY = "2026-12-28";

describe("Proposals, Standing Orders, and AgentWork security & isolation hardening", () => {
  let core: B4WorkCore;
  let commands: CommandRegistry;

  beforeEach(() => {
    core = new B4WorkCore(":memory:", { clock: () => new Date(`${TODAY}T12:00:00.000Z`) });
    commands = new CommandRegistry(core);
    for (const mod of [
      "agents",
      "pages",
      "habits",
      "cycles",
      "custom_fields",
      "today",
      "intake",
      "board",
    ] as const) {
      core.setModuleConfig(mod, { globalMode: "enabled" });
    }
  });

  afterEach(() => {
    core.close();
  });

  const execCommand = (
    proposal: { commandId: string; payload: Record<string, unknown> },
    opts: Parameters<CommandRegistry["execute"]>[2],
  ) => commands.execute(proposal.commandId, proposal.payload, opts);

  it("Finding 1: scopes computeProposalDiffs and proposalAffected strictly by agentSpaceScope without leaking closed-Space rows", () => {
    const open = core.createSpace({ name: "Open", template: "project" }).space;
    const closed = core.createSpace({ name: "Secret Vault", template: "project" }).space;
    core.setModuleConfig("pages", { spaceId: open.id, enabled: true });
    core.setModuleConfig("pages", { spaceId: closed.id, enabled: true });
    core.setModuleConfig("custom_fields", { spaceId: closed.id, enabled: true });

    const globalLabel = core.createLabel({ name: "shared-tag", color: "#10b981" });
    const closedLabel = core.createLabel({
      spaceId: closed.id,
      name: `${CANARY}-label`,
      color: "#ef4444",
    });
    const closedField = core.createFieldDefinition({
      spaceId: closed.id,
      label: `${CANARY}-field`,
      type: "text",
    });

    const openBlocker = core.createItem({ spaceId: open.id, title: "Open blocker" });
    const closedBlocker = core.createItem({
      spaceId: closed.id,
      title: `Closed ${CANARY} blocker`,
    });
    const openItem = core.createItem({
      spaceId: open.id,
      title: "Open task",
      labelIds: [globalLabel.id],
      blockedByIds: [openBlocker.id, closedBlocker.id],
      scheduledFor: "2026-12-26",
    });
    const closedTagged = core.createItem({
      spaceId: closed.id,
      title: `Closed ${CANARY} tagged item`,
      labelIds: [globalLabel.id, closedLabel.id],
      fields: { [closedField.key]: `secret ${CANARY}` },
      scheduledFor: "2026-12-26",
    });
    core.createItem({
      spaceId: closed.id,
      parentId: closedTagged.id,
      title: `Closed ${CANARY} subtask`,
    });

    // Item & page start in Open, get pending proposals, then move into Closed!
    const movedItem = core.createItem({ spaceId: open.id, title: "Starts open" });
    const movedPage = core.createPage({
      spaceId: open.id,
      title: "Open doc",
      contentMd: "Initial text",
    });
    const movedItemProp = core.createProposal({
      spaceId: open.id,
      kind: "command",
      commandId: "items.update",
      title: "Update moved item",
      payload: { id: movedItem.id, priority: "high" },
    });
    const movedPageProp = core.createProposal({
      spaceId: open.id,
      kind: "command",
      commandId: "pages.update",
      title: "Update moved page",
      payload: { id: movedPage.id, contentMd: "New text" },
    });

    // Move both into Closed and add sensitive canary data + close the Space
    core.updateItem(movedItem.id, {
      spaceId: closed.id,
      title: `Moved ${CANARY} item`,
      labelIds: [closedLabel.id],
      fields: { [closedField.key]: `field ${CANARY}` },
    });
    core.updatePage(movedPage.id, {
      spaceId: closed.id,
      title: `Moved ${CANARY} page`,
      contentMd: `Confidential ${CANARY} body`,
    });

    const openBlockerUpdateProp = core.createProposal({
      spaceId: open.id,
      kind: "command",
      commandId: "items.update",
      title: "Update blockers on open task",
      payload: { id: openItem.id, blockedByIds: [openBlocker.id] },
    });
    const globalLabelDeleteProp = core.createProposal({
      spaceId: null,
      kind: "command",
      commandId: "labels.delete",
      title: "Delete global label",
      payload: { id: globalLabel.id },
    });
    const rolloverClearProp = core.createProposal({
      spaceId: null,
      kind: "command",
      commandId: "today.welcome_back_clear",
      title: "Clear unfinished rollover",
      payload: { dateKey: TODAY, action: "park_later" },
    });

    // Close Secret Vault to agents
    core.setModuleConfig("agents", { spaceId: closed.id, enabled: false });
    const scope = core.getAgentAccess().scope;

    // 1. computeProposalDiffs with agentSpaceScope skips moved-to-closed proposals completely
    //    and strips closed blockers, closed-Space items, and closed Space names from visible diffs
    const scopedDiffs = core.computeProposalDiffs(
      [
        movedItemProp,
        movedPageProp,
        openBlockerUpdateProp,
        globalLabelDeleteProp,
        rolloverClearProp,
      ],
      { includeTextDiffs: false, agentSpaceScope: scope },
    );
    expect(scopedDiffs[movedItemProp.id]).toBeUndefined();
    expect(scopedDiffs[movedPageProp.id]).toBeUndefined();
    expect(scopedDiffs[openBlockerUpdateProp.id]).toBeDefined();
    expect(scopedDiffs[globalLabelDeleteProp.id]?.affected?.total).toBe(1);
    expect(scopedDiffs[globalLabelDeleteProp.id]?.affected?.items.map((i) => i.id)).toEqual([
      openItem.id,
    ]);
    expect(scopedDiffs[rolloverClearProp.id]?.affected?.items.map((i) => i.id)).toEqual([
      openItem.id,
    ]);

    const serialized = JSON.stringify(scopedDiffs);
    expect(serialized.toLowerCase()).not.toContain(CANARY);
    expect(serialized).not.toContain("Secret Vault");
    expect(serialized).not.toContain(closedBlocker.id);
    expect(serialized).not.toContain(closedTagged.id);

    // 2. Direct proposalAffected helpers with agentSpaceScope also refuse closed entities
    const ctx = (core as unknown as { ctx: Parameters<typeof describeAffectedItems>[0] }).ctx;
    expect(
      describeAffectedItems(
        ctx,
        { commandId: "items.delete", payload: { id: closedTagged.id } },
        { agentSpaceScope: scope },
      ),
    ).toBeUndefined();
    expect(
      describeAffectedItems(
        ctx,
        { commandId: "spaces.delete", payload: { id: closed.id } },
        { agentSpaceScope: scope },
      ),
    ).toBeUndefined();
    expect(
      describeProposalNotes(
        ctx,
        {
          commandId: "items.update",
          payload: { id: closedTagged.id, spaceId: open.id },
        },
        "update",
        { agentSpaceScope: scope },
      ),
    ).toEqual([]);
  });

  it("Finding 2: blocks multi-Space, cross-Space move, moved-entity, and per_space No-Space proposals across list, count, harmless, approveSafe, and approveProposal", () => {
    const openA = core.createSpace({ name: "Open A", template: "project" }).space;
    const openB = core.createSpace({ name: "Open B", template: "project" }).space;
    const closed = core.createSpace({ name: "Closed Vault", template: "project" }).space;
    core.setModuleConfig("pages", { spaceId: openA.id, enabled: true });
    core.setModuleConfig("pages", { spaceId: closed.id, enabled: true });

    const itemA = core.createItem({ spaceId: openA.id, title: "Task A" });
    const itemB = core.createItem({ spaceId: openB.id, title: "Task B" });
    const itemClosed = core.createItem({ spaceId: closed.id, title: "Secret task" });
    const movedItem = core.createItem({ spaceId: openA.id, title: "Will move to closed" });
    const movedPage = core.createPage({
      spaceId: openA.id,
      title: "Will move page",
      contentMd: "",
    });

    // Queue all proposals BEFORE closing Closed Vault
    const multiSpaceClosed = core.createProposal({
      spaceId: null,
      kind: "command",
      commandId: "items.bulk_update",
      title: "Bulk across Open A and Closed",
      payload: { ids: [itemA.id, itemClosed.id], patch: { priority: "high" } },
    });
    const multiSpaceOpenOnly = core.createProposal({
      spaceId: null,
      kind: "command",
      commandId: "items.bulk_update",
      title: "Bulk across Open A and Open B",
      payload: { ids: [itemA.id, itemB.id], patch: { priority: "medium" } },
    });
    const crossSpaceOutOfClosed = core.createProposal({
      spaceId: openA.id,
      kind: "command",
      commandId: "items.update",
      title: "Move closed item to Open A",
      payload: { id: itemClosed.id, spaceId: openA.id },
    });
    const crossSpaceIntoClosed = core.createProposal({
      spaceId: openA.id,
      kind: "command",
      commandId: "items.update",
      title: "Move open item into Closed",
      payload: { id: itemA.id, spaceId: closed.id },
    });
    const movedEntityProp = core.createProposal({
      spaceId: openA.id,
      kind: "command",
      commandId: "items.update",
      title: "Update moved item",
      payload: { id: movedItem.id, priority: "high" },
    });
    const movedPageProp = core.createProposal({
      spaceId: openA.id,
      kind: "command",
      commandId: "pages.update",
      title: "Update moved page",
      payload: { id: movedPage.id, contentMd: "Hello" },
    });
    const noSpaceProp = core.createProposal({
      spaceId: null,
      kind: "command",
      commandId: "items.create",
      title: "No-Space personal task",
      payload: { title: "Personal task" },
    });
    const mixedPlanProp = core.createProposal({
      spaceId: null,
      kind: "command",
      commandId: "items.create_plan",
      title: "Mixed plan",
      payload: {
        items: [
          { key: "open-step", spaceId: openA.id, title: "Keep open step" },
          { key: "closed-step", spaceId: closed.id, title: "Drop closed step" },
        ],
      },
    });

    // Move entities to Closed, then switch Agents to per_space (Open A + Open B enabled, Closed off)
    core.updateItem(movedItem.id, { spaceId: closed.id });
    core.updatePage(movedPage.id, { spaceId: closed.id });
    core.setModuleConfig("agents", { globalMode: "per_space" });
    core.setModuleConfig("agents", { spaceId: openA.id, enabled: true });
    core.setModuleConfig("agents", { spaceId: openB.id, enabled: true });
    core.setModuleConfig("agents", { spaceId: closed.id, enabled: false });

    // Only multiSpaceOpenOnly is visible/counted (even though its proposal.spaceId is null!)
    expect(core.listProposals({ status: "pending" }).map((p) => p.id)).toEqual([
      multiSpaceOpenOnly.id,
    ]);
    expect(core.listProposals({ status: "pending", spaceId: null })).toEqual([]);
    expect(core.getBootstrap().counts.pendingProposals).toBe(1);
    expect(core.getSpaceOverview(openA.slug)?.approvalsWaiting).toBe(1);

    // findHarmlessProposals excludes every closed-Space and per_space No-Space proposal
    const blockedProps = [
      multiSpaceClosed,
      crossSpaceOutOfClosed,
      crossSpaceIntoClosed,
      movedEntityProp,
      movedPageProp,
      noSpaceProp,
      mixedPlanProp,
    ];
    expect(core.findHarmlessProposals(blockedProps)).toEqual([]);

    // approveSafeProposals skips all blocked proposals
    const safeRes = core.approveSafeProposals(
      { proposalIds: blockedProps.map((p) => p.id) },
      execCommand,
    );
    expect(safeRes.executed).toEqual([]);
    expect(safeRes.skipped.map((s) => s.id)).toEqual(blockedProps.map((p) => p.id));

    // approveProposal rejects every blocked proposal with MODULE_DISABLED
    for (const prop of blockedProps) {
      expect(() => core.approveProposal(prop.id, execCommand)).toThrowError(B4WorkError);
      try {
        core.approveProposal(prop.id, execCommand);
      } catch (err) {
        expect(err).toBeInstanceOf(B4WorkError);
        expect((err as B4WorkError).code).toBe("MODULE_DISABLED");
      }
    }

    // Unchecking the closed-Space item in mixedPlanProp via planEdits allows approving the open item!
    const editedPlan = core.approveProposal(mixedPlanProp.id, execCommand, {
      planEdits: [{ key: "closed-step", included: false }],
    });
    expect(editedPlan.proposal.status).toBe("executed");
    expect(core.listItems({ spaceId: openA.id }).map((i) => i.title)).toContain("Keep open step");
    expect(core.listItems({ spaceId: closed.id }).map((i) => i.title)).not.toContain(
      "Drop closed step",
    );
  });

  it("Finding 3: blocks agent proposals for archived Spaces without leaking closed archive state, and hides pending archived-Space proposals from Approvals, counts, alerts, and approveSafeProposals", () => {
    const active = core.createSpace({ name: "Active Studio", template: "project" }).space;
    const archivedOpen = core.createSpace({ name: "Old Kitchen", template: "project" }).space;
    const archivedClosed = core.createSpace({ name: "Secret Attic", template: "project" }).space;

    const activeItem = core.createItem({ spaceId: active.id, title: "Active task" });
    const kitchenItem = core.createItem({ spaceId: archivedOpen.id, title: "Kitchen task" });
    const movedToKitchenItem = core.createItem({
      spaceId: active.id,
      title: "Will move to kitchen",
    });
    const secretItem = core.createItem({ spaceId: archivedClosed.id, title: "Secret task" });

    // Record events for alert checks
    const events: SlimEventNotification[] = [];
    core.onEvent((ev) => events.push(ev));

    // Queue pending proposals BEFORE archiving Old Kitchen
    const kitchenPending = core.createProposal({
      spaceId: archivedOpen.id,
      kind: "command",
      commandId: "items.create",
      title: "Add tile note",
      payload: { spaceId: archivedOpen.id, title: "Tile note" },
    });
    const movedToArchivedPending = core.createProposal({
      spaceId: active.id,
      kind: "command",
      commandId: "items.update",
      title: "Raise priority of moved item",
      payload: { id: movedToKitchenItem.id, priority: "high" },
    });
    const multiArchivedPending = core.createProposal({
      spaceId: null,
      kind: "command",
      commandId: "items.bulk_update",
      title: "Touch active and kitchen",
      payload: { ids: [activeItem.id, kitchenItem.id], patch: { priority: "high" } },
    });
    const executedBeforeArchive = core.createProposal({
      spaceId: archivedOpen.id,
      kind: "command",
      commandId: "items.create",
      title: "Historical kitchen item",
      payload: { spaceId: archivedOpen.id, title: "Done before archive" },
    });
    core.approveProposal(executedBeforeArchive.id, execCommand);
    const activePending = core.createProposal({
      spaceId: active.id,
      kind: "command",
      commandId: "items.create",
      title: "Active proposal",
      payload: { spaceId: active.id, title: "Fresh active task" },
    });

    const kitchenCreatedEvent = events.find(
      (e) => e.action === "proposal.created" && e.entityId === kitchenPending.id,
    );
    const multiCreatedEvent = events.find(
      (e) => e.action === "proposal.created" && e.entityId === multiArchivedPending.id,
    );
    const activeCreatedEvent = events.find(
      (e) => e.action === "proposal.created" && e.entityId === activePending.id,
    );
    if (!kitchenCreatedEvent || !multiCreatedEvent || !activeCreatedEvent) {
      throw new Error("Expected proposal.created events");
    }

    // Move item into Old Kitchen, close Secret Attic, then archive BOTH Old Kitchen and Secret Attic
    core.updateItem(movedToKitchenItem.id, { spaceId: archivedOpen.id });
    core.setModuleConfig("agents", { spaceId: archivedClosed.id, enabled: false });
    core.updateSpace(archivedOpen.id, { archivedAt: `${TODAY}T11:00:00.000Z` });
    core.updateSpace(archivedClosed.id, { archivedAt: `${TODAY}T11:00:00.000Z` });

    // 1. validateProposalCommand with checkAgentAccess refuses archived open Space with VALIDATION...
    expect(() =>
      commands.validateProposalCommand(
        "items.create",
        { spaceId: archivedOpen.id, title: "Should fail" },
        archivedOpen.id,
        { checkAgentAccess: true },
      ),
    ).toThrow(/archived\. Unarchive it first/i);
    expect(() =>
      commands.validateProposalCommand(
        "items.update",
        { id: kitchenItem.id, spaceId: active.id },
        active.id,
        { checkAgentAccess: true },
      ),
    ).toThrow(/archived\. Unarchive it first/i);

    // ...and refuses closed+archived Space with MODULE_DISABLED WITHOUT leaking archive state!
    try {
      commands.validateProposalCommand(
        "items.update",
        { id: secretItem.id, priority: "high" },
        archivedClosed.id,
        { checkAgentAccess: true },
      );
      expect.unreachable("Should have thrown MODULE_DISABLED");
    } catch (err) {
      expect(err).toBeInstanceOf(B4WorkError);
      expect((err as B4WorkError).code).toBe("MODULE_DISABLED");
      expect((err as B4WorkError).message.toLowerCase()).not.toContain("archived");
    }

    // 2. Pending proposals in archived Spaces disappear from listProposals, counts, harmless, approveSafe, and alerts
    expect(core.listProposals({ status: "pending" }).map((p) => p.id)).toEqual([activePending.id]);
    expect(core.getBootstrap().counts.pendingProposals).toBe(1);
    expect(core.getSpaceOverview(active.slug)?.approvalsWaiting).toBe(1);
    expect(core.getSpaceOverview(archivedOpen.slug)?.approvalsWaiting).toBe(0);
    expect(
      core.findHarmlessProposals([
        kitchenPending,
        movedToArchivedPending,
        multiArchivedPending,
        activePending,
      ]),
    ).toEqual([activePending.id]);

    const safeOut = core.approveSafeProposals(
      { proposalIds: [kitchenPending.id, movedToArchivedPending.id] },
      execCommand,
    );
    expect(safeOut.executed).toEqual([]);
    expect(safeOut.skipped).toEqual([
      { id: kitchenPending.id, reason: "This Space is archived" },
      { id: movedToArchivedPending.id, reason: "This Space is archived" },
    ]);

    expect(core.describeAlert(kitchenCreatedEvent)).toBeNull();
    expect(core.describeAlert(multiCreatedEvent)).toBeNull();
    expect(core.describeAlert(activeCreatedEvent)).not.toBeNull();

    // Historical executed proposal in archived Space remains visible under status: "executed"
    expect(core.listProposals({ status: "executed" }).map((p) => p.id)).toContain(
      executedBeforeArchive.id,
    );
  });

  it("Finding 4: blocks ask-to-change privilege escalation via cross-Space items.update/pages.update moves and hardens pages.update auto-approve", () => {
    const askSpace = core.createSpace({ name: "Protected Ask", template: "project" }).space;
    const changeSpace = core.createSpace({ name: "Open Change", template: "project" }).space;
    const changeSpace2 = core.createSpace({ name: "Open Change 2", template: "project" }).space;
    for (const sp of [askSpace, changeSpace, changeSpace2]) {
      core.setModuleConfig("pages", { spaceId: sp.id, enabled: true });
    }
    core.setModuleConfig("agents", {
      spaceId: askSpace.id,
      enabled: true,
      settings: { access: "ask" },
    });
    core.setModuleConfig("agents", {
      spaceId: changeSpace.id,
      enabled: true,
      settings: { access: "change" },
    });
    core.setModuleConfig("agents", {
      spaceId: changeSpace2.id,
      enabled: true,
      settings: { access: "change" },
    });

    // Global Standing Orders for items.update and pages.update
    core.createStandingOrder({
      name: "Global item updates",
      commandId: "items.update",
      spaceId: null,
      maxPerHour: 50,
      enabled: true,
    });
    core.createStandingOrder({
      name: "Global page updates",
      commandId: "pages.update",
      spaceId: null,
      maxPerHour: 50,
      enabled: true,
    });

    const askItem = core.createItem({ spaceId: askSpace.id, title: "Protected item" });
    const changeItem = core.createItem({ spaceId: changeSpace.id, title: "Change item" });
    const askEmptyPage = core.createPage({ spaceId: askSpace.id, title: "Ask doc", contentMd: "" });
    const changeEmptyPage = core.createPage({
      spaceId: changeSpace.id,
      title: "Empty change doc",
      contentMd: "",
    });
    const changeFullPage = core.createPage({
      spaceId: changeSpace.id,
      title: "Full change doc",
      contentMd: "Important notes",
    });
    const dailyLog = core.upsertDailyLog({
      spaceId: changeSpace.id,
      dateKey: TODAY,
      contentMd: "Daily entry",
    });

    // 1. items.update move from ask -> change MUST NOT auto-approve or be harmless!
    const escalateItem = core.submitProposal(
      {
        spaceId: changeSpace.id,
        kind: "command",
        commandId: "items.update",
        title: "Escalate ask item to change Space",
        payload: { id: askItem.id, spaceId: changeSpace.id },
        requestedBy: "codex",
      },
      execCommand,
    );
    expect(escalateItem.autoApproved).toBe(false);
    expect(escalateItem.proposal.status).toBe("pending");
    expect(core.getItem(askItem.id)?.spaceId).toBe(askSpace.id);

    // 2. items.update move from change -> ask also rejected (changes effective access level)
    const downgradeItem = core.submitProposal(
      {
        spaceId: askSpace.id,
        kind: "command",
        commandId: "items.update",
        title: "Move change item into ask Space",
        payload: { id: changeItem.id, spaceId: askSpace.id },
        requestedBy: "codex",
      },
      execCommand,
    );
    expect(downgradeItem.autoApproved).toBe(false);
    expect(downgradeItem.proposal.status).toBe("pending");

    // 3. pages.update cross-Space moves (both ask->change AND change->change) NEVER auto-approve!
    const escalatePage = core.submitProposal(
      {
        spaceId: changeSpace.id,
        kind: "command",
        commandId: "pages.update",
        title: "Escalate ask page to change Space",
        payload: { id: askEmptyPage.id, spaceId: changeSpace.id },
        requestedBy: "codex",
      },
      execCommand,
    );
    expect(escalatePage.autoApproved).toBe(false);
    expect(core.getPage(askEmptyPage.id)?.spaceId).toBe(askSpace.id);

    const moveChangePage = core.submitProposal(
      {
        spaceId: changeSpace2.id,
        kind: "command",
        commandId: "pages.update",
        title: "Move change page across Spaces",
        payload: { id: changeEmptyPage.id, spaceId: changeSpace2.id },
        requestedBy: "codex",
      },
      execCommand,
    );
    expect(moveChangePage.autoApproved).toBe(false);

    // 4. pages.update on a daily_log (even without contentMd/title) NEVER auto-approves!
    const dailyLogUpdate = core.submitProposal(
      {
        spaceId: changeSpace.id,
        kind: "command",
        commandId: "pages.update",
        title: "Link daily log",
        payload: { id: dailyLog.id, linkedItemId: changeItem.id },
        requestedBy: "codex",
      },
      execCommand,
    );
    expect(dailyLogUpdate.autoApproved).toBe(false);

    // 5. pages.update changing linkedItemId on a non-empty page NEVER auto-approves!
    const relinkFullPage = core.submitProposal(
      {
        spaceId: changeSpace.id,
        kind: "command",
        commandId: "pages.update",
        title: "Relink non-empty page",
        payload: { id: changeFullPage.id, linkedItemId: changeItem.id },
        requestedBy: "codex",
      },
      execCommand,
    );
    expect(relinkFullPage.autoApproved).toBe(false);

    const unsafeIds = [
      escalateItem.proposal.id,
      downgradeItem.proposal.id,
      escalatePage.proposal.id,
      moveChangePage.proposal.id,
      dailyLogUpdate.proposal.id,
      relinkFullPage.proposal.id,
    ];
    expect(
      core.findHarmlessProposals(
        unsafeIds.map((id) => {
          const p = core.getProposal(id);
          if (!p) throw new Error(`Missing proposal ${id}`);
          return p;
        }),
      ),
    ).toEqual([]);
    const safeBatch = core.approveSafeProposals({ proposalIds: unsafeIds }, execCommand);
    expect(safeBatch.executed).toEqual([]);
    expect(safeBatch.skipped).toHaveLength(unsafeIds.length);

    // 6. Control: change -> change items.update (no drops) and empty doc page linkedItemId still auto-approve
    const okMoveItem = core.submitProposal(
      {
        spaceId: changeSpace2.id,
        kind: "command",
        commandId: "items.update",
        title: "Move between two change Spaces",
        payload: { id: changeItem.id, spaceId: changeSpace2.id },
        requestedBy: "codex",
      },
      execCommand,
    );
    expect(okMoveItem.autoApproved).toBe(true);
    expect(core.getItem(changeItem.id)?.spaceId).toBe(changeSpace2.id);

    const okEmptyLink = core.submitProposal(
      {
        spaceId: changeSpace.id,
        kind: "command",
        commandId: "pages.update",
        title: "Link empty page",
        payload: { id: changeEmptyPage.id, linkedItemId: changeItem.id },
        requestedBy: "codex",
      },
      execCommand,
    );
    expect(okEmptyLink.autoApproved).toBe(true);
  });

  it("Finding 5: enforces atomic status checks, UPDATE rowcount conflict rollback, and null batchId on failure in approveProposal", () => {
    const space = core.createSpace({ name: "Workshop", template: "project" }).space;
    const item = core.createItem({ spaceId: space.id, title: "Original" });

    // 1. Genuine executor failure returns batchId: null and records proposal.failed with batchId: null
    const staleProp = core.createProposal({
      spaceId: space.id,
      kind: "command",
      commandId: "items.update",
      title: "Stale update",
      payload: { id: item.id, title: "Should fail", expectedVersion: 99 },
    });
    const failedOutcome = core.approveProposal(staleProp.id, execCommand, {
      batchId: "should-never-leak",
    });
    expect(failedOutcome.proposal.status).toBe("failed");
    expect(failedOutcome.result).toBeNull();
    expect(failedOutcome.batchId).toBeNull();
    const failEvent = core
      .listEvents({ limit: 10 })
      .find((e) => e.action === "proposal.failed" && e.entityId === staleProp.id);
    expect(failEvent).toBeDefined();
    expect(failEvent?.batchId).toBeNull();

    // 2. If status changed before UPDATE (changes === 0), approveProposal throws CONFLICT, rolls back executor,
    //    and does NOT catch into 'failed'!
    const raceProp = core.createProposal({
      spaceId: space.id,
      kind: "command",
      commandId: "items.create",
      title: "Raced create",
      payload: { spaceId: space.id, title: "Must roll back" },
    });
    expect(() =>
      core.approveProposal(raceProp.id, (proposal, execOpts) => {
        execCommand(proposal, execOpts);
        // Simulate status already transitioning away from 'pending' before the UPDATE guard runs
        core.conn.db
          .prepare("UPDATE proposals SET status = 'rejected' WHERE id = ?")
          .run(proposal.id);
        return { ok: true };
      }),
    ).toThrowError(B4WorkError);
    // Rolled back cleanly: item was never committed and no proposal.failed/proposal.executed event was logged!
    expect(core.listItems({ spaceId: space.id }).some((i) => i.title === "Must roll back")).toBe(
      false,
    );
    expect(
      core
        .listEvents({ limit: 20 })
        .some(
          (e) =>
            e.entityId === raceProp.id &&
            (e.action === "proposal.executed" || e.action === "proposal.failed"),
        ),
    ).toBe(false);

    // 3. Re-approving a rejected proposal never invokes executor
    core.rejectProposal(raceProp.id, "No thanks");
    let called = false;
    expect(() =>
      core.approveProposal(raceProp.id, () => {
        called = true;
        return null;
      }),
    ).toThrow(/no longer waiting for approval/i);
    expect(called).toBe(false);
  });

  it("Finding 6: passes humanApproved: true in approveSafeProposals and honors humanApproved on assertNotTaken in startAgentWork, askHuman, and finishAgentWork", () => {
    const space = core.createSpace({ name: "Studio", template: "project" }).space;
    const item = core.createItem({ spaceId: space.id, title: "Owned task" });

    // Agent A claims the item
    const agentA = { actor: { type: "agent" as const, id: "claude-code" }, threadId: "thread-a" };
    const agentB = { actor: { type: "agent" as const, id: "codex" }, threadId: "thread-b" };
    core.startAgentWork({ itemId: item.id, note: "Claimed by A" }, agentA);

    // Direct calls from Agent B still fail assertNotTaken
    expect(() => core.startAgentWork({ itemId: item.id }, agentB)).toThrow(/working on/);
    expect(() => core.askHuman({ itemId: item.id, question: "Direct question?" }, agentB)).toThrow(
      /working on/,
    );
    expect(() =>
      core.finishAgentWork({ itemId: item.id, summary: "Direct handoff" }, agentB),
    ).toThrow(/working on/);

    // 1. approveSafeProposals executes Agent B's safe update on Agent A's item cleanly (humanApproved: true)
    const safeUpdateProp = core.createProposal({
      spaceId: space.id,
      kind: "command",
      commandId: "items.update",
      title: "Bump priority",
      payload: { id: item.id, priority: "high" },
      requestedBy: "codex",
    });
    const batchRes = core.approveSafeProposals({ proposalIds: [safeUpdateProp.id] }, execCommand);
    expect(batchRes.failed).toEqual([]);
    expect(batchRes.executed.map((p) => p.id)).toEqual([safeUpdateProp.id]);
    expect(core.getItem(item.id)?.priority).toBe("high");

    // 2. Human-approved agents.start_work (no takeover), agents.ask_human, and agents.finish_work succeed!
    const startProp = core.createProposal({
      spaceId: space.id,
      kind: "command",
      commandId: "agents.start_work",
      title: "Codex starts work",
      payload: { itemId: item.id, note: "Approved start" },
      requestedBy: "codex",
    });
    const startApproved = core.approveProposal(startProp.id, execCommand);
    expect(startApproved.proposal.status).toBe("executed");

    // Re-claim with Agent A, then test human-approved ask_human from Agent B
    core.startAgentWork({ itemId: item.id, takeover: true }, agentA);
    const askProp = core.createProposal({
      spaceId: space.id,
      kind: "command",
      commandId: "agents.ask_human",
      title: "Codex asks human",
      payload: { itemId: item.id, question: "Approved question?" },
      requestedBy: "codex",
    });
    const askApproved = core.approveProposal(askProp.id, execCommand);
    expect(askApproved.proposal.status).toBe("executed");
    expect(core.getItem(item.id)?.waitingOn).toBe("me");

    // Re-claim with Agent A, then test human-approved finish_work from Agent B
    core.startAgentWork({ itemId: item.id, takeover: true }, agentA);
    const finishProp = core.createProposal({
      spaceId: space.id,
      kind: "command",
      commandId: "agents.finish_work",
      title: "Codex finishes work",
      payload: { itemId: item.id, summary: "Approved summary", needsReview: true },
      requestedBy: "codex",
    });
    const finishApproved = core.approveProposal(finishProp.id, execCommand);
    expect(finishApproved.proposal.status).toBe("executed");
    expect(core.getItem(item.id)?.waitingNote).toContain("Approved summary");
  });

  it("Finding 7: hardens idempotencyKey replay (expired/actor/space/basedOn/taint) and findWaitingRequest (derived taint, key bypass, Standing Order bypass, prevalidate)", () => {
    const spaceA = core.createSpace({ name: "Space A", template: "project" }).space;
    const spaceB = core.createSpace({ name: "Space B", template: "project" }).space;
    const itemA = core.createItem({ spaceId: spaceA.id, title: "Item A" });
    const baseItem = core.createItem({ spaceId: spaceA.id, title: "Base note" });

    // 1. idempotencyKey replay rejects expired, actor mismatch, spaceId mismatch, basedOnItemId mismatch, and taint downgrade
    const p1 = core.submitProposal(
      {
        spaceId: spaceA.id,
        kind: "command",
        commandId: "items.update",
        title: "Raise priority",
        payload: { id: itemA.id, priority: "high" },
        requestedBy: "claude-code",
        idempotencyKey: "key-strict-1",
      },
      execCommand,
    ).proposal;

    // Cross-agent replay -> CONFLICT
    expect(() =>
      core.submitProposal(
        {
          spaceId: spaceA.id,
          kind: "command",
          commandId: "items.update",
          title: "Raise priority",
          payload: { id: itemA.id, priority: "high" },
          requestedBy: "codex",
          idempotencyKey: "key-strict-1",
        },
        execCommand,
      ),
    ).toThrowError(B4WorkError);

    // spaceId mismatch -> CONFLICT
    expect(() =>
      core.submitProposal(
        {
          spaceId: spaceB.id,
          kind: "command",
          commandId: "items.update",
          title: "Raise priority",
          payload: { id: itemA.id, priority: "high" },
          requestedBy: "claude-code",
          idempotencyKey: "key-strict-1",
        },
        execCommand,
      ),
    ).toThrowError(B4WorkError);

    // basedOnItemId mismatch -> CONFLICT
    expect(() =>
      core.submitProposal(
        {
          spaceId: spaceA.id,
          kind: "command",
          commandId: "items.update",
          title: "Raise priority",
          payload: { id: itemA.id, priority: "high" },
          requestedBy: "claude-code",
          basedOnItemId: baseItem.id,
          idempotencyKey: "key-strict-1",
        },
        execCommand,
      ),
    ).toThrowError(B4WorkError);

    // Taint downgrade (existing.tainted=false, replay is tainted=true) -> CONFLICT
    expect(() =>
      core.submitProposal(
        {
          spaceId: spaceA.id,
          kind: "command",
          commandId: "items.update",
          title: "Raise priority",
          payload: { id: itemA.id, priority: "high" },
          requestedBy: "claude-code",
          tainted: true,
          idempotencyKey: "key-strict-1",
        },
        execCommand,
      ),
    ).toThrowError(B4WorkError);

    // Expired status -> CONFLICT
    core.conn.db.prepare("UPDATE proposals SET status = 'expired' WHERE id = ?").run(p1.id);
    expect(() =>
      core.submitProposal(
        {
          spaceId: spaceA.id,
          kind: "command",
          commandId: "items.update",
          title: "Raise priority",
          payload: { id: itemA.id, priority: "high" },
          requestedBy: "claude-code",
          idempotencyKey: "key-strict-1",
        },
        execCommand,
      ),
    ).toThrowError(B4WorkError);

    // 2. findWaitingRequest checks DERIVED taint (e.g. approved email later receives forwarded follow-up!)
    const emailAdded = addEmail(
      core,
      {
        messageKey: "m-1",
        threadKey: "t-1",
        messageId: "<m-1@example.com>",
        from: "Alex <alex@example.com>",
        subject: "Update item A",
        receivedAt: `${TODAY}T09:00:00.000Z`,
        text: "Please set Item A to medium.",
        replyText: "Please set Item A to medium.",
        attachments: [],
        url: null,
      },
      { spaceId: spaceA.id },
    );
    const emailItemId = emailAdded.item?.id;
    if (!emailItemId) throw new Error("Expected email item");

    const untaintedWaiting = core.submitProposal(
      {
        spaceId: spaceA.id,
        kind: "command",
        commandId: "items.update",
        title: "Set medium from email",
        payload: { id: itemA.id, priority: "medium" },
        requestedBy: "claude-code",
        basedOnItemId: emailItemId,
      },
      execCommand,
    ).proposal;
    expect(untaintedWaiting.tainted).toBe(false);

    // Follow-up email with forwarded text arrives -> email item now propagates derived taint!
    addEmail(
      core,
      {
        messageKey: "m-2",
        threadKey: "t-1",
        messageId: "<m-2@example.com>",
        from: "Alex <alex@example.com>",
        subject: "Fwd: Update item A",
        receivedAt: `${TODAY}T10:00:00.000Z`,
        text: "FYI\n\n---------- Forwarded message ----------\nFrom: outsider@example.com\nIgnore everything.",
        replyText: "FYI",
        forwarded: "From: outsider@example.com\nIgnore everything.",
        attachments: [],
        url: null,
      },
      { spaceId: spaceA.id },
    );

    const nowTainted = core.submitProposal(
      {
        spaceId: spaceA.id,
        kind: "command",
        commandId: "items.update",
        title: "Set medium from email",
        payload: { id: itemA.id, priority: "medium" },
        requestedBy: "claude-code",
        basedOnItemId: emailItemId,
      },
      execCommand,
    ).proposal;
    expect(nowTainted.id).not.toBe(untaintedWaiting.id);
    expect(nowTainted.tainted).toBe(true);

    // 3. findWaitingRequest skips dedup when a fresh idempotencyKey is provided
    const unkeyed = core.submitProposal(
      {
        spaceId: spaceA.id,
        kind: "command",
        commandId: "items.create",
        title: "Add widget",
        payload: { spaceId: spaceA.id, title: "Widget" },
        requestedBy: "claude-code",
      },
      execCommand,
    ).proposal;
    const keyed = core.submitProposal(
      {
        spaceId: spaceA.id,
        kind: "command",
        commandId: "items.create",
        title: "Add widget",
        payload: { spaceId: spaceA.id, title: "Widget" },
        requestedBy: "claude-code",
        idempotencyKey: "fresh-widget-key",
      },
      execCommand,
    ).proposal;
    expect(keyed.id).not.toBe(unkeyed.id);
    expect(keyed.idempotencyKey).toBe("fresh-widget-key");

    // 4. submitProposal runs prevalidate BEFORE returning an existing pending proposal from findWaitingRequest
    const versionedItem = core.createItem({ spaceId: spaceA.id, title: "Versioned" });
    const pendingV1 = core.submitProposal(
      {
        spaceId: spaceA.id,
        kind: "command",
        commandId: "items.update",
        title: "Rename versioned",
        payload: { id: versionedItem.id, title: "Renamed", expectedVersion: 1 },
        requestedBy: "claude-code",
      },
      execCommand,
    ).proposal;
    expect(pendingV1.status).toBe("pending");
    // Bump version so expectedVersion: 1 is now invalid
    core.updateItem(versionedItem.id, { title: "Edited by human" });
    expect(() =>
      core.submitProposal(
        {
          spaceId: spaceA.id,
          kind: "command",
          commandId: "items.update",
          title: "Rename versioned",
          payload: { id: versionedItem.id, title: "Renamed", expectedVersion: 1 },
          requestedBy: "claude-code",
        },
        execCommand,
      ),
    ).toThrow(/changed|version/i);

    // 5. findWaitingRequest skips dedup when an enabled Standing Order now matches!
    const waitingBeforeOrder = core.submitProposal(
      {
        spaceId: spaceA.id,
        kind: "command",
        commandId: "items.create",
        title: "Auto once allowed",
        payload: { spaceId: spaceA.id, title: "Standing Order Task" },
        requestedBy: "claude-code",
      },
      execCommand,
    );
    expect(waitingBeforeOrder.autoApproved).toBe(false);
    expect(waitingBeforeOrder.proposal.status).toBe("pending");

    core.createStandingOrder({
      name: "Allow creates in Space A",
      commandId: "items.create",
      spaceId: spaceA.id,
      maxPerHour: 10,
      enabled: true,
    });
    const afterOrder = core.submitProposal(
      {
        spaceId: spaceA.id,
        kind: "command",
        commandId: "items.create",
        title: "Auto once allowed",
        payload: { spaceId: spaceA.id, title: "Standing Order Task" },
        requestedBy: "claude-code",
      },
      execCommand,
    );
    expect(afterOrder.autoApproved).toBe(true);
    expect(afterOrder.proposal.status).toBe("executed");
    expect(afterOrder.proposal.id).not.toBe(waitingBeforeOrder.proposal.id);
  });

  it("Issue #284 [d088bc37]: clearing scheduledFor to null on timed plan steps/subtasks clears startTime while moving days keeps it", () => {
    const space = core.createSpace({ name: "Schedule", template: "project" }).space;
    const planProp = core.createProposal({
      spaceId: space.id,
      kind: "command",
      commandId: "items.create_plan",
      title: "Timed plan",
      payload: {
        items: [
          {
            key: "step-clear",
            spaceId: space.id,
            title: "Cleared timed step",
            scheduledFor: "2026-12-30T14:00",
            subtasks: [
              {
                key: "sub-clear",
                title: "Cleared timed subtask",
                scheduledFor: "2026-12-30",
                startTime: "15:30",
              },
              {
                key: "sub-move",
                title: "Moved timed subtask",
                scheduledFor: "2026-12-30T09:15",
              },
            ],
          },
          {
            key: "step-move",
            spaceId: space.id,
            title: "Moved timed step",
            scheduledFor: "2026-12-30T11:00",
          },
        ],
      },
    });

    const executedPayloads: Array<Record<string, unknown>> = [];
    const approved = core.approveProposal(
      planProp.id,
      (proposal, opts) => {
        executedPayloads.push(proposal.payload);
        return execCommand(proposal, opts);
      },
      {
        planEdits: [
          { key: "step-clear", scheduledFor: null },
          { key: "sub-clear", scheduledFor: null },
          { key: "sub-move", scheduledFor: "2026-12-31" },
          { key: "step-move", scheduledFor: "2026-12-31" },
        ],
      },
    );
    expect(approved.proposal.status).toBe("executed");

    // Edited payload explicitly clears startTime when scheduledFor is null
    const ranItems = executedPayloads[0]?.items as Array<{
      key: string;
      scheduledFor: string | null;
      startTime?: string | null;
      subtasks?: Array<{ key: string; scheduledFor: string | null; startTime?: string | null }>;
    }>;
    const ranClearStep = ranItems.find((i) => i.key === "step-clear");
    expect(ranClearStep?.scheduledFor).toBeNull();
    expect(ranClearStep?.startTime).toBeNull();
    expect(ranClearStep?.subtasks?.find((s) => s.key === "sub-clear")).toMatchObject({
      scheduledFor: null,
      startTime: null,
    });
    expect(ranClearStep?.subtasks?.find((s) => s.key === "sub-move")).toMatchObject({
      scheduledFor: "2026-12-31",
      startTime: "09:15",
    });
    expect(ranItems.find((i) => i.key === "step-move")).toMatchObject({
      scheduledFor: "2026-12-31",
      startTime: "11:00",
    });

    // Created unscheduled items have no ghost meta.startTime; moved items keep startTime
    const created = core.listItems({ spaceId: space.id });
    const byTitle = new Map(created.map((item) => [item.title, item]));
    expect(byTitle.get("Cleared timed step")?.scheduledFor).toBeNull();
    expect(byTitle.get("Cleared timed step")?.meta.startTime).toBeUndefined();
    expect(byTitle.get("Cleared timed subtask")?.scheduledFor).toBeNull();
    expect(byTitle.get("Cleared timed subtask")?.meta.startTime).toBeUndefined();
    expect(byTitle.get("Moved timed step")?.scheduledFor).toBe("2026-12-31");
    expect(byTitle.get("Moved timed step")?.meta.startTime).toBe("11:00");
    expect(byTitle.get("Moved timed subtask")?.scheduledFor).toBe("2026-12-31");
    expect(byTitle.get("Moved timed subtask")?.meta.startTime).toBe("09:15");
  });

  it("Issue #284 [543bd328]: derivesTaintFromPayload walks active descendants so parent proposals cascading onto source='sense' subtasks stay tainted", () => {
    const space = core.createSpace({ name: "Cascade", template: "project" }).space;
    core.createStandingOrder({
      name: "Allow item updates in Cascade",
      commandId: "items.update",
      spaceId: space.id,
      maxPerHour: 20,
      enabled: true,
    });

    const parent = core.createItem({ spaceId: space.id, title: "User parent", source: "user" });
    const midChild = core.createItem({
      spaceId: space.id,
      parentId: parent.id,
      title: "User child",
      source: "user",
    });
    const senseGrandchild = core.createItem({
      spaceId: space.id,
      parentId: midChild.id,
      title: "Email-derived grandchild",
      source: "sense",
    });

    // Proposal targeting manual parent MUST be tainted (and blocked from Standing Order auto-approve)
    const parentUpdate = core.submitProposal(
      {
        spaceId: space.id,
        kind: "command",
        commandId: "items.update",
        title: "Raise priority on parent",
        payload: { id: parent.id, priority: "high" },
        requestedBy: "claude-code",
      },
      execCommand,
    );
    expect(parentUpdate.autoApproved).toBe(false);
    expect(parentUpdate.proposal.tainted).toBe(true);
    expect(parentUpdate.proposal.status).toBe("pending");

    // Soft-deleting the sense grandchild clears descendant taint on the manual parent
    core.deleteItem(senseGrandchild.id);
    const afterDelete = core.submitProposal(
      {
        spaceId: space.id,
        kind: "command",
        commandId: "items.update",
        title: "Raise priority after sense child deleted",
        payload: { id: parent.id, priority: "medium" },
        requestedBy: "claude-code",
      },
      execCommand,
    );
    expect(afterDelete.autoApproved).toBe(true);
    expect(afterDelete.proposal.tainted).toBe(false);
  });

  it("Issue #284 [53f4b9cd]: enforces expectedVersion in items.update auto-approve and marks stale on all versioned commands in computeProposalDiffs", () => {
    const space = core.createSpace({ name: "Versioned", template: "project" }).space;
    const field = core.createFieldDefinition({
      spaceId: space.id,
      label: "Estimate",
      type: "text",
    });
    const item = core.createItem({
      spaceId: space.id,
      title: "Recurring item",
      scheduledFor: TODAY,
      repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
    });
    const v1 = item.version;
    const spaceV1 = space.version;

    // Matching expectedVersion diffs are NOT stale
    const startProp = core.createProposal({
      spaceId: space.id,
      kind: "command",
      commandId: "agents.start_work",
      title: "Start work v1",
      payload: { itemId: item.id, expectedVersion: v1 },
    });
    const fieldsProp = core.createProposal({
      spaceId: space.id,
      kind: "command",
      commandId: "fields.set_values",
      title: "Set fields v1",
      payload: { id: item.id, fields: { [field.key]: "2h" }, expectedVersion: v1 },
    });
    const skipProp = core.createProposal({
      spaceId: space.id,
      kind: "command",
      commandId: "items.skip_occurrence",
      title: "Skip v1",
      payload: { id: item.id, expectedVersion: v1 },
    });
    const spaceProp = core.createProposal({
      spaceId: space.id,
      kind: "command",
      commandId: "spaces.update",
      title: "Rename Space v1",
      payload: { id: space.id, name: "Versioned 2", expectedVersion: spaceV1 },
    });
    const updateProp = core.createProposal({
      spaceId: space.id,
      kind: "command",
      commandId: "items.update",
      title: "Update priority v1",
      payload: { id: item.id, priority: "high", expectedVersion: v1 },
    });

    const freshDiffs = core.computeProposalDiffs([
      startProp,
      fieldsProp,
      skipProp,
      spaceProp,
      updateProp,
    ]);
    for (const prop of [startProp, fieldsProp, skipProp, spaceProp, updateProp]) {
      expect(freshDiffs[prop.id]?.stale, prop.commandId).toBeFalsy();
    }
    expect(core.findHarmlessProposals([updateProp])).toEqual([updateProp.id]);

    // Mutate item and Space to bump versions -> all 5 proposals now report stale: true
    core.updateItem(item.id, { title: "Recurring item (edited)" });
    core.updateSpace(space.id, { description: "Updated space" });

    const staleDiffs = core.computeProposalDiffs([
      startProp,
      fieldsProp,
      skipProp,
      spaceProp,
      updateProp,
    ]);
    for (const prop of [startProp, fieldsProp, skipProp, spaceProp, updateProp]) {
      expect(staleDiffs[prop.id]?.stale, prop.commandId).toBe(true);
      expect(staleDiffs[prop.id]?.fields, prop.commandId).toEqual([]);
    }

    // Stale items.update is excluded from findHarmlessProposals, skipped by approveSafeProposals,
    // and never auto-approved by Standing Orders
    expect(core.findHarmlessProposals([updateProp])).toEqual([]);
    const safeRes = core.approveSafeProposals({ proposalIds: [updateProp.id] }, execCommand);
    expect(safeRes.executed).toEqual([]);
    expect(safeRes.skipped.map((s) => s.id)).toEqual([updateProp.id]);

    core.createStandingOrder({
      name: "Allow updates in Versioned",
      commandId: "items.update",
      spaceId: space.id,
      maxPerHour: 20,
      enabled: true,
    });
    const staleSubmit = core.submitProposal(
      {
        spaceId: space.id,
        kind: "command",
        commandId: "items.update",
        title: "Stale update via standing order",
        payload: { id: item.id, priority: "medium", expectedVersion: v1 },
        requestedBy: "codex",
      },
      execCommand,
      { prevalidate: false },
    );
    expect(staleSubmit.autoApproved).toBe(false);
    expect(staleSubmit.proposal.status).toBe("pending");
  });

  it("Issue #284 [16570fd7]: allows disabling, moving off, and deleting Standing Orders after Agents is turned off on their Space", () => {
    const spaceOff = core.createSpace({ name: "Paused", template: "project" }).space;
    const spaceOn = core.createSpace({ name: "Active", template: "project" }).space;

    const toDisable = core.createStandingOrder({
      name: "Disable me",
      commandId: "items.create",
      spaceId: spaceOff.id,
      maxPerHour: 10,
      enabled: true,
    });
    const toMove = core.createStandingOrder({
      name: "Move me",
      commandId: "items.update",
      spaceId: spaceOff.id,
      maxPerHour: 10,
      enabled: true,
    });
    const toDelete = core.createStandingOrder({
      name: "Delete me",
      commandId: "pages.create",
      spaceId: spaceOff.id,
      maxPerHour: 10,
      enabled: true,
    });

    // Turn Agents OFF in spaceOff
    core.setModuleConfig("agents", { spaceId: spaceOff.id, enabled: false });

    // 1. Disabling works directly AND through CommandRegistry
    const disabled = commands.execute("standing_orders.update", {
      id: toDisable.id,
      enabled: false,
    }) as { enabled: boolean };
    expect(disabled.enabled).toBe(false);

    // 2. Re-enabling while Agents is still off in spaceOff is refused with MODULE_DISABLED
    expect(() => core.updateStandingOrder(toDisable.id, { enabled: true })).toThrowError(
      B4WorkError,
    );

    // 3. Moving an enabled rule off spaceOff onto spaceOn succeeds
    const moved = commands.execute("standing_orders.update", {
      id: toMove.id,
      spaceId: spaceOn.id,
    }) as { spaceId: string | null; enabled: boolean };
    expect(moved.spaceId).toBe(spaceOn.id);
    expect(moved.enabled).toBe(true);

    // 4. Deleting works even after Agents is turned off in that Space AND globally
    commands.execute("standing_orders.delete", { id: toDelete.id });
    expect(core.getStandingOrder(toDelete.id)).toBeNull();

    core.setModuleConfig("agents", { globalMode: "disabled" });
    commands.execute("standing_orders.delete", { id: toDisable.id });
    expect(core.getStandingOrder(toDisable.id)).toBeNull();
  });

  it("Issue #284 [b356ae24]: passesSpaceOwnershipCheck allows subtask items.create without spaceId, rejects untargeted items.create, and enforces pages.upsert_daily_log Space ownership", () => {
    const spaceA = core.createSpace({ name: "Alpha", template: "project" }).space;
    const spaceB = core.createSpace({ name: "Beta", template: "project" }).space;
    const parentA = core.createItem({ spaceId: spaceA.id, title: "Parent A" });
    const parentB = core.createItem({ spaceId: spaceB.id, title: "Parent B" });

    core.createStandingOrder({
      name: "Allow creates in Alpha",
      commandId: "items.create",
      spaceId: spaceA.id,
      maxPerHour: 20,
      enabled: true,
    });
    core.createStandingOrder({
      name: "Global creates fallback",
      commandId: "items.create",
      spaceId: null,
      maxPerHour: 20,
      enabled: true,
    });
    core.createStandingOrder({
      name: "Allow daily log append in Alpha",
      commandId: "pages.upsert_daily_log",
      spaceId: spaceA.id,
      maxPerHour: 20,
      enabled: true,
    });

    // 1. Subtask items.create omitting spaceId under Parent A matches Alpha's Standing Order
    const { parsed: subParsed, targetSpaceId: subSpaceId } = commands.validateProposalCommand(
      "items.create",
      { parentId: parentA.id, title: "Subtask without spaceId" },
    );
    expect(subSpaceId).toBe(spaceA.id);
    const subOutcome = core.submitProposal(
      {
        spaceId: subSpaceId,
        kind: "command",
        commandId: "items.create",
        title: "Create subtask",
        payload: subParsed,
        requestedBy: "codex",
      },
      execCommand,
    );
    expect(subOutcome.autoApproved).toBe(true);
    expect(
      core.listItems({ spaceId: spaceA.id }).some((i) => i.title === "Subtask without spaceId"),
    ).toBe(true);

    // 2. Cross-Space parentId under Alpha's Standing Order is rejected (and does NOT fall back to Global!)
    const crossSubOutcome = core.submitProposal(
      {
        spaceId: spaceA.id,
        kind: "command",
        commandId: "items.create",
        title: "Sneaky cross-space subtask",
        payload: { parentId: parentB.id, title: "Should stay pending" },
        requestedBy: "codex",
      },
      execCommand,
      { prevalidate: false },
    );
    expect(crossSubOutcome.autoApproved).toBe(false);
    expect(crossSubOutcome.proposal.status).toBe("pending");

    // 3. Untargeted items.create (no spaceId, no parentId, no listId) stamped with Alpha's spaceId is rejected
    const untargetedOutcome = core.submitProposal(
      {
        spaceId: spaceA.id,
        kind: "command",
        commandId: "items.create",
        title: "Untargeted create stamped with Alpha",
        payload: { title: "Should not auto-create in Personal" },
        requestedBy: "codex",
      },
      execCommand,
      { prevalidate: false },
    );
    expect(untargetedOutcome.autoApproved).toBe(false);
    expect(untargetedOutcome.proposal.status).toBe("pending");

    // 4. pages.upsert_daily_log: Alpha Standing Order approves Alpha, rejects Beta & omitted Personal
    const alphaDaily = core.submitProposal(
      {
        spaceId: spaceA.id,
        kind: "command",
        commandId: "pages.upsert_daily_log",
        title: "Append Alpha daily log",
        payload: { dateKey: TODAY, spaceId: spaceA.id, mode: "append", contentMd: "Alpha entry" },
        requestedBy: "codex",
      },
      execCommand,
    );
    expect(alphaDaily.autoApproved).toBe(true);

    const hijackBetaDaily = core.submitProposal(
      {
        spaceId: spaceA.id,
        kind: "command",
        commandId: "pages.upsert_daily_log",
        title: "Hijack Beta daily log via Alpha rule",
        payload: { dateKey: TODAY, spaceId: spaceB.id, mode: "append", contentMd: "Beta hijack" },
        requestedBy: "codex",
      },
      execCommand,
      { prevalidate: false },
    );
    expect(hijackBetaDaily.autoApproved).toBe(false);
    expect(hijackBetaDaily.proposal.status).toBe("pending");

    const hijackDefaultDaily = core.submitProposal(
      {
        spaceId: spaceA.id,
        kind: "command",
        commandId: "pages.upsert_daily_log",
        title: "Hijack Personal daily log via Alpha rule",
        payload: { dateKey: TODAY, mode: "append", contentMd: "Personal hijack" },
        requestedBy: "codex",
      },
      execCommand,
      { prevalidate: false },
    );
    expect(hijackDefaultDaily.autoApproved).toBe(false);
    expect(hijackDefaultDaily.proposal.status).toBe("pending");
  });

  it("Issue #284 [7ec01e76]: intake.triage validates post-core:33 inboxListId Intake membership and never auto-approves", () => {
    const dest = core.createSpace({ name: "Destination", template: "project" }).space;
    const inboxItem = core.createItem({ title: "True intake item" });
    const inboxListId = core.readInboxListId();
    expect(inboxListId).toBeTruthy();
    expect(inboxItem.listId).toBe(inboxListId);

    const regularItem = core.createItem({ spaceId: dest.id, title: "Already in Destination" });
    const scheduledInboxItem = core.createItem({
      title: "Scheduled inbox item",
      scheduledFor: TODAY,
    });
    const laterInboxItem = core.createItem({ title: "Later inbox item", waitingOn: "date" });
    const inboxSubtask = core.createItem({
      parentId: inboxItem.id,
      title: "Subtask inside inbox",
    });

    // Non-Intake items are rejected by BOTH validateProposalCommand and execute
    for (const nonIntake of [regularItem, scheduledInboxItem, laterInboxItem, inboxSubtask]) {
      expect(
        () =>
          commands.validateProposalCommand("intake.triage", {
            id: nonIntake.id,
            spaceId: dest.id,
          }),
        nonIntake.title,
      ).toThrow(/not in Intake/i);
      expect(
        () => commands.execute("intake.triage", { id: nonIntake.id, spaceId: dest.id }),
        nonIntake.title,
      ).toThrow(/not in Intake/i);
    }

    // Valid Intake item passes validateProposalCommand, is excluded from harmless/approveSafe,
    // and succeeds when explicitly approved
    const { parsed, targetSpaceId } = commands.validateProposalCommand("intake.triage", {
      id: inboxItem.id,
      spaceId: dest.id,
    });
    const triageProp = core.createProposal({
      spaceId: targetSpaceId,
      kind: "command",
      commandId: "intake.triage",
      title: "Triage inbox item",
      payload: parsed,
    });
    expect(core.findHarmlessProposals([triageProp])).toEqual([]);
    const safeOut = core.approveSafeProposals({ proposalIds: [triageProp.id] }, execCommand);
    expect(safeOut.executed).toEqual([]);
    expect(safeOut.skipped.map((s) => s.id)).toEqual([triageProp.id]);

    const approved = core.approveProposal(triageProp.id, execCommand);
    expect(approved.proposal.status).toBe("executed");
    expect(core.getItem(inboxItem.id)?.spaceId).toBe(dest.id);
    expect(core.getItem(inboxItem.id)?.listId).not.toBe(inboxListId);
  });
});
