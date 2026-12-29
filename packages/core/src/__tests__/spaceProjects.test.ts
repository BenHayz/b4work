import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { buildWorkspaceJsonExport, verifySqliteBackup } from "../backup.ts";
import { CommandRegistry } from "../commands.ts";
import { commitWorkspaceImport, previewWorkspaceImport } from "../importer.ts";
import { createItemUpdateEffects } from "../index.ts";
import { exportVaultMirror, importVaultMirror } from "../mirror.ts";

const at = (dateKey: string, time = "12:00") => new Date(`${dateKey}T${time}:00`);

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

describe("First-class Projects inside Spaces (core:28)", () => {
  let core: B4WorkCore;
  let now: Date;
  const tempDirs: string[] = [];

  beforeEach(() => {
    now = at("2026-12-26");
    core = new B4WorkCore(":memory:", { clock: () => now });
  });

  afterEach(() => {
    core.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates projects schema & indexes, enforces unique slugs per Space, and supports CRUD + reorder + progress", () => {
    const { space: workshop, statuses } = core.createSpace({
      name: "Workshop",
      template: "life_area",
    });
    const { space: studio } = core.createSpace({ name: "Studio", template: "life_area" });

    // Schema & FK check
    expect(core.conn.db.prepare("PRAGMA foreign_key_check;").all()).toEqual([]);
    const indexes = (
      core.conn.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%project%'",
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(indexes).toEqual(
      expect.arrayContaining([
        "idx_projects_space_pos",
        "idx_projects_space_slug",
        "idx_items_project",
      ]),
    );

    const launch = core.createProject({
      spaceId: workshop.id,
      name: "Website launch",
      description: "Ship the redesigned site",
      color: "#10b981",
      targetDate: "2027-01-15",
    });
    const cleanup = core.createProject({
      spaceId: workshop.id,
      name: "Backend cleanup",
      status: "planned",
    });
    // Same slug allowed in a different Space, while duplicate name in same Space gets a unique slug
    const otherLaunch = core.createProject({ spaceId: studio.id, name: "Website launch" });
    const launch2 = core.createProject({ spaceId: workshop.id, name: "Website launch" });

    expect(launch.slug).toBe("website-launch");
    expect(otherLaunch.slug).toBe("website-launch");
    expect(launch2.slug).toBe("website-launch-2");

    // Optimistic version check on update
    const updated = core.updateProject(launch.id, {
      description: "Ship the v2 site",
      expectedVersion: launch.version,
    });
    expect(updated.version).toBe(launch.version + 1);
    expect(() =>
      core.updateProject(launch.id, {
        name: "Stale write",
        expectedVersion: launch.version,
      }),
    ).toThrow(/changed|version/i);

    // Reorder + undo
    const reordered = core.reorderProjects({
      spaceId: workshop.id,
      ids: [cleanup.id, launch.id, launch2.id],
    });
    expect(reordered.map((p) => p.id)).toEqual([cleanup.id, launch.id, launch2.id]);
    const reorderEvents = core.listEvents({ entityType: "projects", limit: 1 });
    expect(reorderEvents[0]?.action).toBe("projects.reordered");
    core.undoChange(must(reorderEvents[0], "reorder event").id);
    expect(core.listProjects(workshop.id).map((p) => p.id)).toEqual([
      launch.id,
      cleanup.id,
      launch2.id,
    ]);

    // Live progress counts: open, inProgress, done (including archived done), canceled excluded, dueAfterTarget
    const inProgress = must(
      statuses.find((s) => s.group === "in_progress"),
      "in_progress status",
    );
    const done = must(
      statuses.find((s) => s.group === "done"),
      "done status",
    );
    const canceled = must(
      statuses.find((s) => s.group === "canceled"),
      "canceled status",
    );

    core.createItem({
      spaceId: workshop.id,
      projectId: launch.id,
      title: "Draft hero",
      statusId: inProgress.id,
      dueAt: "2027-01-20T23:59:59.000Z", // after targetDate 2027-01-15
    });
    core.createItem({
      spaceId: workshop.id,
      projectId: launch.id,
      title: "Fix header",
    });
    const finished = core.createItem({
      spaceId: workshop.id,
      projectId: launch.id,
      title: "Set up domain",
      statusId: done.id,
    });
    core.updateItem(finished.id, { archivedAt: now.toISOString() });
    core.createItem({
      spaceId: workshop.id,
      projectId: launch.id,
      title: "Old idea",
      statusId: canceled.id,
    });

    const withProgress = core.listProjectsWithProgress(workshop.id);
    const launchSummary = must(
      withProgress.find((p) => p.project.id === launch.id),
      "launch summary",
    );
    expect(launchSummary.openItems).toBe(2);
    expect(launchSummary.inProgressItems).toBe(1);
    expect(launchSummary.doneItems).toBe(1);
    expect(launchSummary.totalItems).toBe(3);
    expect(launchSummary.dueAfterTargetCount).toBe(1);

    // Bootstrap attaches space.projects
    const bootstrap = core.getBootstrap({ dateKey: "2026-12-26" });
    const workshopBoot = must(
      bootstrap.spaces.find((s) => s.space.id === workshop.id),
      "workshop bootstrap",
    );
    expect(workshopBoot.projects?.map((p) => p.id)).toContain(launch.id);
    expect(workshopBoot.projects?.find((p) => p.id === launch.id)?.doneItems).toBe(1);

    // Space overview attaches overview.projects
    const overview = must(
      core.getSpaceOverview(workshop.id, { dateKey: "2026-12-26" }),
      "overview",
    );
    expect(overview.projects?.map((p) => p.project.id)).toContain(launch.id);
  });

  it("soft-deletes a project, detaches items, and re-attaches them on single undo, batch undo/redo, and Trash restore", () => {
    const { space: workshop } = core.createSpace({ name: "Workshop", template: "life_area" });
    const proj = core.createProject({ spaceId: workshop.id, name: "Q2 cleanup" });
    const itemA = core.createItem({
      spaceId: workshop.id,
      projectId: proj.id,
      title: "Prune logs",
    });
    const itemB = core.createItem({ spaceId: workshop.id, projectId: proj.id, title: "Trim deps" });

    // 1. Delete + single-event undoChange re-attaches items
    const delRes = core.deleteProject(proj.id, { batchId: "batch-del-1" });
    expect(delRes.deleted).toBe(true);
    expect(delRes.affectedItems).toBe(2);
    expect(core.getProject(proj.id)).toBeNull();
    expect(core.getItem(itemA.id)?.projectId).toBeNull();
    expect(core.getItem(itemB.id)?.projectId).toBeNull();

    const deleteEvent = must(
      core
        .listEvents({ entityType: "project", limit: 10 })
        .find((e) => e.action === "project.deleted"),
      "project delete event",
    );
    core.undoChange(deleteEvent.id);
    expect(core.getProject(proj.id)?.name).toBe("Q2 cleanup");
    expect(core.getItem(itemA.id)?.projectId).toBe(proj.id);
    expect(core.getItem(itemB.id)?.projectId).toBe(proj.id);

    // 2. Delete + batch undo + batch redo
    core.deleteProject(proj.id, { batchId: "batch-del-2" });
    expect(core.getItem(itemA.id)?.projectId).toBeNull();
    const undoBatchRes = core.undoBatch("batch-del-2");
    expect(undoBatchRes.undoneCount).toBeGreaterThanOrEqual(1);
    expect(core.getProject(proj.id)).not.toBeNull();
    expect(core.getItem(itemA.id)?.projectId).toBe(proj.id);
    expect(core.getItem(itemB.id)?.projectId).toBe(proj.id);

    core.redoUndoBatch(must(undoBatchRes.undoBatchId, "undoBatchId"));
    expect(core.getProject(proj.id)).toBeNull();
    expect(core.getItem(itemA.id)?.projectId).toBeNull();

    // 3. Trash listing + Trash restore re-attaches items
    const trash = core.listTrash({ entityType: "project" });
    expect(trash.map((t) => t.id)).toContain(proj.id);
    const restored = core.restoreFromTrash({ entityType: "project", id: proj.id });
    expect(restored.id).toBe(proj.id);
    expect(core.getProject(proj.id)).not.toBeNull();
    expect(core.getItem(itemA.id)?.projectId).toBe(proj.id);
    expect(core.getItem(itemB.id)?.projectId).toBe(proj.id);

    // 4. Permanent purge from Trash removes row and event log
    core.deleteProject(proj.id);
    const purged = core.purgeFromTrash({ entityType: "project", id: proj.id });
    expect(purged.entityType).toBe("project");
    expect(
      core.conn.db.prepare("SELECT * FROM projects WHERE id = ?").get(proj.id),
    ).toBeUndefined();
    expect(core.getItem(itemA.id)?.projectId).toBeNull();
  });

  it("enforces item projectId invariants: space inference, same-Space validation, cross-Space clear + non-harmless proposal, recurrence carry-forward, and bulk subtask promotion", () => {
    const registry = new CommandRegistry(core);
    const { space: workshop, statuses: wStatuses } = core.createSpace({
      name: "Workshop",
      template: "life_area",
    });
    const { space: home } = core.createSpace({ name: "Home", template: "life_area" });
    const launch = core.createProject({ spaceId: workshop.id, name: "Website launch" });
    const cleanup = core.createProject({ spaceId: workshop.id, name: "Backend cleanup" });

    // Infer spaceId when only projectId is provided
    const inferred = core.createItem({ projectId: launch.id, title: "Write changelog" });
    expect(inferred.spaceId).toBe(workshop.id);
    expect(inferred.projectId).toBe(launch.id);

    // Reject cross-Space projectId on create & update, and projectId with spaceId: null
    expect(() =>
      core.createItem({ spaceId: home.id, projectId: launch.id, title: "Mismatch" }),
    ).toThrow(/same Space/i);
    expect(() =>
      core.createItem({ spaceId: null, projectId: launch.id, title: "No space" }),
    ).toThrow(/Space/i);
    const homeTask = core.createItem({ spaceId: home.id, title: "Buy paint" });
    expect(() => core.updateItem(homeTask.id, { projectId: launch.id })).toThrow(/same Space/i);

    // Cross-Space move clears projectId and surfaces droppedProjectName
    const moveEffects = createItemUpdateEffects();
    const moved = core.updateItem(inferred.id, { spaceId: home.id }, { itemEffects: moveEffects });
    expect(moved.spaceId).toBe(home.id);
    expect(moved.projectId).toBeNull();
    expect(moveEffects.droppedProjectName).toBe("Website launch");

    // Cross-Space move proposal that drops projectId is NOT harmless
    const keepInProj = core.createItem({
      spaceId: workshop.id,
      projectId: launch.id,
      title: "Check SSL cert",
    });
    const { proposal } = core.submitProposal(
      {
        kind: "command",
        commandId: "items.update",
        payload: { id: keepInProj.id, spaceId: home.id },
        spaceId: home.id,
        title: "Move SSL check to Home",
        requestedBy: "mcp-agent",
      },
      (p, opts) => registry.execute(p.commandId, p.payload, opts),
    );
    expect(core.findHarmlessProposals([proposal])).toEqual([]);

    // Recurrence: carries projectId while project is open, stops once project is done/canceled/archived
    const doneStatus = must(
      wStatuses.find((s) => s.group === "done"),
      "done status",
    );
    const recurring = core.createItem({
      spaceId: workshop.id,
      projectId: launch.id,
      title: "Weekly release check",
      scheduledFor: "2026-12-26",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
    });
    const recEffects1 = createItemUpdateEffects();
    core.updateItem(recurring.id, { statusId: doneStatus.id }, { itemEffects: recEffects1 });
    const next1 = must(recEffects1.nextOccurrence, "next occurrence 1");
    expect(core.getItem(next1.id)?.projectId).toBe(launch.id);

    // Mark project done -> next occurrence should NOT carry projectId
    core.updateProject(launch.id, { status: "done" });
    const recEffects2 = createItemUpdateEffects();
    core.updateItem(next1.id, { statusId: doneStatus.id }, { itemEffects: recEffects2 });
    const next2 = must(recEffects2.nextOccurrence, "next occurrence 2");
    expect(core.getItem(next2.id)?.projectId).toBeNull();

    // Bulk promote subtasks of a parent item to top-level items in a Project
    const parent = core.createItem({ spaceId: workshop.id, title: "Big refactor" });
    const sub1 = core.createItem({
      spaceId: workshop.id,
      parentId: parent.id,
      title: "Refactor auth",
    });
    const sub2 = core.createItem({
      spaceId: workshop.id,
      parentId: parent.id,
      title: "Refactor billing",
    });
    const bulkRes = core.bulkUpdateItems({
      ids: [sub1.id, sub2.id],
      patch: { parentId: null, projectId: cleanup.id },
    });
    expect(bulkRes.updatedCount).toBe(2);
    expect(core.getItem(sub1.id)?.parentId).toBeNull();
    expect(core.getItem(sub1.id)?.projectId).toBe(cleanup.id);
    expect(core.getItem(sub2.id)?.parentId).toBeNull();
    expect(core.getItem(sub2.id)?.projectId).toBe(cleanup.id);

    // Filter items by projectId and "none"
    const inCleanup = core.listItems({ spaceId: workshop.id, projectId: cleanup.id });
    expect(inCleanup.map((i) => i.title).sort()).toEqual(["Refactor auth", "Refactor billing"]);
    const unassigned = core.listItems({ spaceId: workshop.id, projectId: "none" });
    expect(unassigned.map((i) => i.id)).toContain(parent.id);
    expect(unassigned.map((i) => i.id)).not.toContain(sub1.id);
  });

  it("integrates Space Projects alongside project Spaces in All-Projects overview, Today, Weekly review, .ics, JSON export/import, and Vault Mirror", () => {
    now = at("2026-12-10");
    const { space: workshop } = core.createSpace({ name: "Workshop", template: "life_area" });
    const { space: legacyProject } = core.createSpace({
      name: "Moving house",
      template: "project",
      targetDate: "2026-12-30",
    });
    const activeProj = core.createProject({
      spaceId: workshop.id,
      name: "Website launch",
      status: "active",
      targetDate: "2026-12-29",
    });
    const pausedProj = core.createProject({
      spaceId: workshop.id,
      name: "Old redesign",
      status: "paused",
    });

    const dnsItem = core.createItem({
      spaceId: workshop.id,
      projectId: activeProj.id,
      title: "Finalize DNS",
    });
    core.createItem({ spaceId: workshop.id, projectId: pausedProj.id, title: "Archive mocks" });
    core.createItem({ spaceId: legacyProject.id, title: "Pack boxes" });

    // Advance clock > 7 days so active projects with untouched open items become quiet
    now = at("2026-12-26");

    // 1. All-Projects overview includes both active Space Projects and project Spaces
    const overview = core.listProjectsOverview({ dateKey: "2026-12-26" });
    expect(overview.some((p) => p.project?.id === activeProj.id)).toBe(true);
    expect(overview.some((p) => !p.project && p.space.id === legacyProject.id)).toBe(true);
    expect(overview.some((p) => p.project?.id === pausedProj.id)).toBe(true);

    // 2. Today upcoming project targets include both
    const today = core.getTodaySummary("2026-12-26");
    expect(today.upcomingProjects?.map((p) => p.projectName ?? p.spaceName)).toEqual([
      "Website launch",
      "Moving house",
    ]);

    // 3. Weekly review quiet projects include active Space Project & project Space, but NOT paused
    const quiet = core.getWeeklyReview({ date: "2026-12-26", week: "this" }).quietProjects;
    expect(quiet.map((p) => p.projectName ?? p.spaceName)).toContain("Website launch");
    expect(quiet.map((p) => p.projectName ?? p.spaceName)).toContain("Moving house");
    expect(quiet.map((p) => p.projectName ?? p.spaceName)).not.toContain("Old redesign");

    // Leave Space Project as is -> disappears from quiet list
    core.updateProject(activeProj.id, { settings: { leftAsItIsOn: "2026-12-26" } });
    expect(
      core
        .getWeeklyReview({ date: "2026-12-26", week: "this" })
        .quietProjects.map((p) => p.projectName),
    ).not.toContain("Website launch");

    // 4. Calendar .ics export includes Space Project target milestone
    const ics = core.exportCalendarIcs({ includeCycles: false });
    expect(ics).toContain(`UID:b4work-project-target-${activeProj.id}@local`);
    expect(ics).toContain("SUMMARY:Website launch (target day)");
    expect(ics).toContain("/s/workshop/p/website-launch");
    expect(ics).toContain("CATEGORIES:Workshop");

    // 5. JSON export + import round-trip preserves projects and item.projectId
    const exportedJson = JSON.stringify(buildWorkspaceJsonExport(core));
    const dst = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const preview = previewWorkspaceImport(dst, {
        format: "b4work_json",
        content: exportedJson,
      });
      expect(preview.counts.projects).toBe(2);
      const committed = commitWorkspaceImport(dst, {
        format: "b4work_json",
        content: exportedJson,
      });
      expect(committed.created.projects).toBe(2);
      const dstWorkshop = must(
        dst.listSpaces().find((s) => s.name === "Workshop"),
        "dst workshop",
      );
      const dstLaunch = must(
        dst.listProjects(dstWorkshop.id).find((p) => p.name === "Website launch"),
        "dst launch",
      );
      expect(dstLaunch.targetDate).toBe("2026-12-29");
      const dstItem = must(
        dst.listItems({ spaceId: dstWorkshop.id }).find((i) => i.title === "Finalize DNS"),
        "dst item",
      );
      expect(dstItem.projectId).toBe(dstLaunch.id);
    } finally {
      dst.close();
    }

    // 6. Vault Mirror export + import preserves b4work_project frontmatter
    const mirrorDir = mkdtempSync(join(tmpdir(), "b4work-mirror-proj-"));
    tempDirs.push(mirrorDir);
    exportVaultMirror(core, mirrorDir);
    const exportedTaskFile = join(
      mirrorDir,
      "Spaces",
      "workshop",
      "Items",
      `finalize-dns-${dnsItem.id.slice(0, 8)}.md`,
    );
    const md = readFileSync(exportedTaskFile, "utf8");
    expect(md).toContain('b4work_project: "Website launch"');

    // Change project in frontmatter to Old redesign and import back
    writeFileSync(
      exportedTaskFile,
      md.replace('b4work_project: "Website launch"', 'b4work_project: "Old redesign"'),
      "utf8",
    );
    importVaultMirror(core, mirrorDir, { force: true });
    const reimported = must(
      core.listItems({ spaceId: workshop.id }).find((i) => i.title === "Finalize DNS"),
      "reimported item",
    );
    expect(reimported.projectId).toBe(pausedProj.id);

    // 7. Backup verification counts projects
    const dbDir = mkdtempSync(join(tmpdir(), "b4work-bak-proj-"));
    tempDirs.push(dbDir);
    const dbPath = join(dbDir, "state.sqlite");
    const diskCore = new B4WorkCore(dbPath);
    try {
      const { space: s } = diskCore.createSpace({ name: "Workshop", template: "life_area" });
      diskCore.createProject({ spaceId: s.id, name: "Website launch" });
    } finally {
      diskCore.close();
    }
    const verified = verifySqliteBackup(dbPath);
    expect(verified.ok).toBe(true);
    expect(verified.counts.projects).toBe(1);
  });
});
