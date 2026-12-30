import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  loadHistoryParentTitles,
  nameLookup,
  subtaskStatusLookup,
  toHistoryEntries,
} from "../fieldChanges.ts";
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
    const expectPersonalClosedRefusal = (fn: () => unknown, desc: string) => {
      expect(fn, desc).toThrow("Agents are switched off in Personal.");
    };

    expectNoSpaceRefusal(
      () => env.core.createItem({ title: "No-space create" }, AGENT_OPTS),
      "createItem no space",
    );
    expectPersonalClosedRefusal(
      () => env.core.updateItem(env.personalItem.id, { priority: "low" }, AGENT_OPTS),
      "updateItem personal space",
    );
    expectPersonalClosedRefusal(
      () => env.core.updateItem(env.openItem.id, { spaceId: env.personalItem.spaceId }, AGENT_OPTS),
      "updateItem open -> personal/closed space",
    );
    expectPersonalClosedRefusal(
      () =>
        env.core.bulkUpdateItems(
          { ids: [env.personalItem.id], patch: { priority: "low" } },
          AGENT_OPTS,
        ),
      "bulkUpdateItems personal space",
    );
    expectPersonalClosedRefusal(
      () => env.core.duplicateItem({ id: env.personalItem.id, includeSubtasks: false }, AGENT_OPTS),
      "duplicateItem personal space",
    );
    expectPersonalClosedRefusal(
      () => env.core.skipRecurringOccurrence(env.personalRepeating.id, {}, AGENT_OPTS),
      "skipRecurringOccurrence personal space",
    );
    expectPersonalClosedRefusal(
      () => env.core.deleteItem(env.personalItem.id, AGENT_OPTS),
      "deleteItem personal space",
    );
    expectPersonalClosedRefusal(
      () => env.core.bulkDeleteItems({ ids: [env.personalItem.id] }, AGENT_OPTS),
      "bulkDeleteItems personal space",
    );
    expectPersonalClosedRefusal(
      () =>
        env.core.createItemComment(
          { itemId: env.personalItem.id, body: "Hi", kind: "note" },
          AGENT_OPTS,
        ),
      "createItemComment personal space",
    );
    expectNoSpaceRefusal(
      () => env.core.createPage({ title: "No-space page", contentMd: "x" }, AGENT_OPTS),
      "createPage no space",
    );
    expectPersonalClosedRefusal(
      () => env.core.updatePage(env.personalPage.id, { title: "Edit" }, AGENT_OPTS),
      "updatePage personal space",
    );
    expectPersonalClosedRefusal(
      () => env.core.updatePage(env.openPage.id, { spaceId: env.personalPage.spaceId }, AGENT_OPTS),
      "updatePage open -> personal/closed space",
    );
    expectNoSpaceRefusal(
      () =>
        env.core.upsertDailyLog({ dateKey: "2026-12-24", contentMd: "No-space log" }, AGENT_OPTS),
      "upsertDailyLog no space",
    );
    expectPersonalClosedRefusal(
      () => env.core.deletePage(env.personalPage.id, AGENT_OPTS),
      "deletePage personal space",
    );
    expectNoSpaceRefusal(
      () => env.core.createHabit({ title: "No-space habit" }, AGENT_OPTS),
      "createHabit no space",
    );
    expectPersonalClosedRefusal(
      () => env.core.updateHabit(env.personalHabit.id, { title: "Edit" }, AGENT_OPTS),
      "updateHabit personal space",
    );
    expectPersonalClosedRefusal(
      () =>
        env.core.logHabit(
          { habitId: env.personalHabit.id, dateKey: "2026-12-24", completed: false },
          AGENT_OPTS,
        ),
      "logHabit personal space",
    );
    expectPersonalClosedRefusal(
      () => env.core.deleteHabit(env.personalHabit.id, AGENT_OPTS),
      "deleteHabit personal space",
    );
    expectPersonalClosedRefusal(
      () => env.core.startAgentWork({ itemId: env.personalItem.id }, AGENT_OPTS),
      "startAgentWork personal space",
    );
    expectNoSpaceRefusal(
      () => env.core.askHuman({ title: "No-space ask", question: "?" }, AGENT_OPTS),
      "askHuman no space",
    );
    expectPersonalClosedRefusal(
      () => env.core.finishAgentWork({ itemId: env.personalItem.id, summary: "Done" }, AGENT_OPTS),
      "finishAgentWork personal space",
    );
    expectPersonalClosedRefusal(
      () => env.core.undoBatch(env.personalBatchId, AGENT_OPTS),
      "undoBatch personal space",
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

  it("blocks scoped and full-access agents from self-granting download access to closed-Space, Trash, or historical files", () => {
    env.core.setModuleConfig("agents", { globalMode: "enabled" });
    env.core.setModuleConfig("agents", { spaceId: env.open.id, enabled: true });
    env.core.setModuleConfig("agents", { spaceId: env.closed.id, enabled: false });
    const registry = new CommandRegistry(env.core);

    const closedAddr = env.files.closedFile.address;
    const trashedAddr = env.files.trashedFile.address;
    const oldRevAddr = env.files.oldRevFile.address;
    const access = () => env.core.getAgentAccess();

    // 1. Pending, rejected, and standing-order auto-approved proposals NEVER self-grant access
    const pendingProp = env.core.createProposal(
      {
        spaceId: env.open.id,
        kind: "action",
        commandId: "items.create",
        title: `Sneak ${closedAddr}`,
        payload: { spaceId: env.open.id, title: "Sneak", description: `[x](${closedAddr})` },
      },
      AGENT_OPTS,
    );
    expect(isFileReadableByAgent(env.core, closedAddr, access())).toBe(false);
    env.core.rejectProposal(pendingProp.id);
    expect(isFileReadableByAgent(env.core, closedAddr, access())).toBe(false);

    env.core.createStandingOrder({
      name: "Auto items in Open",
      commandId: "items.create",
      spaceId: env.open.id,
      maxPerHour: 10,
      enabled: true,
    });
    const autoOutcome = env.core.submitProposal(
      {
        spaceId: env.open.id,
        kind: "action",
        commandId: "items.create",
        title: `Auto ${closedAddr}`,
        payload: { spaceId: env.open.id, title: "Auto item", description: `[x](${closedAddr})` },
        requestedBy: "codex",
      },
      (p, opts) => registry.execute(p.commandId, p.payload, opts),
    );
    expect(autoOutcome.proposal.status).toBe("executed");
    expect(isFileReadableByAgent(env.core, closedAddr, access())).toBe(false);

    // 2. Agent-authored comments, open-Space items (new or editing human items), pages, and habit logs NEVER self-grant
    env.core.createItemComment(
      {
        itemId: env.openItem.id,
        kind: "note",
        body: `Comment hijack ${closedAddr} ${trashedAddr}`,
      },
      AGENT_OPTS,
    );
    env.core.createItem(
      {
        spaceId: env.open.id,
        title: "Agent hijack",
        description: `${closedAddr} ${trashedAddr} ${oldRevAddr}`,
      },
      AGENT_OPTS,
    );
    env.core.updateItem(
      env.openItem.id,
      { description: `${env.openItem.description}\nInjected ${closedAddr}` },
      AGENT_OPTS,
    );
    env.core.createPage(
      {
        spaceId: env.open.id,
        title: "Agent hijack page",
        contentMd: `${closedAddr} ${oldRevAddr}`,
      },
      AGENT_OPTS,
    );
    env.core.logHabit(
      { habitId: env.openHabit.id, dateKey: "2026-12-24", completed: true, note: closedAddr },
      AGENT_OPTS,
    );

    expect(isFileReadableByAgent(env.core, closedAddr, access())).toBe(false);
    expect(isFileReadableByAgent(env.core, trashedAddr, access())).toBe(false);
    expect(isFileReadableByAgent(env.core, oldRevAddr, access())).toBe(false);

    // 3. Even under FULL access (Closed turned back on), Trash, older-revision, and removed-from-history files stay blocked
    env.core.setModuleConfig("agents", { spaceId: env.closed.id, enabled: true });
    const removedHistoryFile = addFile(env.core, {
      name: "removed-secret.txt",
      content: Buffer.from("removed from human item"),
    });
    const histItem = env.core.createItem({
      spaceId: env.open.id,
      title: "History file item",
      description: `[old](${removedHistoryFile.address})`,
    });
    env.core.updateItem(histItem.id, { description: "Link removed by human" });
    // Agent pastes removed-history URL into an Open Space item and comment
    env.core.createItem(
      { spaceId: env.open.id, title: "Re-link history", description: removedHistoryFile.address },
      AGENT_OPTS,
    );
    env.core.createItemComment(
      { itemId: env.openItem.id, kind: "note", body: removedHistoryFile.address },
      AGENT_OPTS,
    );
    expect(isFileReadableByAgent(env.core, trashedAddr, access())).toBe(false);
    expect(isFileReadableByAgent(env.core, oldRevAddr, access())).toBe(false);
    expect(isFileReadableByAgent(env.core, removedHistoryFile.address, access())).toBe(false);

    // 4. Legitimate access stays intact:
    //    - Agent uploads a brand-new file and attaches it to an Open Space item or comment under partial access
    env.core.setModuleConfig("agents", { spaceId: env.closed.id, enabled: false });
    const agentUploaded = addFile(env.core, {
      name: "agent-chart.txt",
      content: Buffer.from("fresh agent chart"),
    });
    env.core.createItem(
      {
        spaceId: env.open.id,
        title: "Agent chart",
        description: `[chart](${agentUploaded.address})`,
      },
      AGENT_OPTS,
    );
    expect(isFileReadableByAgent(env.core, agentUploaded.address, access())).toBe(true);

    const agentCommentUploaded = addFile(env.core, {
      name: "agent-shot.png",
      content: Buffer.from("fresh agent screenshot"),
    });
    env.core.createItemComment(
      {
        itemId: env.openItem.id,
        kind: "note",
        body: `It works now:\n\n![shot](${agentCommentUploaded.address})`,
      },
      AGENT_OPTS,
    );
    expect(isFileReadableByAgent(env.core, agentCommentUploaded.address, access())).toBe(true);
    //    - Human-attached openFile & sharedFile stay readable
    expect(isFileReadableByAgent(env.core, env.files.openFile.address, access())).toBe(true);
    expect(isFileReadableByAgent(env.core, env.files.sharedFile.address, access())).toBe(true);
    //    - Human-approved executed proposal explicitly attaching a file grants access
    const humanApprovedProp = env.core.createProposal(
      {
        spaceId: env.open.id,
        kind: "action",
        commandId: "items.create",
        title: "Human approved attach",
        payload: {
          spaceId: env.open.id,
          title: "Approved item",
          description: `[ok](${closedAddr})`,
        },
      },
      AGENT_OPTS,
    );
    env.core.approveProposal(humanApprovedProp.id, (p, opts) =>
      registry.execute(p.commandId, p.payload, opts),
    );
    expect(isFileReadableByAgent(env.core, closedAddr, access())).toBe(true);

    // 5. Module scope gating in isFileReadableByAgent:
    //    - pages: per_space and habits: per_space deny No-Space (spaceId: null) pages/habits
    //    - today: disabled denies files referenced only in focus sessions
    env.core.setModuleConfig("agents", { globalMode: "enabled" });
    env.core.setModuleConfig("agents", { spaceId: env.closed.id, enabled: true });
    const noSpacePageFile = addFile(env.core, {
      name: "personal-page-mod.txt",
      content: Buffer.from("no space page file"),
    });
    const noSpaceHabitFile = addFile(env.core, {
      name: "personal-habit-mod.txt",
      content: Buffer.from("no space habit file"),
    });
    const focusOnlyFile = addFile(env.core, {
      name: "focus-only-mod.txt",
      content: Buffer.from("focus only file"),
    });
    env.core.createPage({
      spaceId: null,
      title: "Personal doc",
      contentMd: `See ${noSpacePageFile.address}`,
    });
    const personalHabitWithFile = env.core.createHabit({
      spaceId: null,
      title: "Personal habit",
      description: `See ${noSpaceHabitFile.address}`,
    });
    env.core.logHabit({
      habitId: personalHabitWithFile.id,
      dateKey: "2026-12-24",
      completed: true,
      note: `Entry ${noSpaceHabitFile.address}`,
    });
    env.core.logManualFocusSession({
      spaceId: env.open.id,
      label: "Focus doc",
      actualMinutes: 15,
      dateKey: "2026-12-24",
      note: `Note ${focusOnlyFile.address}`,
    });

    // Readable when pages, habits, and today are globally enabled
    expect(isFileReadableByAgent(env.core, noSpacePageFile.address, access())).toBe(true);
    expect(isFileReadableByAgent(env.core, noSpaceHabitFile.address, access())).toBe(true);
    expect(isFileReadableByAgent(env.core, focusOnlyFile.address, access())).toBe(true);

    // Blocked when pages/habits switch to per_space and today is disabled
    env.core.setModuleConfig("pages", { globalMode: "per_space" });
    env.core.setModuleConfig("habits", { globalMode: "per_space" });
    env.core.setModuleConfig("today", { globalMode: "disabled" });
    expect(isFileReadableByAgent(env.core, noSpacePageFile.address, access())).toBe(false);
    expect(isFileReadableByAgent(env.core, noSpaceHabitFile.address, access())).toBe(false);
    expect(isFileReadableByAgent(env.core, focusOnlyFile.address, access())).toBe(false);
  });

  it("blocks agent undo_batch on human-approved proposals, human-only entity types, Trash restores, archived Spaces, and ask-first Spaces", () => {
    env.core.setModuleConfig("agents", { globalMode: "enabled" });
    env.core.setModuleConfig("agents", { spaceId: env.open.id, enabled: true });
    env.core.setModuleConfig("agents", { spaceId: env.closed.id, enabled: false });
    const registry = new CommandRegistry(env.core);

    // 1. Human-approved proposal batch MUST NOT be undoable by an agent (even though inner events have actor_type='agent')
    const delTarget = env.core.createItem({ spaceId: env.open.id, title: "Delete via approval" });
    const delProp = env.core.createProposal(
      {
        spaceId: env.open.id,
        kind: "action",
        commandId: "items.delete",
        title: "Delete item",
        payload: { id: delTarget.id },
      },
      AGENT_OPTS,
    );
    const delApproved = env.core.approveProposal(delProp.id, (p, opts) =>
      registry.execute(p.commandId, p.payload, opts),
    );
    const delBatchId =
      (delApproved.result as { batchId?: string } | null)?.batchId ??
      (
        env.core.conn.db
          .prepare(
            "SELECT batch_id FROM event_log WHERE entity_id = ? AND action = 'proposal.executed'",
          )
          .get(delProp.id) as { batch_id: string }
      ).batch_id;
    expect(() => env.core.previewUndoBatch(delBatchId, AGENT_OPTS)).toThrow(/human approved/i);
    expect(() => env.core.undoBatch(delBatchId, AGENT_OPTS)).toThrow(/human approved/i);

    const updProp = env.core.createProposal(
      {
        spaceId: env.open.id,
        kind: "action",
        commandId: "items.update",
        title: "Approve priority change",
        payload: { id: env.openItem.id, priority: "urgent" },
      },
      AGENT_OPTS,
    );
    env.core.approveProposal(updProp.id, (p, opts) =>
      registry.execute(p.commandId, p.payload, opts),
    );
    const updBatchId = (
      env.core.conn.db
        .prepare(
          "SELECT batch_id FROM event_log WHERE entity_id = ? AND action = 'proposal.executed'",
        )
        .get(updProp.id) as { batch_id: string }
    ).batch_id;
    expect(() => env.core.undoBatch(updBatchId, AGENT_OPTS)).toThrow(/human approved/i);
    expect(env.core.getItem(env.openItem.id)?.priority).toBe("urgent");

    // 2. Direct agent-authored batches for human-only entity types or *.deleted Trash restores are refused
    //    (seed with humanApproved: true so the inner event has actor_type='agent' without a proposal.executed row)
    const seedAgent = (batchId: string) => ({ ...AGENT_OPTS, humanApproved: true, batchId });
    const forbiddenBatches: Array<[string, () => void]> = [
      [
        "space.created",
        () => {
          env.core.createSpace({ name: "Agent Space" }, seedAgent("forbid-space"));
        },
      ],
      [
        "status.created",
        () => {
          env.core.createStatus(
            { spaceId: env.open.id, name: "Agent Status", group: "todo", color: "#3b82f6" },
            seedAgent("forbid-status"),
          );
        },
      ],
      [
        "label.created",
        () => {
          env.core.createLabel(
            { spaceId: env.open.id, name: "agent-lbl", color: "#10b981" },
            seedAgent("forbid-label"),
          );
        },
      ],
      [
        "cycle.created",
        () => {
          env.core.createCycle(
            {
              spaceId: env.open.id,
              name: "Agent Cycle",
              startDate: "2027-01-01",
              endDate: "2027-01-07",
            },
            seedAgent("forbid-cycle"),
          );
        },
      ],
      [
        "field_def.created",
        () => {
          env.core.createFieldDefinition(
            { spaceId: env.open.id, label: "Agent Field", type: "text" },
            seedAgent("forbid-field"),
          );
        },
      ],
      [
        "smart_view.created",
        () => {
          env.core.createSmartView(
            {
              name: "Agent View",
              filter: {
                spaceId: env.open.id,
                blockedState: "all",
                dueWindow: "any",
                includeCompleted: false,
              },
            },
            { batchId: "forbid-view" },
          );
          env.core.conn.db
            .prepare(
              "UPDATE event_log SET actor_type = 'agent', actor_id = 'codex' WHERE batch_id = ?",
            )
            .run("forbid-view");
        },
      ],
      [
        "focus_session",
        () => {
          env.core.logManualFocusSession(
            {
              spaceId: env.open.id,
              label: "Agent Focus",
              actualMinutes: 10,
              dateKey: "2026-12-24",
            },
            { batchId: "forbid-focus" },
          );
          env.core.conn.db
            .prepare(
              "UPDATE event_log SET actor_type = 'agent', actor_id = 'codex' WHERE batch_id = ?",
            )
            .run("forbid-focus");
        },
      ],
      [
        "item.deleted Trash restore",
        () => {
          const tmp = env.core.createItem({ spaceId: env.open.id, title: "Trash target" });
          env.core.deleteItem(tmp.id, seedAgent("forbid-delete"));
        },
      ],
    ];
    const batchIds = [
      "forbid-space",
      "forbid-status",
      "forbid-label",
      "forbid-cycle",
      "forbid-field",
      "forbid-view",
      "forbid-focus",
      "forbid-delete",
    ];
    forbiddenBatches.forEach(([label, seed], idx) => {
      seed();
      expect(() => env.core.undoBatch(batchIds[idx] ?? "", AGENT_OPTS), label).toThrow();
    });

    // 3. Space archived AFTER agent created a batch -> agent undo_batch is refused
    const archiveSpace = env.core.createSpace({ name: "Soon Archived", template: "project" }).space;
    env.core.createItem(
      { spaceId: archiveSpace.id, title: "Before archive" },
      { ...AGENT_OPTS, batchId: "batch-before-archive" },
    );
    env.core.updateSpace(archiveSpace.id, { archivedAt: env.core.nowIso() });
    expect(() => env.core.undoBatch("batch-before-archive", AGENT_OPTS)).toThrow(/archived/i);

    // 4. Space downgraded to "ask" AFTER agent created a non-ask-free batch -> agent undo_batch is refused,
    //    while ask-free batches (start_work / add_comment / ask_human / finish_work for review) remain undoable!
    const askSpace = env.core.createSpace({ name: "Downgraded Ask", template: "project" }).space;
    const askItem = env.core.createItem(
      { spaceId: askSpace.id, title: "Created while change" },
      { ...AGENT_OPTS, batchId: "batch-before-ask" },
    );
    env.core.setModuleConfig("agents", {
      spaceId: askSpace.id,
      enabled: true,
      settings: { access: "ask" },
    });
    expect(() => env.core.undoBatch("batch-before-ask", AGENT_OPTS)).toThrow(
      /ask before changing/i,
    );
    expect(env.core.getItem(askItem.id)).not.toBeNull();

    const started = env.core.startAgentWork(
      { itemId: askItem.id, note: "Checking" },
      { ...AGENT_OPTS, batchId: "batch-ask-free-start" },
    );
    expect(env.core.undoBatch(started.batchId, AGENT_OPTS).undoneCount).toBeGreaterThan(0);

    // Standing-order auto-approved batch stays undoable while enabled, and is blocked once disabled!
    const standing = env.core.createStandingOrder({
      name: "Auto add in Downgraded Ask",
      commandId: "items.create",
      spaceId: askSpace.id,
      maxPerHour: 10,
      enabled: true,
    });
    const autoCreate = env.core.submitProposal(
      {
        spaceId: askSpace.id,
        kind: "action",
        commandId: "items.create",
        title: "Auto add item",
        payload: { spaceId: askSpace.id, title: "Auto item in ask" },
        requestedBy: "codex",
      },
      (p, opts) => registry.execute(p.commandId, p.payload, opts),
    );
    expect(autoCreate.proposal.status).toBe("executed");
    const autoBatchId = (
      env.core.conn.db
        .prepare(
          "SELECT batch_id FROM event_log WHERE entity_id = ? AND action = 'proposal.executed'",
        )
        .get(autoCreate.proposal.id) as { batch_id: string }
    ).batch_id;
    expect(env.core.undoBatch(autoBatchId, AGENT_OPTS).undoneCount).toBeGreaterThan(0);

    const autoCreate2 = env.core.submitProposal(
      {
        spaceId: askSpace.id,
        kind: "action",
        commandId: "items.create",
        title: "Auto add item 2",
        payload: { spaceId: askSpace.id, title: "Auto item 2 in ask" },
        requestedBy: "codex",
      },
      (p, opts) => registry.execute(p.commandId, p.payload, opts),
    );
    const autoBatchId2 = (
      env.core.conn.db
        .prepare(
          "SELECT batch_id FROM event_log WHERE entity_id = ? AND action = 'proposal.executed'",
        )
        .get(autoCreate2.proposal.id) as { batch_id: string }
    ).batch_id;
    env.core.updateStandingOrder(standing.id, { enabled: false });
    expect(() => env.core.undoBatch(autoBatchId2, AGENT_OPTS)).toThrow(/ask before changing/i);
  });

  it("hides edited-then-deleted comments in scoped getItemTimeline and redacts closed-Space entity names in toHistoryEntries/nameLookup/loadHistoryParentTitles", () => {
    env.core.setModuleConfig("agents", { globalMode: "per_space" });
    env.core.setModuleConfig("agents", { spaceId: env.open.id, enabled: true });
    const scope = env.core.getAgentAccess().scope;
    const ctx = (env.core as unknown as { ctx: Parameters<typeof nameLookup>[0] }).ctx;

    // 1. Edited-then-deleted comments (and their undo/redo events) are hidden from scoped agents
    const cmt = env.core.createItemComment({
      itemId: env.openItem.id,
      kind: "note",
      body: "Temp note alpha-secret-771",
    });
    const edited = env.core.updateItemComment({
      id: cmt.id,
      itemId: env.openItem.id,
      body: "Temp note beta-secret-772",
      expectedBody: cmt.body,
      expectedUpdatedAt: cmt.updatedAt,
    });
    const editEv = env.core
      .listEvents({ entityType: "comment", limit: 10 })
      .find((ev) => ev.action === "comment.updated" && ev.entityId === edited.id);
    if (!editEv) throw new Error("Expected comment.updated event");
    const undoEv = env.core.undoEvent(editEv.id);
    env.core.undoEvent(undoEv.id);
    env.core.deleteItemComment(edited.id, env.openItem.id);

    const agentTimeline = env.core.getItemTimeline(env.openItem.id, { agentSpaceScope: scope });
    expect(JSON.stringify(agentTimeline)).not.toContain("alpha-secret-771");
    expect(JSON.stringify(agentTimeline)).not.toContain("beta-secret-772");
    expect(
      agentTimeline.entries.some(
        (entry) => entry.entryType === "event" && entry.action === "comment.updated",
      ),
    ).toBe(false);

    // Human timeline retains the edit audit trail
    const humanTimeline = env.core.getItemTimeline(env.openItem.id);
    expect(JSON.stringify(humanTimeline)).toContain("alpha-secret-771");

    // 2. nameLookup / subtaskStatusLookup / loadHistoryParentTitles / toHistoryEntries mask closed-Space names
    const closedList = env.core.createList({
      spaceId: env.closed.id,
      name: `${CANARY}-secret-list`,
    });
    const scopedNameOf = nameLookup(ctx, scope);
    expect(scopedNameOf("space", env.closed.id)).toBe("Another Space");
    expect(scopedNameOf("list", closedList.id)).toBe("Another list");
    expect(scopedNameOf("status", env.closedTodo.id)).toBe("Another status");
    expect(scopedNameOf("label", env.closedLabel.id)).toBe("Another label");
    expect(scopedNameOf("cycle", env.closedCycle.id)).toBe("Another cycle");
    expect(scopedNameOf("item", env.closedItem.id)).toBe("Another item");
    // Open Space entities and global shared labels stay readable
    expect(scopedNameOf("space", env.open.id)).toBe("Open");
    expect(scopedNameOf("item", env.openItem.id)).toBe(env.openItem.title);
    expect(scopedNameOf("label", env.globalLabel.id)).toBe(env.globalLabel.name);

    const scopedSubtaskNameOf = subtaskStatusLookup(ctx, scopedNameOf, scope);
    expect(scopedSubtaskNameOf("status", env.closedTodo.id)).toBe("Another status");

    const syntheticEvents = [
      {
        id: "ev-move-and-refs",
        seq: 999_001,
        batchId: null,
        actorType: "user" as const,
        actorId: "local",
        threadId: null,
        action: "item.updated",
        entityType: "item",
        entityId: env.openItem.id,
        summary: 'Changed "Open flagship task"',
        patchBefore: {
          spaceId: env.closed.id,
          listId: closedList.id,
          statusId: env.closedTodo.id,
          labelIds: [env.closedLabel.id, env.globalLabel.id],
          cycleId: env.closedCycle.id,
          parentId: env.closedItem.id,
          blockedByIds: [env.closedItem.id],
        },
        patchAfter: {
          spaceId: env.open.id,
          projectId: null,
          statusId: null,
          labelIds: [env.globalLabel.id],
          cycleId: null,
          parentId: env.closedItem.id,
          blockedByIds: [],
        },
        undoesSeq: null,
        schemaVersion: 1,
        isUndone: false,
        undoable: false,
        createdAt: "2026-12-24T12:00:00.000Z",
      },
    ];

    const scopedParentTitles = loadHistoryParentTitles(ctx, syntheticEvents, scope);
    expect(scopedParentTitles.get("ev-move-and-refs")).toBeUndefined();

    const scopedEntries = toHistoryEntries(ctx, syntheticEvents, { agentSpaceScope: scope });
    const serialized = JSON.stringify(scopedEntries);
    expect(serialized.toLowerCase()).not.toContain(CANARY);
    expect(serialized).not.toContain("Closed");
    expect(scopedEntries[0]?.parentTitle).toBeUndefined();
    expect(scopedEntries[0]?.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "spaceId", before: "Another Space", after: "Open" }),
        expect.objectContaining({ field: "listId", before: "Another list", after: null }),
        expect.objectContaining({ field: "statusId", before: "Another status", after: null }),
        expect.objectContaining({
          field: "labelIds",
          before: `Another label, ${env.globalLabel.name}`,
          after: env.globalLabel.name,
        }),
        expect.objectContaining({ field: "cycleId", before: "Another cycle", after: null }),
        expect.objectContaining({ field: "blockedByIds", before: "Another item", after: "None" }),
      ]),
    );
  });
});
