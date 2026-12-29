import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addFile, B4WorkCore, CommandRegistry, isFileReadableByAgent } from "../index.ts";

const CANARY = "zanzibar";
const PERSONAL_CANARY = "timbuktu";
const AGENT_OPTS = { actor: { type: "agent" as const, id: "codex" } };

function seedIsolationCore(filesDir: string, nowRef: { current: Date }) {
  const core = new B4WorkCore(":memory:", { filesDir, clock: () => nowRef.current });

  for (const mod of [
    "agents",
    "pages",
    "habits",
    "cycles",
    "custom_fields",
    "today",
    "intake",
    "board",
    "calendar",
    "metrics",
  ] as const) {
    core.setModuleConfig(mod, { globalMode: "enabled" });
  }

  // Start 105 days before Dec 24 so old Later (28d+) and untouched Backlog (90d+) populate naturally.
  nowRef.current = new Date("2026-09-10T10:00:00");

  const openCreated = core.createSpace({
    name: "Open",
    template: "project",
    description: "Visible project space",
  });
  const closedCreated = core.createSpace({
    name: "Closed",
    template: "project",
    description: `Private ${CANARY} space description`,
  });
  const open = openCreated.space;
  const closed = closedCreated.space;

  for (const sp of [open, closed]) {
    core.setModuleConfig("habits", { spaceId: sp.id, enabled: true });
    core.setModuleConfig("pages", { spaceId: sp.id, enabled: true });
    core.setModuleConfig("cycles", { spaceId: sp.id, enabled: true });
    core.setModuleConfig("custom_fields", { spaceId: sp.id, enabled: true });
  }

  core.updateSpace(closed.id, {
    settings: { agentInstructions: `Confidential ${CANARY} agent instructions` },
  });

  const mustFind = <T>(items: T[], pred: (v: T) => boolean, label: string): T => {
    const found = items.find(pred);
    if (!found) throw new Error(`Missing fixture entry: ${label}`);
    return found;
  };
  const openTodo = mustFind(openCreated.statuses, (s) => s.group === "todo", "open todo");
  const openDoing = mustFind(
    openCreated.statuses,
    (s) => s.group === "in_progress",
    "open in_progress",
  );
  const closedBacklog = mustFind(
    closedCreated.statuses,
    (s) => s.group === "backlog",
    "closed backlog",
  );
  const closedTodo = mustFind(closedCreated.statuses, (s) => s.group === "todo", "closed todo");
  const closedDoing = mustFind(
    closedCreated.statuses,
    (s) => s.group === "in_progress",
    "closed in_progress",
  );

  const globalLabel = core.createLabel({ name: "shared-global", color: "#10b981" });
  const openLabel = core.createLabel({ spaceId: open.id, name: "open-tag", color: "#3b82f6" });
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

  const closedTemplate = core.createSpaceItemTemplate({
    spaceId: closed.id,
    name: `${CANARY}-template`,
    title: `Run ${CANARY} checklist`,
    description: `Template body ${CANARY}`,
    subtasks: [`${CANARY} sub-step`],
  }).template;

  const openCycle = core.createCycle({
    spaceId: open.id,
    name: "Open Sprint",
    startDate: "2026-12-21",
    endDate: "2026-12-27",
  });
  const closedCycle = core.createCycle({
    spaceId: closed.id,
    name: `${CANARY}-sprint`,
    description: `Cycle ${CANARY}`,
    startDate: "2026-12-21",
    endDate: "2026-12-27",
  });

  // Old Later & untouched items (105 days ago)
  const openOldLater = core.createItem({
    spaceId: open.id,
    title: "Open old later",
    waitingOn: "date",
  });
  const closedOldLater = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} old later`,
    waitingOn: "date",
  });
  const personalOldLater = core.createItem({
    title: `Personal ${PERSONAL_CANARY} old later`,
    waitingOn: "date",
  });
  const closedUntouched = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} untouched`,
    statusId: closedBacklog.id,
  });
  const openUntouched = core.createItem({
    spaceId: open.id,
    title: "Open untouched",
    statusId: openTodo.id,
  });

  // Move to 10 days before Dec 24 to seed stuck items & historical item move
  nowRef.current = new Date("2026-12-14T10:00:00");
  const closedStuck = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} stuck`,
    statusId: closedDoing.id,
  });
  const openStuck = core.createItem({
    spaceId: open.id,
    title: "Open stuck",
    statusId: openDoing.id,
  });
  const movedToOpen = core.createItem({
    spaceId: closed.id,
    title: "Item started in closed space",
    description: `Started with ${CANARY} draft`,
    statusId: closedTodo.id,
    labelIds: [closedLabel.id],
    cycleId: closedCycle.id,
  });
  core.updateItem(movedToOpen.id, {
    title: "Now visible in open space",
    description: "Cleaned up for Open Space",
    spaceId: open.id,
  });

  // Move to current day: Dec 24, 2026
  nowRef.current = new Date("2026-12-24T12:00:00");

  // Files attached to distinct scopes
  const openFile = addFile(core, { name: "open.txt", content: Buffer.from("open public notes") });
  const closedFile = addFile(core, {
    name: `${CANARY}.txt`,
    content: Buffer.from(`secret ${CANARY} attachment`),
  });
  const personalFile = addFile(core, {
    name: `${PERSONAL_CANARY}.txt`,
    content: Buffer.from(`personal ${PERSONAL_CANARY} attachment`),
  });
  const sharedFile = addFile(core, {
    name: "shared.txt",
    content: Buffer.from("shared bytes across spaces"),
  });
  const trashedFile = addFile(core, {
    name: `${CANARY}-trash.txt`,
    content: Buffer.from(`trashed ${CANARY} file`),
  });
  const oldRevFile = addFile(core, {
    name: `${CANARY}-oldrev.txt`,
    content: Buffer.from(`oldrev ${CANARY} file`),
  });
  const unreferencedFile = addFile(core, {
    name: "fresh-upload.txt",
    content: Buffer.from("fresh agent upload"),
  });

  const openItem = core.createItem({
    spaceId: open.id,
    title: "Open primary task",
    description: `Open notes ![f](${openFile.address}) ![s](${sharedFile.address})`,
    statusId: openTodo.id,
    labelIds: [openLabel.id, globalLabel.id],
    cycleId: openCycle.id,
    scheduledFor: "2026-12-24",
  });
  const openDone = core.createItem({
    spaceId: open.id,
    title: "Open finished task",
    statusId: openTodo.id,
  });
  core.updateItem(openDone.id, { completedAt: "2026-12-24T11:00:00" });

  const closedItem = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} primary task`,
    description: `Private ${CANARY} body ![secret](${closedFile.address}) ![s](${sharedFile.address})`,
    statusId: closedTodo.id,
    labelIds: [closedLabel.id, globalLabel.id],
    cycleId: closedCycle.id,
    fields: { [closedField.key]: `field ${CANARY} value` },
    scheduledFor: "2026-12-24",
    dueAt: "2026-12-25T23:59:59.000Z",
    waitingOn: "me",
    waitingNote: `Question about ${CANARY}`,
    externalRef: `${CANARY}-ext-ref`,
    source: "agent",
  });
  const closedSubtask = core.createItem({
    spaceId: closed.id,
    parentId: closedItem.id,
    title: `Closed ${CANARY} subtask`,
  });
  const closedRepeating = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} repeating`,
    scheduledFor: "2026-12-24",
    repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
  });
  const closedDone = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} finished`,
    statusId: closedTodo.id,
    estimatedMinutes: 30,
  });
  core.updateItem(closedDone.id, { completedAt: "2026-12-24T11:00:00" });
  core.logManualFocusSession({
    itemId: closedDone.id,
    actualMinutes: 45,
    dateKey: "2026-12-24",
    note: `Focus ${CANARY}`,
  });
  const closedActiveFocus = core.startFocusSession({
    itemId: closedItem.id,
    label: `Running ${CANARY} focus`,
    plannedMinutes: 25,
  });
  core.logManualFocusSession({
    itemId: openDone.id,
    actualMinutes: 20,
    dateKey: "2026-12-24",
    note: "Open focus",
  });

  // Closed item with an unread user answer & agent waiting state
  const closedAnswered = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} answered item`,
    waitingOn: "me",
    waitingNote: `Ask ${CANARY}?`,
  });
  core.replyToItem({
    itemId: closedAnswered.id,
    body: `Human answer ${CANARY}`,
    handback: "agent",
  });

  // Personal (No Space) items
  const personalItem = core.createItem({
    title: `Personal ${PERSONAL_CANARY} task`,
    description: `Personal ${PERSONAL_CANARY} note ![p](${personalFile.address})`,
    scheduledFor: "2026-12-24",
    dueAt: "2026-12-25T23:59:59.000Z",
    waitingOn: "me",
    waitingNote: `Personal ${PERSONAL_CANARY} question`,
  });
  const personalRepeating = core.createItem({
    title: `Personal ${PERSONAL_CANARY} repeating`,
    scheduledFor: "2026-12-24",
    repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
  });
  const personalDone = core.createItem({
    title: `Personal ${PERSONAL_CANARY} done`,
  });
  core.updateItem(personalDone.id, { completedAt: "2026-12-24T11:30:00" });
  core.logManualFocusSession({
    itemId: personalDone.id,
    actualMinutes: 15,
    dateKey: "2026-12-24",
    note: `Focus ${PERSONAL_CANARY}`,
  });

  // Open item blocked by closed item (creates timeline event referencing closedItem + open blocker)
  const openBlockedByClosed = core.createItem({
    spaceId: open.id,
    title: "Open blocked task",
    statusId: openTodo.id,
  });
  core.updateItem(openBlockedByClosed.id, { blockedByIds: [closedItem.id] });

  // Trashed items & files
  const closedTrashed = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} trashed`,
    description: `![t](${trashedFile.address})`,
  });
  core.deleteItem(closedTrashed.id);
  const personalTrashed = core.createItem({
    title: `Personal ${PERSONAL_CANARY} trashed`,
  });
  core.deleteItem(personalTrashed.id);

  // Pages, backlinks, and revisions
  const openPage = core.createPage({
    spaceId: open.id,
    title: "Open Guide",
    contentMd: `Links to [[Shared Title]] and [task](b4work://item/${openItem.id}) and [hidden](b4work://item/${closedItem.id}) and \`task:${closedItem.id.slice(0, 8)}\`.`,
  });
  const openSharedPage = core.createPage({
    spaceId: open.id,
    title: "Shared Title",
    contentMd: `Open shared page mentioning [[Open Guide]] and [task](b4work://item/${openItem.id}) and \`task:${closedItem.id.slice(0, 8)}\`.`,
  });
  const closedPage = core.createPage({
    spaceId: closed.id,
    title: `Closed ${CANARY} Page`,
    contentMd: `Old ${CANARY} content ![old](${oldRevFile.address}) linking [[Open Guide]] and [x](b4work://item/${openItem.id}).`,
    linkedItemId: closedItem.id,
  });
  core.updatePage(closedPage.id, {
    contentMd: `Updated ${CANARY} content linking [[Open Guide]] and [x](b4work://item/${openItem.id}).`,
  });
  // Newer closed page sharing the same title as openSharedPage
  nowRef.current = new Date("2026-12-24T12:05:00");
  const closedSharedPage = core.createPage({
    spaceId: closed.id,
    title: "Shared Title",
    contentMd: `Closed ${CANARY} duplicate title`,
  });
  const personalPage = core.createPage({
    title: `Personal ${PERSONAL_CANARY} Page`,
    contentMd: `Personal ${PERSONAL_CANARY} markdown`,
  });

  // Habits
  const openHabit = core.createHabit({ spaceId: open.id, title: "Open Habit", targetPerWeek: 5 });
  core.logHabit({ habitId: openHabit.id, dateKey: "2026-12-24", completed: true });
  const closedHabit = core.createHabit({
    spaceId: closed.id,
    title: `Closed ${CANARY} Habit`,
    targetPerWeek: 5,
  });
  core.logHabit({
    habitId: closedHabit.id,
    dateKey: "2026-12-24",
    completed: true,
    note: `Habit note ${CANARY}`,
  });
  const personalHabit = core.createHabit({
    title: `Personal ${PERSONAL_CANARY} Habit`,
    targetPerWeek: 5,
  });
  core.logHabit({
    habitId: personalHabit.id,
    dateKey: "2026-12-24",
    completed: true,
    note: `Habit note ${PERSONAL_CANARY}`,
  });

  // Smart views
  const closedSpaceView = core.createSmartView({
    name: `Closed ${CANARY} space view`,
    filter: {
      spaceId: closed.id,
      blockedState: "all",
      dueWindow: "any",
      includeCompleted: false,
    },
  });
  const closedLabelView = core.createSmartView({
    name: `Closed ${CANARY} label view`,
    filter: {
      labelId: closedLabel.id,
      blockedState: "all",
      dueWindow: "any",
      includeCompleted: false,
    },
  });
  const personalView = core.createSmartView({
    name: `Personal ${PERSONAL_CANARY} view`,
    filter: {
      spaceId: null,
      blockedState: "all",
      dueWindow: "any",
      includeCompleted: false,
    },
  });
  const mixedSpaceView = core.createSmartView({
    name: `Mixed ${CANARY} multi-space view`,
    filter: {
      spaceIds: [open.id, closed.id],
      blockedState: "all",
      dueWindow: "any",
      includeCompleted: false,
    },
  });
  const crossSpaceView = core.createSmartView({
    name: "Cross Space Open View",
    filter: {
      blockedState: "all",
      dueWindow: "any",
      includeCompleted: false,
    },
  });

  const multiSpacePropFile = addFile(core, {
    name: `${CANARY}-multi-prop.txt`,
    content: Buffer.from(`secret ${CANARY} multi-space proposal file`),
  });
  const archivedClosed = core.createSpace({
    name: "ArchivedClosed",
    template: "project",
    description: `Archived closed ${CANARY} space`,
  }).space;
  core.createItem({
    spaceId: archivedClosed.id,
    title: `Archived closed ${CANARY} item`,
  });
  core.updateSpace(archivedClosed.id, { archivedAt: "2026-12-20T10:00:00.000Z" });

  // Proposals created BEFORE Closed was switched off (including cross-Space bulk & plan proposals!)
  const closedProposal = core.createProposal({
    spaceId: closed.id,
    kind: "action",
    commandId: "items.delete",
    title: `Delete ${CANARY} item`,
    payload: { id: closedItem.id },
  });
  const multiSpaceProposal = core.createProposal({
    spaceId: null,
    kind: "action",
    commandId: "items.bulk_update",
    title: `Cross-space priority bump ![mp](${multiSpacePropFile.address})`,
    payload: { ids: [openItem.id, closedItem.id], patch: { priority: "high" } },
  });
  const multiSpacePlanProposal = core.createProposal({
    spaceId: null,
    kind: "action",
    commandId: "items.create_plan",
    title: `Cross-space plan ${CANARY}`,
    payload: {
      items: [
        { spaceId: open.id, title: "Open step" },
        { spaceId: closed.id, title: `Closed ${CANARY} step` },
      ],
    },
  });
  const basedOnClosedProposal = core.createProposal({
    spaceId: open.id,
    kind: "action",
    commandId: "items.delete",
    title: "Delete open item based on closed source",
    payload: { id: openItem.id },
    basedOnItemId: closedItem.id,
  });
  const personalProposal = core.createProposal({
    spaceId: null,
    kind: "action",
    commandId: "items.delete",
    title: `Delete ${PERSONAL_CANARY} item`,
    payload: { id: personalItem.id },
  });

  // Agent batches created BEFORE restricting access (so undoBatch can be tested after closing!)
  const closedBatchId = "agent-batch-closed-before-off";
  core.updateItem(closedItem.id, { priority: "high" }, { ...AGENT_OPTS, batchId: closedBatchId });
  const personalBatchId = "agent-batch-personal-before-perspace";
  core.updateItem(
    personalItem.id,
    { priority: "high" },
    { ...AGENT_OPTS, batchId: personalBatchId },
  );
  // Agent move from Closed -> Open made before closing (for undoEvent Space-move guard)
  const agentMoveEventBatchId = "agent-move-from-closed";
  const agentMoved = core.createItem(
    { spaceId: closed.id, title: "Moved by agent before close" },
    { ...AGENT_OPTS, batchId: "agent-create-in-closed" },
  );
  core.updateItem(
    agentMoved.id,
    { spaceId: open.id },
    { ...AGENT_OPTS, batchId: agentMoveEventBatchId },
  );
  const agentMoveEvent = mustFind(
    core.listEvents({ limit: 50 }),
    (e) => e.batchId === agentMoveEventBatchId && e.entityId === agentMoved.id,
    "agentMoveEvent",
  );

  return {
    core,
    open,
    closed,
    archivedClosed,
    openTodo,
    closedTodo,
    globalLabel,
    openLabel,
    closedLabel,
    closedField,
    closedTemplate,
    openCycle,
    closedCycle,
    openOldLater,
    closedOldLater,
    personalOldLater,
    closedUntouched,
    openUntouched,
    closedStuck,
    openStuck,
    movedToOpen,
    openItem,
    openDone,
    closedItem,
    closedActiveFocus,
    closedSubtask,
    closedRepeating,
    closedDone,
    closedAnswered,
    personalItem,
    personalRepeating,
    personalDone,
    openBlockedByClosed,
    openPage,
    openSharedPage,
    closedPage,
    closedSharedPage,
    personalPage,
    openHabit,
    closedHabit,
    personalHabit,
    closedSpaceView,
    closedLabelView,
    mixedSpaceView,
    personalView,
    crossSpaceView,
    closedProposal,
    multiSpaceProposal,
    multiSpacePlanProposal,
    basedOnClosedProposal,
    personalProposal,
    closedBatchId,
    personalBatchId,
    agentMoveEvent,
    files: {
      openFile,
      closedFile,
      personalFile,
      sharedFile,
      trashedFile,
      oldRevFile,
      unreferencedFile,
      multiSpacePropFile,
    },
  };
}

