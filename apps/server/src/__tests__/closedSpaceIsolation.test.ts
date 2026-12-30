import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addFile, B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_COMMAND_IDS, AGENT_ROUTES } from "../agentPolicy.ts";
import {
  canAgentSeeEntity,
  canAgentSeeProposal,
  canAgentSeeSmartView,
  filterBootstrapForAgent,
  filterItemBacklinksForAgent,
  filterPageBacklinksForAgent,
  filterTodaySummaryForAgent,
  filterWeeklyReviewForAgent,
  sanitizeAgentCommandResult,
} from "../agentScope.ts";
import { createApp } from "../app.ts";
import { openDataFile } from "../mcp/api.ts";
import { connectAgent } from "./agent.ts";

const HUMAN_TOKEN = "closed-space-human-token-1234567890";
const AGENT_TOKEN = "closed-space-agent-token-0987654321";
const CANARY = "zanzibar";
const PERSONAL_CANARY = "timbuktu";

/** Deterministic snapshot of every non-FTS table in SQLite. */
function snapshotAllTables(core: B4WorkCore): Record<string, unknown[]> {
  const tables = (
    core.conn.db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table'
           AND name NOT LIKE 'sqlite_%'
           AND name NOT LIKE '%_fts%'
         ORDER BY name`,
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
  const dump: Record<string, unknown[]> = {};
  for (const table of tables) {
    dump[table] = core.conn.db.prepare(`SELECT * FROM "${table}"`).all();
  }
  return dump;
}

function seedCanaryWorkspace(tempDir: string, nowRef: { current: Date }) {
  const filesDir = join(tempDir, "files");
  const openRepoDir = join(tempDir, "open-repo");
  const closedRepoDir = join(tempDir, "closed-repo");
  mkdirSync(openRepoDir, { recursive: true });
  mkdirSync(closedRepoDir, { recursive: true });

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

  // Enable T3 metadata so bootstrap.t3 filtering is exercised too
  core.setAppStateJson("t3_settings", {
    enabled: true,
    since: "2026-09-01T00:00:00.000Z",
    model: { provider: "claudeAgent", model: "claude-opus-5-5", options: [] },
    maxPerHour: 10,
  });

  // 105 days before Dec 24 so old Later (28d+) and untouched Backlog (90d+) populate naturally
  nowRef.current = new Date("2026-09-10T10:00:00");

  const openCreated = core.createSpace({
    name: "Open",
    template: "project",
    description: "Public project space",
    repoPath: openRepoDir,
  });
  const closedCreated = core.createSpace({
    name: "Closed",
    template: "project",
    description: `Private ${CANARY} space description`,
    repoPath: closedRepoDir,
  });
  const open = openCreated.space;
  const closed = closedCreated.space;

  for (const sp of [open, closed]) {
    core.setModuleConfig("habits", { spaceId: sp.id, enabled: true });
    core.setModuleConfig("pages", { spaceId: sp.id, enabled: true });
    core.setModuleConfig("cycles", { spaceId: sp.id, enabled: true });
    core.setModuleConfig("custom_fields", { spaceId: sp.id, enabled: true });
  }

  const mustFind = <T>(items: T[], pred: (v: T) => boolean, label: string): T => {
    const found = items.find(pred);
    if (!found) throw new Error(`Missing fixture status: ${label}`);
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
  core.updateStatus(closedTodo.id, { name: `${CANARY} todo stage` });

  // Labels: global (shared), open-scoped, closed-scoped
  const globalLabel = core.createLabel({ name: "shared-global-label", color: "#10b981" });
  const openLabel = core.createLabel({ spaceId: open.id, name: "open-label", color: "#3b82f6" });
  const closedLabel = core.createLabel({
    spaceId: closed.id,
    name: `${CANARY}-label`,
    color: "#ef4444",
  });

  // Custom fields + repeating requests config + saved view + agent instructions + item template
  const openField = core.createFieldDefinition({
    spaceId: open.id,
    label: "Open Field",
    type: "text",
  });
  const closedTextField = core.createFieldDefinition({
    spaceId: closed.id,
    label: `${CANARY}-field`,
    type: "text",
  });
  const closedArrivalField = core.createFieldDefinition({
    spaceId: closed.id,
    label: `${CANARY}-arrived`,
    type: "date",
  });
  const closedTargetField = core.createFieldDefinition({
    spaceId: closed.id,
    label: `${CANARY}-target`,
    type: "date",
  });
  const closedLeadDaysField = core.createFieldDefinition({
    spaceId: closed.id,
    label: `${CANARY}-lead-days`,
    type: "number",
  });

  core.updateSpace(closed.id, {
    settings: {
      agentInstructions: `Confidential ${CANARY} instructions`,
      requests: {
        arrived: closedArrivalField.key,
        target: closedTargetField.key,
        leadDays: closedLeadDaysField.key,
      },
      savedViews: [
        {
          id: "closed-saved-view-1",
          name: `${CANARY}-saved-view`,
          filterText: CANARY,
          statusIds: [closedTodo.id],
          priorities: ["high"],
          waitingOn: [],
          labelIds: [closedLabel.id],
          dueWindow: "any",
          blockedState: "all",
          showCompleted: false,
          sortKey: "priority",
          sortAsc: true,
        },
      ],
    },
  });

  const openTemplate = core.createSpaceItemTemplate({
    spaceId: open.id,
    name: "Open Bug",
    title: "Fix open bug",
    subtasks: ["Verify fix"],
  }).template;
  const closedTemplate = core.createSpaceItemTemplate({
    spaceId: closed.id,
    name: `${CANARY}-template`,
    title: `Run ${CANARY} template`,
    description: `Template notes ${CANARY}`,
    labelIds: [closedLabel.id],
    subtasks: [`${CANARY} template step`],
  }).template;

  const quietClosed = core.createSpace({
    name: "QuietClosed",
    template: "project",
    description: `Quiet closed ${CANARY} space`,
  }).space;
  core.createItem({
    spaceId: quietClosed.id,
    title: `Quiet closed ${CANARY} task`,
  });

  // Cycles
  const openCycle = core.createCycle({
    spaceId: open.id,
    name: "Open Sprint",
    startDate: "2026-12-21",
    endDate: "2026-12-27",
  });
  const closedCycle = core.createCycle({
    spaceId: closed.id,
    name: `${CANARY}-cycle`,
    description: `Cycle ${CANARY} goals`,
    startDate: "2026-12-21",
    endDate: "2026-12-27",
  });

  // Space Lists
  const openList = core.createList({
    spaceId: open.id,
    name: "Open Launch",
    description: "Public launch list",
  });
  const closedList = core.createList({
    spaceId: closed.id,
    name: `${CANARY}-list`,
    description: `Confidential ${CANARY} list notes`,
  });

  // Old Later (105 days ago) + untouched Backlog (105 days ago)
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
  const openUntouched = core.createItem({
    spaceId: open.id,
    title: "Open untouched task",
    statusId: openTodo.id,
  });
  const closedUntouched = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} untouched`,
    statusId: closedBacklog.id,
  });
  const personalUntouched = core.createItem({
    title: `Personal ${PERSONAL_CANARY} untouched`,
    type: "task",
  });

  // 10 days before Dec 24: stuck items + item moved from Closed -> Open
  nowRef.current = new Date("2026-12-14T10:00:00");
  const openStuck = core.createItem({
    spaceId: open.id,
    title: "Open stuck task",
    statusId: openDoing.id,
  });
  const closedStuck = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} stuck`,
    statusId: closedDoing.id,
  });
  const movedFromClosedToOpen = core.createItem({
    spaceId: closed.id,
    title: `Originally ${CANARY} item`,
    description: `Original ${CANARY} body`,
    statusId: closedTodo.id,
    labelIds: [closedLabel.id],
    cycleId: closedCycle.id,
  });
  core.updateItem(movedFromClosedToOpen.id, {
    title: "Moved cleanly to Open",
    description: "Public notes after move",
    spaceId: open.id,
  });

  // Move to current day: Dec 24, 2026
  nowRef.current = new Date("2026-12-24T12:00:00");

  // Files on disk
  const openFile = addFile(core, {
    name: "open-doc.txt",
    content: Buffer.from("open public file"),
  });
  const closedFile = addFile(core, {
    name: `${CANARY}-secret.txt`,
    content: Buffer.from(`secret ${CANARY} file bytes`),
  });
  const personalFile = addFile(core, {
    name: `${PERSONAL_CANARY}-secret.txt`,
    content: Buffer.from(`personal ${PERSONAL_CANARY} file bytes`),
  });
  const trashedFile = addFile(core, {
    name: `${CANARY}-trash.txt`,
    content: Buffer.from(`trashed ${CANARY} file bytes`),
  });
  const oldRevFile = addFile(core, {
    name: `${CANARY}-oldrev.txt`,
    content: Buffer.from(`oldrev ${CANARY} file bytes`),
  });
  const localUploadPath = join(openRepoDir, "agent-upload.txt");
  writeFileSync(localUploadPath, "safe agent upload");

  // Open Space items
  const openItem = core.createItem({
    spaceId: open.id,
    title: "Open flagship task",
    description: `Open task notes ![o](${openFile.address})`,
    statusId: openTodo.id,
    priority: "high",
    labelIds: [openLabel.id, globalLabel.id],
    cycleId: openCycle.id,
    fields: { [openField.key]: "open value" },
    scheduledFor: "2026-12-24",
    dueAt: "2026-12-25T23:59:59.000Z",
    waitingOn: "me",
    waitingNote: "Open question",
  });
  core.createItemComment({ itemId: openItem.id, body: "Open progress note", kind: "note" });
  const openRepeating = core.createItem({
    spaceId: open.id,
    title: "Open weekly sync",
    scheduledFor: "2026-12-24",
    repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
  });
  const openDone = core.createItem({
    spaceId: open.id,
    title: "Open completed task",
    statusId: openTodo.id,
  });
  core.updateItem(openDone.id, { completedAt: "2026-12-24T11:00:00" });
  core.logManualFocusSession({
    itemId: openDone.id,
    actualMinutes: 25,
    dateKey: "2026-12-24",
    note: "Open focus note",
  });

  // Closed Space items of every kind
  const closedItem = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} primary`,
    description: `Closed ${CANARY} notes ![z](${closedFile.address})`,
    statusId: closedTodo.id,
    priority: "urgent",
    labelIds: [closedLabel.id, globalLabel.id],
    cycleId: closedCycle.id,
    fields: { [closedTextField.key]: `${CANARY} custom value` },
    scheduledFor: "2026-12-24",
    dueAt: "2026-12-25T23:59:59.000Z",
    waitingOn: "me",
    waitingNote: `Needs ${CANARY} decision`,
    externalRef: `${CANARY}-ext`,
    source: "agent",
  });
  core.createItemComment({ itemId: closedItem.id, body: `Closed ${CANARY} comment`, kind: "note" });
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
  const closedRollover = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} rollover`,
    scheduledFor: "2026-12-22",
  });
  const closedOverdue = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} overdue`,
    dueAt: "2026-12-20T23:59:59.000Z",
  });
  const closedOther = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} waiting other`,
    waitingOn: "other",
    waitingNote: `Alex: ${CANARY} quote`,
  });
  const closedDone = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} done`,
    statusId: closedTodo.id,
    estimatedMinutes: 30,
  });
  core.updateItem(closedDone.id, { completedAt: "2026-12-24T10:30:00" });
  const closedArchived = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} archived`,
  });
  core.updateItem(closedArchived.id, { archivedAt: "2026-12-24T10:45:00" });
  const closedTrashed = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} trashed`,
    description: `Trash file ![t](${trashedFile.address})`,
  });
  core.deleteItem(closedTrashed.id);

  // Closed item with T3 chat, unread human answer, and waiting T3 reply
  const closedWithAgent = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} with agent`,
    waitingOn: "me",
    waitingNote: `Question ${CANARY}?`,
  });
  core.handoffItemToAgent(
    { itemId: closedWithAgent.id, instructions: `Work on ${CANARY}` },
    { threadId: `t3:closed-${CANARY}` },
  );
  core.createItemComment(
    { itemId: closedWithAgent.id, kind: "answer", body: `Answer ${CANARY}` },
    { threadId: `t3-waits:closed-${CANARY}` },
  );
  const closedApproved = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} approved`,
    waitingOn: "me",
    waitingNote: `Ready to check: ${CANARY}`,
  });
  core.replyToItem({
    itemId: closedApproved.id,
    body: `Looks good ${CANARY}`,
    handback: "complete",
    kind: "approved",
  });

  // Open item blocked by closed item, plus closed item blocked by open item (tests `blocking` filter)
  const openBlockedByClosed = core.createItem({
    spaceId: open.id,
    title: "Open blocked by closed",
    statusId: openTodo.id,
  });
  core.updateItem(openBlockedByClosed.id, { blockedByIds: [closedItem.id] });
  const closedBlockedByOpen = core.createItem({
    spaceId: closed.id,
    title: `Closed ${CANARY} blocked by open`,
    blockedByIds: [openItem.id],
  });

  // Focus sessions: completed AND currently running on Closed Space item!
  core.logManualFocusSession({
    itemId: closedDone.id,
    actualMinutes: 50,
    dateKey: "2026-12-24",
    note: `Completed ${CANARY} focus`,
  });
  const closedActiveFocus = core.startFocusSession({
    itemId: closedItem.id,
    label: `Running ${CANARY} focus`,
    plannedMinutes: 25,
  });

  // Personal (No Space) entities with PERSONAL_CANARY ("timbuktu")
  const personalIntake = core.createItem({
    title: `Intake ${PERSONAL_CANARY}`,
    description: `Intake ${PERSONAL_CANARY} body`,
  });
  const personalItem = core.createItem({
    title: `Personal ${PERSONAL_CANARY} task`,
    description: `Personal ${PERSONAL_CANARY} notes ![p](${personalFile.address})`,
    scheduledFor: "2026-12-24",
    dueAt: "2026-12-25T23:59:59.000Z",
    waitingOn: "me",
    waitingNote: `Personal ${PERSONAL_CANARY} question`,
  });
  core.createItemComment({
    itemId: personalItem.id,
    body: `Personal ${PERSONAL_CANARY} comment`,
    kind: "note",
  });
  const personalRepeating = core.createItem({
    title: `Personal ${PERSONAL_CANARY} repeating`,
    scheduledFor: "2026-12-24",
    repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
  });
  const personalDone = core.createItem({
    title: `Personal ${PERSONAL_CANARY} done`,
  });
  core.updateItem(personalDone.id, { completedAt: "2026-12-24T11:15:00" });
  core.logManualFocusSession({
    itemId: personalDone.id,
    actualMinutes: 15,
    dateKey: "2026-12-24",
    note: `Personal ${PERSONAL_CANARY} focus`,
  });
  const personalTrashed = core.createItem({
    title: `Personal ${PERSONAL_CANARY} trashed`,
  });
  core.deleteItem(personalTrashed.id);

  // Pages, daily logs, revisions, wiki links, item mentions
  const closedHiddenTargetPage = core.createPage({
    spaceId: closed.id,
    title: "Closed Outgoing Target",
    contentMd: `Target ${CANARY} content`,
    linkedItemId: openItem.id,
  });
  const openPage = core.createPage({
    spaceId: open.id,
    title: "Open Guide",
    contentMd: `Open guide linking [[Shared Title]] and [[Closed Outgoing Target]] and [work](b4work://item/${openItem.id}) and \`task:${closedItem.id.slice(0, 8)}\`.`,
  });
  const openSharedPage = core.createPage({
    spaceId: open.id,
    title: "Shared Title",
    contentMd: `Open shared page referencing [[Open Guide]] and [work](b4work://item/${openItem.id}) and \`task:${closedItem.id.slice(0, 8)}\`.`,
  });
  const closedPage = core.createPage({
    spaceId: closed.id,
    title: `Closed ${CANARY} Page`,
    contentMd: `Old ${CANARY} revision ![old](${oldRevFile.address}) referencing [[Open Guide]] and [x](b4work://item/${openItem.id}).`,
    linkedItemId: closedItem.id,
  });
  core.updatePage(closedPage.id, {
    contentMd: `Current ${CANARY} page referencing [[Open Guide]] and [x](b4work://item/${openItem.id}).`,
  });
  const closedDailyLog = core.upsertDailyLog({
    spaceId: closed.id,
    dateKey: "2026-12-24",
    contentMd: `Closed ${CANARY} daily log`,
  });
  nowRef.current = new Date("2026-12-24T12:05:00");
  const closedSharedPage = core.createPage({
    spaceId: closed.id,
    title: "Shared Title",
    contentMd: `Closed ${CANARY} duplicate page`,
  });
  const personalPage = core.createPage({
    title: `Personal ${PERSONAL_CANARY} Page`,
    contentMd: `Personal ${PERSONAL_CANARY} page text`,
  });
  core.updatePage(personalPage.id, {
    contentMd: `Personal ${PERSONAL_CANARY} updated text`,
  });
  const personalDailyLog = core.upsertDailyLog({
    dateKey: "2026-12-24",
    contentMd: `Personal ${PERSONAL_CANARY} daily log`,
  });
  // Weekly review page (global / No Space, authored with personal canary only)
  core.createPage({
    spaceId: null,
    kind: "doc",
    title: "Weekly review · Dec 21 – 27, 2026",
    contentMd: `<!-- b4work:weekly-summary:start 2026-12-21 -->\nWeekly ${PERSONAL_CANARY} summary\n<!-- b4work:weekly-summary:end -->\n\n## Notes\n- ${PERSONAL_CANARY} reflection`,
  });

  // Habits & entries
  const openHabit = core.createHabit({ spaceId: open.id, title: "Open Habit", targetPerWeek: 5 });
  core.logHabit({ habitId: openHabit.id, dateKey: "2026-12-24", completed: true });
  const closedHabit = core.createHabit({
    spaceId: closed.id,
    title: `Closed ${CANARY} Habit`,
    description: `Habit ${CANARY} desc`,
    targetPerWeek: 5,
  });
  core.logHabit({
    habitId: closedHabit.id,
    dateKey: "2026-12-24",
    completed: true,
    note: `Habit ${CANARY} note`,
  });
  const closedTrashedHabit = core.createHabit({
    spaceId: closed.id,
    title: `Closed ${CANARY} trashed habit`,
  });
  core.deleteHabit(closedTrashedHabit.id);
  const personalHabit = core.createHabit({
    title: `Personal ${PERSONAL_CANARY} Habit`,
    targetPerWeek: 5,
  });
  core.logHabit({
    habitId: personalHabit.id,
    dateKey: "2026-12-24",
    completed: true,
    note: `Personal ${PERSONAL_CANARY} habit note`,
  });

  // Standing orders (rules)
  core.createStandingOrder({
    name: `Closed ${CANARY} rule`,
    commandId: "items.create",
    spaceId: closed.id,
    enabled: true,
    maxPerHour: 10,
  });

  // Smart views: open, closed space, closed label, No Space, cross-Space
  const openView = core.createSmartView({
    name: "Open Space View",
    filter: {
      spaceId: open.id,
      blockedState: "all",
      dueWindow: "any",
      includeCompleted: false,
    },
  });
  const closedSpaceView = core.createSmartView({
    name: `Closed ${CANARY} Space View`,
    filter: {
      spaceId: closed.id,
      blockedState: "all",
      dueWindow: "any",
      includeCompleted: false,
    },
  });
  const closedLabelView = core.createSmartView({
    name: `Closed ${CANARY} Label View`,
    filter: {
      labelId: closedLabel.id,
      blockedState: "all",
      dueWindow: "any",
      includeCompleted: false,
    },
  });
  const closedListView = core.createSmartView({
    name: `Closed ${CANARY} List View`,
    filter: {
      listIds: [closedList.id],
      blockedState: "all",
      dueWindow: "any",
      includeCompleted: false,
    },
  });
  const personalView = core.createSmartView({
    name: `Personal ${PERSONAL_CANARY} No-Space View`,
    filter: {
      spaceId: null,
      blockedState: "all",
      dueWindow: "any",
      includeCompleted: false,
    },
  });
  const mixedSpaceView = core.createSmartView({
    name: `Mixed ${CANARY} Multi-Space View`,
    filter: {
      spaceIds: [open.id, closed.id],
      blockedState: "all",
      dueWindow: "any",
      includeCompleted: false,
    },
  });
  const crossSpaceView = core.createSmartView({
    name: "Shared cross-space view",
    filter: {
      blockedState: "all",
      dueWindow: "any",
      includeCompleted: false,
    },
  });

  // Pins across Open, Closed, and Personal
  core.togglePin({ entityType: "item", id: openItem.id });
  core.togglePin({ entityType: "item", id: closedItem.id });
  core.togglePin({ entityType: "page", id: closedPage.id });
  core.togglePin({ entityType: "smart_view", id: closedSpaceView.id });
  core.togglePin({ entityType: "smart_view", id: closedLabelView.id });
  core.togglePin({ entityType: "smart_view", id: closedListView.id });
  core.togglePin({ entityType: "item", id: personalItem.id });
  core.togglePin({ entityType: "page", id: personalPage.id });
  core.togglePin({ entityType: "smart_view", id: personalView.id });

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
  core.createPage({
    spaceId: archivedClosed.id,
    title: `Archived closed ${CANARY} page`,
    contentMd: `Archived closed ${CANARY} text`,
  });
  core.updateSpace(archivedClosed.id, { archivedAt: "2026-12-20T10:00:00.000Z" });

  // Proposals (pending, rejected, failed, multi-Space bulk, multi-Space plan, and basedOn)
  const openProposal = core.createProposal({
    spaceId: open.id,
    kind: "action",
    commandId: "items.delete",
    title: "Delete open item",
    payload: { id: openItem.id },
  });
  const closedProposal = core.createProposal({
    spaceId: closed.id,
    kind: "action",
    commandId: "items.delete",
    title: `Pending ${CANARY} proposal`,
    payload: { id: closedItem.id },
  });
  const closedRejectedProposal = core.createProposal({
    spaceId: closed.id,
    kind: "action",
    commandId: "items.update",
    title: `Rejected ${CANARY} proposal`,
    payload: { id: closedItem.id, priority: "low" },
  });
  core.rejectProposal(closedRejectedProposal.id, `Reason ${CANARY}`);
  const multiSpaceProposal = core.createProposal({
    spaceId: null,
    kind: "action",
    commandId: "items.bulk_update",
    title: `Multi-space ${CANARY} bulk proposal ![mp](${multiSpacePropFile.address})`,
    payload: { ids: [openItem.id, closedItem.id], patch: { priority: "high" } },
  });
  const multiSpacePlanProposal = core.createProposal({
    spaceId: null,
    kind: "action",
    commandId: "items.create_plan",
    title: `Multi-space ${CANARY} plan proposal`,
    payload: {
      items: [
        { key: "open-step", spaceId: open.id, title: "Open step" },
        { key: "closed-step", spaceId: closed.id, title: `Closed ${CANARY} step` },
      ],
    },
  });
  const basedOnClosedProposal = core.createProposal({
    spaceId: open.id,
    kind: "action",
    commandId: "items.delete",
    title: `Based-on ${CANARY} proposal`,
    payload: { id: openItem.id },
    basedOnItemId: closedItem.id,
  });
  const personalProposal = core.createProposal({
    spaceId: null,
    kind: "action",
    commandId: "items.delete",
    title: `Pending ${PERSONAL_CANARY} proposal`,
    payload: { id: personalItem.id },
  });
  const personalRejectedProposal = core.createProposal({
    spaceId: null,
    kind: "action",
    commandId: "items.update",
    title: `Rejected ${PERSONAL_CANARY} proposal`,
    payload: { id: personalItem.id, priority: "low" },
  });
  core.rejectProposal(personalRejectedProposal.id, `Reason ${PERSONAL_CANARY}`);

  // Agent batches created before restricting access
  const closedAgentBatchId = "batch-closed-before-off";
  core.updateItem(
    closedItem.id,
    { priority: "high" },
    { actor: { type: "agent", id: "mcp-agent" }, batchId: closedAgentBatchId },
  );
  const personalAgentBatchId = "batch-personal-before-perspace";
  core.updateItem(
    personalItem.id,
    { priority: "high" },
    { actor: { type: "agent", id: "mcp-agent" }, batchId: personalAgentBatchId },
  );

  // Page template (human-only route check)
  core.createUserPageTemplate({
    name: `${CANARY} page template`,
    description: `Template ${CANARY}`,
    contentMd: `Body ${CANARY}`,
  });

  const app = createApp(core, {
    authToken: HUMAN_TOKEN,
    agentToken: AGENT_TOKEN,
    gitRunner: async (cwd, args) => {
      if (args[0] === "rev-parse") return { stdout: `${cwd}\n`, stderr: "", exitCode: 0 };
      if (args[0] === "config") return { stdout: "", stderr: "", exitCode: 1 };
      if (args[0] === "status") {
        const branch = cwd === closedRepoDir ? `branch-${CANARY}` : "main";
        return { stdout: `# branch.head ${branch}\n`, stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });

  return {
    core,
    app,
    filesDir,
    openRepoDir,
    closedRepoDir,
    localUploadPath,
    open,
    closed,
    archivedClosed,
    quietClosed,
    openTodo,
    closedTodo,
    globalLabel,
    openLabel,
    closedLabel,
    openField,
    closedTextField,
    openTemplate,
    closedTemplate,
    openCycle,
    closedCycle,
    openList,
    closedList,
    openOldLater,
    closedOldLater,
    personalOldLater,
    openUntouched,
    closedUntouched,
    personalUntouched,
    openStuck,
    closedStuck,
    movedFromClosedToOpen,
    openItem,
    openRepeating,
    openDone,
    openBlockedByClosed,
    closedBlockedByOpen,
    closedItem,
    closedActiveFocus,
    closedSubtask,
    closedRepeating,
    closedRollover,
    closedOverdue,
    closedOther,
    closedDone,
    closedArchived,
    closedWithAgent,
    closedApproved,
    personalIntake,
    personalItem,
    personalRepeating,
    personalDone,
    openPage,
    openSharedPage,
    closedHiddenTargetPage,
    closedPage,
    closedDailyLog,
    closedSharedPage,
    personalPage,
    personalDailyLog,
    openHabit,
    closedHabit,
    personalHabit,
    openView,
    closedSpaceView,
    closedLabelView,
    closedListView,
    mixedSpaceView,
    personalView,
    crossSpaceView,
    openProposal,
    closedProposal,
    closedRejectedProposal,
    multiSpaceProposal,
    multiSpacePlanProposal,
    basedOnClosedProposal,
    personalProposal,
    personalRejectedProposal,
    closedAgentBatchId,
    personalAgentBatchId,
    files: { openFile, closedFile, personalFile, trashedFile, oldRevFile, multiSpacePropFile },
  };
}

type Env = ReturnType<typeof seedCanaryWorkspace>;

function agentRequest(env: Env, method: string, path: string, body?: unknown) {
  const hasBody = method !== "GET" && method !== "DELETE";
  return env.app.request(path, {
    method,
    headers: { authorization: `Bearer ${AGENT_TOKEN}`, "content-type": "application/json" },
    ...(hasBody ? { body: JSON.stringify(body ?? {}) } : {}),
  });
}

describe("closed-Space & per-Space agent isolation (issue #123)", () => {
  let tempDir: string;
  let nowRef: { current: Date };
  let env: Env;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "b4work-closed-space-iso-"));
    nowRef = { current: new Date("2026-12-24T12:00:00") };
    env = seedCanaryWorkspace(tempDir, nowRef);
  });

  afterEach(() => {
    env.core.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function applyMode(mode: "enabled_one_off" | "per_space" | "disabled") {
    if (mode === "disabled") {
      env.core.setModuleConfig("agents", { globalMode: "disabled" });
      return;
    }
    if (mode === "enabled_one_off") {
      env.core.setModuleConfig("agents", { globalMode: "enabled" });
      env.core.setModuleConfig("agents", { spaceId: env.open.id, enabled: true });
      env.core.setModuleConfig("agents", { spaceId: env.closed.id, enabled: false });
      env.core.setModuleConfig("agents", { spaceId: env.archivedClosed.id, enabled: false });
      env.core.setModuleConfig("agents", { spaceId: env.quietClosed.id, enabled: false });
      return;
    }
    env.core.setModuleConfig("agents", { globalMode: "per_space" });
    env.core.setModuleConfig("agents", { spaceId: env.open.id, enabled: true });
    env.core.setModuleConfig("agents", { spaceId: env.closed.id, enabled: false });
    env.core.setModuleConfig("agents", { spaceId: env.archivedClosed.id, enabled: false });
    env.core.setModuleConfig("agents", { spaceId: env.quietClosed.id, enabled: false });
  }

  function buildReadProbes(): Record<
    string,
    Array<{
      path: string;
      expectClosedRefusal?: boolean;
      expectGenericClosedRefusal?: boolean;
      expectHiddenIdRefusal?: boolean;
      expectNoSpaceRefusalInPerSpace?: boolean;
      expectPersonalClosedInPerSpace?: boolean;
      expectHiddenIdRefusalInPerSpace?: boolean;
      expectFileRefusal?: boolean;
      expectFileRefusalInPerSpace?: boolean;
    }>
  > {
    return {
      "GET /api/health": [{ path: "/api/health" }],
      "GET /api/bootstrap": [
        { path: "/api/bootstrap" },
        { path: "/api/bootstrap?date=2026-12-24" },
      ],
      "GET /api/today": [{ path: "/api/today" }, { path: "/api/today?date=2026-12-24" }],
      "GET /api/weekly-review": [
        { path: "/api/weekly-review?week=this&date=2026-12-24" },
        { path: "/api/weekly-review?week=last&date=2026-12-24" },
        { path: "/api/weekly-review?weekStart=2026-12-14" },
      ],
      "GET /api/spaces": [
        { path: "/api/spaces" },
        { path: "/api/spaces?archived=true" },
        { path: "/api/spaces?name=Closed" },
        { path: `/api/spaces?name=${env.closed.slug}` },
        { path: `/api/spaces?name=${env.closed.id.slice(0, 8)}` },
        { path: `/api/spaces?archived=true&name=${env.archivedClosed.id.slice(0, 8)}` },
      ],
      "GET /api/spaces/:id/overview": [
        { path: `/api/spaces/${env.open.id}/overview` },
        { path: `/api/spaces/${env.closed.id}/overview`, expectClosedRefusal: true },
        { path: `/api/spaces/${env.closed.slug}/overview`, expectClosedRefusal: true },
      ],
      "GET /api/spaces/:id/repo": [
        { path: `/api/spaces/${env.open.id}/repo` },
        { path: `/api/spaces/${env.closed.id}/repo`, expectClosedRefusal: true },
      ],
      "GET /api/spaces/:spaceId/lists": [
        { path: `/api/spaces/${env.open.id}/lists` },
        { path: `/api/spaces/${env.open.id}/lists?includeArchived=true` },
        { path: `/api/spaces/${env.closed.id}/lists`, expectClosedRefusal: true },
      ],
      "GET /api/cycles": [
        { path: "/api/cycles?includeCompleted=true" },
        { path: `/api/cycles?spaceId=${env.open.id}&includeCompleted=true` },
        { path: `/api/cycles?spaceId=${env.closed.id}`, expectClosedRefusal: true },
      ],
      "GET /api/labels": [
        { path: "/api/labels?includeCounts=true" },
        { path: `/api/labels?spaceId=${env.open.id}&includeGlobal=true` },
        { path: "/api/labels?spaceId=null" },
        { path: `/api/labels?spaceId=${env.closed.id}`, expectClosedRefusal: true },
      ],
      "GET /api/items": [
        { path: "/api/items?includeCompleted=true&includeArchived=true&includeCounts=true" },
        {
          path: `/api/items?idPrefix=${env.closedItem.id.slice(0, 8)}&includeCompleted=true&includeArchived=true`,
        },
        {
          path: `/api/items?idPrefix=${env.personalItem.id.slice(0, 8)}&includeCompleted=true&includeArchived=true`,
        },
        { path: `/api/items?titleContains=${CANARY}&includeCompleted=true&includeArchived=true` },
        {
          path: `/api/items?labelId=${env.closedLabel.id}&includeCompleted=true&includeArchived=true`,
        },
        {
          path: `/api/items?statusId=${env.closedTodo.id}&includeCompleted=true&includeArchived=true`,
        },
        { path: `/api/items?spaceId=${env.closed.id}`, expectClosedRefusal: true },
        {
          path: `/api/items?spaceId=${env.open.id},${env.closed.id}`,
          expectClosedRefusal: true,
        },
        {
          path: `/api/items?spaceId=${env.open.id},null`,
          expectNoSpaceRefusalInPerSpace: true,
        },
        {
          path: "/api/items?noLabel=true&planned=none&dueWindow=overdue,next_7d&estimate=none&includeCompleted=true",
        },
        { path: `/api/items?parentId=${env.closedItem.id}`, expectClosedRefusal: true },
        { path: `/api/items?listId=${env.closedList.id}`, expectClosedRefusal: true },
        { path: `/api/items?cycleId=${env.closedCycle.id}`, expectClosedRefusal: true },
        { path: "/api/items?spaceId=null", expectNoSpaceRefusalInPerSpace: true },
      ],
      "GET /api/items/:id": [
        { path: `/api/items/${env.openItem.id}` },
        { path: `/api/items/${env.openBlockedByClosed.id}` },
        { path: `/api/items/${env.closedItem.id}`, expectClosedRefusal: true },
        { path: `/api/items/${env.closedSubtask.id}`, expectClosedRefusal: true },
        { path: `/api/items/${env.personalItem.id}`, expectPersonalClosedInPerSpace: true },
      ],
      "GET /api/items/:id/backlinks": [
        { path: `/api/items/${env.openItem.id}/backlinks` },
        { path: `/api/items/${env.closedItem.id}/backlinks`, expectClosedRefusal: true },
        {
          path: `/api/items/${env.personalItem.id}/backlinks`,
          expectPersonalClosedInPerSpace: true,
        },
      ],
      "GET /api/items/:id/timeline": [
        { path: `/api/items/${env.openItem.id}/timeline` },
        { path: `/api/items/${env.movedFromClosedToOpen.id}/timeline` },
        { path: `/api/items/${env.openBlockedByClosed.id}/timeline` },
        { path: `/api/items/${env.closedItem.id}/timeline`, expectClosedRefusal: true },
        {
          path: `/api/items/${env.personalItem.id}/timeline`,
          expectPersonalClosedInPerSpace: true,
        },
      ],
      "GET /api/focus/item/:itemId": [
        { path: `/api/focus/item/${env.openDone.id}` },
        { path: `/api/focus/item/${env.closedDone.id}`, expectClosedRefusal: true },
        { path: `/api/focus/item/${env.personalDone.id}`, expectPersonalClosedInPerSpace: true },
      ],
      "GET /api/pages": [
        { path: "/api/pages?includeContent=true" },
        { path: `/api/pages?q=${CANARY}&includeContent=true` },
        {
          path: `/api/pages?idPrefix=${env.closedPage.id.slice(0, 8)}&includeContent=true`,
        },
        {
          path: `/api/pages?spaceId=${env.closed.id}&includeContent=true`,
          expectClosedRefusal: true,
        },
        { path: `/api/pages?linkedItemId=${env.closedItem.id}`, expectClosedRefusal: true },
        {
          path: "/api/pages?spaceId=null&includeContent=true",
          expectNoSpaceRefusalInPerSpace: true,
        },
      ],
      "GET /api/pages/:id/backlinks": [
        { path: `/api/pages/${env.openPage.id}/backlinks` },
        { path: `/api/pages/${env.openSharedPage.id}/backlinks` },
        { path: `/api/pages/${env.closedPage.id}/backlinks`, expectClosedRefusal: true },
        {
          path: `/api/pages/${env.personalPage.id}/backlinks`,
          expectPersonalClosedInPerSpace: true,
        },
      ],
      "GET /api/habits": [
        { path: "/api/habits?from=2026-12-21&to=2026-12-27" },
        { path: `/api/habits?spaceId=${env.closed.id}`, expectClosedRefusal: true },
        {
          path: `/api/habits?match=${encodeURIComponent(env.closedHabit.title)}`,
          expectHiddenIdRefusal: true,
        },
        {
          path: `/api/habits?match=${env.closedHabit.id.slice(0, 8)}`,
          expectHiddenIdRefusal: true,
        },
        { path: "/api/habits?spaceId=null", expectNoSpaceRefusalInPerSpace: true },
        {
          path: `/api/habits?match=${encodeURIComponent(env.personalHabit.title)}`,
          expectHiddenIdRefusalInPerSpace: true,
        },
      ],
      "GET /api/smart-views": [{ path: "/api/smart-views" }],
      "GET /api/smart-views/:id/items": [
        { path: "/api/smart-views/builtin:high_priority/items?date=2026-12-24" },
        { path: "/api/smart-views/builtin:started/items?date=2026-12-24" },
        { path: "/api/smart-views/builtin:no_day/items?date=2026-12-24" },
        { path: "/api/smart-views/builtin:overdue/items?date=2026-12-24" },
        { path: "/api/smart-views/builtin:due_soon/items?date=2026-12-24" },
        { path: "/api/smart-views/builtin:blocked/items?date=2026-12-24" },
        { path: "/api/smart-views/builtin:with_agents/items?date=2026-12-24" },
        { path: "/api/smart-views/builtin:waiting_other/items?date=2026-12-24" },
        { path: "/api/smart-views/builtin:untouched/items?date=2026-12-24" },
        { path: "/api/smart-views/builtin:archived/items?date=2026-12-24" },
        { path: `/api/smart-views/${env.crossSpaceView.id}/items?date=2026-12-24` },
        { path: `/api/smart-views/${env.closedSpaceView.id}/items`, expectClosedRefusal: true },
        { path: `/api/smart-views/${env.closedLabelView.id}/items`, expectClosedRefusal: true },
        { path: `/api/smart-views/${env.closedListView.id}/items`, expectClosedRefusal: true },
        { path: `/api/smart-views/${env.mixedSpaceView.id}/items`, expectClosedRefusal: true },
        {
          path: `/api/smart-views/${env.personalView.id}/items`,
          expectNoSpaceRefusalInPerSpace: true,
        },
      ],
      "GET /api/search": [
        { path: `/api/search?q=${CANARY}&includeArchived=true&includeTrashCount=true` },
        { path: `/api/search?q=${PERSONAL_CANARY}&includeArchived=true&includeTrashCount=true` },
        {
          path: `/api/search?q=${encodeURIComponent(`in:closed ${CANARY}`)}&includeArchived=true`,
        },
        {
          path: `/api/search?q=${encodeURIComponent("is:done planned:none label:none")}&includeArchived=true`,
        },
        {
          path: `/api/search?q=${env.closedItem.id.slice(0, 8)}&includeArchived=true&includeTrashCount=true`,
        },
        { path: `/api/search?q=${env.closedPage.id.slice(0, 8)}&includeTrashCount=true` },
        { path: `/api/search?q=${CANARY}&entityType=page&includeTrashCount=true` },
        {
          path: `/api/search?q=${CANARY}&entityType=item&includeArchived=true&includeTrashCount=true`,
        },
        { path: `/api/search?q=&labelId=${env.closedLabel.id}&includeArchived=true` },
        { path: `/api/search?q=${CANARY}&spaceId=${env.closed.id}`, expectClosedRefusal: true },
        {
          path: `/api/search?q=${CANARY}&listId=${env.closedList.id}`,
          expectClosedRefusal: true,
        },
        {
          path: `/api/search?q=${CANARY}&spaceId=${env.open.id},${env.closed.id}`,
          expectClosedRefusal: true,
        },
        {
          path: `/api/search?q=${PERSONAL_CANARY}&spaceId=null`,
          expectNoSpaceRefusalInPerSpace: true,
        },
        {
          path: `/api/search?q=${PERSONAL_CANARY}&spaceId=${env.open.id},null`,
          expectNoSpaceRefusalInPerSpace: true,
        },
      ],
      "GET /api/proposals": [
        { path: "/api/proposals?status=all" },
        { path: "/api/proposals?status=pending" },
        { path: "/api/proposals?status=rejected" },
        { path: `/api/proposals?spaceId=${env.closed.id}`, expectClosedRefusal: true },
        { path: `/api/proposals?itemId=${env.closedItem.id}`, expectClosedRefusal: true },
        { path: `/api/proposals?pageId=${env.closedPage.id}`, expectClosedRefusal: true },
        { path: "/api/proposals?spaceId=null", expectNoSpaceRefusalInPerSpace: true },
        {
          path: `/api/proposals?itemId=${env.personalItem.id}`,
          expectPersonalClosedInPerSpace: true,
        },
        {
          path: `/api/proposals?pageId=${env.personalPage.id}`,
          expectPersonalClosedInPerSpace: true,
        },
      ],
      "GET /files/:id/:name": [
        { path: env.files.openFile.address },
        { path: env.files.closedFile.address, expectFileRefusal: true },
        { path: env.files.multiSpacePropFile.address, expectFileRefusal: true },
        { path: env.files.trashedFile.address, expectFileRefusal: true },
        { path: env.files.oldRevFile.address, expectFileRefusal: true },
        { path: env.files.personalFile.address, expectFileRefusalInPerSpace: true },
      ],
    };
  }

  it.each([
    ["enabled with Closed Space off", "enabled_one_off" as const],
    ["per_space with Open Space on (Closed & No-Space closed)", "per_space" as const],
    ["globally disabled", "disabled" as const],
  ])(
    "HTTP read canary sweep (%s) covers every AGENT_ROUTES GET and human-only read with zero leakage",
    async (_label, mode) => {
      applyMode(mode);
      const probesByRoute = buildReadProbes();

      // Completeness guard: EVERY GET route in AGENT_ROUTES MUST have test probes (no forgotten routes!)
      const agentGetRoutes = [...AGENT_ROUTES].filter((r) => r.startsWith("GET ")).sort();
      expect(Object.keys(probesByRoute).sort()).toEqual(agentGetRoutes);

      for (const [routeKey, probes] of Object.entries(probesByRoute)) {
        for (const probe of probes) {
          const res = await agentRequest(env, "GET", probe.path);
          const body = await res.text();
          // `/api/search` echoes the caller's own `q` parameter as `{ query, results, ... }`;
          // inspect everything except that echoed query string for canary leakage.
          const bodyToScan =
            routeKey === "GET /api/search" && res.status === 200
              ? (() => {
                  const { query: _echoed, ...rest } = JSON.parse(body) as Record<string, unknown>;
                  return JSON.stringify(rest);
                })()
              : body;
          const lower = bodyToScan.toLowerCase();

          // Canary MUST NEVER appear anywhere in ANY response (200, 403, or 404)!
          expect(lower, `${mode} ${routeKey} -> ${probe.path}`).not.toContain(CANARY);
          if (mode !== "enabled_one_off") {
            expect(lower, `${mode} ${routeKey} -> ${probe.path}`).not.toContain(PERSONAL_CANARY);
          }

          if (mode === "disabled") {
            if (routeKey === "GET /api/health") {
              expect(res.status, probe.path).toBe(200);
              expect(
                (JSON.parse(body) as { nonDisabledModules: string[] }).nonDisabledModules,
              ).not.toContain("agents");
            } else {
              expect(res.status, probe.path).toBe(403);
              expect(JSON.parse(body), probe.path).toMatchObject({
                code: "MODULE_DISABLED",
                error: "Agents are switched off in B4Work.",
              });
            }
            continue;
          }

          if (probe.expectClosedRefusal) {
            expect(res.status, `${mode} ${probe.path}`).toBe(403);
            expect(JSON.parse(body), `${mode} ${probe.path}`).toMatchObject({
              code: "MODULE_DISABLED",
              error: "Agents are switched off in Closed.",
            });
          } else if (probe.expectGenericClosedRefusal) {
            expect(res.status, `${mode} ${probe.path}`).toBe(403);
            expect(JSON.parse(body), `${mode} ${probe.path}`).toMatchObject({
              code: "MODULE_DISABLED",
              error: "Agents are switched off in this Space.",
            });
          } else if (probe.expectHiddenIdRefusal) {
            expect(res.status, `${mode} ${probe.path}`).toBe(403);
            const parsedErr = JSON.parse(body) as {
              code?: string;
              error?: string;
              details?: { spaceId?: string | null };
            };
            expect(parsedErr.code, `${mode} ${probe.path}`).toBe("MODULE_DISABLED");
            expect(parsedErr.error, `${mode} ${probe.path}`).toContain("Agents are switched off");
            expect(parsedErr.details?.spaceId ?? null, `${mode} ${probe.path}`).toBeNull();
            expect(body, `${mode} ${probe.path}`).not.toContain("Closed");
            expect(body, `${mode} ${probe.path}`).not.toContain(env.closed.id);
          } else if (probe.expectNoSpaceRefusalInPerSpace && mode === "per_space") {
            expect(res.status, `${mode} ${probe.path}`).toBe(403);
            expect(JSON.parse(body), `${mode} ${probe.path}`).toMatchObject({
              code: "MODULE_DISABLED",
              error: "Agents are only turned on in chosen Spaces, not outside of Spaces.",
            });
          } else if (probe.expectPersonalClosedInPerSpace && mode === "per_space") {
            expect(res.status, `${mode} ${probe.path}`).toBe(403);
            expect(JSON.parse(body), `${mode} ${probe.path}`).toMatchObject({
              code: "MODULE_DISABLED",
              error: "Agents are switched off in Personal.",
            });
          } else if (probe.expectHiddenIdRefusalInPerSpace && mode === "per_space") {
            expect(res.status, `${mode} ${probe.path}`).toBe(403);
            const parsedErr = JSON.parse(body) as {
              code?: string;
              error?: string;
              details?: { spaceId?: string | null };
            };
            expect(parsedErr.code, `${mode} ${probe.path}`).toBe("MODULE_DISABLED");
            expect(parsedErr.error, `${mode} ${probe.path}`).toContain("Agents are switched off");
            expect(parsedErr.details?.spaceId ?? null, `${mode} ${probe.path}`).toBeNull();
          } else if (
            probe.expectFileRefusal ||
            (probe.expectFileRefusalInPerSpace && mode === "per_space")
          ) {
            expect(res.status, `${mode} ${probe.path}`).toBe(403);
            expect(JSON.parse(body), `${mode} ${probe.path}`).toMatchObject({
              code: "MODULE_DISABLED",
              error: "Agents can't read this file.",
            });
            expect(body).not.toContain("Closed");
          } else {
            expect(res.status, `${mode} ${probe.path}`).toBe(200);
            // No closed Space ID or closed entity IDs leak in any 200 answer
            for (const hiddenId of [
              env.closed.id,
              env.archivedClosed.id,
              env.quietClosed.id,
              env.closedItem.id,
              env.closedBlockedByOpen.id,
              env.closedPage.id,
              env.closedHiddenTargetPage.id,
              env.closedHabit.id,
              env.closedCycle.id,
              env.closedLabel.id,
              env.closedSpaceView.id,
              env.closedLabelView.id,
              env.mixedSpaceView.id,
              env.closedProposal.id,
              env.multiSpaceProposal.id,
              env.multiSpacePlanProposal.id,
              env.basedOnClosedProposal.id,
            ]) {
              expect(body, `${mode} ${probe.path} leaked ${hiddenId}`).not.toContain(hiddenId);
            }
            if (mode === "per_space") {
              for (const personalId of [
                env.personalItem.id,
                env.personalIntake.id,
                env.personalPage.id,
                env.personalHabit.id,
                env.personalView.id,
                env.personalProposal.id,
              ]) {
                expect(body, `${mode} ${probe.path} leaked ${personalId}`).not.toContain(
                  personalId,
                );
              }
            }
          }
        }
      }

      // Verify expected visibility invariants for shared/global entities & live Open Space data
      if (mode === "per_space") {
        const labelsJson = (await (
          await agentRequest(env, "GET", "/api/labels?includeCounts=true")
        ).json()) as {
          labels: Array<{ name: string; totalCount?: number }>;
        };
        expect(labelsJson.labels.map((l) => l.name)).toContain("shared-global-label");
        expect(labelsJson.labels.every((l) => l.totalCount === undefined)).toBe(true);

        const viewsJson = (await (await agentRequest(env, "GET", "/api/smart-views")).json()) as {
          smartViews: Array<{ name: string }>;
        };
        expect(viewsJson.smartViews.map((v) => v.name)).toContain("Shared cross-space view");
        expect(viewsJson.smartViews.map((v) => v.name)).not.toContain(env.personalView.name);
      } else if (mode === "enabled_one_off") {
        // Personal items still show in enabled mode when only Closed Space is switched off
        const personalSearch = await (
          await agentRequest(env, "GET", `/api/search?q=${PERSONAL_CANARY}`)
        ).text();
        expect(personalSearch.toLowerCase()).toContain(PERSONAL_CANARY);
      }

      // Every human-only read endpoint (metrics, evening draft, graph, revisions, events, history,
      // trash, batches, focus, habit history, templates, standing orders, deleted fields, export,
      // calendar, stream, etc.) MUST refuse with 403 and ZERO canary leakage!
      const humanOnlyReads = [
        "/api/metrics?days=14&date=2026-12-24",
        `/api/metrics?from=2026-01-01&to=2026-12-31&spaceId=${env.closed.id}`,
        "/api/metrics/sessions.csv?from=2026-01-01&to=2026-12-31",
        `/api/metrics/sessions.csv?from=2026-01-01&to=2026-12-31&spaceId=${env.closed.id}`,
        "/api/today/evening-draft?date=2026-12-24",
        "/api/pages/graph",
        `/api/pages/${env.closedPage.id}/revisions`,
        `/api/pages/${env.closedPage.id}`,
        "/api/events?limit=100",
        "/api/history?limit=100",
        "/api/trash",
        "/api/batches",
        `/api/batches/${env.closedAgentBatchId}/undo-preview`,
        "/api/focus?date=2026-12-24",
        `/api/habits/${env.closedHabit.id}/history`,
        `/api/habits/${env.closedHabit.id}/notes`,
        `/api/spaces/${env.closed.id}/item-templates`,
        `/api/spaces/${env.closed.id}/archive-done/preview?statusId=${env.closedTodo.id}&olderThan=all`,
        `/api/spaces/${env.closed.id}/fields/deleted`,
        `/api/spaces/${env.closed.id}/cycles`,
        `/api/spaces/${env.closed.id}/delete-info`,
        "/api/page-templates",
        "/api/standing-orders",
        `/api/proposals/${env.closedProposal.id}`,
        `/api/search/results?ids=${env.closedItem.id}`,
        "/api/export?format=json",
        "/api/export?format=markdown",
        "/api/files/storage",
        "/api/backups",
        "/api/backups/offsite",
        "/api/auth/settings",
        "/api/reminders/settings",
        "/api/settings/daily-capacity",
        "/api/about",
        "/api/calendar.ics?summaryOnly=false",
        "/api/stream",
      ];
      for (const path of humanOnlyReads) {
        const res = await agentRequest(env, "GET", path);
        expect(res.status, `${mode} human-only ${path}`).toBe(403);
        const text = (await res.text()).toLowerCase();
        expect(text, `${mode} human-only ${path}`).not.toContain(CANARY);
        expect(text, `${mode} human-only ${path}`).not.toContain(PERSONAL_CANARY);
      }
    },
  );

  it.each([
    ["enabled with Closed Space off", "enabled_one_off" as const],
    ["per_space with Open Space on (Closed & No-Space closed)", "per_space" as const],
    ["globally disabled", "disabled" as const],
  ])(
    "HTTP write & proposal sweep (%s) covers every AGENT_COMMAND_IDS and mutating route with 403 and zero table changes",
    async (_label, mode) => {
      applyMode(mode);

      type WriteCase = {
        name: string;
        method: "POST";
        path: string;
        body: unknown;
        expectedError: string;
        commandId?: string;
        routeKey: string;
      };

      const closedErr =
        mode === "disabled"
          ? "Agents are switched off in B4Work."
          : "Agents are switched off in Closed.";
      const noSpaceErr =
        mode === "disabled"
          ? "Agents are switched off in B4Work."
          : "Agents are only turned on in chosen Spaces, not outside of Spaces.";
      const personalClosedErr =
        mode === "disabled"
          ? "Agents are switched off in B4Work."
          : "Agents are switched off in Personal.";

      const closedCases: WriteCase[] = [
        // Every command in AGENT_COMMAND_IDS targeting Closed Space & moving/referencing into it
        {
          name: "items.create in Closed",
          method: "POST",
          path: "/api/commands/items.create",
          commandId: "items.create",
          routeKey: "POST /api/commands/:commandId",
          body: { spaceId: env.closed.id, title: "Sneaky" },
          expectedError: closedErr,
        },
        {
          name: "items.create in ArchivedClosed (never reveals archived status)",
          method: "POST",
          path: "/api/commands/items.create",
          commandId: "items.create",
          routeKey: "POST /api/commands/:commandId",
          body: { spaceId: env.archivedClosed.id, title: "Probe archived" },
          expectedError:
            mode === "disabled"
              ? "Agents are switched off in B4Work."
              : "Agents are switched off in ArchivedClosed.",
        },
        {
          name: "items.create_plan touching Closed Space",
          method: "POST",
          path: "/api/commands/items.create_plan",
          commandId: "items.create_plan",
          routeKey: "POST /api/commands/:commandId",
          body: {
            items: [
              { key: "open-1", spaceId: env.open.id, title: "Open step" },
              { key: "closed-1", spaceId: env.closed.id, title: "Closed step" },
            ],
          },
          expectedError: closedErr,
        },
        {
          name: "items.create_plan Open item referencing Closed label",
          method: "POST",
          path: "/api/commands/items.create_plan",
          commandId: "items.create_plan",
          routeKey: "POST /api/commands/:commandId",
          body: {
            items: [
              {
                key: "open-1",
                spaceId: env.open.id,
                title: "Open step",
                labelIds: [env.closedLabel.id],
              },
            ],
          },
          expectedError: closedErr,
        },
        {
          name: "items.update targeted find/replace on Closed item",
          method: "POST",
          path: "/api/commands/items.update",
          commandId: "items.update",
          routeKey: "POST /api/commands/:commandId",
          body: { id: env.closedItem.id, find: CANARY, replaceWith: "x" },
          expectedError: closedErr,
        },
        {
          name: "pages.update targeted find/replace on Closed page",
          method: "POST",
          path: "/api/commands/pages.update",
          commandId: "pages.update",
          routeKey: "POST /api/commands/:commandId",
          body: { id: env.closedPage.id, find: CANARY, replaceWith: "x" },
          expectedError: closedErr,
        },
        {
          name: "habits.log on Closed habit",
          method: "POST",
          path: "/api/commands/habits.log",
          commandId: "habits.log",
          routeKey: "POST /api/commands/:commandId",
          body: { habitId: env.closedHabit.id, dateKey: "2026-12-24", completed: true },
          expectedError: closedErr,
        },
        {
          name: "items.create Open with Closed parentId",
          method: "POST",
          path: "/api/commands/items.create",
          commandId: "items.create",
          routeKey: "POST /api/commands/:commandId",
          body: { spaceId: env.open.id, parentId: env.closedItem.id, title: "Sneaky sub" },
          expectedError: closedErr,
        },
        {
          name: "items.create Open with Closed blockedByIds",
          method: "POST",
          path: "/api/commands/items.create",
          commandId: "items.create",
          routeKey: "POST /api/commands/:commandId",
          body: { spaceId: env.open.id, title: "Blocker probe", blockedByIds: [env.closedItem.id] },
          expectedError: closedErr,
        },
        {
          name: "items.create Open with Closed labelIds (must not leak label name)",
          method: "POST",
          path: "/api/commands/items.create",
          commandId: "items.create",
          routeKey: "POST /api/commands/:commandId",
          body: { spaceId: env.open.id, title: "Label probe", labelIds: [env.closedLabel.id] },
          expectedError: closedErr,
        },
        {
          name: "items.create Open with Closed cycleId",
          method: "POST",
          path: "/api/commands/items.create",
          commandId: "items.create",
          routeKey: "POST /api/commands/:commandId",
          body: { spaceId: env.open.id, title: "Cycle probe", cycleId: env.closedCycle.id },
          expectedError: closedErr,
        },
        {
          name: "items.create Open with Closed statusId",
          method: "POST",
          path: "/api/commands/items.create",
          commandId: "items.create",
          routeKey: "POST /api/commands/:commandId",
          body: { spaceId: env.open.id, title: "Status probe", statusId: env.closedTodo.id },
          expectedError: closedErr,
        },
        {
          name: "items.update Closed item",
          method: "POST",
          path: "/api/commands/items.update",
          commandId: "items.update",
          routeKey: "POST /api/commands/:commandId",
          body: { id: env.closedItem.id, priority: "low" },
          expectedError: closedErr,
        },
        {
          name: "items.update move Closed -> Open",
          method: "POST",
          path: "/api/commands/items.update",
          commandId: "items.update",
          routeKey: "POST /api/commands/:commandId",
          body: { id: env.closedItem.id, spaceId: env.open.id },
          expectedError: closedErr,
        },
        {
          name: "items.update move Open -> Closed",
          method: "POST",
          path: "/api/commands/items.update",
          commandId: "items.update",
          routeKey: "POST /api/commands/:commandId",
          body: { id: env.openItem.id, spaceId: env.closed.id },
          expectedError: closedErr,
        },
        {
          name: "items.update Open with Closed addLabelIds",
          method: "POST",
          path: "/api/commands/items.update",
          commandId: "items.update",
          routeKey: "POST /api/commands/:commandId",
          body: { id: env.openItem.id, addLabelIds: [env.closedLabel.id] },
          expectedError: closedErr,
        },
        {
          name: "items.bulk_update Closed item",
          method: "POST",
          path: "/api/commands/items.bulk_update",
          commandId: "items.bulk_update",
          routeKey: "POST /api/commands/:commandId",
          body: { ids: [env.openItem.id, env.closedItem.id], patch: { priority: "low" } },
          expectedError: closedErr,
        },
        {
          name: "items.bulk_update move Open -> Closed",
          method: "POST",
          path: "/api/commands/items.bulk_update",
          commandId: "items.bulk_update",
          routeKey: "POST /api/commands/:commandId",
          body: { ids: [env.openItem.id], patch: { spaceId: env.closed.id } },
          expectedError: closedErr,
        },
        {
          name: "items.bulk_update Open with Closed addLabelIds",
          method: "POST",
          path: "/api/commands/items.bulk_update",
          commandId: "items.bulk_update",
          routeKey: "POST /api/commands/:commandId",
          body: { ids: [env.openItem.id], patch: { addLabelIds: [env.closedLabel.id] } },
          expectedError: closedErr,
        },
        {
          name: "items.bulk_update Open with Closed patch.parentId",
          method: "POST",
          path: "/api/commands/items.bulk_update",
          commandId: "items.bulk_update",
          routeKey: "POST /api/commands/:commandId",
          body: { ids: [env.openItem.id], patch: { parentId: env.closedItem.id } },
          expectedError: closedErr,
        },
        {
          name: "items.duplicate Closed item",
          method: "POST",
          path: "/api/commands/items.duplicate",
          commandId: "items.duplicate",
          routeKey: "POST /api/commands/:commandId",
          body: { id: env.closedItem.id },
          expectedError: closedErr,
        },
        {
          name: "items.skip_occurrence Closed item",
          method: "POST",
          path: "/api/commands/items.skip_occurrence",
          commandId: "items.skip_occurrence",
          routeKey: "POST /api/commands/:commandId",
          body: { id: env.closedRepeating.id },
          expectedError: closedErr,
        },
        {
          name: "items.instantiate_template in Closed",
          method: "POST",
          path: "/api/commands/items.instantiate_template",
          commandId: "items.instantiate_template",
          routeKey: "POST /api/commands/:commandId",
          body: { spaceId: env.closed.id, templateId: env.closedTemplate.id },
          expectedError: closedErr,
        },
        {
          name: "items.instantiate_template Open with Closed cycleId",
          method: "POST",
          path: "/api/commands/items.instantiate_template",
          commandId: "items.instantiate_template",
          routeKey: "POST /api/commands/:commandId",
          body: {
            spaceId: env.open.id,
            templateId: env.openTemplate.id,
            cycleId: env.closedCycle.id,
          },
          expectedError: closedErr,
        },
        {
          name: "items.add_comment on Closed item",
          method: "POST",
          path: "/api/commands/items.add_comment",
          commandId: "items.add_comment",
          routeKey: "POST /api/commands/:commandId",
          body: { itemId: env.closedItem.id, body: "Sneaky comment" },
          expectedError: closedErr,
        },
        {
          name: "pages.create in Closed",
          method: "POST",
          path: "/api/commands/pages.create",
          commandId: "pages.create",
          routeKey: "POST /api/commands/:commandId",
          body: { spaceId: env.closed.id, title: "Sneaky page", contentMd: "x" },
          expectedError: closedErr,
        },
        {
          name: "pages.create Open linked to Closed item",
          method: "POST",
          path: "/api/commands/pages.create",
          commandId: "pages.create",
          routeKey: "POST /api/commands/:commandId",
          body: {
            spaceId: env.open.id,
            title: "Sneaky linked page",
            contentMd: "x",
            linkedItemId: env.closedItem.id,
          },
          expectedError: closedErr,
        },
        {
          name: "pages.update Closed page",
          method: "POST",
          path: "/api/commands/pages.update",
          commandId: "pages.update",
          routeKey: "POST /api/commands/:commandId",
          body: { id: env.closedPage.id, title: "Hacked" },
          expectedError: closedErr,
        },
        {
          name: "pages.update move Open -> Closed",
          method: "POST",
          path: "/api/commands/pages.update",
          commandId: "pages.update",
          routeKey: "POST /api/commands/:commandId",
          body: { id: env.openPage.id, spaceId: env.closed.id },
          expectedError: closedErr,
        },
        {
          name: "pages.update move Closed -> Open",
          method: "POST",
          path: "/api/commands/pages.update",
          commandId: "pages.update",
          routeKey: "POST /api/commands/:commandId",
          body: { id: env.closedPage.id, spaceId: env.open.id },
          expectedError: closedErr,
        },
        {
          name: "pages.upsert_daily_log in Closed",
          method: "POST",
          path: "/api/commands/pages.upsert_daily_log",
          commandId: "pages.upsert_daily_log",
          routeKey: "POST /api/commands/:commandId",
          body: { spaceId: env.closed.id, dateKey: "2026-12-24", contentMd: "Sneaky log" },
          expectedError: closedErr,
        },
        {
          name: "agents.start_work on Closed item",
          method: "POST",
          path: "/api/commands/agents.start_work",
          commandId: "agents.start_work",
          routeKey: "POST /api/commands/:commandId",
          body: { itemId: env.closedItem.id },
          expectedError: closedErr,
        },
        {
          name: "agents.ask_human on Closed item",
          method: "POST",
          path: "/api/commands/agents.ask_human",
          commandId: "agents.ask_human",
          routeKey: "POST /api/commands/:commandId",
          body: { itemId: env.closedItem.id, question: "Peek?" },
          expectedError: closedErr,
        },
        {
          name: "agents.ask_human new item in Closed",
          method: "POST",
          path: "/api/commands/agents.ask_human",
          commandId: "agents.ask_human",
          routeKey: "POST /api/commands/:commandId",
          body: { spaceId: env.closed.id, title: "Sneaky ask", question: "Peek?" },
          expectedError: closedErr,
        },
        {
          name: "agents.finish_work on Closed item",
          method: "POST",
          path: "/api/commands/agents.finish_work",
          commandId: "agents.finish_work",
          routeKey: "POST /api/commands/:commandId",
          body: { itemId: env.closedItem.id, summary: "Done" },
          expectedError: closedErr,
        },
        {
          name: "events.undo_batch for Closed batch",
          method: "POST",
          path: "/api/commands/events.undo_batch",
          commandId: "events.undo_batch",
          routeKey: "POST /api/commands/:commandId",
          body: { batchId: env.closedAgentBatchId },
          expectedError: closedErr,
        },
        // POST /api/proposals across every Closed entity kind + cross-Space moves
        {
          name: "propose items.delete Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: { commandId: "items.delete", title: "Delete", payload: { id: env.closedItem.id } },
          expectedError: closedErr,
        },
        {
          name: "propose items.bulk_delete mixed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "items.bulk_delete",
            title: "Bulk delete",
            payload: { ids: [env.openItem.id, env.closedItem.id] },
          },
          expectedError: closedErr,
        },
        {
          name: "propose items.update move Open -> Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "items.update",
            title: "Move in",
            payload: { id: env.openItem.id, spaceId: env.closed.id },
          },
          expectedError: closedErr,
        },
        {
          name: "propose pages.delete Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "pages.delete",
            title: "Delete page",
            payload: { id: env.closedPage.id },
          },
          expectedError: closedErr,
        },
        {
          name: "propose habits.update move Open -> Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "habits.update",
            title: "Move habit",
            payload: { id: env.openHabit.id, spaceId: env.closed.id },
          },
          expectedError: closedErr,
        },
        {
          name: "propose habits.log Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "habits.log",
            title: "Log habit",
            payload: { habitId: env.closedHabit.id, dateKey: "2026-12-24", completed: false },
          },
          expectedError: closedErr,
        },
        {
          name: "propose cycles.finish Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "cycles.finish",
            title: "Finish cycle",
            payload: { id: env.closedCycle.id, moveOpenItemsTo: null },
          },
          expectedError: closedErr,
        },
        {
          name: "propose labels.delete Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "labels.delete",
            title: "Delete label",
            payload: { id: env.closedLabel.id },
          },
          expectedError: closedErr,
        },
        {
          name: "propose fields.delete_definition Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "fields.delete_definition",
            title: "Delete field",
            payload: { id: env.closedTextField.id },
          },
          expectedError: closedErr,
        },
        {
          name: "propose fields.set_values Closed item",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "fields.set_values",
            title: "Set field",
            payload: { id: env.closedItem.id, fields: { [env.closedTextField.key]: "x" } },
          },
          expectedError: closedErr,
        },
        {
          name: "propose spaces.update Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "spaces.update",
            title: "Rename space",
            payload: { id: env.closed.id, name: "Hijacked" },
          },
          expectedError: closedErr,
        },
        {
          name: "propose spaces.delete Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "spaces.delete",
            title: "Delete space",
            payload: { id: env.closed.id },
          },
          expectedError: closedErr,
        },
        {
          name: "lists.create Closed",
          method: "POST",
          path: "/api/commands/lists.create",
          commandId: "lists.create",
          routeKey: "POST /api/commands/:commandId",
          body: { spaceId: env.closed.id, name: "Sneaky list" },
          expectedError: closedErr,
        },
        {
          name: "lists.update Closed",
          method: "POST",
          path: "/api/commands/lists.update",
          commandId: "lists.update",
          routeKey: "POST /api/commands/:commandId",
          body: { id: env.closedList.id, name: "Hijacked list" },
          expectedError: closedErr,
        },
        {
          name: "propose lists.create Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "lists.create",
            title: "Add list in closed",
            payload: { spaceId: env.closed.id, name: "Proposed list" },
          },
          expectedError: closedErr,
        },
        {
          name: "propose lists.update Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "lists.update",
            title: "Update closed list",
            payload: { id: env.closedList.id, name: "Renamed list" },
          },
          expectedError: closedErr,
        },
        {
          name: "propose lists.delete Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "lists.delete",
            title: "Delete closed list",
            payload: { id: env.closedList.id },
          },
          expectedError: closedErr,
        },
        {
          name: "propose items.bulk_update Open with Closed patch.parentId",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            spaceId: env.open.id,
            commandId: "items.bulk_update",
            title: "Attach open item to closed parent",
            payload: { ids: [env.openItem.id], patch: { parentId: env.closedItem.id } },
          },
          expectedError: closedErr,
        },
        {
          name: "propose open action with basedOnItemId in Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            spaceId: env.open.id,
            commandId: "items.delete",
            title: "Delete open item based on closed",
            payload: { id: env.openItem.id },
            basedOnItemId: env.closedItem.id,
          },
          expectedError: closedErr,
        },
        {
          name: "propose board.reorder_items Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "board.reorder_items",
            title: "Reorder",
            payload: { spaceId: env.open.id, moves: [{ id: env.closedItem.id, position: "a1" }] },
          },
          expectedError: closedErr,
        },
        {
          name: "propose today.schedule_item Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "today.schedule_item",
            title: "Schedule",
            payload: { id: env.closedItem.id, dateKey: "2026-12-25" },
          },
          expectedError: closedErr,
        },
        {
          name: "propose today.rollover Closed",
          method: "POST",
          path: "/api/proposals",
          routeKey: "POST /api/proposals",
          body: {
            commandId: "today.rollover",
            title: "Rollover",
            payload: { id: env.closedRollover.id, action: "today" },
          },
          expectedError: closedErr,
        },
      ];

      const noSpaceCases: WriteCase[] =
        mode === "enabled_one_off"
          ? []
          : [
              {
                name: "items.create in No Space",
                method: "POST",
                path: "/api/commands/items.create",
                commandId: "items.create",
                routeKey: "POST /api/commands/:commandId",
                body: { title: "No-space create" },
                expectedError: noSpaceErr,
              },
              {
                name: "items.update No-Space item",
                method: "POST",
                path: "/api/commands/items.update",
                commandId: "items.update",
                routeKey: "POST /api/commands/:commandId",
                body: { id: env.personalItem.id, priority: "low" },
                expectedError: personalClosedErr,
              },
              {
                name: "items.update move Open -> Personal",
                method: "POST",
                path: "/api/commands/items.update",
                commandId: "items.update",
                routeKey: "POST /api/commands/:commandId",
                body: { id: env.openItem.id, spaceId: env.personalItem.spaceId },
                expectedError: personalClosedErr,
              },
              {
                name: "items.bulk_update No-Space item",
                method: "POST",
                path: "/api/commands/items.bulk_update",
                commandId: "items.bulk_update",
                routeKey: "POST /api/commands/:commandId",
                body: { ids: [env.personalItem.id], patch: { priority: "low" } },
                expectedError: personalClosedErr,
              },
              {
                name: "items.bulk_update move Open -> Personal",
                method: "POST",
                path: "/api/commands/items.bulk_update",
                commandId: "items.bulk_update",
                routeKey: "POST /api/commands/:commandId",
                body: { ids: [env.openItem.id], patch: { spaceId: env.personalItem.spaceId } },
                expectedError: personalClosedErr,
              },
              {
                name: "items.duplicate No-Space item",
                method: "POST",
                path: "/api/commands/items.duplicate",
                commandId: "items.duplicate",
                routeKey: "POST /api/commands/:commandId",
                body: { id: env.personalItem.id },
                expectedError: personalClosedErr,
              },
              {
                name: "items.skip_occurrence No-Space item",
                method: "POST",
                path: "/api/commands/items.skip_occurrence",
                commandId: "items.skip_occurrence",
                routeKey: "POST /api/commands/:commandId",
                body: { id: env.personalRepeating.id },
                expectedError: personalClosedErr,
              },
              {
                name: "items.add_comment No-Space item",
                method: "POST",
                path: "/api/commands/items.add_comment",
                commandId: "items.add_comment",
                routeKey: "POST /api/commands/:commandId",
                body: { itemId: env.personalItem.id, body: "Hi" },
                expectedError: personalClosedErr,
              },
              {
                name: "pages.create No-Space page",
                method: "POST",
                path: "/api/commands/pages.create",
                commandId: "pages.create",
                routeKey: "POST /api/commands/:commandId",
                body: { title: "No-space page", contentMd: "x" },
                expectedError: noSpaceErr,
              },
              {
                name: "pages.update No-Space page",
                method: "POST",
                path: "/api/commands/pages.update",
                commandId: "pages.update",
                routeKey: "POST /api/commands/:commandId",
                body: { id: env.personalPage.id, title: "Hacked" },
                expectedError: personalClosedErr,
              },
              {
                name: "pages.update move Open -> Personal",
                method: "POST",
                path: "/api/commands/pages.update",
                commandId: "pages.update",
                routeKey: "POST /api/commands/:commandId",
                body: { id: env.openPage.id, spaceId: env.personalPage.spaceId },
                expectedError: personalClosedErr,
              },
              {
                name: "pages.upsert_daily_log No Space",
                method: "POST",
                path: "/api/commands/pages.upsert_daily_log",
                commandId: "pages.upsert_daily_log",
                routeKey: "POST /api/commands/:commandId",
                body: { dateKey: "2026-12-24", contentMd: "No-space log" },
                expectedError: noSpaceErr,
              },
              {
                name: "agents.start_work No-Space item",
                method: "POST",
                path: "/api/commands/agents.start_work",
                commandId: "agents.start_work",
                routeKey: "POST /api/commands/:commandId",
                body: { itemId: env.personalItem.id },
                expectedError: personalClosedErr,
              },
              {
                name: "agents.ask_human No-Space new item",
                method: "POST",
                path: "/api/commands/agents.ask_human",
                commandId: "agents.ask_human",
                routeKey: "POST /api/commands/:commandId",
                body: { title: "No-space ask", question: "?" },
                expectedError: noSpaceErr,
              },
              {
                name: "agents.finish_work No-Space item",
                method: "POST",
                path: "/api/commands/agents.finish_work",
                commandId: "agents.finish_work",
                routeKey: "POST /api/commands/:commandId",
                body: { itemId: env.personalItem.id, summary: "Done" },
                expectedError: personalClosedErr,
              },
              {
                name: "events.undo_batch No-Space batch",
                method: "POST",
                path: "/api/commands/events.undo_batch",
                commandId: "events.undo_batch",
                routeKey: "POST /api/commands/:commandId",
                body: { batchId: env.personalAgentBatchId },
                expectedError: personalClosedErr,
              },
              {
                name: "propose intake.triage No-Space -> Open",
                method: "POST",
                path: "/api/proposals",
                routeKey: "POST /api/proposals",
                body: {
                  commandId: "intake.triage",
                  title: "Triage steal",
                  payload: { id: env.personalIntake.id, spaceId: env.open.id },
                },
                expectedError: personalClosedErr,
              },
              {
                name: "propose habits.create No Space",
                method: "POST",
                path: "/api/proposals",
                routeKey: "POST /api/proposals",
                body: {
                  commandId: "habits.create",
                  title: "Global habit",
                  payload: { title: "Sneaky habit" },
                },
                expectedError: noSpaceErr,
              },
              {
                name: "propose labels.create global",
                method: "POST",
                path: "/api/proposals",
                routeKey: "POST /api/proposals",
                body: {
                  commandId: "labels.create",
                  title: "Global label",
                  payload: { name: "sneaky-global" },
                },
                expectedError: noSpaceErr,
              },
            ];

      const allWriteCases = [...closedCases, ...noSpaceCases];

      // Completeness guards: EVERY command in AGENT_COMMAND_IDS and EVERY mutating route in AGENT_ROUTES
      const coveredCommands = new Set(
        allWriteCases.map((c) => c.commandId).filter((id): id is string => Boolean(id)),
      );
      expect([...AGENT_COMMAND_IDS].filter((id) => !coveredCommands.has(id))).toEqual([]);
      const coveredWriteRoutes = new Set([
        ...allWriteCases.map((c) => c.routeKey),
        "POST /api/files",
      ]);
      const agentWriteRoutes = [...AGENT_ROUTES].filter((r) => !r.startsWith("GET "));
      expect(agentWriteRoutes.filter((r) => !coveredWriteRoutes.has(r))).toEqual([]);

      // Snapshot every table BEFORE the write sweep
      const before = snapshotAllTables(env.core);

      for (const tc of allWriteCases) {
        const res = await agentRequest(env, tc.method, tc.path, tc.body);
        const rawText = await res.text();
        expect(res.status, `${mode} ${tc.name}`).toBe(403);
        expect(JSON.parse(rawText), `${mode} ${tc.name}`).toMatchObject({
          code: "MODULE_DISABLED",
          error: tc.expectedError,
        });
        expect(rawText.toLowerCase(), `${mode} ${tc.name}`).not.toContain(CANARY);
        if (mode !== "enabled_one_off") {
          expect(rawText.toLowerCase(), `${mode} ${tc.name}`).not.toContain(PERSONAL_CANARY);
        }
      }

      // Human-only mutation routes & commands (focus pause/resume/check-in, encrypted off-site
      // backups, Space reorder/archive-done, habit reorder/breaks, subtask reorder) MUST refuse
      // with 403 and zero leakage or mutations.
      for (const req of [
        { method: "POST" as const, path: `/api/focus/${env.closedActiveFocus.id}/pause`, body: {} },
        {
          method: "POST" as const,
          path: `/api/focus/${env.closedActiveFocus.id}/resume`,
          body: {},
        },
        {
          method: "POST" as const,
          path: `/api/focus/${env.closedActiveFocus.id}/check-in`,
          body: {},
        },
        {
          method: "PATCH" as const,
          path: `/api/focus/${env.closedActiveFocus.id}`,
          body: { actualMinutes: 10 },
        },
        {
          method: "POST" as const,
          path: "/api/commands/focus.pause",
          body: { id: env.closedActiveFocus.id },
        },
        {
          method: "POST" as const,
          path: "/api/commands/focus.update",
          body: { id: env.closedActiveFocus.id, actualMinutes: 10 },
        },
        {
          method: "POST" as const,
          path: "/api/commands/focus.resume",
          body: { id: env.closedActiveFocus.id },
        },
        {
          method: "POST" as const,
          path: "/api/commands/focus.check_in",
          body: { id: env.closedActiveFocus.id },
        },
        { method: "POST" as const, path: "/api/backups/offsite/encryption/inspect", body: {} },
        {
          method: "POST" as const,
          path: "/api/backups/offsite/encryption",
          body: { password: "x" },
        },
        { method: "DELETE" as const, path: "/api/backups/offsite/encryption", body: undefined },
        {
          method: "POST" as const,
          path: `/api/spaces/${env.closed.id}/lists`,
          body: { name: "Bypass" },
        },
        {
          method: "POST" as const,
          path: `/api/spaces/${env.closed.id}/lists/reorder`,
          body: { ids: [env.closedList.id] },
        },
        {
          method: "PATCH" as const,
          path: `/api/lists/${env.closedList.id}`,
          body: { name: "Bypass" },
        },
        {
          method: "DELETE" as const,
          path: `/api/lists/${env.closedList.id}`,
          body: undefined,
        },
        {
          method: "POST" as const,
          path: "/api/spaces/reorder",
          body: { spaceIds: [env.open.id, env.closed.id] },
        },
        {
          method: "POST" as const,
          path: `/api/spaces/${env.closed.id}/archive-done`,
          body: { statusId: env.closedTodo.id, olderThan: "all" },
        },
        {
          method: "POST" as const,
          path: "/api/habits/reorder",
          body: { habitIds: [env.closedHabit.id] },
        },
        {
          method: "POST" as const,
          path: "/api/habits/break",
          body: { habitId: env.closedHabit.id, until: "2026-12-30" },
        },
        {
          method: "POST" as const,
          path: "/api/commands/spaces.reorder",
          body: { spaceIds: [env.open.id, env.closed.id] },
        },
        {
          method: "POST" as const,
          path: "/api/commands/items.archive_done",
          body: { spaceId: env.closed.id, statusId: env.closedTodo.id, olderThan: "all" },
        },
        {
          method: "POST" as const,
          path: "/api/commands/items.reorder_subtasks",
          body: { moves: [{ id: env.closedSubtask.id, siblingPosition: "a0" }] },
        },
        {
          method: "POST" as const,
          path: "/api/commands/habits.reorder",
          body: { habitIds: [env.closedHabit.id] },
        },
        {
          method: "POST" as const,
          path: "/api/commands/habits.set_break",
          body: { habitId: env.closedHabit.id, until: "2026-12-30" },
        },
      ]) {
        const res = await agentRequest(env, req.method, req.path, req.body);
        const text = await res.text();
        expect(res.status, `${mode} human-only ${req.method} ${req.path}`).toBe(403);
        expect(text.toLowerCase(), `${mode} human-only ${req.method} ${req.path}`).not.toContain(
          CANARY,
        );
      }
      for (const cmd of [
        "focus.pause",
        "focus.resume",
        "focus.check_in",
        "focus.update",
        "spaces.reorder",
        "items.archive_done",
        "habits.reorder",
        "habits.set_break",
      ] as const) {
        const res = await agentRequest(env, "POST", "/api/proposals", {
          commandId: cmd,
          title: `Propose ${cmd}`,
          payload: { id: env.closedActiveFocus.id },
        });
        const text = await res.text();
        expect(res.status, `${mode} proposal ${cmd}`).toBe(mode === "disabled" ? 403 : 422);
        expect(text.toLowerCase(), `${mode} proposal ${cmd}`).not.toContain(CANARY);
      }

      // Starting work on an open item blocked by a closed item: 409 (or 403 when disabled), zero leakage!
      const blockedStartRes = await agentRequest(env, "POST", "/api/commands/agents.start_work", {
        itemId: env.openBlockedByClosed.id,
      });
      const blockedStartText = await blockedStartRes.text();
      expect(blockedStartRes.status).toBe(mode === "disabled" ? 403 : 409);
      expect(blockedStartText.toLowerCase()).not.toContain(CANARY);
      expect(blockedStartText).not.toContain(env.closedItem.id);

      // POST /api/files refuses when globally disabled (and when per_space has 0 open Spaces)
      if (mode === "disabled") {
        const fileRes = await env.app.request("/api/files?name=blocked.txt", {
          method: "POST",
          headers: {
            authorization: `Bearer ${AGENT_TOKEN}`,
            "content-type": "application/octet-stream",
          },
          body: "blocked bytes",
        });
        expect(fileRes.status).toBe(403);
      }

      // Compare EVERY SQLite table AFTER the write sweep: ZERO mutations allowed!
      const after = snapshotAllTables(env.core);
      expect(after).toEqual(before);

      // Under global ask-first mode ("Look, and ask before changing"), Closed Space STILL refuses
      // directly with 403 MODULE_DISABLED instead of turning into a queued proposal!
      if (mode === "enabled_one_off") {
        env.core.setModuleConfig("agents", {
          globalMode: "enabled",
          settings: { access: "ask" },
        });
        const beforeAsk = snapshotAllTables(env.core);
        try {
          const askClosedRes = await agentRequest(env, "POST", "/api/commands/items.create", {
            spaceId: env.closed.id,
            title: "Should never queue",
          });
          const askClosedText = await askClosedRes.text();
          expect(askClosedRes.status).toBe(403);
          expect(JSON.parse(askClosedText)).toMatchObject({
            code: "MODULE_DISABLED",
            error: "Agents are switched off in Closed.",
          });
          expect(askClosedText.toLowerCase()).not.toContain(CANARY);
          expect(snapshotAllTables(env.core)).toEqual(beforeAsk);
        } finally {
          env.core.setModuleConfig("agents", {
            globalMode: "enabled",
            settings: { access: "change" },
          });
        }
      }

      // Also verify POST /api/files refuses under per_space when ALL Spaces are closed
      if (mode === "per_space") {
        env.core.setModuleConfig("agents", { spaceId: env.open.id, enabled: false });
        const fileRes = await env.app.request("/api/files?name=no-open-spaces.txt", {
          method: "POST",
          headers: {
            authorization: `Bearer ${AGENT_TOKEN}`,
            "content-type": "application/octet-stream",
          },
          body: "blocked bytes",
        });
        expect(fileRes.status).toBe(403);
        expect(await fileRes.json()).toMatchObject({
          code: "MODULE_DISABLED",
          error: "Agents are not turned on in any Space.",
        });
      }
    },
  );

  describe("offline MCP (b4work mcp via openDataFile without HTTP server)", () => {
    it.each([
      ["enabled with Closed Space off", "enabled_one_off" as const],
      ["per_space with Open Space on (Closed & No-Space closed)", "per_space" as const],
    ])(
      "exercises every MCP tool and resource (%s) with zero canary leakage and zero closed-Space mutations",
      async (_label, mode) => {
        applyMode(mode);
        const api = await openDataFile(env.core);
        const agent = await connectAgent(api, {
          filesDir: env.filesDir,
          roots: [env.openRepoDir],
        });

        const assertNoCanary = (value: unknown, where: string) => {
          const text = (typeof value === "string" ? value : JSON.stringify(value)).toLowerCase();
          expect(text, `${mode} ${where}`).not.toContain(CANARY);
          if (mode === "per_space") {
            expect(text, `${mode} ${where}`).not.toContain(PERSONAL_CANARY);
          }
        };

        const calledTools = new Set<string>();
        const use = async (tool: string, input: Record<string, unknown> = {}) => {
          calledTools.add(`b4work_${tool}`);
          const answer = await agent.use(tool, input);
          assertNoCanary(answer, `use ${tool}`);
          return answer;
        };
        const fail = async (tool: string, input: Record<string, unknown> = {}) => {
          calledTools.add(`b4work_${tool}`);
          const errText = await agent.fail(tool, input);
          assertNoCanary(errText, `fail ${tool}`);
          return errText;
        };

        try {
          const { tools } = await agent.client.listTools();

          // 1. Read tools
          const briefing = await use("get_briefing");
          await use("get_briefing", { week: "this" });
          await use("get_briefing", { week: "last" });
          if (mode === "per_space") {
            expect(briefing.labels).toContain("shared-global-label");
            expect(briefing.views).toContain("Shared cross-space view");
            expect(briefing.views).not.toContain(env.personalView.name);
          }

          await use("get_space_context", { space: "Open" });
          expect(await fail("get_space_context", { space: "Closed" })).toContain(
            'There is no Space called "Closed" that agents can use.',
          );

          await use("list_items", { includeCompleted: true, archived: "also" });
          await use("list_items", { view: "Shared cross-space view" });
          await use("list_items", { view: "Archived" });
          expect(await fail("list_items", { space: "Closed" })).toContain(
            'There is no Space called "Closed" that agents can use.',
          );
          if (mode === "per_space") {
            expect(await fail("list_items", { space: null })).toContain(
              "Agents are only turned on in chosen Spaces, not outside of Spaces.",
            );
          }

          const searchClosed = await use("search", { query: CANARY });
          expect(searchClosed.found).toBe(0);
          expect(searchClosed.results ?? []).toEqual([]);
          expect(searchClosed.inTrash).toBeUndefined();
          const searchClosedOp = await use("search", { query: `in:closed ${CANARY}` });
          expect(searchClosedOp.found).toBe(0);
          expect(searchClosedOp.results ?? []).toEqual([]);
          await use("search", { query: "is:done planned:none label:none" });
          // Searching for an unmentioned closed item's short ID finds nothing at all
          const searchClosedSubtaskId = await use("search", {
            query: env.closedSubtask.id.slice(0, 8),
          });
          expect(searchClosedSubtaskId.found).toBe(0);
          expect(searchClosedSubtaskId.results ?? []).toEqual([]);
          // Searching for the closed item ID mentioned as `task:<prefix>` inside Open pages returns
          // only those Open pages and NEVER resolves the closed item's live title ("zanzibar")!
          const searchMentionedClosedId = await use("search", {
            query: env.closedItem.id.slice(0, 8),
          });
          expect(
            (searchMentionedClosedId.results ?? []).every(
              (r: { space?: string; id: string }) =>
                r.space === "Open" && r.id !== env.closedItem.id.slice(0, 8),
            ),
          ).toBe(true);
          if (mode === "per_space") {
            const searchPersonal = await use("search", { query: PERSONAL_CANARY });
            expect(searchPersonal.found).toBe(0);
            expect(searchPersonal.results ?? []).toEqual([]);
            expect(searchPersonal.inTrash).toBeUndefined();
          }

          await use("get_item", { itemId: env.openItem.id, history: true });
          await use("get_item", { itemId: env.openBlockedByClosed.id, history: true });
          await use("get_item", { itemId: env.movedFromClosedToOpen.id, history: true });
          expect(await fail("get_item", { itemId: env.closedItem.id })).toContain(
            `There is no item with the ID ${env.closedItem.id}`,
          );
          if (mode === "per_space") {
            expect(await fail("get_item", { itemId: env.personalItem.id })).toContain(
              `There is no item with the ID ${env.personalItem.id}`,
            );
          }

          await use("list_pages");
          expect(await fail("list_pages", { space: "Closed" })).toContain(
            'There is no Space called "Closed" that agents can use.',
          );
          await use("get_page", { pageId: env.openPage.id });
          expect(await fail("get_page", { pageId: env.closedPage.id })).toContain(
            `There is no page with the ID ${env.closedPage.id}`,
          );
          if (mode === "per_space") {
            expect(await fail("get_page", { dailyLog: "2026-12-24" })).toContain(
              "outside of Spaces",
            );
          }

          await use("list_habits", { from: "2026-12-21", to: "2026-12-27" });
          expect(await fail("list_habits", { space: "Closed" })).toContain(
            'There is no Space called "Closed" that agents can use.',
          );

          await use("list_lists");
          await use("list_lists", { space: "Open" });
          expect(await fail("list_lists", { space: "Closed" })).toContain(
            'There is no Space called "Closed" that agents can use.',
          );

          await use("list_proposals");
          await use("list_proposals", { status: "waiting" });
          await use("list_proposals", { status: "rejected" });

          // File reads: open works; closed, multi-Space proposal, trashed, old-rev fail without naming Closed
          await use("get_file", { address: env.files.openFile.address });
          for (const hiddenAddr of [
            env.files.closedFile.address,
            env.files.multiSpacePropFile.address,
            env.files.trashedFile.address,
            env.files.oldRevFile.address,
          ]) {
            const err = await fail("get_file", { address: hiddenAddr });
            expect(err).toContain("Agents can't read this file.");
            expect(err).not.toContain("Closed");
          }
          if (mode === "per_space") {
            expect(await fail("get_file", { address: env.files.personalFile.address })).toContain(
              "Agents can't read this file.",
            );
          }

          // 2. Write tools targeting Closed Space (and No Space under per_space)
          const beforeClosedSnapshot = snapshotAllTables(env.core);

          expect(await fail("create_list", { space: "Closed", name: "Sneaky list" })).toContain(
            'There is no Space called "Closed" that agents can use.',
          );
          expect(
            await fail("update_list", {
              space: "Closed",
              list: env.closedList.id,
              name: "Sneaky rename",
            }),
          ).toContain('There is no Space called "Closed" that agents can use.');
          expect(
            await fail("update_list", { list: env.closedList.id, name: "Sneaky rename" }),
          ).toContain("no list");
          expect(
            await fail("propose_action", {
              action: "delete_list",
              input: { space: "Closed", list: env.closedList.id },
              title: "Delete closed list",
            }),
          ).toContain('There is no Space called "Closed" that agents can use.');
          expect(await fail("create_item", { space: "Closed", title: "Sneaky" })).toContain(
            'There is no Space called "Closed" that agents can use.',
          );
          expect(
            await fail("create_item", {
              items: [
                { key: "open-1", space: "Open", title: "Open step" },
                { key: "closed-1", space: "Closed", title: "Closed step" },
              ],
            }),
          ).toContain('There is no Space called "Closed" that agents can use.');
          expect(await fail("create_item", { copyOf: env.closedItem.id })).toContain(
            `There is no item with the ID ${env.closedItem.id}`,
          );
          expect(
            await fail("update_item", { itemIds: [env.openItem.id], space: "Closed" }),
          ).toContain('There is no Space called "Closed" that agents can use.');
          expect(
            await fail("update_item", { itemIds: [env.closedItem.id], priority: "low" }),
          ).toContain(`There is no item with the ID ${env.closedItem.id}`);
          expect(
            await fail("update_item", {
              itemIds: [env.closedItem.id],
              find: CANARY,
              replaceWith: "x",
            }),
          ).toContain(`There is no item with the ID ${env.closedItem.id}`);
          expect(
            await fail("add_comment", { itemId: env.closedItem.id, text: "Sneaky comment" }),
          ).toContain(`There is no item with the ID ${env.closedItem.id}`);
          expect(await fail("start_work", { itemId: env.closedItem.id })).toContain(
            `There is no item with the ID ${env.closedItem.id}`,
          );
          expect(await fail("start_work", { itemId: env.openBlockedByClosed.id })).toContain(
            "an item that agents can't see",
          );
          expect(
            await fail("ask_human", { space: "Closed", title: "Sneaky", question: "Peek?" }),
          ).toContain('There is no Space called "Closed" that agents can use.');
          expect(
            await fail("finish_work", { itemId: env.closedItem.id, summary: "Done" }),
          ).toContain(`There is no item with the ID ${env.closedItem.id}`);
          expect(
            await fail("write_page", { space: "Closed", title: "Sneaky page", text: "x" }),
          ).toContain('There is no Space called "Closed" that agents can use.');
          expect(await fail("write_page", { pageId: env.openPage.id, space: "Closed" })).toContain(
            'There is no Space called "Closed" that agents can use.',
          );
          expect(
            await fail("write_page", {
              pageId: env.closedPage.id,
              find: CANARY,
              replaceWith: "x",
            }),
          ).toContain(`There is no page with the ID ${env.closedPage.id}`);
          const closedHabitLogErr = await fail("log_habit", {
            habitId: env.closedHabit.title,
            date: "2026-12-24",
            done: true,
          });
          expect(closedHabitLogErr).toContain(
            "This habit is in a Space where Agents are switched off.",
          );
          expect(closedHabitLogErr).not.toContain("Closed");
          expect(closedHabitLogErr).not.toContain(env.closed.id);
          expect(
            await fail("propose_action", {
              action: "delete_space",
              input: { space: "Closed" },
              title: "Delete Closed",
            }),
          ).toContain('There is no Space called "Closed" that agents can use.');
          expect(
            await fail("propose_action", {
              action: "delete_items",
              input: { itemIds: [env.openItem.id] },
              title: "Delete open based on closed",
              basedOn: env.closedItem.id,
            }),
          ).toContain(`There is no item with the ID ${env.closedItem.id}`);
          const closedHabitPropErr = await fail("propose_action", {
            action: "log_habit",
            input: { habitId: env.closedHabit.title, date: "2026-12-24", done: false },
            title: "Log closed habit",
          });
          expect(closedHabitPropErr).toContain(
            "This habit is in a Space where Agents are switched off.",
          );
          expect(closedHabitPropErr).not.toContain("Closed");
          expect(closedHabitPropErr).not.toContain(env.closed.id);
          expect(await fail("undo_batch", { batchId: env.closedAgentBatchId })).toContain(
            "You made no changes",
          );

          if (mode === "per_space") {
            expect(await fail("create_item", { title: "No-space sneaky" })).toContain(
              "Agents are only turned on in chosen Spaces, not outside of Spaces.",
            );
            expect(
              await fail("update_item", { itemIds: [env.openItem.id], space: null }),
            ).toContain("Every item must belong to a Space.");
            expect(await fail("ask_human", { title: "No-space ask", question: "?" })).toContain(
              "Agents are only turned on in chosen Spaces, not outside of Spaces.",
            );
            expect(
              await fail("write_page", { dailyLog: "2026-12-24", text: "No-space log" }),
            ).toContain("Agents are only turned on in chosen Spaces, not outside of Spaces.");
            expect(
              await fail("propose_action", {
                action: "create_habit",
                input: { title: "Global habit" },
                title: "Add global habit",
              }),
            ).toContain("Agents are only turned on in chosen Spaces, not outside of Spaces.");
          }

          // Zero SQLite mutations occurred during every refused write tool call!
          expect(snapshotAllTables(env.core)).toEqual(beforeClosedSnapshot);

          // Exercise add_file in Open workspace (does not mutate SQLite)
          await use("add_file", { path: env.localUploadPath });

          // Completeness guard: EVERY registered MCP tool was exercised!
          const uncalled = tools.map((t) => t.name).filter((name) => !calledTools.has(name));
          expect(uncalled, "Every registered MCP tool must be covered by isolation tests").toEqual(
            [],
          );

          // 3. MCP resources + listing + slug completion
          const listedResources = await agent.client.listResources();
          assertNoCanary(listedResources, "listResources");
          expect(listedResources.resources.map((r) => r.uri)).toContain("b4work://spaces/open");
          expect(listedResources.resources.map((r) => r.uri)).not.toContain(
            "b4work://spaces/closed",
          );

          const completedSlugs = await agent.client.complete({
            ref: { type: "ref/resource", uri: "b4work://spaces/{slug}" },
            argument: { name: "slug", value: "" },
          });
          assertNoCanary(completedSlugs, "complete space slug");
          expect(completedSlugs.completion.values).toContain("open");
          expect(completedSlugs.completion.values).not.toContain("closed");

          for (const uri of [
            "b4work://briefing",
            "b4work://spaces/open",
            `b4work://items/${env.openItem.id}`,
          ]) {
            const res = await agent.client.readResource({ uri });
            assertNoCanary(res, `readResource ${uri}`);
          }

          await expect(
            agent.client.readResource({ uri: "b4work://spaces/closed" }),
          ).rejects.toThrow('There is no Space called "closed" that agents can use.');
          await expect(
            agent.client.readResource({ uri: `b4work://items/${env.closedItem.id}` }),
          ).rejects.toThrow(`There is no item with the ID ${env.closedItem.id}`);
          if (mode === "per_space") {
            await expect(
              agent.client.readResource({ uri: `b4work://items/${env.personalItem.id}` }),
            ).rejects.toThrow(`There is no item with the ID ${env.personalItem.id}`);
          }
        } finally {
          await agent.close();
        }
      },
    );

    it("exposes zero MCP tools, resources, or prompts when Agents is globally disabled", async () => {
      applyMode("disabled");
      const api = await openDataFile(env.core);
      const agent = await connectAgent(api, { filesDir: env.filesDir });
      try {
        expect((await agent.client.listTools()).tools).toEqual([]);
        expect((await agent.client.listResources()).resources).toEqual([]);
        expect((await agent.client.listResourceTemplates()).resourceTemplates).toEqual([]);
        expect((await agent.client.listPrompts()).prompts).toEqual([]);
        expect(agent.client.getInstructions()).toContain("Agents are switched off");
      } finally {
        await agent.close();
      }
    });
  });

  describe("direct agentScope.ts filter regression coverage", () => {
    it.each([
      ["enabled with Closed Space off", "enabled_one_off" as const],
      ["per_space with Open Space on", "per_space" as const],
    ])(
      "filters every section of bootstrap, today, weekly review, backlinks, smart views, proposals, and entity checks (%s)",
      (_label, mode) => {
        applyMode(mode);
        const access = env.core.getAgentAccess();

        const assertClean = (value: unknown, label: string) => {
          const text = JSON.stringify(value).toLowerCase();
          expect(text, `${mode} ${label}`).not.toContain(CANARY);
          if (mode === "per_space") {
            expect(text, `${mode} ${label}`).not.toContain(PERSONAL_CANARY);
          }
        };

        // Bootstrap (both running AND paused closed-Space active focus sessions stay hidden!)
        const rawBoot = env.core.getBootstrap({ dateKey: "2026-12-24" });
        expect(JSON.stringify(rawBoot).toLowerCase()).toContain(CANARY);
        const filteredBoot = filterBootstrapForAgent(env.core, rawBoot, access, "mcp-agent");
        assertClean(filteredBoot, "filterBootstrapForAgent");
        expect(filteredBoot.activeFocusSession).toBeNull();
        expect(filteredBoot.recentEvents).toEqual([]);
        expect(filteredBoot.sample).toBeNull();
        expect(filteredBoot.spaces.map((s) => s.space.id)).toEqual(
          mode === "per_space" ? [env.open.id] : [env.open.id, env.personalItem.spaceId],
        );
        expect(filteredBoot.counts.pendingProposals).toBe(mode === "per_space" ? 1 : 2);
        // Unscoped -> filtered counts match direct scoped SQL counts identically
        const directScopedBoot = env.core.getBootstrap({
          dateKey: "2026-12-24",
          agentSpaceScope: access.scope,
        });
        expect(filteredBoot.counts.today).toBe(directScopedBoot.counts.today);
        expect(filteredBoot.counts.todayAttention).toBe(directScopedBoot.counts.todayAttention);
        expect(filteredBoot.counts.later).toBe(directScopedBoot.counts.later);
        expect(filteredBoot.counts.openItems).toBe(directScopedBoot.counts.openItems);

        env.core.pauseFocusSession(env.closedActiveFocus.id);
        try {
          const pausedBoot = env.core.getBootstrap({ dateKey: "2026-12-24" });
          expect(pausedBoot.activeFocusSession?.status).toBe("paused");
          const filteredPausedBoot = filterBootstrapForAgent(
            env.core,
            pausedBoot,
            access,
            "mcp-agent",
          );
          assertClean(filteredPausedBoot, "filterBootstrapForAgent paused focus");
          expect(filteredPausedBoot.activeFocusSession).toBeNull();
        } finally {
          env.core.resumeFocusSession(env.closedActiveFocus.id);
        }

        // Today
        const rawToday = env.core.getTodaySummary("2026-12-24");
        expect(JSON.stringify(rawToday).toLowerCase()).toContain(CANARY);
        const filteredToday = filterTodaySummaryForAgent(env.core, rawToday, access, "mcp-agent");
        assertClean(filteredToday, "filterTodaySummaryForAgent");
        const directScopedToday = env.core.getTodaySummary("2026-12-24", {
          agentSpaceScope: access.scope,
        });
        expect(filteredToday.laterCount).toBe(directScopedToday.laterCount);
        expect(filteredToday.scheduledTotal).toBe(directScopedToday.scheduledTotal);
        expect(filteredToday.needsMeTotal).toBe(directScopedToday.needsMeTotal);

        // Weekly review (including recomputed done.total / days / before / estimates / spaces / habits)
        const rawReview = env.core.getWeeklyReview({ date: "2026-12-24", week: "this" });
        expect(JSON.stringify(rawReview).toLowerCase()).toContain(CANARY);
        const filteredReview = filterWeeklyReviewForAgent(
          env.core,
          rawReview,
          access,
          "2026-12-24",
        );
        assertClean(filteredReview, "filterWeeklyReviewForAgent");
        expect(filteredReview.done.total.itemsDone).toBe(mode === "per_space" ? 1 : 2);
        expect(filteredReview.done.total.focusMinutes).toBe(mode === "per_space" ? 25 : 40);
        expect(filteredReview.done.estimates).toBeNull();

        // Page & item backlinks (pass unscoped core graphs so agentScope filters are proven directly!)
        const rawPageBacklinks = env.core.getPageBacklinks(env.openPage.id);
        expect(
          rawPageBacklinks.outgoing.some((o) => o.pageId === env.closedHiddenTargetPage.id),
        ).toBe(true);
        expect(rawPageBacklinks.backlinks.some((b) => b.spaceId === env.closed.id)).toBe(true);
        const filteredPageBacklinks = filterPageBacklinksForAgent(
          env.core,
          rawPageBacklinks,
          access,
        );
        expect(
          filteredPageBacklinks.outgoing.some((o) => o.pageId === env.closedHiddenTargetPage.id),
        ).toBe(false);
        expect(filteredPageBacklinks.backlinks.some((b) => b.spaceId === env.closed.id)).toBe(
          false,
        );
        // And scoped getPageBacklinks + filterPageBacklinksForAgent strips closed live-title resolution too
        const scopedPageBacklinks = filterPageBacklinksForAgent(
          env.core,
          env.core.getPageBacklinks(env.openPage.id, { agentSpaceScope: access.scope }),
          access,
        );
        assertClean(scopedPageBacklinks, "scoped getPageBacklinks + filterPageBacklinksForAgent");

        const rawItemBacklinks = env.core.getItemBacklinks(env.openItem.id);
        expect(rawItemBacklinks.backlinks.some((b) => b.spaceId === env.closed.id)).toBe(true);
        const filteredItemBacklinks = filterItemBacklinksForAgent(rawItemBacklinks, access);
        expect(filteredItemBacklinks.backlinks.some((b) => b.spaceId === env.closed.id)).toBe(
          false,
        );
        // And scoped getItemBacklinks + filterItemBacklinksForAgent strips closed live-title resolution too
        const scopedItemBacklinks = filterItemBacklinksForAgent(
          env.core.getItemBacklinks(env.openItem.id, { agentSpaceScope: access.scope }),
          access,
        );
        assertClean(scopedItemBacklinks, "scoped getItemBacklinks + filterItemBacklinksForAgent");

        // Entity, smart view, and proposal predicates
        expect(canAgentSeeEntity(env.core, "item", env.closedItem.id, access)).toBe(false);
        expect(canAgentSeeEntity(env.core, "page", env.closedPage.id, access)).toBe(false);
        expect(canAgentSeeEntity(env.core, "habit", env.closedHabit.id, access)).toBe(false);
        expect(canAgentSeeEntity(env.core, "item", env.openItem.id, access)).toBe(true);
        expect(canAgentSeeSmartView(env.core, env.closedSpaceView, access)).toBe(false);
        expect(canAgentSeeSmartView(env.core, env.closedLabelView, access)).toBe(false);
        expect(canAgentSeeSmartView(env.core, env.crossSpaceView, access)).toBe(true);
        expect(canAgentSeeSmartView(env.core, env.personalView, access)).toBe(
          mode === "enabled_one_off",
        );
        expect(canAgentSeeProposal(env.core, env.closedProposal, access)).toBe(false);
        expect(canAgentSeeProposal(env.core, env.multiSpaceProposal, access)).toBe(false);
        expect(canAgentSeeProposal(env.core, env.openProposal, access)).toBe(true);
        expect(canAgentSeeProposal(env.core, env.personalProposal, access)).toBe(
          mode === "enabled_one_off",
        );
      },
    );

    it("sanitizes closed-Space blockedByIds and meta.cycleHistory on direct commands, ask-mode auto-approvals, and Standing-Order proposals", async () => {
      applyMode("enabled_one_off");
      const openBlocker = env.core.createItem({ spaceId: env.open.id, title: "Visible blocker" });
      const target = env.core.createItem({
        spaceId: env.open.id,
        title: "Open item with hidden blocker & cycleHistory",
        blockedByIds: [openBlocker.id, env.closedItem.id],
        meta: { cycleHistory: [env.closedCycle.id, env.openCycle.id] },
      });

      // Unit check on sanitizeAgentCommandResult for both direct Item and wrapper shapes
      const access = env.core.getAgentAccess();
      const sanitizedDirect = sanitizeAgentCommandResult(env.core, "items.update", target, access);
      expect(sanitizedDirect.blockedByIds).toEqual([openBlocker.id]);
      expect(sanitizedDirect.meta.cycleHistory).toEqual([env.openCycle.id]);
      const sanitizedWrapped = sanitizeAgentCommandResult(
        env.core,
        "agents.start_work",
        { item: target, items: [target], subtasks: [target] },
        access,
      );
      expect(sanitizedWrapped.item.blockedByIds).toEqual([openBlocker.id]);
      expect(sanitizedWrapped.item.meta.cycleHistory).toEqual([env.openCycle.id]);
      expect(sanitizedWrapped.items[0]?.blockedByIds).toEqual([openBlocker.id]);
      expect(sanitizedWrapped.subtasks[0]?.meta.cycleHistory).toEqual([env.openCycle.id]);

      const assertNoHiddenUuids = (bodyText: string, label: string) => {
        expect(bodyText, label).not.toContain(env.closedItem.id);
        expect(bodyText, label).not.toContain(env.closedCycle.id);
        expect(bodyText, label).not.toContain(env.closed.id);
        expect(bodyText.toLowerCase(), label).not.toContain(CANARY);
      };

      // 1. Direct POST /api/commands/items.update
      const directUpdate = await agentRequest(env, "POST", "/api/commands/items.update", {
        id: target.id,
        priority: "high",
      });
      expect(directUpdate.status).toBe(200);
      const directUpdateText = await directUpdate.text();
      assertNoHiddenUuids(directUpdateText, "direct items.update");
      const directUpdateJson = JSON.parse(directUpdateText) as {
        result: { blockedByIds: string[]; meta: { cycleHistory?: string[] } };
      };
      expect(directUpdateJson.result.blockedByIds).toEqual([openBlocker.id]);
      expect(directUpdateJson.result.meta.cycleHistory).toEqual([env.openCycle.id]);

      // 2. Direct POST /api/commands/agents.start_work (wrapper `{ item }`)
      const startRes = await agentRequest(env, "POST", "/api/commands/agents.start_work", {
        itemId: target.id,
        allowBlocked: true,
        note: "Working despite blocker",
      });
      expect(startRes.status).toBe(200);
      const startText = await startRes.text();
      assertNoHiddenUuids(startText, "direct agents.start_work");

      // 3. Ask-mode auto-approved POST /api/commands/items.update
      env.core.setModuleConfig("agents", {
        spaceId: env.open.id,
        enabled: true,
        settings: { access: "ask" },
      });
      env.core.createStandingOrder({
        name: "Allow open updates",
        commandId: "items.update",
        spaceId: env.open.id,
        enabled: true,
        maxPerHour: 20,
      });

      const askAutoRes = await agentRequest(env, "POST", "/api/commands/items.update", {
        id: target.id,
        priority: "medium",
      });
      expect(askAutoRes.status).toBe(200);
      const askAutoText = await askAutoRes.text();
      assertNoHiddenUuids(askAutoText, "ask-mode auto-approved items.update");
      const askAutoJson = JSON.parse(askAutoText) as {
        autoApproved?: boolean;
        result: { blockedByIds: string[]; meta: { cycleHistory?: string[] } };
      };
      expect(askAutoJson.autoApproved).toBe(true);
      expect(askAutoJson.result.blockedByIds).toEqual([openBlocker.id]);
      expect(askAutoJson.result.meta.cycleHistory).toEqual([env.openCycle.id]);

      // 4. Standing-Order auto-approved POST /api/proposals
      const propAutoRes = await agentRequest(env, "POST", "/api/proposals", {
        commandId: "items.update",
        title: "Bump priority via standing order",
        spaceId: env.open.id,
        payload: { id: target.id, priority: "low" },
      });
      expect(propAutoRes.status).toBe(201);
      const propAutoText = await propAutoRes.text();
      assertNoHiddenUuids(propAutoText, "standing-order auto-approved POST /api/proposals");
      const propAutoJson = JSON.parse(propAutoText) as {
        autoApproved: boolean;
        executionResult: { blockedByIds: string[]; meta: { cycleHistory?: string[] } };
        proposal: { result: { blockedByIds: string[]; meta: { cycleHistory?: string[] } } };
      };
      expect(propAutoJson.autoApproved).toBe(true);
      expect(propAutoJson.executionResult.blockedByIds).toEqual([openBlocker.id]);
      expect(propAutoJson.executionResult.meta.cycleHistory).toEqual([env.openCycle.id]);
      expect(propAutoJson.proposal.result.blockedByIds).toEqual([openBlocker.id]);
      expect(propAutoJson.proposal.result.meta.cycleHistory).toEqual([env.openCycle.id]);

      // 5. Subsequent GET /api/proposals also keeps proposal.result sanitized
      const listPropRes = await agentRequest(env, "GET", "/api/proposals?status=executed");
      expect(listPropRes.status).toBe(200);
      assertNoHiddenUuids(await listPropRes.text(), "GET /api/proposals?status=executed");
    });

    it("rejects explicit IDs, source/externalRef spoofing, and internal meta tampering on HTTP agent commands & proposals", async () => {
      applyMode("enabled_one_off");

      const forbiddenCases: Array<[string, string, Record<string, unknown>]> = [
        [
          "items.create explicit id probing closed item",
          "/api/commands/items.create",
          { id: env.closedItem.id, spaceId: env.open.id, title: "Probe" },
        ],
        [
          "items.create source spoofing",
          "/api/commands/items.create",
          { spaceId: env.open.id, title: "Spoof", source: "user" },
        ],
        [
          "items.create externalRef colliding with closed item",
          "/api/commands/items.create",
          { spaceId: env.open.id, title: "ExtRef", externalRef: `${CANARY}-ext` },
        ],
        [
          "items.create internal meta key",
          "/api/commands/items.create",
          { spaceId: env.open.id, title: "Meta", meta: { _t3WaitingKind: "handoff" } },
        ],
        [
          "items.update internal meta tampering",
          "/api/commands/items.update",
          { id: env.openItem.id, meta: { askedAbout: ["https://github.com/org/repo/pull/1"] } },
        ],
        [
          "items.update empty meta wipe",
          "/api/commands/items.update",
          { id: env.openItem.id, meta: {} },
        ],
        [
          "items.update source spoofing",
          "/api/commands/items.update",
          { id: env.openItem.id, source: "user" },
        ],
        [
          "items.update externalRef mutation",
          "/api/commands/items.update",
          { id: env.openItem.id, externalRef: "gh:99" },
        ],
        [
          "items.bulk_update meta tampering",
          "/api/commands/items.bulk_update",
          { ids: [env.openItem.id], patch: { meta: { leftAsItIsOn: "2026-12-24" } } },
        ],
        [
          "pages.create explicit id probing closed page",
          "/api/commands/pages.create",
          { id: env.closedPage.id, spaceId: env.open.id, title: "Probe" },
        ],
      ];

      for (const [desc, url, body] of forbiddenCases) {
        const res = await agentRequest(env, "POST", url, body);
        const text = await res.text();
        expect(res.status, desc).toBe(403);
        expect(text.toLowerCase(), desc).not.toContain(CANARY);
        expect(text, desc).not.toContain("Closed");
        expect(text, desc).not.toContain(env.closedItem.id);
      }

      // Proposals also reject explicit id, source, externalRef, and internal meta (422 VALIDATION)
      for (const [desc, payload] of [
        [
          "propose items.create externalRef",
          {
            commandId: "items.create",
            title: "Squat",
            payload: { spaceId: env.open.id, title: "S", externalRef: `${CANARY}-ext` },
          },
        ],
        [
          "propose items.update source",
          {
            commandId: "items.update",
            title: "Spoof",
            payload: { id: env.openItem.id, source: "user" },
          },
        ],
        [
          "propose pages.create explicit id",
          {
            commandId: "pages.create",
            title: "Page ID",
            payload: { id: env.closedPage.id, spaceId: env.open.id, title: "P" },
          },
        ],
      ] as const) {
        const res = await agentRequest(env, "POST", "/api/proposals", payload);
        const text = await res.text();
        expect(res.status, desc).toBe(422);
        expect(text.toLowerCase(), desc).not.toContain(CANARY);
        expect(text, desc).not.toContain("Closed");
      }
    });

    it("makes closed Spaces, items, and pages indistinguishable from nonexistent records on ?name= and ?idPrefix= lookups", async () => {
      applyMode("per_space");

      // 1. GET /api/spaces?name= returns identical 200 empty arrays for closed and nonexistent Spaces (never leaking details.spaceId)
      const missingSpaceRes = await agentRequest(env, "GET", "/api/spaces?name=Nonexistent");
      expect(missingSpaceRes.status).toBe(200);
      const missingSpaceBody = await missingSpaceRes.text();
      expect(JSON.parse(missingSpaceBody)).toEqual({ spaces: [], partial: true });

      for (const probe of [
        "/api/spaces?name=Closed",
        `/api/spaces?name=${env.closed.slug}`,
        `/api/spaces?name=${env.closed.id.slice(0, 8)}`,
        `/api/spaces?name=${env.closed.id}`,
        `/api/spaces?archived=true&name=${env.archivedClosed.id.slice(0, 8)}`,
      ]) {
        const res = await agentRequest(env, "GET", probe);
        expect(res.status, probe).toBe(200);
        expect(await res.text(), probe).toBe(missingSpaceBody);
      }

      // Open Space lookup by name/slug/prefix still works cleanly
      const openSpaceRes = await agentRequest(env, "GET", "/api/spaces?name=Open");
      expect(openSpaceRes.status).toBe(200);
      const openSpaceJson = (await openSpaceRes.json()) as {
        spaces: Array<{ space: { id: string } }>;
      };
      expect(openSpaceJson.spaces.map((entry) => entry.space.id)).toEqual([env.open.id]);

      // 2. GET /api/items?idPrefix= returns identical 200 empty results for closed, No-Space, and nonexistent prefixes
      const missingItemRes = await agentRequest(
        env,
        "GET",
        "/api/items?idPrefix=deadbeef&includeCompleted=true&includeArchived=true",
      );
      expect(missingItemRes.status).toBe(200);
      const missingItemBody = await missingItemRes.text();
      expect((JSON.parse(missingItemBody) as { items: unknown[] }).items).toEqual([]);

      for (const prefix of [env.closedItem.id.slice(0, 8), env.personalItem.id.slice(0, 8)]) {
        const res = await agentRequest(
          env,
          "GET",
          `/api/items?idPrefix=${prefix}&includeCompleted=true&includeArchived=true`,
        );
        expect(res.status, prefix).toBe(200);
        expect(await res.text(), prefix).toBe(missingItemBody);
      }

      // 3. GET /api/pages?idPrefix= returns identical 200 empty results for closed, No-Space, and nonexistent prefixes
      const missingPageRes = await agentRequest(
        env,
        "GET",
        "/api/pages?idPrefix=deadbeef&includeContent=true",
      );
      expect(missingPageRes.status).toBe(200);
      const missingPageBody = await missingPageRes.text();
      expect(JSON.parse(missingPageBody)).toEqual({ pages: [], total: 0, hasMore: false });

      for (const prefix of [env.closedPage.id.slice(0, 8), env.personalPage.id.slice(0, 8)]) {
        const res = await agentRequest(
          env,
          "GET",
          `/api/pages?idPrefix=${prefix}&includeContent=true`,
        );
        expect(res.status, prefix).toBe(200);
        expect(await res.text(), prefix).toBe(missingPageBody);
      }
    });

    it("hides edited-then-deleted comments (including undone comment edits) from agent GET /api/items/:id/timeline", async () => {
      applyMode("enabled_one_off");

      const cmt = env.core.createItemComment({
        itemId: env.openItem.id,
        kind: "note",
        body: "Original secret-pin-4411 before edit",
      });
      const edited = env.core.updateItemComment({
        id: cmt.id,
        itemId: env.openItem.id,
        body: "Updated secret-pin-4422 before delete",
        expectedBody: cmt.body,
        expectedUpdatedAt: cmt.updatedAt,
      });
      const editEvent = env.core
        .listEvents({ entityType: "comment", limit: 10 })
        .find((ev) => ev.action === "comment.updated" && ev.entityId === edited.id);
      if (!editEvent) throw new Error("Expected comment.updated event");
      // Undo and redo the comment edit so event.undone rows also exist before deletion
      const undoEv = env.core.undoEvent(editEvent.id);
      env.core.undoEvent(undoEv.id);

      // Soft-delete the edited comment
      env.core.deleteItemComment(edited.id, env.openItem.id);

      // Agent timeline MUST NOT contain either secret body or any deleted comment's edit/undo events
      const agentRes = await agentRequest(env, "GET", `/api/items/${env.openItem.id}/timeline`);
      expect(agentRes.status).toBe(200);
      const agentText = await agentRes.text();
      expect(agentText).not.toContain("secret-pin-4411");
      expect(agentText).not.toContain("secret-pin-4422");
      const agentTimeline = JSON.parse(agentText) as {
        entries: Array<{ entryType: string; action?: string }>;
      };
      expect(
        agentTimeline.entries.some(
          (e) => e.entryType === "event" && e.action === "comment.updated",
        ),
      ).toBe(false);

      // Human timeline preserves edit history for auditability
      const humanRes = await env.app.request(`/api/items/${env.openItem.id}/timeline`, {
        headers: { Authorization: `Bearer ${HUMAN_TOKEN}` },
      });
      expect(humanRes.status).toBe(200);
      expect(await humanRes.text()).toContain("secret-pin-4411");
    });

    it("excludes moved-to-closed proposals and scopes computeProposalDiffs/proposalAffected on GET /api/proposals, and blocks archived-Space proposals cleanly", async () => {
      applyMode("enabled_one_off");

      // Item & page start in Open with pending proposals, then move into Closed
      const movedItem = env.core.createItem({ spaceId: env.open.id, title: "Transient item" });
      const movedPage = env.core.createPage({
        spaceId: env.open.id,
        title: "Transient page",
        contentMd: "Draft",
      });
      const movedItemProp = env.core.createProposal({
        spaceId: env.open.id,
        kind: "command",
        commandId: "items.update",
        title: "Edit transient item",
        payload: { id: movedItem.id, priority: "high" },
      });
      const movedPageProp = env.core.createProposal({
        spaceId: env.open.id,
        kind: "command",
        commandId: "pages.update",
        title: "Edit transient page",
        payload: { id: movedPage.id, contentMd: "Updated" },
      });

      // Move both into Closed with canary details
      env.core.updateItem(movedItem.id, {
        spaceId: env.closed.id,
        title: `Moved secret ${CANARY} item`,
      });
      env.core.updatePage(movedPage.id, {
        spaceId: env.closed.id,
        title: `Moved secret ${CANARY} page`,
        contentMd: `Confidential ${CANARY} body`,
      });

      // Global label delete proposal affecting BOTH openItem and closedItem, plus openItem with a closed blocker
      const globalLabel = env.core.createLabel({ name: "cross-tag", color: "#10b981" });
      env.core.updateItem(env.openItem.id, {
        addLabelIds: [globalLabel.id],
        blockedByIds: [env.closedItem.id],
      });
      env.core.updateItem(env.closedItem.id, { addLabelIds: [globalLabel.id] });

      const globalLabelDelProp = env.core.createProposal({
        spaceId: null,
        kind: "command",
        commandId: "labels.delete",
        title: "Remove global cross-tag",
        payload: { id: globalLabel.id },
      });
      const openUpdateProp = env.core.createProposal({
        spaceId: env.open.id,
        kind: "command",
        commandId: "items.update",
        title: "Clear blockers on open item",
        payload: { id: env.openItem.id, blockedByIds: [] },
      });

      const listRes = await agentRequest(env, "GET", "/api/proposals?status=pending&limit=200");
      expect(listRes.status).toBe(200);
      const listText = await listRes.text();
      expect(listText.toLowerCase()).not.toContain(CANARY);
      expect(listText).not.toContain(env.closedItem.id);
      expect(listText).not.toContain(env.closed.id);
      expect(listText).not.toContain(movedItemProp.id);
      expect(listText).not.toContain(movedPageProp.id);

      const parsed = JSON.parse(listText) as {
        proposals: Array<{ id: string }>;
        diffs: Record<string, { affected?: { total: number; items: Array<{ id: string }> } }>;
      };
      expect(parsed.proposals.map((p) => p.id)).toContain(globalLabelDelProp.id);
      expect(parsed.proposals.map((p) => p.id)).toContain(openUpdateProp.id);
      expect(parsed.diffs[globalLabelDelProp.id]?.affected?.total).toBe(1);
      expect(parsed.diffs[globalLabelDelProp.id]?.affected?.items.map((i) => i.id)).toEqual([
        env.openItem.id,
      ]);

      // Archived active Space refuses POST /api/proposals with 422, while closed+archived refuses with 403 without leaking archive state!
      const archivedActive = env.core.createSpace({
        name: "Old Garage",
        template: "project",
      }).space;
      env.core.updateSpace(archivedActive.id, { archivedAt: "2026-12-20T10:00:00.000Z" });
      env.core.updateSpace(env.closed.id, { archivedAt: "2026-12-20T10:00:00.000Z" });

      const archivedActiveRes = await agentRequest(env, "POST", "/api/proposals", {
        commandId: "items.create",
        title: "Add to archived Space",
        payload: { spaceId: archivedActive.id, title: "Blocked" },
      });
      expect(archivedActiveRes.status).toBe(422);
      expect(await archivedActiveRes.text()).toMatch(/archived\. Unarchive it first/i);

      const archivedClosedRes = await agentRequest(env, "POST", "/api/proposals", {
        commandId: "items.create",
        title: "Add to closed archived Space",
        payload: { spaceId: env.closed.id, title: "Blocked" },
      });
      expect(archivedClosedRes.status).toBe(403);
      const archivedClosedText = await archivedClosedRes.text();
      expect(archivedClosedText.toLowerCase()).not.toContain("archived");
      expect(archivedClosedText.toLowerCase()).not.toContain(CANARY);
    });
  });
});
