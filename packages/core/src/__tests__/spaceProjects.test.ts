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

describe("Space Lists & Promotable Projects (core:28 + core:31)", () => {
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

  it("auto-creates a renameable General list on every Space, supports promoting/demoting to Project, and supports CRUD + reorder + progress", () => {
    const {
      space: workshop,
      statuses,
      projects: initialWorkshopLists,
    } = core.createSpace({
      name: "Workshop",
      template: "life_area",
    });
    const { space: studio } = core.createSpace({ name: "Studio", template: "life_area" });

    // Every new Space auto-creates a plain "General" list that can be renamed or promoted to a Project
    const general = must(initialWorkshopLists?.[0], "auto-created General list");
    expect(general.name).toBe("General");
    expect(general.slug).toBe("general");
    expect(general.kind).toBe("list");
    expect(core.listProjects(workshop.id).map((p) => p.id)).toEqual([general.id]);
    // Plain lists do not show up in global Projects overview
    expect(core.listProjectsOverview({ dateKey: "2026-12-26" })).toEqual([]);

    // Renaming and promoting/demoting the auto-created list works with Undo/Redo & History diffs
    const renamedGeneral = core.updateProject(general.id, { name: "Inbox & General" });
    expect(renamedGeneral.name).toBe("Inbox & General");
    const promoteBatch = "batch-promote-general";
    const promoted = core.updateProject(
      general.id,
      { kind: "project", targetDate: "2027-02-01" },
      { batchId: promoteBatch },
    );
    expect(promoted.kind).toBe("project");
    expect(core.listProjectsOverview({ dateKey: "2026-12-26" }).map((p) => p.project?.id)).toEqual([
      general.id,
    ]);
    core.undoBatch(promoteBatch);
    expect(core.getProject(general.id)?.kind).toBe("list");
    expect(core.listProjectsOverview({ dateKey: "2026-12-26" })).toEqual([]);
    // Rename back to General for clarity
    core.updateProject(general.id, { name: "General" });

    // Creating a Space and undoing the batch removes both Space and its auto-created list
    const { space: tempSpace } = core.createSpace(
      { name: "Temp Space", template: "blank" },
      { batchId: "batch-temp-space" },
    );
    expect(core.listProjects(tempSpace.id)).toHaveLength(1);
    core.undoBatch("batch-temp-space");
    expect(core.getSpace(tempSpace.id)).toBeNull();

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

    // Reorder + undo (includes auto-created General list at the front)
    const reordered = core.reorderProjects({
      spaceId: workshop.id,
      ids: [cleanup.id, launch.id, launch2.id, general.id],
    });
    expect(reordered.map((p) => p.id)).toEqual([cleanup.id, launch.id, launch2.id, general.id]);
    const reorderEvents = core.listEvents({ entityType: "projects", limit: 1 });
    expect(reorderEvents[0]?.action).toBe("projects.reordered");
    core.undoChange(must(reorderEvents[0], "reorder event").id);
    expect(core.listProjects(workshop.id).map((p) => p.id)).toEqual([
      general.id,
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

  it("soft-deletes a list/project together with its items, guards the last active list, and restores both on undo, batch undo/redo, and Trash restore", () => {
    const { space: workshop, projects: initialLists } = core.createSpace({
      name: "Workshop",
      template: "life_area",
    });
    const general = must(initialLists?.[0], "auto-created General list");

    // Last active list in a Space cannot be deleted or archived
    expect(() => core.deleteProject(general.id)).toThrow(/at least one list/i);
    expect(() => core.updateProject(general.id, { archivedAt: now.toISOString() })).toThrow(
      /at least one active list/i,
    );

    const proj = core.createProject({ spaceId: workshop.id, name: "Q2 cleanup" });
    const itemA = core.createItem({
      spaceId: workshop.id,
      projectId: proj.id,
      title: "Prune logs",
    });
    const itemB = core.createItem({ spaceId: workshop.id, projectId: proj.id, title: "Trim deps" });

    // 1. Delete soft-deletes both project and its items; single-event undoChange restores both
    const delRes = core.deleteProject(proj.id, { batchId: "batch-del-1" });
    expect(delRes.deleted).toBe(true);
    expect(delRes.affectedItems).toBe(2);
    expect(core.getProject(proj.id)).toBeNull();
    expect(core.getItem(itemA.id)).toBeNull();
    expect(core.getItem(itemB.id)).toBeNull();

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
    expect(core.getItem(itemA.id)).toBeNull();
    const undoBatchRes = core.undoBatch("batch-del-2");
    expect(undoBatchRes.undoneCount).toBeGreaterThanOrEqual(1);
    expect(core.getProject(proj.id)).not.toBeNull();
    expect(core.getItem(itemA.id)?.projectId).toBe(proj.id);
    expect(core.getItem(itemB.id)?.projectId).toBe(proj.id);

    core.redoUndoBatch(must(undoBatchRes.undoBatchId, "undoBatchId"));
    expect(core.getProject(proj.id)).toBeNull();
    expect(core.getItem(itemA.id)).toBeNull();

    // 3. Trash listing + Trash restore restores both project and its co-deleted items
    const trash = core.listTrash({ entityType: "project" });
    expect(trash.map((t) => t.id)).toContain(proj.id);
    const restored = core.restoreFromTrash({ entityType: "project", id: proj.id });
    expect(restored.id).toBe(proj.id);
    expect(restored.relinkedItemCount).toBe(2);
    expect(core.getProject(proj.id)).not.toBeNull();
    expect(core.getItem(itemA.id)?.projectId).toBe(proj.id);
    expect(core.getItem(itemB.id)?.projectId).toBe(proj.id);

    // 4. Restoring an individual trashed item whose list is still trashed heals it to General
    core.deleteProject(proj.id);
    const healed = core.restoreFromTrash({ entityType: "item", id: itemA.id });
    expect(healed.warnings.some((w) => w.includes("General"))).toBe(true);
    expect(core.getItem(itemA.id)?.projectId).toBe(general.id);

    // 5. Permanent purge from Trash removes row and event log
    const purged = core.purgeFromTrash({ entityType: "project", id: proj.id });
    expect(purged.entityType).toBe("project");
    expect(
      core.conn.db.prepare("SELECT * FROM projects WHERE id = ?").get(proj.id),
    ).toBeUndefined();
    expect(core.getItem(itemA.id)?.projectId).toBe(general.id);
  });

  it("enforces strict Space -> List invariants: auto-default list, no null projectId in Space, space inference, cross-Space default list, recurrence fallback, and bulk subtask promotion", () => {
    const registry = new CommandRegistry(core);
    const {
      space: workshop,
      statuses: wStatuses,
      projects: workshopLists,
    } = core.createSpace({
      name: "Workshop",
      template: "life_area",
    });
    const workshopGeneral = must(workshopLists?.[0], "workshop General list");
    const { space: home, projects: homeLists } = core.createSpace({
      name: "Home",
      template: "life_area",
    });
    const homeGeneral = must(homeLists?.[0], "home General list");
    const launch = core.createProject({ spaceId: workshop.id, name: "Website launch" });
    const cleanup = core.createProject({ spaceId: workshop.id, name: "Backend cleanup" });

    // Creating a Space item without projectId auto-assigns the Space's default list
    const homeTask = core.createItem({ spaceId: home.id, title: "Buy paint" });
    expect(homeTask.projectId).toBe(homeGeneral.id);

    // Explicit projectId: null inside a Space is rejected in strict mode
    expect(() =>
      core.createItem({ spaceId: home.id, projectId: null, title: "Orphan item" }),
    ).toThrow(/belongs to a list/i);
    expect(() => core.updateItem(homeTask.id, { projectId: null })).toThrow(/belongs to a list/i);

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
    expect(() => core.updateItem(homeTask.id, { projectId: launch.id })).toThrow(/same Space/i);

    // Cross-Space move auto-assigns destination Space's default list and notes promoted Project stayed behind
    const moveEffects = createItemUpdateEffects();
    const moved = core.updateItem(inferred.id, { spaceId: home.id }, { itemEffects: moveEffects });
    expect(moved.spaceId).toBe(home.id);
    expect(moved.projectId).toBe(homeGeneral.id);
    expect(moveEffects.droppedProjectName).toBe("Website launch");

    // Cross-Space move proposal that leaves a project is NOT harmless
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

    // Recurrence: carries projectId while project is open, falls back to Space's default list once project is done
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

    // Mark project done -> next occurrence falls back to Workshop's default list (never null in a Space)
    core.updateProject(launch.id, { status: "done" });
    const recEffects2 = createItemUpdateEffects();
    core.updateItem(next1.id, { statusId: doneStatus.id }, { itemEffects: recEffects2 });
    const next2 = must(recEffects2.nextOccurrence, "next occurrence 2");
    expect(core.getItem(next2.id)?.projectId).toBe(workshopGeneral.id);

    // Bulk promote subtasks of a parent item to top-level items in a Project
    const parent = core.createItem({ spaceId: workshop.id, title: "Big refactor" });
    expect(parent.projectId).toBe(workshopGeneral.id);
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

    // Filter items by list/project ID
    const inCleanup = core.listItems({ spaceId: workshop.id, projectId: cleanup.id });
    expect(inCleanup.map((i) => i.title).sort()).toEqual(["Refactor auth", "Refactor billing"]);
    const inGeneral = core.listItems({ spaceId: workshop.id, projectId: workshopGeneral.id });
    expect(inGeneral.map((i) => i.id)).toContain(parent.id);
    expect(inGeneral.map((i) => i.id)).not.toContain(sub1.id);
  });

  it("integrates promoted Projects (and excludes plain Lists) in All-Projects overview, Today, Weekly review, .ics, JSON export/import, and Vault Mirror", () => {
    now = at("2026-12-10");
    const { space: workshop, projects: workshopLists } = core.createSpace({
      name: "Workshop",
      template: "life_area",
    });
    const workshopGeneral = must(workshopLists?.[0], "workshop General list");
    const { space: movingSpace, projects: movingLists } = core.createSpace({
      name: "Moving house",
      template: "project",
      targetDate: "2026-12-30",
    });
    const movingProj = must(movingLists?.[0], "moving General promoted project");
    expect(movingProj.kind).toBe("project");
    expect(movingProj.targetDate).toBe("2026-12-30");
    core.updateProject(movingProj.id, { name: "Moving house" });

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
    core.createItem({
      spaceId: workshop.id,
      projectId: workshopGeneral.id,
      title: "General chore",
    });
    core.createItem({ spaceId: movingSpace.id, title: "Pack boxes" });

    // Advance clock > 7 days so active projects with untouched open items become quiet
    now = at("2026-12-26");

    // 1. All-Projects overview includes promoted Projects only (plain General list excluded)
    const overview = core.listProjectsOverview({ dateKey: "2026-12-26" });
    expect(overview.some((p) => p.project?.id === activeProj.id)).toBe(true);
    expect(overview.some((p) => p.project?.id === movingProj.id)).toBe(true);
    expect(overview.some((p) => p.project?.id === pausedProj.id)).toBe(true);
    expect(overview.some((p) => p.project?.id === workshopGeneral.id)).toBe(false);

    // 2. Today upcoming project targets include both promoted projects
    const today = core.getTodaySummary("2026-12-26");
    expect(today.upcomingProjects?.map((p) => p.projectName ?? p.spaceName)).toEqual([
      "Website launch",
      "Moving house",
    ]);

    // 3. Weekly review quiet projects include active promoted Projects, but NOT paused or plain lists
    const quiet = core.getWeeklyReview({ date: "2026-12-26", week: "this" }).quietProjects;
    expect(quiet.map((p) => p.projectName ?? p.spaceName)).toContain("Website launch");
    expect(quiet.map((p) => p.projectName ?? p.spaceName)).toContain("Moving house");
    expect(quiet.map((p) => p.projectName ?? p.spaceName)).not.toContain("Old redesign");
    expect(quiet.map((p) => p.projectName ?? p.spaceName)).not.toContain("General");

    // Leave Space Project as is -> disappears from quiet list
    core.updateProject(activeProj.id, { settings: { leftAsItIsOn: "2026-12-26" } });
    expect(
      core
        .getWeeklyReview({ date: "2026-12-26", week: "this" })
        .quietProjects.map((p) => p.projectName),
    ).not.toContain("Website launch");

    // 4. Calendar .ics export includes promoted Project target milestone
    const ics = core.exportCalendarIcs({ includeCycles: false });
    expect(ics).toContain(`UID:b4work-project-target-${activeProj.id}@local`);
    expect(ics).toContain("SUMMARY:Website launch (target day)");
    expect(ics).toContain("/s/workshop/p/website-launch");
    expect(ics).toContain("CATEGORIES:Workshop");

    // 5. JSON export + import round-trip preserves lists, projects, kind, and item.projectId without duplicating General
    const exportedJson = JSON.stringify(buildWorkspaceJsonExport(core));
    const dst = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const preview = previewWorkspaceImport(dst, {
        format: "b4work_json",
        content: exportedJson,
      });
      expect(preview.counts.projects).toBe(4);
      const committed = commitWorkspaceImport(dst, {
        format: "b4work_json",
        content: exportedJson,
      });
      expect(committed.created.projects).toBe(4);
      const dstWorkshop = must(
        dst.listSpaces().find((s) => s.name === "Workshop"),
        "dst workshop",
      );
      const dstWorkshopLists = dst.listProjects(dstWorkshop.id);
      expect(dstWorkshopLists.map((p) => p.name)).toEqual([
        "General",
        "Website launch",
        "Old redesign",
      ]);
      expect(dstWorkshopLists.find((p) => p.name === "General")?.kind).toBe("list");
      const dstLaunch = must(
        dstWorkshopLists.find((p) => p.name === "Website launch"),
        "dst launch",
      );
      expect(dstLaunch.kind).toBe("project");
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
    expect(verified.counts.projects).toBe(2); // General + Website launch
  });

  it("covers PR #235 audit fixes: redaction, settings/create undo+redo, subtask inheritance, archive-done scope, mirror clear, view import remap, batch undo, and standing orders", () => {
    const {
      space: workshop,
      statuses,
      projects: workshopLists,
    } = core.createSpace({
      name: "Workshop",
      template: "life_area",
    });
    const workshopGeneral = must(workshopLists?.[0], "workshop General list");
    const { space: studio, projects: studioLists } = core.createSpace({
      name: "Studio",
      template: "life_area",
    });
    const studioGeneral = must(studioLists?.[0], "studio General list");
    const todo = must(
      statuses.find((s) => s.group === "todo"),
      "todo",
    );
    const inProgress = must(
      statuses.find((s) => s.group === "in_progress"),
      "inProgress",
    );
    const done = must(
      statuses.find((s) => s.group === "done"),
      "done",
    );

    // #3: History redaction scrubs project.created snapshots & uses Project nouns
    const secretProj = core.createProject({
      spaceId: workshop.id,
      name: "TopSecretProject",
      description: "Initial secret notes",
    });
    core.updateProject(secretProj.id, { description: "Public notes" });
    const projEvents = core.listEvents({ limit: 50 }).filter((e) => e.entityId === secretProj.id);
    const updateEv = must(
      projEvents.find((e) => e.action === "project.updated"),
      "project.updated event",
    );
    const createEv = must(
      projEvents.find((e) => e.action === "project.created"),
      "project.created event",
    );
    core.redactEvent(updateEv.id);
    const afterRedactCreate = core.conn.db
      .prepare("SELECT patch_after_json FROM event_log WHERE id = ?")
      .get(createEv.id) as { patch_after_json: string | null };
    expect(afterRedactCreate.patch_after_json ?? "").not.toContain("Initial secret notes");
    core.redactEvent(createEv.id);
    const createRow = core.conn.db
      .prepare("SELECT summary FROM event_log WHERE id = ?")
      .get(createEv.id) as { summary: string };
    expect(createRow.summary).toBe("Project created");

    // #4: Undo & Redo of project.settings (e.g. Weekly Review "Leave as is") never 409s
    const leaveBatch = "batch-leave-as-is";
    core.updateProject(
      secretProj.id,
      { settings: { leftAsItIsOn: "2026-12-26" } },
      { batchId: leaveBatch },
    );
    expect(core.getProject(secretProj.id)?.settings.leftAsItIsOn).toBe("2026-12-26");
    core.undoBatch(leaveBatch);
    expect(core.getProject(secretProj.id)?.settings.leftAsItIsOn).toBeUndefined();
    core.redoBatch(leaveBatch);
    expect(core.getProject(secretProj.id)?.settings.leftAsItIsOn).toBe("2026-12-26");

    // #5: Undoing project.created is skipped while items still live in it, and succeeds once empty (with Redo restoring it)
    const tempProj = core.createProject(
      { spaceId: workshop.id, name: "Undoable Launch" },
      { batchId: "batch-proj-create" },
    );
    const member = core.createItem(
      { spaceId: workshop.id, projectId: tempProj.id, title: "Member task" },
      { batchId: "batch-member-create" },
    );
    expect(
      core.listItems({ spaceId: workshop.id, projectId: tempProj.id }).map((i) => i.id),
    ).toEqual([member.id]);
    const blockedPreview = core.previewUndoBatch("batch-proj-create");
    expect(blockedPreview.keptCreated.some((s) => s.id === tempProj.id)).toBe(true);
    core.updateItem(member.id, { projectId: workshopGeneral.id });
    core.undoBatch("batch-proj-create");
    expect(core.getProject(tempProj.id)).toBeNull();
    core.redoBatch("batch-proj-create");
    expect(core.getProject(tempProj.id)).not.toBeNull();

    // #6: Subtasks inherit parent projectId, follow parent project changes, and count in overview/due/search
    const alpha = core.createProject({
      spaceId: workshop.id,
      name: "Alpha Build",
      targetDate: "2026-12-30",
    });
    const beta = core.createProject({ spaceId: workshop.id, name: "Beta Build" });
    const parentTask = core.createItem({
      spaceId: workshop.id,
      projectId: alpha.id,
      statusId: todo.id,
      title: "Build release pipeline",
    });
    const childSub = core.createItem({
      spaceId: workshop.id,
      parentId: parentTask.id,
      statusId: inProgress.id,
      title: "Configure signing step",
      dueAt: "2027-01-05T12:00:00Z",
    });
    expect(childSub.projectId).toBe(alpha.id);
    // Simulate a legacy subtask with NULL project_id under a project parent
    core.conn.db.prepare("UPDATE items SET project_id = NULL WHERE id = ?").run(childSub.id);
    const alphaProgress = must(
      core.listProjectsWithProgress(workshop.id).find((p) => p.project.id === alpha.id),
      "alpha progress",
    );
    expect(alphaProgress.dueAfterTargetCount).toBe(1);
    const overview = core.listProjectsOverview({ dateKey: "2026-12-26" });
    const alphaSummary = must(
      overview.find((p) => p.project?.id === alpha.id),
      "alpha summary",
    );
    expect(alphaSummary.nextDue?.itemId).toBe(childSub.id);
    const quiet = core.getWeeklyReview({ date: "2026-12-26", week: "this" }).quietProjects;
    expect(quiet.some((q) => q.projectId === alpha.id)).toBe(false);
    expect(
      core
        .listItems({ spaceId: workshop.id, projectId: alpha.id, topLevelOnly: false })
        .some((i) => i.id === childSub.id),
    ).toBe(true);
    expect(
      core
        .search("Configure signing", { projectIds: [alpha.id] })
        .some((r) => r.id === childSub.id),
    ).toBe(true);

    // Moving parent to Beta cascades projectId to subtask atomically (with Undo)
    core.updateItem(parentTask.id, { projectId: beta.id }, { batchId: "batch-move-proj" });
    expect(core.getItem(childSub.id)?.projectId).toBe(beta.id);
    core.undoBatch("batch-move-proj");
    expect(core.getItem(parentTask.id)?.projectId).toBe(alpha.id);

    // #10: Archive done scoped to projectId only archives that project's finished items
    const doneAlpha = core.createItem({
      spaceId: workshop.id,
      projectId: alpha.id,
      statusId: done.id,
      title: "Done in alpha",
    });
    const doneBeta = core.createItem({
      spaceId: workshop.id,
      projectId: beta.id,
      statusId: done.id,
      title: "Done in beta",
    });
    const doneNone = core.createItem({
      spaceId: workshop.id,
      statusId: done.id,
      title: "Done outside project",
    });
    const archPreview = core.previewArchiveDoneItems({
      spaceId: workshop.id,
      statusId: done.id,
      projectId: alpha.id,
      dateKey: "2026-12-26",
    });
    expect(archPreview.counts.all).toBe(1);
    const archRes = core.archiveDoneItems({
      spaceId: workshop.id,
      statusId: done.id,
      projectId: alpha.id,
      olderThan: "all",
      dateKey: "2026-12-26",
    });
    expect(archRes.archivedCount).toBe(1);
    expect(core.getItem(doneAlpha.id)?.archivedAt).not.toBeNull();
    expect(core.getItem(doneBeta.id)?.archivedAt).toBeNull();
    expect(core.getItem(doneNone.id)?.archivedAt).toBeNull();

    // #11: Vault Mirror v5 moves item back to Space's default list when b4work_project is removed from frontmatter
    const mirrorDir = mkdtempSync(join(tmpdir(), "b4work-mirror-clear-proj-"));
    tempDirs.push(mirrorDir);
    exportVaultMirror(core, mirrorDir);
    const taskFile = join(
      mirrorDir,
      "Spaces",
      workshop.slug,
      "Items",
      `build-release-pipeline-${parentTask.id.slice(0, 8)}.md`,
    );
    const taskMd = readFileSync(taskFile, "utf8");
    expect(taskMd).toContain('b4work_project: "Alpha Build"');
    const strippedMd = taskMd.replace(/^b4work_project:.*\n/m, "");
    writeFileSync(taskFile, strippedMd, "utf8");
    const impClear = importVaultMirror(core, mirrorDir, { force: true });
    expect(impClear.conflicts).toEqual([]);
    expect(core.getItem(parentTask.id)?.projectId).toBe(workshopGeneral.id);

    // #12: JSON import remaps Saved View & Smart View projectIds when project dedupes by name
    const savedView = {
      id: "sv-alpha",
      name: "Alpha items",
      filterText: "",
      statusIds: [],
      statusGroups: [],
      priorities: [],
      labelIds: [],
      noLabel: false,
      projectIds: [alpha.id, "none"],
      cycleIds: [],
      waitingOn: [],
      planned: [],
      dueWindows: [],
      estimates: [],
      addedWindow: null,
      changedWindow: null,
      finishedWindow: null,
      showCompleted: true,
      groupBy: "status" as const,
      sortBy: "manual" as const,
      sortAsc: true,
    };
    core.updateSpace(workshop.id, { settings: { savedViews: [savedView] } });
    core.createSmartView({
      name: "Smart Alpha",
      icon: "filter",
      color: "#6366f1",
      filter: {
        spaceIds: [workshop.id],
        projectIds: [alpha.id, "none"],
      },
    });
    const exportJson = JSON.stringify(buildWorkspaceJsonExport(core));
    const destCore = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const { space: destWorkshop } = destCore.createSpace({
        name: "Workshop",
        template: "life_area",
      });
      const existingDestAlpha = destCore.createProject({
        spaceId: destWorkshop.id,
        name: "Alpha Build",
      });
      commitWorkspaceImport(destCore, {
        format: "b4work_json",
        content: exportJson,
      });
      const liveDestWorkshop = must(destCore.getSpace(destWorkshop.id), "dest workshop");
      const importedSavedViews = (liveDestWorkshop.settings.savedViews ?? []) as Array<{
        name: string;
        projectIds?: string[];
      }>;
      const importedSv = must(
        importedSavedViews.find((v) => v.name === "Alpha items"),
        "imported saved view",
      );
      expect(importedSv.projectIds).toEqual([existingDestAlpha.id, "none"]);
      const importedSmart = must(
        destCore.listSmartViews().find((v) => v.name === "Smart Alpha"),
        "imported smart view",
      );
      expect(importedSmart.filter.projectIds).toEqual([existingDestAlpha.id, "none"]);
    } finally {
      destCore.close();
    }

    // #13a: Batch Undo couples projectId with spaceId when spaceId conflicts
    const moveItem = core.createItem({
      spaceId: workshop.id,
      projectId: beta.id,
      title: "Cross-space move item",
    });
    core.updateItem(moveItem.id, { spaceId: studio.id }, { batchId: "batch-space-move" });
    expect(core.getItem(moveItem.id)?.projectId).toBe(studioGeneral.id);
    const { space: attic } = core.createSpace({ name: "Attic", template: "life_area" });
    core.updateItem(moveItem.id, { spaceId: attic.id });
    const moveVersionBeforeUndo = must(core.getItem(moveItem.id), "moveItem").version;
    const moveUndoPreview = core.previewUndoBatch("batch-space-move");
    expect(moveUndoPreview.undoableCount).toBe(0);
    expect(moveUndoPreview.skipped.length).toBe(1);
    expect(moveUndoPreview.skipped[0]?.fields).toContain("projectId");
    expect(() => core.undoBatch("batch-space-move")).toThrow(/changed again later/);
    expect(core.getItem(moveItem.id)?.version).toBe(moveVersionBeforeUndo);

    // #13b: Batch Undo handles projects.reordered conflict cleanly (skips reorder while undoing sibling change)
    const siblingItem = core.createItem({ spaceId: workshop.id, title: "Reorder sibling" });
    core.updateItem(
      siblingItem.id,
      { title: "Reorder sibling renamed" },
      { batchId: "batch-reorder-1" },
    );
    const reordered1 = core.reorderProjects(
      { spaceId: workshop.id, ids: [beta.id, alpha.id] },
      { batchId: "batch-reorder-1" },
    );
    expect(reordered1[0]?.id).toBe(beta.id);
    core.reorderProjects({ spaceId: workshop.id, ids: [alpha.id, beta.id] });
    const reorderUndoPreview = core.previewUndoBatch("batch-reorder-1");
    expect(reorderUndoPreview.skipped.some((s) => s.entityType === "projects")).toBe(true);
    const reorderUndoResult = core.undoBatch("batch-reorder-1");
    expect(reorderUndoResult.skipped.some((s) => s.entityType === "projects")).toBe(true);
    expect(core.getItem(siblingItem.id)?.title).toBe("Reorder sibling");

    // #13c: summarizeBatch uses "Deleted project ..." when deleting a project with items
    const delProj = core.createProject({ spaceId: workshop.id, name: "Temporary Initiative" });
    core.createItem({ spaceId: workshop.id, projectId: delProj.id, title: "Attached item" });
    const delRes = core.deleteProject(delProj.id);
    const delBatches = core.listBatches({ limit: 10 });
    const delBatch = must(
      delBatches.find((b) => b.batchId === delRes.batchId),
      "delete project batch",
    );
    expect(delBatch.summary).toBe('Deleted project "Temporary Initiative"');

    // #15d: Standing Order for items.create matches when spaceId is omitted and inferred from projectId
    const commands = new CommandRegistry(core);
    core.createStandingOrder({
      name: "Auto add in Workshop",
      commandId: "items.create",
      spaceId: workshop.id,
      enabled: true,
      maxPerHour: 20,
    });
    const { parsed: validatedCreate, targetSpaceId } = commands.validateProposalCommand(
      "items.create",
      { title: "Auto-approved project task", projectId: beta.id },
    );
    expect(targetSpaceId).toBe(workshop.id);
    const proposalOutcome = core.submitProposal(
      {
        commandId: "items.create",
        payload: validatedCreate,
        spaceId: targetSpaceId,
        title: 'Add "Auto-approved project task"',
        requestedBy: "agent-test",
        kind: "command",
      },
      (proposal, execOpts) => commands.execute(proposal.commandId, proposal.payload, execOpts),
      { actor: { type: "agent", id: "agent-test" } },
    );
    expect(proposalOutcome.autoApproved).toBe(true);
  });
});
