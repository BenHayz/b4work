import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isValidOrderKey } from "@b4work/contracts";
import {
  describeItemsDueAfterTarget,
  describeProjectProgress,
  describeQuietProject,
  describeTargetDate,
  readSpaceTargetDate,
} from "@b4work/contracts/projects";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { buildWorkspaceJsonExport, buildWorkspaceMarkdownExport } from "../backup.ts";
import { commitWorkspaceImport } from "../importer.ts";
import { exportVaultMirror } from "../mirror.ts";

const at = (dateKey: string, time = "12:00") => new Date(`${dateKey}T${time}:00`);
const due = (dateKey: string) => `${dateKey}T23:59:59.000Z`;

function firstProject<T extends { id: string }>(projects?: readonly T[]): T {
  const first = projects?.[0];
  if (!first) throw new Error("Expected default list on Space");
  return first;
}

describe("project target dates, all-projects overview, and quiet projects (#120)", () => {
  let core: B4WorkCore;
  let now: Date;

  beforeEach(() => {
    now = at("2026-12-26");
    core = new B4WorkCore(":memory:", { clock: () => now });
  });

  afterEach(() => core.close());

  function on<T>(dateKey: string, fn: () => T): T {
    const prev = now;
    now = at(dateKey);
    const result = fn();
    now = prev;
    return result;
  }

  it("formats target dates, late deadlines, progress, and quiet projects in plain words", () => {
    expect(describeTargetDate("2027-03-01", "2026-12-26")).toMatchObject({
      daysRemaining: 65,
      relativeLabel: "in 65 days",
      label: "Done by March 1 · in 65 days",
    });
    expect(describeTargetDate("2026-12-26", "2026-12-26").label).toBe(
      "Done by December 26 · today",
    );
    expect(describeTargetDate("2026-12-27", "2026-12-26").label).toBe(
      "Done by December 27 · tomorrow",
    );
    expect(describeTargetDate("2026-12-24", "2026-12-26").label).toBe(
      "Target was December 24 · 2 days ago",
    );
    expect(describeItemsDueAfterTarget(0)).toBe("nothing has a deadline after that");
    expect(describeItemsDueAfterTarget(1)).toBe("1 item is due later");
    expect(describeItemsDueAfterTarget(2)).toBe("2 items are due later");
    expect(describeProjectProgress(0, 0)).toBeNull();
    expect(describeProjectProgress(2, 10)).toBe("2 of 10 done");
    expect(
      describeQuietProject(
        { lastDoneAt: "2026-12-26T12:00:00.000Z", lastActivityAt: "2026-12-26T12:00:00.000Z" },
        "2027-01-16",
      ),
    ).toMatch(/^Nothing done since Dec 26, 2026, and nothing planned$/);
  });

  it("stores targetDate on promoted Projects, preserves it across Undo/Redo, and logs it in History", () => {
    const { space: movingSpace, projects } = core.createSpace({
      name: "Moving house",
      template: "project",
      targetDate: "2027-03-01",
    });
    const project = firstProject(projects);
    expect(project.kind).toBe("project");
    expect(project.targetDate).toBe("2027-03-01");
    expect(readSpaceTargetDate(movingSpace.settings)).toBeNull();

    // Creating a Space without targetDate starts with a plain General list
    const { projects: areaLists } = core.createSpace({ name: "Health", template: "life_area" });
    expect(areaLists?.[0]?.name).toBe("General");
    expect(areaLists?.[0]?.kind).toBe("list");

    // Non-project Spaces still reject Space-level targetDate updates
    expect(() =>
      core.createSpace({ name: "Health 2", template: "life_area", targetDate: "2027-03-01" }),
    ).toThrow(/Only project Spaces/);

    // Update, History field diff, Undo, Redo, and clear on the promoted Project
    const batchId = "set-target";
    core.updateProject(project.id, { targetDate: "2027-04-15" }, { batchId });
    expect(core.getProject(project.id)?.targetDate).toBe("2027-04-15");

    const history = core.listHistory({ entityType: "project", limit: 10 });
    const updateEntry = history.find((entry) => entry.batchId === batchId);
    expect(updateEntry?.changes).toContainEqual({
      field: "targetDate",
      label: "Target date",
      before: "2027-03-01",
      after: "2027-04-15",
    });

    core.undoBatch(batchId);
    expect(core.getProject(project.id)?.targetDate).toBe("2027-03-01");

    core.redoBatch(batchId);
    expect(core.getProject(project.id)?.targetDate).toBe("2027-04-15");

    core.updateProject(project.id, { targetDate: null });
    expect(core.getProject(project.id)?.targetDate).toBeNull();
  });

  it("reports Space & Project progress (including archived completions) and items due after targetDate", () => {
    const { space, statuses, projects } = core.createSpace({
      name: "Moving house",
      template: "project",
      targetDate: "2027-03-01",
    });
    const project = firstProject(projects);
    const canceledStatusId = statuses.find((s) => s.group === "canceled")?.id;

    // 8 open top-level, 2 done top-level (1 archived), 1 canceled, 1 open-archived
    const keys = core.createItem({
      spaceId: space.id,
      title: "Hand over keys",
      dueAt: due("2027-03-10"),
    });
    core.createItem({
      spaceId: space.id,
      parentId: keys.id,
      title: "Return spare key",
      dueAt: due("2027-03-12"),
    });
    core.createItem({
      spaceId: space.id,
      title: "Book movers",
      dueAt: due("2027-02-20"),
    });
    for (let i = 0; i < 6; i += 1) {
      core.createItem({ spaceId: space.id, title: `Pack room ${i + 1}` });
    }
    const done1 = core.createItem({ spaceId: space.id, title: "Sign lease" });
    core.updateItem(done1.id, { completedAt: now.toISOString() });
    const done2 = core.createItem({ spaceId: space.id, title: "Pay deposit" });
    core.updateItem(done2.id, { completedAt: now.toISOString() });
    core.updateItem(done2.id, { archivedAt: now.toISOString() });
    core.createItem({
      spaceId: space.id,
      title: "Cancel old plan",
      statusId: canceledStatusId,
    });
    const dropped = core.createItem({ spaceId: space.id, title: "Maybe repaint" });
    core.updateItem(dropped.id, { archivedAt: now.toISOString() });

    const overview = core.getSpaceOverview(space.id);
    expect(overview?.progress).toEqual({ done: 2, total: 10 });
    const projEntry = overview?.projects?.find((p) => p.project.id === project.id);
    expect(projEntry?.project.targetDate).toBe("2027-03-01");
    expect(projEntry?.doneItems).toBe(2);
    expect(projEntry?.totalItems).toBe(10);
    expect(projEntry?.dueAfterTargetCount).toBe(2);
  });

  it("shows upcoming project target dates on Today in the last 7 days and exports them in .ics", () => {
    const { space: soon, projects: soonLists } = core.createSpace({
      name: "Moving house",
      template: "project",
      targetDate: "2027-01-02",
    });
    const soonProj = core.updateProject(firstProject(soonLists).id, { name: "Moving house" });
    core.createItem({ spaceId: soon.id, title: "Pack kitchen", dueAt: due("2027-01-05") });

    const { space: far, projects: farLists } = core.createSpace({
      name: "Book launch",
      template: "project",
      targetDate: "2027-03-01",
    });
    const farProj = core.updateProject(firstProject(farLists).id, { name: "Book launch" });
    core.createItem({ spaceId: far.id, title: "Edit chapter 1" });

    // On 2026-12-26: Moving house is 7 days away (shown), Book launch is 65 days away (not shown)
    const todaySummary = core.getTodaySummary("2026-12-26");
    expect(todaySummary.upcomingProjects).toEqual([
      {
        spaceId: soon.id,
        spaceName: "Moving house",
        spaceSlug: soon.slug,
        spaceColor: soon.color,
        projectId: soonProj.id,
        projectName: "Moving house",
        projectSlug: soonProj.slug,
        projectColor: soonProj.color,
        projectStatus: "active",
        targetDate: "2027-01-02",
        doneItems: 0,
        totalItems: 1,
        openItems: 1,
        dueAfterTargetCount: 1,
      },
    ]);

    // Calendar .ics feed includes both projects' target dates without attaching VALARM
    const ics = core.exportCalendarIcs({
      summaryOnly: false,
      includeReminders: true,
      now,
    });
    expect(ics).toContain(`UID:b4work-project-target-${soonProj.id}@local`);
    expect(ics).toContain("DTSTART;VALUE=DATE:20270102");
    expect(ics).toContain("SUMMARY:Moving house (target day)");
    expect(ics).toContain(`/s/${soon.slug}/p/${soonProj.slug}`);
    expect(ics).toContain("DESCRIPTION:0 of 1 done");
    expect(ics).toContain(`UID:b4work-project-target-${farProj.id}@local`);
    // Only the due item gets a VALARM, not project target events
    expect(ics.match(/BEGIN:VALARM/g)).toHaveLength(1);
  });

  it("preserves targetDate across JSON export/import, Markdown export, and Markdown vault folder", () => {
    const { space, projects } = core.createSpace({
      name: "Moving house",
      template: "project",
      targetDate: "2027-03-01",
    });
    core.updateProject(firstProject(projects).id, { name: "Moving house" });
    core.createItem({ spaceId: space.id, title: "Pack boxes" });

    // JSON export -> fresh workspace import
    const exportedJson = JSON.stringify(buildWorkspaceJsonExport(core));
    const dest = new B4WorkCore(":memory:", { clock: () => now });
    try {
      commitWorkspaceImport(dest, { format: "b4work_json", content: exportedJson });
      const importedSpace = dest.listSpaces().find((s) => s.name === "Moving house");
      if (!importedSpace) throw new Error("Expected imported Space");
      const importedProj = dest.listProjects(importedSpace.id)[0];
      expect(importedProj?.kind).toBe("project");
      expect(importedProj?.targetDate).toBe("2027-03-01");
    } finally {
      dest.close();
    }

    // Markdown export includes Target date
    const md = buildWorkspaceMarkdownExport(core);
    expect(md).toContain("target 2027-03-01");

    // Markdown vault folder index includes project target date
    const tempDir = mkdtempSync(join(tmpdir(), "b4work-target-mirror-"));
    try {
      const vaultDir = join(tempDir, "vault");
      exportVaultMirror(core, vaultDir);
      const indexPath = join(vaultDir, "B4WORK_INDEX.md");
      expect(existsSync(indexPath)).toBe(true);
      const indexMd = readFileSync(indexPath, "utf8");
      expect(indexMd).toContain("Moving house");
      expect(indexMd).toContain("Target date: 2027-03-01");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("summarizes all projects and surfaces stalled projects in Weekly review (excluding plain lists and life areas)", () => {
    // Day 0: 2026-12-26 — create 3 promoted projects + 1 plain list in a life area
    const {
      space: moving,
      statuses: movingStatuses,
      projects: movingLists,
    } = core.createSpace({
      name: "Moving house",
      template: "project",
      targetDate: "2027-03-01",
    });
    core.updateProject(firstProject(movingLists).id, { name: "Moving house" });
    const { space: kitchen, projects: kitchenLists } = core.createSpace({
      name: "Kitchen renovation",
      template: "project",
      targetDate: "2027-02-15",
    });
    const kitchenProj = core.updateProject(firstProject(kitchenLists).id, {
      name: "Kitchen renovation",
    });
    const { space: garden, projects: gardenLists } = core.createSpace({
      name: "Garden beds",
      template: "project",
    });
    core.updateProject(firstProject(gardenLists).id, { name: "Garden beds", kind: "project" });
    const { space: health } = core.createSpace({
      name: "Health",
      template: "life_area",
    });

    // Moving house: 1 item in progress, 1 done
    const movingInProg = movingStatuses.find((s) => s.group === "in_progress")?.id;
    core.createItem({
      spaceId: moving.id,
      title: "Sort boxes",
      statusId: movingInProg,
      dueAt: due("2027-02-01"),
    });
    const movingDone = core.createItem({ spaceId: moving.id, title: "Sign contract" });
    core.updateItem(movingDone.id, { completedAt: now.toISOString() });

    // Kitchen renovation: 1 completed on Dec 26, 2 still in Todo, nothing planned or in progress
    const kitchenDone = core.createItem({ spaceId: kitchen.id, title: "Measure cabinets" });
    core.updateItem(kitchenDone.id, { completedAt: now.toISOString() });
    core.createItem({ spaceId: kitchen.id, title: "Pick tiles", dueAt: due("2027-02-20") });
    core.createItem({ spaceId: kitchen.id, title: "Order sink" });

    // Garden beds: 1 item planned for next week
    core.createItem({ spaceId: garden.id, title: "Order soil", scheduledFor: "2027-01-20" });

    // Health (life area with plain General list): open item untouched for 3 weeks — must NOT appear in Weekly review
    core.createItem({ spaceId: health.id, title: "Book dentist" });

    // Advance clock 3 weeks ahead to 2027-01-16
    now = at("2027-01-16");

    // 1. All-projects overview (promoted projects only by default, or all Spaces with includeAllSpaces)
    const projectsOnly = core.listProjectsOverview({ dateKey: "2027-01-16" });
    expect(projectsOnly.map((p) => p.project?.name)).toEqual([
      "Kitchen renovation",
      "Moving house",
      "Garden beds",
    ]);
    const kitchenRow = projectsOnly.find((p) => p.project?.id === kitchenProj.id);
    expect(kitchenRow).toMatchObject({
      targetDate: "2027-02-15",
      openItems: 2,
      doneItems: 1,
      totalItems: 3,
      doneLast7Days: 0,
      dueAfterTargetCount: 1,
      isQuiet: true,
      nextDue: { title: "Pick tiles" },
    });
    const allSpaces = core.listProjectsOverview({
      dateKey: "2027-01-16",
      includeAllSpaces: true,
    });
    expect(allSpaces.map((p) => p.space.name)).toContain("Health");
    expect(allSpaces.find((p) => !p.project && p.space.id === health.id)?.isQuiet).toBe(false);

    // 2. Weekly review surfaces ONLY Kitchen renovation (not Moving house, Garden beds, or Health)
    const review = core.getWeeklyReview({ date: "2027-01-16", week: "this" });
    expect(review.quietProjects.map((p) => p.projectName)).toEqual(["Kitchen renovation"]);
    expect(review.quietProjects[0]).toMatchObject({
      openItems: 2,
      doneItems: 1,
      totalItems: 3,
      targetDate: "2027-02-15",
    });

    // Weekly review page documents Projects standing still
    const { page } = core.writeWeeklyPage({ date: "2027-01-16", week: "this" });
    expect(page.contentMd).toContain("## Projects standing still");
    expect(page.contentMd).toContain("**Kitchen renovation");

    // 3. "Leave as is" hides Kitchen renovation for 7 days without faking lastActivityAt, and Undo restores it
    const leaveBatch = "leave-kitchen";
    core.updateProject(
      kitchenProj.id,
      { settings: { leftAsItIsOn: "2027-01-16" } },
      { batchId: leaveBatch },
    );
    expect(core.getWeeklyReview({ date: "2027-01-16" }).quietProjects).toEqual([]);
    expect(
      core
        .listProjectsOverview({ dateKey: "2027-01-16" })
        .find((p) => p.project?.id === kitchenProj.id)?.lastActivityAt,
    ).toBe(at("2026-12-26").toISOString());

    core.undoBatch(leaveBatch);
    expect(
      core.getWeeklyReview({ date: "2027-01-16" }).quietProjects.map((p) => p.projectName),
    ).toEqual(["Kitchen renovation"]);

    core.redoBatch(leaveBatch);
    on("2027-01-22", () => {
      expect(core.getWeeklyReview({ date: "2027-01-22" }).quietProjects).toEqual([]);
    });
    on("2027-01-23", () => {
      expect(
        core.getWeeklyReview({ date: "2027-01-23" }).quietProjects.map((p) => p.projectName),
      ).toEqual(["Kitchen renovation"]);
    });
  });

  it("excludes archived Spaces from active Projects overview, Today, Weekly review, and global .ics, and follows Space order", () => {
    const { space: zebra, projects: zebraLists } = core.createSpace({
      name: "Zebra project",
      template: "project",
    });
    core.updateProject(firstProject(zebraLists).id, { name: "Zebra project", kind: "project" });
    const { space: alpha, projects: alphaLists } = core.createSpace({
      name: "Alpha project",
      template: "project",
    });
    core.updateProject(firstProject(alphaLists).id, { name: "Alpha project", kind: "project" });
    const { space: soon, projects: soonLists } = core.createSpace({
      name: "Quick launch",
      template: "project",
      targetDate: "2026-12-30",
    });
    const soonProj = core.updateProject(firstProject(soonLists).id, { name: "Quick launch" });
    core.createItem({ spaceId: soon.id, title: "Ship release" });

    // Reorder undated Spaces: Zebra before Alpha (reversing alphabetical)
    core.reorderSpaces({ spaceIds: [zebra.id, alpha.id, soon.id] });
    expect(
      core.listProjectsOverview({ dateKey: "2026-12-26" }).map((p) => p.project?.name),
    ).toEqual(["Quick launch", "Zebra project", "Alpha project"]);

    // Archiving Quick launch hides it from Projects overview, Today upcoming projects, global .ics, and quiet projects
    core.updateSpace(soon.id, { archivedAt: now.toISOString() });
    expect(
      core.listProjectsOverview({ dateKey: "2026-12-26" }).map((p) => p.project?.name),
    ).toEqual(["Zebra project", "Alpha project"]);
    expect(core.getTodaySummary("2026-12-26").upcomingProjects ?? []).toEqual([]);
    const ics = core.exportCalendarIcs({ now });
    expect(ics).not.toContain(`UID:b4work-project-target-${soonProj.id}@local`);

    now = at("2027-01-16");
    expect(core.getWeeklyReview({ date: "2027-01-16" }).quietProjects).toEqual([]);

    // Unarchiving brings it back cleanly
    core.updateSpace(soon.id, { archivedAt: null });
    expect(
      core.listProjectsOverview({ dateKey: "2027-01-16" }).map((p) => p.project?.name),
    ).toEqual(["Quick launch", "Zebra project", "Alpha project"]);
  });

  it("counts doneLast7Days accurately for promoted Projects (and respects agentSpaceScope)", () => {
    const { space: renovation, projects: renLists } = core.createSpace({
      name: "Renovation",
      template: "project",
    });
    const renGeneral = core.updateProject(firstProject(renLists).id, { kind: "project" });
    const { space: closedSpace, projects: closedLists } = core.createSpace({
      name: "Private work",
      template: "project",
    });
    const closedProj = core.updateProject(firstProject(closedLists).id, { kind: "project" });
    core.setModuleConfig("agents", { spaceId: closedSpace.id, enabled: false });

    const kitchenProj = core.createProject({ spaceId: renovation.id, name: "Kitchen remodel" });

    // Items finished within the last 7 days (2026-12-20..2026-12-26)
    const spaceDoneToday = core.createItem({ spaceId: renovation.id, title: "Order paint" });
    core.updateItem(spaceDoneToday.id, { completedAt: at("2026-12-26").toISOString() });

    const projDoneToday = core.createItem({
      spaceId: renovation.id,
      projectId: kitchenProj.id,
      title: "Install sink",
    });
    core.updateItem(projDoneToday.id, { completedAt: at("2026-12-26").toISOString() });

    const projDoneEdge = core.createItem({
      spaceId: renovation.id,
      projectId: kitchenProj.id,
      title: "Measure counter",
    });
    core.updateItem(projDoneEdge.id, { completedAt: at("2026-12-20").toISOString() });

    // Item finished 8 days ago (2026-12-18) must NOT count in doneLast7Days
    const projDoneOld = core.createItem({
      spaceId: renovation.id,
      projectId: kitchenProj.id,
      title: "Old sketch",
    });
    core.updateItem(projDoneOld.id, { completedAt: at("2026-12-18").toISOString() });

    // Completed item in a closed Space
    const closedDone = core.createItem({ spaceId: closedSpace.id, title: "Private task" });
    core.updateItem(closedDone.id, { completedAt: at("2026-12-26").toISOString() });

    // Sample project completions never inflate doneLast7Days
    core.addSample();

    const overview = core.listProjectsOverview({ dateKey: "2026-12-26" });
    const renGeneralRow = overview.find((p) => p.project?.id === renGeneral.id);
    const kitchenRow = overview.find((p) => p.project?.id === kitchenProj.id);
    const closedRow = overview.find((p) => p.project?.id === closedProj.id);

    expect(renGeneralRow?.doneLast7Days).toBe(1);
    expect(kitchenRow?.doneLast7Days).toBe(2);
    expect(closedRow?.doneLast7Days).toBe(1);

    // Scoped agent sees Renovation & Kitchen remodel counts accurately and never sees Private work
    const scopedOverview = core.listProjectsOverview({
      dateKey: "2026-12-26",
      agentSpaceScope: core.getAgentAccess().scope,
    });
    expect(scopedOverview.find((p) => p.project?.id === renGeneral.id)?.doneLast7Days).toBe(1);
    expect(scopedOverview.find((p) => p.project?.id === kitchenProj.id)?.doneLast7Days).toBe(2);
    expect(scopedOverview.some((p) => p.space.id === closedSpace.id)).toBe(false);
  });

  it("rejects invalid project order keys and rebalances corrupted legacy positions cleanly", () => {
    const { space } = core.createSpace({ name: "Orders", template: "project" });
    const first = core.createProject({ spaceId: space.id, name: "Alpha" });

    expect(() => core.createProject({ spaceId: space.id, name: "Zero", position: "0" })).toThrow(
      /Invalid order key/,
    );
    expect(() => core.updateProject(first.id, { position: "a10" })).toThrow(/Invalid order key/);

    core.conn.db.prepare("UPDATE projects SET position = '~' WHERE id = ?").run(first.id);
    const second = core.createProject({ spaceId: space.id, name: "Beta" });
    expect(isValidOrderKey(second.position)).toBe(true);
    const listed = core.listProjects(space.id);
    expect(listed.map((p) => p.name)).toEqual(["General", "Alpha", "Beta"]);
    expect(listed.every((p) => isValidOrderKey(p.position))).toBe(true);
  });
});