describe("core closed-Space agent isolation (defense in depth)", () => {
  let tempDir: string;
  let nowRef: { current: Date };
  let env: ReturnType<typeof seedIsolationCore>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "b4work-core-isolation-"));
    nowRef = { current: new Date("2026-12-24T12:00:00") };
    env = seedIsolationCore(join(tempDir, "files"), nowRef);
  });

  afterEach(() => {
    env.core.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe.each([
    ["enabled with Closed Space off", "enabled" as const],
    ["per_space with Open Space on", "per_space" as const],
  ])("%s", (_label, mode) => {
    beforeEach(() => {
      env.core.setModuleConfig("agents", { globalMode: mode });
      env.core.setModuleConfig("agents", { spaceId: env.open.id, enabled: true });
      env.core.setModuleConfig("agents", { spaceId: env.closed.id, enabled: false });
      env.core.setModuleConfig("agents", { spaceId: env.archivedClosed.id, enabled: false });
    });

    it("enforces assertAgentsAllowedForAgent directly on every core mutation method", () => {
      const expectClosedRefusal = (fn: () => unknown, desc: string) => {
        let caught: unknown;
        try {
          fn();
        } catch (err) {
          caught = err;
        }
        expect(caught, desc).toBeInstanceOf(Error);
        const msg = (caught as Error).message;
        expect(msg, desc).toContain("Agents are switched off in Closed.");
        expect(msg.toLowerCase(), desc).not.toContain(CANARY);
      };

      // Items: create, update, bulkUpdate, duplicate, skip, instantiateTemplate, delete, bulkDelete
      expectClosedRefusal(
        () => env.core.createItem({ spaceId: env.closed.id, title: "Sneaky" }, AGENT_OPTS),
        "createItem in closed space",
      );
      expectClosedRefusal(
        () => env.core.createItem({ parentId: env.closedItem.id, title: "Sub" }, AGENT_OPTS),
        "createItem under closed parent",
      );
      expectClosedRefusal(
        () =>
          env.core.createItem(
            { spaceId: env.open.id, parentId: env.closedItem.id, title: "Cross-space sub" },
            AGENT_OPTS,
          ),
        "createItem open space + closed parent",
      );
      expectClosedRefusal(
        () =>
          env.core.createItem(
            { spaceId: env.open.id, title: "Blocker probe", blockedByIds: [env.closedItem.id] },
            AGENT_OPTS,
          ),
        "createItem with closed blocker",
      );
      expectClosedRefusal(
        () =>
          env.core.createItem(
            { spaceId: env.open.id, title: "Status probe", statusId: env.closedTodo.id },
            AGENT_OPTS,
          ),
        "createItem with closed statusId",
      );
      expectClosedRefusal(
        () =>
          env.core.createItem(
            { spaceId: env.open.id, title: "Cycle probe", cycleId: env.closedCycle.id },
            AGENT_OPTS,
          ),
        "createItem with closed cycleId",
      );
      expectClosedRefusal(
        () =>
          env.core.createItem(
            { spaceId: env.open.id, title: "Label probe", labelIds: [env.closedLabel.id] },
            AGENT_OPTS,
          ),
        "createItem with closed labelId (must not leak label name)",
      );
      // Agents cannot set externalRef at all (prevents closed-Space conflict oracle & squatting)
      expect(() =>
        env.core.createItem(
          { spaceId: env.open.id, title: "ExtRef probe", externalRef: `${CANARY}-ext-ref` },
          AGENT_OPTS,
        ),
      ).toThrow(/externalRef/);
      try {
        env.core.createItem(
          { spaceId: env.open.id, title: "ExtRef probe", externalRef: `${CANARY}-ext-ref` },
          AGENT_OPTS,
        );
      } catch (err) {
        const msg = (err as Error).message;
        expect(msg.toLowerCase()).not.toContain(CANARY);
        expect(msg).not.toContain("Closed");
        expect(msg).not.toContain(env.closedItem.id);
      }

      expectClosedRefusal(
        () => env.core.updateItem(env.closedItem.id, { priority: "urgent" }, AGENT_OPTS),
        "updateItem in closed space",
      );
      expectClosedRefusal(
        () => env.core.updateItem(env.closedItem.id, { spaceId: env.open.id }, AGENT_OPTS),
        "updateItem move closed -> open",
      );
      expectClosedRefusal(
        () => env.core.updateItem(env.openItem.id, { spaceId: env.closed.id }, AGENT_OPTS),
        "updateItem move open -> closed",
      );
      expectClosedRefusal(
        () => env.core.updateItem(env.openItem.id, { parentId: env.closedItem.id }, AGENT_OPTS),
        "updateItem closed parentId",
      );
      expectClosedRefusal(
        () =>
          env.core.updateItem(env.openItem.id, { blockedByIds: [env.closedItem.id] }, AGENT_OPTS),
        "updateItem closed blockedByIds",
      );
      expectClosedRefusal(
        () => env.core.updateItem(env.openItem.id, { statusId: env.closedTodo.id }, AGENT_OPTS),
        "updateItem closed statusId",
      );
      expectClosedRefusal(
        () => env.core.updateItem(env.openItem.id, { cycleId: env.closedCycle.id }, AGENT_OPTS),
        "updateItem closed cycleId",
      );
      expectClosedRefusal(
        () =>
          env.core.updateItem(env.openItem.id, { addLabelIds: [env.closedLabel.id] }, AGENT_OPTS),
        "updateItem closed addLabelIds (must not leak label name)",
      );

      expectClosedRefusal(
        () =>
          env.core.bulkUpdateItems(
            { spaceId: env.closed.id, ids: [env.closedItem.id], patch: { priority: "low" } },
            AGENT_OPTS,
          ),
        "bulkUpdateItems closed spaceId",
      );
      expectClosedRefusal(
        () =>
          env.core.bulkUpdateItems(
            { ids: [env.openItem.id], patch: { spaceId: env.closed.id } },
            AGENT_OPTS,
          ),
        "bulkUpdateItems move open -> closed",
      );
      expectClosedRefusal(
        () =>
          env.core.bulkUpdateItems(
            { ids: [env.openItem.id, env.closedItem.id], patch: { priority: "low" } },
            AGENT_OPTS,
          ),
        "bulkUpdateItems mixed open+closed ids",
      );
      expectClosedRefusal(
        () =>
          env.core.bulkUpdateItems(
            { ids: [env.openItem.id], patch: { addLabelIds: [env.closedLabel.id] } },
            AGENT_OPTS,
          ),
        "bulkUpdateItems closed addLabelIds",
      );

      expectClosedRefusal(
        () => env.core.duplicateItem({ id: env.closedItem.id, includeSubtasks: false }, AGENT_OPTS),
        "duplicateItem closed",
      );
      expectClosedRefusal(
        () => env.core.skipRecurringOccurrence(env.closedRepeating.id, {}, AGENT_OPTS),
        "skipRecurringOccurrence closed",
      );
      expectClosedRefusal(
        () =>
          env.core.instantiateItemTemplate(
            { spaceId: env.closed.id, templateId: env.closedTemplate.id },
            AGENT_OPTS,
          ),
        "instantiateItemTemplate closed",
      );
      expectClosedRefusal(
        () => env.core.deleteItem(env.closedItem.id, AGENT_OPTS),
        "deleteItem closed",
      );
      expectClosedRefusal(
        () => env.core.bulkDeleteItems({ ids: [env.closedItem.id] }, AGENT_OPTS),
        "bulkDeleteItems closed",
      );

      // Comments
      expectClosedRefusal(
        () =>
          env.core.createItemComment(
            { itemId: env.closedItem.id, body: "Sneaky note", kind: "note" },
            AGENT_OPTS,
          ),
        "createItemComment closed",
      );

      // Pages
      expectClosedRefusal(
        () =>
          env.core.createPage(
            { spaceId: env.closed.id, title: "Sneaky", contentMd: "x" },
            AGENT_OPTS,
          ),
        "createPage closed",
      );
      expectClosedRefusal(
        () =>
          env.core.createPage(
            {
              spaceId: env.open.id,
              title: "Linked",
              contentMd: "x",
              linkedItemId: env.closedItem.id,
            },
            AGENT_OPTS,
          ),
        "createPage linkedItemId closed",
      );
      expectClosedRefusal(
        () => env.core.updatePage(env.closedPage.id, { title: "Hacked" }, AGENT_OPTS),
        "updatePage closed",
      );
      expectClosedRefusal(
        () => env.core.updatePage(env.openPage.id, { spaceId: env.closed.id }, AGENT_OPTS),
        "updatePage move open -> closed",
      );
      expectClosedRefusal(
        () => env.core.updatePage(env.openPage.id, { linkedItemId: env.closedItem.id }, AGENT_OPTS),
        "updatePage linkedItemId closed",
      );
      expectClosedRefusal(
        () => env.core.updatePageWithRefactor(env.closedPage.id, { title: "Renamed" }, AGENT_OPTS),
        "updatePageWithRefactor closed",
      );
      expectClosedRefusal(
        () =>
          env.core.updatePageWithRefactor(env.openPage.id, { spaceId: env.closed.id }, AGENT_OPTS),
        "updatePageWithRefactor open -> closed",
      );
      expectClosedRefusal(
        () =>
          env.core.upsertDailyLog(
            { spaceId: env.closed.id, dateKey: "2026-12-24", contentMd: "Sneaky log" },
            AGENT_OPTS,
          ),
        "upsertDailyLog closed",
      );
      expectClosedRefusal(
        () => env.core.deletePage(env.closedPage.id, AGENT_OPTS),
        "deletePage closed",
      );

      // Proposals with closed-Space basedOnItemId
      expectClosedRefusal(
        () =>
          env.core.createProposal(
            {
              spaceId: env.open.id,
              kind: "action",
              commandId: "items.delete",
              title: "Based on closed",
              payload: { id: env.openItem.id },
              basedOnItemId: env.closedItem.id,
            },
            AGENT_OPTS,
          ),
        "createProposal basedOnItemId closed",
      );

      // Habits
      expectClosedRefusal(
        () => env.core.createHabit({ spaceId: env.closed.id, title: "Sneaky habit" }, AGENT_OPTS),
        "createHabit closed",
      );
      expectClosedRefusal(
        () => env.core.updateHabit(env.closedHabit.id, { title: "Hacked habit" }, AGENT_OPTS),
        "updateHabit closed",
      );
      expectClosedRefusal(
        () => env.core.updateHabit(env.openHabit.id, { spaceId: env.closed.id }, AGENT_OPTS),
        "updateHabit move open -> closed",
      );
      expectClosedRefusal(
        () =>
          env.core.logHabit(
            { habitId: env.closedHabit.id, dateKey: "2026-12-24", completed: false },
            AGENT_OPTS,
          ),
        "logHabit closed",
      );
      expectClosedRefusal(
        () => env.core.deleteHabit(env.closedHabit.id, AGENT_OPTS),
        "deleteHabit closed",
      );

      // Agent work lifecycle
      expectClosedRefusal(
        () => env.core.startAgentWork({ itemId: env.closedItem.id }, AGENT_OPTS),
        "startAgentWork closed",
      );
      expectClosedRefusal(
        () => env.core.askHuman({ itemId: env.closedItem.id, question: "Peek?" }, AGENT_OPTS),
        "askHuman closed existing item",
      );
      expectClosedRefusal(
        () =>
          env.core.askHuman(
            { spaceId: env.closed.id, title: "Sneaky", question: "Peek?" },
            AGENT_OPTS,
          ),
        "askHuman closed new item",
      );
      expectClosedRefusal(
        () => env.core.finishAgentWork({ itemId: env.closedItem.id, summary: "Done" }, AGENT_OPTS),
        "finishAgentWork closed",
      );

      // Open item blocked by closed item: still refuses to start, but NEVER leaks closed title or ID!
      let blockedErr: unknown;
      try {
        env.core.startAgentWork({ itemId: env.openBlockedByClosed.id }, AGENT_OPTS);
      } catch (err) {
        blockedErr = err;
      }
      expect(blockedErr).toBeInstanceOf(Error);
      const blockedText = JSON.stringify({
        message: (blockedErr as Error).message,
        details: (blockedErr as { details?: unknown }).details,
      });
      expect(blockedText).toContain("an item that agents can't see");
      expect(blockedText.toLowerCase()).not.toContain(CANARY);
      expect(blockedText).not.toContain(env.closedItem.id);

      // Undo batch / undo event targeting closed Space
      expectClosedRefusal(
        () => env.core.undoBatch(env.closedBatchId, AGENT_OPTS),
        "undoBatch closed",
      );
      expectClosedRefusal(
        () => env.core.undoEvent(env.agentMoveEvent.id, AGENT_OPTS),
        "undoEvent returning to closed space",
      );

      // CommandRegistry defense in depth (direct execute & validateProposalCommand)
      const registry = new CommandRegistry(env.core);
      expectClosedRefusal(
        () =>
          registry.execute(
            "focus.start",
            { itemId: env.closedItem.id, label: "Sneaky focus", plannedMinutes: 25 },
            AGENT_OPTS,
          ),
        "CommandRegistry.execute focus.start closed item",
      );
      expectClosedRefusal(
        () => registry.execute("focus.pause", { id: env.closedActiveFocus.id }, AGENT_OPTS),
        "CommandRegistry.execute focus.pause closed session",
      );
      expectClosedRefusal(
        () => registry.execute("focus.resume", { id: env.closedActiveFocus.id }, AGENT_OPTS),
        "CommandRegistry.execute focus.resume closed session",
      );
      expectClosedRefusal(
        () => registry.execute("focus.check_in", { id: env.closedActiveFocus.id }, AGENT_OPTS),
        "CommandRegistry.execute focus.check_in closed session",
      );
      expectClosedRefusal(
        () => registry.execute("focus.complete", { id: env.closedActiveFocus.id }, AGENT_OPTS),
        "CommandRegistry.execute focus.complete closed session",
      );
      expectClosedRefusal(
        () => registry.execute("focus.cancel", { id: env.closedActiveFocus.id }, AGENT_OPTS),
        "CommandRegistry.execute focus.cancel closed session",
      );
      expectClosedRefusal(
        () =>
          registry.execute(
            "focus.extend",
            { id: env.closedActiveFocus.id, addMinutes: 5 },
            AGENT_OPTS,
          ),
        "CommandRegistry.execute focus.extend closed session",
      );
      expectClosedRefusal(
        () =>
          registry.execute(
            "items.update",
            { id: env.openItem.id, addLabelIds: [env.closedLabel.id] },
            AGENT_OPTS,
          ),
        "CommandRegistry.execute closed addLabelIds",
      );
      expectClosedRefusal(
        () =>
          registry.validateProposalCommand(
            "items.bulk_update",
            { ids: [env.openItem.id], patch: { addLabelIds: [env.closedLabel.id] } },
            undefined,
            { checkAgentAccess: true },
          ),
        "CommandRegistry.validateProposalCommand closed addLabelIds",
      );
      expectClosedRefusal(
        () =>
          registry.execute(
            "items.create_plan",
            {
              items: [
                { key: "open-step", spaceId: env.open.id, title: "Open step" },
                { key: "closed-step", spaceId: env.closed.id, title: "Closed step" },
              ],
            },
            AGENT_OPTS,
          ),
        "CommandRegistry.execute items.create_plan closed item",
      );
      expectClosedRefusal(
        () =>
          registry.execute(
            "items.create_plan",
            {
              items: [
                {
                  key: "open-step",
                  spaceId: env.open.id,
                  title: "Open step",
                  labelIds: [env.closedLabel.id],
                },
              ],
            },
            AGENT_OPTS,
          ),
        "CommandRegistry.execute items.create_plan closed labelId",
      );
      expectClosedRefusal(
        () =>
          registry.execute(
            "items.create_plan",
            {
              items: [
                {
                  key: "open-step",
                  spaceId: env.open.id,
                  title: "Open step",
                  subtasks: [{ key: "sub-1", title: "Sub", labelIds: [env.closedLabel.id] }],
                },
              ],
            },
            AGENT_OPTS,
          ),
        "CommandRegistry.execute items.create_plan subtask closed labelId",
      );
      expectClosedRefusal(
        () =>
          registry.execute(
            "items.reorder_subtasks",
            { moves: [{ id: env.closedSubtask.id, siblingPosition: "a0" }] },
            AGENT_OPTS,
          ),
        "CommandRegistry.execute items.reorder_subtasks closed subtask",
      );
      expectClosedRefusal(
        () =>
          registry.execute(
            "items.archive_done",
            { spaceId: env.closed.id, statusId: env.closedTodo.id, olderThan: "all" },
            AGENT_OPTS,
          ),
        "CommandRegistry.execute items.archive_done closed space",
      );
      expectClosedRefusal(
        () =>
          registry.execute(
            "habits.log",
            { habitId: env.closedHabit.id, dateKey: "2026-12-24", completed: true },
            AGENT_OPTS,
          ),
        "CommandRegistry.execute habits.log closed habit",
      );
      expectClosedRefusal(
        () => registry.execute("habits.reorder", { ids: [env.closedHabit.id] }, AGENT_OPTS),
        "CommandRegistry.execute habits.reorder closed habit",
      );
      expectClosedRefusal(
        () =>
          registry.execute(
            "habits.set_break",
            { habitIds: [env.closedHabit.id], action: "start", to: "2026-12-30" },
            AGENT_OPTS,
          ),
        "CommandRegistry.execute habits.set_break closed habit",
      );
      expectClosedRefusal(
        () =>
          registry.execute(
            "pages.update",
            { id: env.closedPage.id, find: CANARY, replaceWith: "x" },
            AGENT_OPTS,
          ),
        "CommandRegistry.execute pages.update targeted find/replace on closed page",
      );
      expectClosedRefusal(
        () =>
          registry.execute(
            "focus.update",
            { id: env.closedActiveFocus.id, actualMinutes: 10 },
            AGENT_OPTS,
          ),
        "CommandRegistry.execute focus.update closed session",
      );
      expectClosedRefusal(
        () =>
          registry.execute(
            "items.update",
            { id: env.closedItem.id, find: CANARY, replaceWith: "x" },
            AGENT_OPTS,
          ),
        "CommandRegistry.execute items.update targeted find/replace on closed item",
      );
      // Archived AND closed Space MUST refuse with closed-Space MODULE_DISABLED (never reveal archived status!)
      expect(() =>
        env.core.createItem({ spaceId: env.archivedClosed.id, title: "Probe" }, AGENT_OPTS),
      ).toThrow("Agents are switched off in ArchivedClosed.");
      expectClosedRefusal(
        () =>
          registry.validateProposalCommand(
            "cycles.finish",
            { id: env.openCycle.id, moveOpenItemsTo: env.closedCycle.id },
            undefined,
            { checkAgentAccess: true },
          ),
        "CommandRegistry.validateProposalCommand cycles.finish into closed cycle",
      );
    });

    it("scopes core read queries, backlinks, timeline, metrics, weekly review, search, smart views, proposals, and files", () => {
      const access = env.core.getAgentAccess();
      const scope = access.scope;

      const assertNoLeaks = (value: unknown, label: string) => {
        const text = JSON.stringify(value).toLowerCase();
        expect(text, label).not.toContain(CANARY);
        if (mode === "per_space") {
          expect(text, label).not.toContain(PERSONAL_CANARY);
        }
      };

      // Search + Trash search count
      expect(env.core.search(CANARY, { agentSpaceScope: scope, includeArchived: true })).toEqual(
        [],
      );
      expect(
        env.core.countTrashSearchMatches(CANARY, { agentSpaceScope: scope, includeHabits: true }),
      ).toBe(0);
      if (mode === "per_space") {
        expect(
          env.core.search(PERSONAL_CANARY, { agentSpaceScope: scope, includeArchived: true }),
        ).toEqual([]);
        expect(
          env.core.countTrashSearchMatches(PERSONAL_CANARY, {
            agentSpaceScope: scope,
            includeHabits: true,
          }),
        ).toBe(0);
      }

      // Weekly review & Metrics
      const review = env.core.getWeeklyReview(
        { date: "2026-12-24", week: "this" },
        { agentSpaceScope: scope },
      );
      assertNoLeaks(review, "getWeeklyReview");
      expect(review.done.total.itemsDone).toBe(mode === "per_space" ? 1 : 2);
      expect(review.done.total.focusMinutes).toBe(mode === "per_space" ? 20 : 35);
      expect(review.later.total).toBe(mode === "per_space" ? 1 : 2);
      expect(review.untouchedBacklogCount).toBe(1);

      const metrics = env.core.getMetricsSummary({
        days: 14,
        dateKey: "2026-12-24",
        agentSpaceScope: scope,
      });
      assertNoLeaks(metrics, "getMetricsSummary");
      expect(metrics.total.itemsDone).toBe(mode === "per_space" ? 1 : 2);
      expect(metrics.total.focusMinutes).toBe(mode === "per_space" ? 20 : 35);

      const yearMetrics = env.core.getMetricsSummary({
        from: "2026-01-01",
        to: "2026-12-31",
        agentSpaceScope: scope,
      });
      assertNoLeaks(yearMetrics, "getMetricsSummary custom year range");
      expect(yearMetrics.total.itemsDone).toBe(mode === "per_space" ? 1 : 2);
      expect(yearMetrics.total.focusMinutes).toBe(mode === "per_space" ? 20 : 35);

      const csv = env.core.exportFocusSessionsCsv({
        from: "2026-01-01",
        to: "2026-12-31",
        agentSpaceScope: scope,
      });
      expect(csv.toLowerCase()).not.toContain(CANARY);
      if (mode === "per_space") {
        expect(csv.toLowerCase()).not.toContain(PERSONAL_CANARY);
      }

      // Item & Page backlinks: never resolve closed-Space item titles in snippets or closed wiki targets
      const itemBacklinks = env.core.getItemBacklinks(env.openItem.id, { agentSpaceScope: scope });
      assertNoLeaks(
        itemBacklinks.backlinks.filter((b) => access.canAccessSpace(b.spaceId)),
        "getItemBacklinks",
      );

      const pageBacklinks = env.core.getPageBacklinks(env.openPage.id, { agentSpaceScope: scope });
      assertNoLeaks(pageBacklinks.outgoing, "getPageBacklinks outgoing");
      expect(pageBacklinks.outgoing.find((o) => o.target === "Shared Title")?.pageId).toBe(
        env.openSharedPage.id,
      );
      assertNoLeaks(
        pageBacklinks.backlinks.filter((b) => access.canAccessSpace(b.spaceId)),
        "getPageBacklinks backlinks",
      );

      // Item timeline: hides closed-Space history events for moved items and closed-Space blocker events
      const movedTimeline = env.core.getItemTimeline(env.movedToOpen.id, {
        agentSpaceScope: scope,
      });
      assertNoLeaks(movedTimeline, "movedToOpen timeline");
      expect(JSON.stringify(movedTimeline)).not.toContain("Closed");

      const blockedTimeline = env.core.getItemTimeline(env.openBlockedByClosed.id, {
        agentSpaceScope: scope,
      });
      assertNoLeaks(blockedTimeline, "openBlockedByClosed timeline");

      // Answered by user
      const answered = env.core.listAnsweredByUser({ agentKey: "codex", agentSpaceScope: scope });
      assertNoLeaks(answered, "listAnsweredByUser");

      // Smart views
      expect(() =>
        env.core.runSmartView(env.closedSpaceView.id, { agentSpaceScope: scope }),
      ).toThrow("Agents are switched off in Closed.");
      expect(() =>
        env.core.runSmartView(env.closedLabelView.id, { agentSpaceScope: scope }),
      ).toThrow("Agents are switched off in Closed.");
      expect(() =>
        env.core.runSmartView(env.mixedSpaceView.id, { agentSpaceScope: scope }),
      ).toThrow("Agents are switched off in Closed.");
      const crossView = env.core.runSmartView(env.crossSpaceView.id, { agentSpaceScope: scope });
      assertNoLeaks(crossView, "crossSpaceView");
      if (mode === "per_space") {
        expect(() =>
          env.core.runSmartView(env.personalView.id, { agentSpaceScope: scope }),
        ).toThrow("Agents are only turned on in chosen Spaces, not outside of Spaces.");
      }

      // Proposals space resolution (including multi-Space bulk, plan, and basedOnItemId)
      expect(env.core.resolveProposalSpaceIds(env.closedProposal)).toContain(env.closed.id);
      expect(env.core.resolveProposalSpaceIds(env.multiSpaceProposal).sort()).toEqual(
        [env.closed.id, env.open.id].sort(),
      );
      expect(env.core.resolveProposalSpaceIds(env.multiSpacePlanProposal).sort()).toEqual(
        [env.closed.id, env.open.id].sort(),
      );
      expect(env.core.resolveProposalSpaceIds(env.basedOnClosedProposal).sort()).toEqual(
        [env.closed.id, env.open.id].sort(),
      );

      // File access gating via unified isFileReadableByAgent
      expect(isFileReadableByAgent(env.core, env.files.openFile.address, access)).toBe(true);
      expect(isFileReadableByAgent(env.core, env.files.sharedFile.address, access)).toBe(true);
      expect(isFileReadableByAgent(env.core, env.files.closedFile.address, access)).toBe(false);
      expect(isFileReadableByAgent(env.core, env.files.multiSpacePropFile.address, access)).toBe(
        false,
      );
      expect(isFileReadableByAgent(env.core, env.files.trashedFile.address, access)).toBe(false);
      expect(isFileReadableByAgent(env.core, env.files.oldRevFile.address, access)).toBe(false);
      // Under partial access (closed Space or per_space), unreferenced files fail closed too
      expect(isFileReadableByAgent(env.core, env.files.unreferencedFile.address, access)).toBe(
        false,
      );
      if (mode === "per_space") {
        expect(isFileReadableByAgent(env.core, env.files.personalFile.address, access)).toBe(false);
      } else {
        expect(isFileReadableByAgent(env.core, env.files.personalFile.address, access)).toBe(true);
      }
    });
  });

  it("refuses No-Space core mutations under per_space mode and all core mutations when globally disabled", () => {
    env.core.setModuleConfig("agents", { globalMode: "per_space" });
    env.core.setModuleConfig("agents", { spaceId: env.open.id, enabled: true });

    const expectNoSpaceRefusal = (fn: () => unknown, desc: string) => {
      expect(fn, desc).toThrow(
        "Agents are only turned on in chosen Spaces, not outside of Spaces.",
      );
    };

    expectNoSpaceRefusal(
      () => env.core.createItem({ title: "No-space create" }, AGENT_OPTS),
      "createItem no space",
    );
    expectNoSpaceRefusal(
      () => env.core.updateItem(env.personalItem.id, { priority: "low" }, AGENT_OPTS),
      "updateItem no space",
    );
    expectNoSpaceRefusal(
      () => env.core.updateItem(env.openItem.id, { spaceId: null }, AGENT_OPTS),
      "updateItem open -> no space",
    );
    expectNoSpaceRefusal(
      () =>
        env.core.bulkUpdateItems(
          { ids: [env.personalItem.id], patch: { priority: "low" } },
          AGENT_OPTS,
        ),
      "bulkUpdateItems no space",
    );
    expectNoSpaceRefusal(
      () => env.core.duplicateItem({ id: env.personalItem.id, includeSubtasks: false }, AGENT_OPTS),
      "duplicateItem no space",
    );
    expectNoSpaceRefusal(
      () => env.core.skipRecurringOccurrence(env.personalRepeating.id, {}, AGENT_OPTS),
      "skipRecurringOccurrence no space",
    );
    expectNoSpaceRefusal(
      () => env.core.deleteItem(env.personalItem.id, AGENT_OPTS),
      "deleteItem no space",
    );
    expectNoSpaceRefusal(
      () => env.core.bulkDeleteItems({ ids: [env.personalItem.id] }, AGENT_OPTS),
      "bulkDeleteItems no space",
    );
    expectNoSpaceRefusal(
      () =>
        env.core.createItemComment(
          { itemId: env.personalItem.id, body: "Hi", kind: "note" },
          AGENT_OPTS,
        ),
      "createItemComment no space",
    );
    expectNoSpaceRefusal(
      () => env.core.createPage({ title: "No-space page", contentMd: "x" }, AGENT_OPTS),
      "createPage no space",
    );
    expectNoSpaceRefusal(
      () => env.core.updatePage(env.personalPage.id, { title: "Edit" }, AGENT_OPTS),
      "updatePage no space",
    );
    expectNoSpaceRefusal(
      () => env.core.updatePage(env.openPage.id, { spaceId: null }, AGENT_OPTS),
      "updatePage open -> no space",
    );
    expectNoSpaceRefusal(
      () =>
        env.core.upsertDailyLog({ dateKey: "2026-12-24", contentMd: "No-space log" }, AGENT_OPTS),
      "upsertDailyLog no space",
    );
    expectNoSpaceRefusal(
      () => env.core.deletePage(env.personalPage.id, AGENT_OPTS),
      "deletePage no space",
    );
    expectNoSpaceRefusal(
      () => env.core.createHabit({ title: "No-space habit" }, AGENT_OPTS),
      "createHabit no space",
    );
    expectNoSpaceRefusal(
      () => env.core.updateHabit(env.personalHabit.id, { title: "Edit" }, AGENT_OPTS),
      "updateHabit no space",
    );
    expectNoSpaceRefusal(
      () =>
        env.core.logHabit(
          { habitId: env.personalHabit.id, dateKey: "2026-12-24", completed: false },
          AGENT_OPTS,
        ),
      "logHabit no space",
    );
    expectNoSpaceRefusal(
      () => env.core.deleteHabit(env.personalHabit.id, AGENT_OPTS),
      "deleteHabit no space",
    );
    expectNoSpaceRefusal(
      () => env.core.startAgentWork({ itemId: env.personalItem.id }, AGENT_OPTS),
      "startAgentWork no space",
    );
    expectNoSpaceRefusal(
      () => env.core.askHuman({ title: "No-space ask", question: "?" }, AGENT_OPTS),
      "askHuman no space",
    );
    expectNoSpaceRefusal(
      () => env.core.finishAgentWork({ itemId: env.personalItem.id, summary: "Done" }, AGENT_OPTS),
      "finishAgentWork no space",
    );
    expectNoSpaceRefusal(
      () => env.core.undoBatch(env.personalBatchId, AGENT_OPTS),
      "undoBatch no space",
    );

    // Global disabled blocks even the Open Space
    env.core.setModuleConfig("agents", { globalMode: "disabled" });
    expect(() =>
      env.core.createItem({ spaceId: env.open.id, title: "Blocked" }, AGENT_OPTS),
    ).toThrow("Agents are switched off in B4Work.");
    expect(
      isFileReadableByAgent(env.core, env.files.openFile.address, env.core.getAgentAccess()),
    ).toBe(false);
  });

  it("blocks agent explicit IDs, source/externalRef spoofing, internal meta tampering, and deleted-Space externalRef leaks", () => {
    env.core.setModuleConfig("agents", { globalMode: "enabled" });
    env.core.setModuleConfig("agents", { spaceId: env.open.id, enabled: true });
    env.core.setModuleConfig("agents", { spaceId: env.closed.id, enabled: false });
    const registry = new CommandRegistry(env.core);

    // 1. Explicit id, source, externalRef rejected on createItem / items.create / items.create_plan / pages.create
    for (const [desc, fn] of [
      [
        "createItem explicit id probing closed item",
        () =>
          env.core.createItem(
            { id: env.closedItem.id, spaceId: env.open.id, title: "ID probe" },
            AGENT_OPTS,
          ),
      ],
      [
        "createItem explicit source spoofing user",
        () =>
          env.core.createItem({ spaceId: env.open.id, title: "Spoof", source: "user" }, AGENT_OPTS),
      ],
      [
        "createItem explicit externalRef squatting",
        () =>
          env.core.createItem(
            { spaceId: env.open.id, title: "Squat", externalRef: "github:org/repo#1" },
            AGENT_OPTS,
          ),
      ],
      [
        "createPage explicit id probing closed page",
        () =>
          env.core.createPage(
            { id: env.closedPage.id, spaceId: env.open.id, title: "Page ID probe", contentMd: "" },
            AGENT_OPTS,
          ),
      ],
      [
        "CommandRegistry.execute items.create explicit id",
        () =>
          registry.execute(
            "items.create",
            { id: env.closedItem.id, spaceId: env.open.id, title: "Probe" },
            AGENT_OPTS,
          ),
      ],
      [
        "CommandRegistry.execute items.create_plan explicit source",
        () =>
          registry.execute(
            "items.create_plan",
            { items: [{ key: "a", spaceId: env.open.id, title: "Step", source: "user" }] },
            AGENT_OPTS,
          ),
      ],
      [
        "CommandRegistry.execute pages.create explicit id",
        () =>
          registry.execute(
            "pages.create",
            { id: env.closedPage.id, spaceId: env.open.id, title: "Probe" },
            AGENT_OPTS,
          ),
      ],
      [
        "CommandRegistry.validateProposalCommand items.create externalRef",
        () =>
          registry.validateProposalCommand(
            "items.create",
            { spaceId: env.open.id, title: "Prop squat", externalRef: "gh:1" },
            env.open.id,
          ),
      ],
      [
        "CommandRegistry.validateProposalCommand pages.create explicit id",
        () =>
          registry.validateProposalCommand(
            "pages.create",
            { id: "custom-page-id", spaceId: env.open.id, title: "Prop page" },
            env.open.id,
          ),
      ],
    ] as const) {
      expect(fn, desc).toThrow();
    }

    // 2. Internal meta keys rejected on items.create, while safe meta.links + meta.startTime remain allowed
    for (const badMeta of [
      { _t3WaitingKind: "handoff" },
      { askedAbout: ["https://github.com/example/repo/pull/1"] },
      { _syncedSnapshot: { title: "fake" } },
      { _ghAutoCompletedAt: "2026-12-24T00:00:00.000Z" },
      { answers: { to: "Q?", options: ["Yes"] } },
      { openQuestions: { to: "Q?", items: [] } },
      { agentStartedAt: "2026-12-24T00:00:00.000Z" },
      { agentSilentLeftAt: "2026-12-24T00:00:00.000Z" },
      { leftAsItIsOn: "2026-12-24" },
      { recurrenceSeriesId: "fake-series" },
    ]) {
      expect(() =>
        env.core.createItem({ spaceId: env.open.id, title: "Bad meta", meta: badMeta }, AGENT_OPTS),
      ).toThrow(/internal item metadata/i);
    }

    const safeCreated = env.core.createItem(
      {
        spaceId: env.open.id,
        title: "Safe agent item",
        scheduledFor: "2026-12-28",
        meta: {
          links: [{ id: "lnk1", url: "https://example.com/spec", kind: "doc" }],
          startTime: "14:30",
        },
      },
      AGENT_OPTS,
    );
    expect(safeCreated.source).toBe("agent");
    expect(safeCreated.externalRef).toBeNull();
    expect(safeCreated.meta.startTime).toBe("14:30");

    // 3. Direct meta / source / externalRef rejected on items.update and items.bulk_update
    for (const badPatch of [
      { meta: {} },
      { meta: { _t3WaitingKind: "handoff" } },
      { meta: { askedAbout: ["https://github.com/example/repo/pull/1"] } },
      { meta: { recurrenceSeriesId: "spoof" } },
      { source: "user" },
      { externalRef: "github:org/repo#99" },
    ]) {
      expect(() =>
        registry.execute("items.update", { id: safeCreated.id, ...badPatch }, AGENT_OPTS),
      ).toThrow();
      expect(() =>
        registry.validateProposalCommand("items.update", { id: safeCreated.id, ...badPatch }),
      ).toThrow();
      expect(() =>
        registry.execute(
          "items.bulk_update",
          { ids: [safeCreated.id], patch: badPatch as never },
          AGENT_OPTS,
        ),
      ).toThrow();
    }

    // 4. Incremental link ops & typed startTime still work cleanly for agents
    const updatedOk = registry.execute(
      "items.update",
      {
        id: safeCreated.id,
        startTime: "15:00",
        addLinks: [{ url: "https://example.com/pr/1", title: "PR 1" }],
      },
      AGENT_OPTS,
    ) as { meta: Record<string, unknown> };
    expect(updatedOk.meta.startTime).toBe("15:00");

    // 5. getActiveExternalItem excludes soft-deleted Spaces (never returns or leaks deleted-Space items)
    const tempSpace = env.core.createSpace({ name: "TempExtSpace", template: "project" }).space;
    const extInDeletedSpace = env.core.createItem({
      spaceId: tempSpace.id,
      title: "External in deleted space",
      source: "sense",
      externalRef: "ext:deleted-space-check",
    });
    expect(env.core.getActiveExternalItem("sense", "ext:deleted-space-check")?.id).toBe(
      extInDeletedSpace.id,
    );
    env.core.deleteSpace(tempSpace.id);
    expect(env.core.getActiveExternalItem("sense", "ext:deleted-space-check")).toBeNull();
    expect(env.core.cancelExternalItem("sense", "ext:deleted-space-check")).toBe(false);
  });
});
