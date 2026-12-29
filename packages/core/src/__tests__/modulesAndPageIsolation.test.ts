import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { CommandRegistry } from "../commands.ts";
import type { CoreContext, MutationOptions, PageUpdateEffects } from "../context.ts";
import { B4WorkError } from "../errors.ts";
import { isModuleEnabledForScope } from "../modules.ts";

const AGENT_OPTS: MutationOptions = { actor: { type: "agent", id: "bot" } };
const HUMAN_APPROVED_AGENT_OPTS: MutationOptions = {
  actor: { type: "agent", id: "bot" },
  humanApproved: true,
};
const USER_OPTS: MutationOptions = { actor: { type: "user", id: "local" } };

describe("modules scoping and page-refactor isolation regressions", () => {
  let core: B4WorkCore;
  let commands: CommandRegistry;

  beforeEach(() => {
    core = new B4WorkCore(":memory:", {
      clock: () => new Date("2026-12-24T12:00:00.000Z"),
    });
    commands = new CommandRegistry(core);
    core.setModuleConfig("pages", { globalMode: "enabled" });
    core.setModuleConfig("agents", { globalMode: "enabled" });
  });

  afterEach(() => {
    core.close();
  });

  describe("updatePageWithRefactor permission tiers, archived-Space lock, and Space settings protection", () => {
    it("skips ask-first Spaces, archived Spaces, ask-first No Space, and Space settings/templates on non-human-approved agent rename", () => {
      const activeChange = core.createSpace({ name: "ActiveChange", template: "project" }).space;
      const askSpace = core.createSpace({ name: "AskOnly", template: "project" }).space;
      const archivedChange = core.createSpace({
        name: "ArchivedChange",
        template: "project",
      }).space;

      // Global agents in ask-first mode; ActiveChange and ArchivedChange explicitly allow change; AskOnly inherits ask
      core.setModuleConfig("agents", { globalMode: "enabled", settings: { access: "ask" } });
      core.setModuleConfig("agents", {
        spaceId: activeChange.id,
        enabled: true,
        settings: { access: "change" },
      });
      core.setModuleConfig("agents", {
        spaceId: askSpace.id,
        enabled: true,
        settings: { access: "ask" },
      });
      core.setModuleConfig("agents", {
        spaceId: archivedChange.id,
        enabled: true,
        settings: { access: "change" },
      });

      const target = core.createPage({
        spaceId: activeChange.id,
        title: "Build Guide",
        contentMd: "Body with self link [[Build Guide]].",
      });
      const activeCitingPage = core.createPage({
        spaceId: activeChange.id,
        title: "Active Index",
        contentMd: "See [[Build Guide]].",
      });
      const activeCitingItem = core.createItem({
        spaceId: activeChange.id,
        title: "Active Task",
        description: "Check [[Build Guide]].",
      });
      const activeCitingComment = core.createItemComment({
        itemId: activeCitingItem.id,
        body: "Read [[Build Guide]].",
        kind: "note",
      });

      // Space settings in ActiveChange MUST NOT be mutated by non-human-approved agent renames
      const { template: activeTemplate } = core.createSpaceItemTemplate({
        spaceId: activeChange.id,
        name: "Release",
        title: "Ship [[Build Guide]]",
        description: "Follow [[Build Guide]]",
        subtasks: ["Verify [[Build Guide]]"],
      });
      core.updateSpace(activeChange.id, {
        settings: {
          ...activeChange.settings,
          agentInstructions: "Always consult [[Build Guide]].",
        },
      });

      // No-Space citing page (global access is "ask") -> MUST stay untouched
      const globalCitingPage = core.createPage({
        spaceId: null,
        title: "Personal Notes",
        contentMd: "Note about [[Build Guide]].",
      });

      // Ask-first Space citing page, item, comment -> MUST stay untouched without aborting rename
      const askCitingPage = core.createPage({
        spaceId: askSpace.id,
        title: "Ask Index",
        contentMd: "Ref [[Build Guide]].",
      });
      const askCitingItem = core.createItem({
        spaceId: askSpace.id,
        title: "Ask Task",
        description: "Ref [[Build Guide]].",
      });
      const askCitingComment = core.createItemComment({
        itemId: askCitingItem.id,
        body: "Comment [[Build Guide]].",
        kind: "note",
      });

      // Archived Space citing page, item, comment -> MUST stay untouched without aborting rename
      const archivedCitingPage = core.createPage({
        spaceId: archivedChange.id,
        title: "Archived Index",
        contentMd: "Old ref [[Build Guide]].",
      });
      const archivedCitingItem = core.createItem({
        spaceId: archivedChange.id,
        title: "Archived Task",
        description: "Old ref [[Build Guide]].",
      });
      const archivedCitingComment = core.createItemComment({
        itemId: archivedCitingItem.id,
        body: "Old comment [[Build Guide]].",
        kind: "note",
      });
      core.updateSpace(archivedChange.id, { archivedAt: "2026-12-24T12:00:00.000Z" });

      // Directly renaming a page inside an archived Space still fails for agents
      expect(() =>
        core.updatePageWithRefactor(
          archivedCitingPage.id,
          { title: "Renamed Archived", refactorWikiLinks: true },
          AGENT_OPTS,
        ),
      ).toThrow(/archived/i);

      // Renaming target in ActiveChange succeeds and updates ONLY ActiveChange entities
      const outcome = core.updatePageWithRefactor(
        target.id,
        { title: "Release Handbook", refactorWikiLinks: true },
        AGENT_OPTS,
      );

      expect(outcome.page.title).toBe("Release Handbook");
      expect(outcome.refactoredPages).toBe(1);
      expect(outcome.refactoredItems).toBe(1);
      expect(outcome.refactoredComments).toBe(1);
      expect(outcome.refactoredTemplates).toBe(0);
      expect(outcome.refactoredInstructions).toBe(0);
      expect(outcome.skippedClosedSpaceLinks).toBe(0);

      // ActiveChange entities updated cleanly
      expect(core.getPage(target.id)?.contentMd).toBe("Body with self link [[Release Handbook]].");
      expect(core.getPage(activeCitingPage.id)?.contentMd).toBe("See [[Release Handbook]].");
      expect(core.getItem(activeCitingItem.id)?.description).toBe("Check [[Release Handbook]].");
      expect(
        core.listItemComments(activeCitingItem.id).find((c) => c.id === activeCitingComment.id)
          ?.body,
      ).toBe("Read [[Release Handbook]].");

      // ActiveChange Space instructions and item templates stayed untouched
      expect(core.getSpace(activeChange.id)?.settings.agentInstructions).toBe(
        "Always consult [[Build Guide]].",
      );
      const tplAfterAgent = core
        .listSpaceItemTemplates(activeChange.id)
        .find((t) => t.id === activeTemplate.id);
      expect(tplAfterAgent?.title).toBe("Ship [[Build Guide]]");
      expect(tplAfterAgent?.description).toBe("Follow [[Build Guide]]");
      expect(tplAfterAgent?.subtasks).toEqual(["Verify [[Build Guide]]"]);

      // Global ("ask"), AskOnly ("ask"), and ArchivedChange (archived) stayed completely untouched
      expect(core.getPage(globalCitingPage.id)?.contentMd).toBe("Note about [[Build Guide]].");
      expect(core.getPage(askCitingPage.id)?.contentMd).toBe("Ref [[Build Guide]].");
      expect(core.getItem(askCitingItem.id)?.description).toBe("Ref [[Build Guide]].");
      expect(
        core.listItemComments(askCitingItem.id).find((c) => c.id === askCitingComment.id)?.body,
      ).toBe("Comment [[Build Guide]].");
      expect(core.getPage(archivedCitingPage.id)?.contentMd).toBe("Old ref [[Build Guide]].");
      expect(core.getItem(archivedCitingItem.id)?.description).toBe("Old ref [[Build Guide]].");
      expect(
        core.listItemComments(archivedCitingItem.id).find((c) => c.id === archivedCitingComment.id)
          ?.body,
      ).toBe("Old comment [[Build Guide]].");

      // Human-approved agent rename DOES update all Spaces + Space instructions + item templates
      core.updatePage(target.id, { title: "Build Guide" }, USER_OPTS);
      const approvedOutcome = core.updatePageWithRefactor(
        target.id,
        { title: "Approved Handbook", refactorWikiLinks: true },
        HUMAN_APPROVED_AGENT_OPTS,
      );
      expect(approvedOutcome.refactoredTemplates).toBe(1);
      expect(approvedOutcome.refactoredInstructions).toBe(1);
      expect(core.getSpace(activeChange.id)?.settings.agentInstructions).toBe(
        "Always consult [[Approved Handbook]].",
      );
      expect(core.getPage(askCitingPage.id)?.contentMd).toBe("Ref [[Approved Handbook]].");
    });
  });

  describe("updatePageWithRefactor closed-Space title shadowing and link-count oracle elimination", () => {
    it("never loads closed-Space page titles into byNormTitle and never leaks skippedClosedSpaceLinks", () => {
      const openA = core.createSpace({ name: "OpenA", template: "project" }).space;
      const openB = core.createSpace({ name: "OpenB", template: "project" }).space;
      const closed = core.createSpace({ name: "ClosedVault", template: "project" }).space;

      core.setModuleConfig("agents", { globalMode: "per_space" });
      core.setModuleConfig("agents", { spaceId: openA.id, enabled: true });
      core.setModuleConfig("agents", { spaceId: openB.id, enabled: true });
      core.setModuleConfig("agents", { spaceId: closed.id, enabled: false });

      // Older page in OpenA, then NEWER page with the EXACT SAME title in ClosedVault
      const openTarget = core.createPage({
        spaceId: openA.id,
        title: "Shared Spec",
        contentMd: "Open spec body",
      });
      const closedShadow = core.createPage({
        spaceId: closed.id,
        title: "Shared Spec",
        contentMd: "Closed newer spec body",
      });
      // Ensure closedShadow has a strictly newer updated_at than openTarget
      core.updatePage(closedShadow.id, { contentMd: "Closed newer spec body v2" }, USER_OPTS);

      // OpenB links to [[Shared Spec]] — for the scoped agent, OpenB's link resolves to openTarget
      // and MUST NOT be shadowed by ClosedVault's newer "Shared Spec" page!
      const openBCiter = core.createPage({
        spaceId: openB.id,
        title: "OpenB Reference",
        contentMd: "See [[Shared Spec]].",
      });

      // ClosedVault also has pages, items, comments, and instructions linking to [[Shared Spec]]
      const closedCiter = core.createPage({
        spaceId: closed.id,
        title: "Closed Reference",
        contentMd: "Private [[Shared Spec]].",
      });
      const closedItem = core.createItem({
        spaceId: closed.id,
        title: "Closed Task",
        description: "Private task [[Shared Spec]].",
      });
      core.updateSpace(closed.id, {
        settings: { ...closed.settings, agentInstructions: "Private [[Shared Spec]]." },
      });

      const pageEffects: PageUpdateEffects = {};
      const outcome = core.updatePageWithRefactor(
        openTarget.id,
        { title: "Public Spec", refactorWikiLinks: true },
        { ...AGENT_OPTS, pageEffects },
      );

      // OpenB link WAS updated (proving ClosedVault's newer same-titled page did NOT shadow it!)
      expect(outcome.refactoredPages).toBe(1);
      expect(core.getPage(openBCiter.id)?.contentMd).toBe("See [[Public Spec]].");

      // ClosedVault stayed untouched AND no closed-Space skip count is exposed
      expect(outcome.skippedClosedSpaceLinks).toBe(0);
      expect(pageEffects.skippedClosedSpaceLinks).toBeUndefined();
      expect(core.getPage(closedCiter.id)?.contentMd).toBe("Private [[Shared Spec]].");
      expect(core.getItem(closedItem.id)?.description).toBe("Private task [[Shared Spec]].");
      expect(core.getSpace(closed.id)?.settings.agentInstructions).toBe("Private [[Shared Spec]].");

      // Direct getPageBacklinks with agentSpaceScope also omits closed-Space references
      const access = core.getAgentAccess();
      const backlinks = core.getPageBacklinks(openTarget.id, { agentSpaceScope: access.scope });
      expect(backlinks.backlinks.map((b) => b.id)).toEqual([openBCiter.id]);
    });
  });

  describe("trashed Space fail-closed in assertAgentsAllowedForAgent and isModuleEnabled", () => {
    it("fails closed without naming the Space on trashed closed/open Spaces and blocks agent undo and approveSafeProposals", () => {
      const closedSecret = core.createSpace({ name: "UltraSecretM&A", template: "project" }).space;
      const openTemp = core.createSpace({ name: "TemporaryProject", template: "project" }).space;
      core.setModuleConfig("agents", { spaceId: closedSecret.id, enabled: false });
      core.setModuleConfig("agents", { spaceId: openTemp.id, enabled: true });

      // Agent makes a change in openTemp while it is open, and also has a pending safe proposal there
      const itemInOpenTemp = core.createItem(
        { spaceId: openTemp.id, title: "Agent task" },
        { ...AGENT_OPTS, batchId: "agent-batch-before-trash" },
      );
      const pendingInTrashed = core.createProposal({
        kind: "command",
        commandId: "items.update",
        spaceId: openTemp.id,
        title: "Raise priority",
        payload: { id: itemInOpenTemp.id, priority: "high" },
        requestedBy: "bot",
      });

      // Trash both Spaces
      core.deleteSpace(closedSecret.id);
      core.deleteSpace(openTemp.id);

      // assertAgentsAllowedForAgent fails closed with a generic message (no Space name or ID!)
      for (const trashedId of [closedSecret.id, openTemp.id]) {
        let caught: unknown = null;
        try {
          core.assertAgentsAllowedForAgent(trashedId);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(B4WorkError);
        const err = caught as B4WorkError;
        expect(err.code).toBe("MODULE_DISABLED");
        expect(err.message).toBe("Agents are switched off in this Space.");
        expect(err.details).toEqual({ moduleId: "agents", spaceId: null });
        expect(err.message).not.toContain("UltraSecretM&A");
        expect(err.message).not.toContain("TemporaryProject");
      }

      // Unknown random Space ID does NOT throw MODULE_DISABLED (lets callers raise NOT_FOUND)
      expect(() =>
        core.assertAgentsAllowedForAgent("00000000-0000-0000-0000-000000000000"),
      ).not.toThrow();

      // isModuleEnabled fails closed for trashed and unknown Space IDs
      expect(core.isModuleEnabled("agents", closedSecret.id)).toBe(false);
      expect(core.isModuleEnabled("agents", openTemp.id)).toBe(false);
      expect(core.isModuleEnabled("pages", openTemp.id)).toBe(false);
      expect(core.isModuleEnabled("habits", openTemp.id)).toBe(false);
      expect(core.isModuleEnabled("agents", "00000000-0000-0000-0000-000000000000")).toBe(false);

      // Agent CANNOT undo a batch touching a now-trashed Space (fails closed without Space name)
      let undoErr: unknown = null;
      try {
        core.undoBatch("agent-batch-before-trash", AGENT_OPTS);
      } catch (err) {
        undoErr = err;
      }
      expect(undoErr).toBeInstanceOf(B4WorkError);
      expect((undoErr as B4WorkError).code).toBe("MODULE_DISABLED");
      expect((undoErr as B4WorkError).message).toBe("Agents are switched off in this Space.");
      expect((undoErr as B4WorkError).message).not.toContain("TemporaryProject");

      // findHarmlessProposals excludes and approveSafeProposals cleanly skips proposals in trashed Spaces
      expect(core.findHarmlessProposals([pendingInTrashed])).toEqual([]);
      const batchApprove = core.approveSafeProposals(
        { proposalIds: [pendingInTrashed.id] },
        (proposal, opts) => commands.execute(proposal.commandId, proposal.payload, opts),
        USER_OPTS,
      );
      expect(batchApprove.executed).toEqual([]);
      expect(batchApprove.failed).toEqual([]);
      expect(batchApprove.skipped).toEqual([
        { id: pendingInTrashed.id, reason: "Agents are off in this Space" },
      ]);
    });
  });

  describe("isModuleEnabledForScope distinguishes No-Space (null) from global per_space checks", () => {
    it("returns false for null under per_space and trashed/missing Spaces, and true only when enabled", () => {
      const enabledSpace = core.createSpace({ name: "EnabledSpace", template: "project" }).space;
      const disabledSpace = core.createSpace({ name: "DisabledSpace", template: "project" }).space;
      const trashedSpace = core.createSpace({ name: "TrashedSpace", template: "project" }).space;
      core.deleteSpace(trashedSpace.id);

      const ctx = (core as unknown as { ctx: CoreContext }).ctx;

      // Global enabled
      core.setModuleConfig("agents", { globalMode: "enabled" });
      core.setModuleConfig("agents", { spaceId: disabledSpace.id, enabled: false });
      expect(isModuleEnabledForScope(ctx, "agents", null)).toBe(true);
      expect(isModuleEnabledForScope(ctx, "agents", enabledSpace.id)).toBe(true);
      expect(isModuleEnabledForScope(ctx, "agents", disabledSpace.id)).toBe(false);
      expect(isModuleEnabledForScope(ctx, "agents", trashedSpace.id)).toBe(false);
      expect(isModuleEnabledForScope(ctx, "agents", "missing-id")).toBe(false);

      // Per Space: global check `isModuleEnabled("agents")` is true, but No-Space scope `null` is FALSE!
      core.setModuleConfig("agents", { globalMode: "per_space" });
      core.setModuleConfig("agents", { spaceId: enabledSpace.id, enabled: true });
      core.setModuleConfig("agents", { spaceId: disabledSpace.id, enabled: false });
      expect(core.isModuleEnabled("agents")).toBe(true);
      expect(isModuleEnabledForScope(ctx, "agents", null)).toBe(false);
      expect(isModuleEnabledForScope(ctx, "agents", enabledSpace.id)).toBe(true);
      expect(isModuleEnabledForScope(ctx, "agents", disabledSpace.id)).toBe(false);
      expect(isModuleEnabledForScope(ctx, "agents", trashedSpace.id)).toBe(false);

      // Disabled globally
      core.setModuleConfig("agents", { globalMode: "disabled" });
      expect(core.isModuleEnabled("agents")).toBe(false);
      expect(isModuleEnabledForScope(ctx, "agents", null)).toBe(false);
      expect(isModuleEnabledForScope(ctx, "agents", enabledSpace.id)).toBe(false);
    });
  });

  describe("setModuleConfig strips stale Space-level agents access override", () => {
    it("strips stale settings.access on enabled: null and enabled: false while preserving other keys and Undo/Redo", () => {
      const workshop = core.createSpace({ name: "Workshop", template: "project" }).space;

      core.setModuleConfig("agents", { globalMode: "enabled", settings: { access: "ask" } });
      core.setModuleConfig("agents", {
        spaceId: workshop.id,
        enabled: true,
        settings: { access: "change", customTag: "keep" },
      });
      expect(core.getAgentAccess().accessLevelFor(workshop.id)).toBe("change");

      // Reset Space to inherit global setting (enabled: null)
      const resetRes = core.setModuleConfig(
        "agents",
        { spaceId: workshop.id, enabled: null },
        { ...USER_OPTS, batchId: "reset-agents-batch" },
      );
      expect(resetRes.spaceOverride).toBeNull();
      expect(resetRes.settings).toEqual({ access: "ask", customTag: "keep" });
      expect(core.getAgentAccess().accessLevelFor(workshop.id)).toBe("ask");

      // Stored Space row no longer carries stale `access: "change"`
      const rawAfterReset = core.conn.db
        .prepare(
          "SELECT space_enabled, settings_json FROM module_configs WHERE module_id = 'agents' AND space_id = ?",
        )
        .get(workshop.id) as { space_enabled: number | null; settings_json: string };
      expect(rawAfterReset.space_enabled).toBeNull();
      expect(JSON.parse(rawAfterReset.settings_json)).toEqual({ customTag: "keep" });

      // Undo restores explicit `change` override; Redo re-strips it back to global `ask`
      core.undoBatch("reset-agents-batch", USER_OPTS);
      expect(core.getAgentAccess().accessLevelFor(workshop.id)).toBe("change");
      core.redoBatch("reset-agents-batch", USER_OPTS);
      expect(core.getAgentAccess().accessLevelFor(workshop.id)).toBe("ask");

      // Turning Agents off (`enabled: false`) also strips stale `access: "change"` while keeping other keys
      core.setModuleConfig("agents", {
        spaceId: workshop.id,
        enabled: true,
        settings: { access: "change" },
      });
      core.setModuleConfig("agents", { spaceId: workshop.id, enabled: false });
      const rawAfterOff = core.conn.db
        .prepare(
          "SELECT space_enabled, settings_json FROM module_configs WHERE module_id = 'agents' AND space_id = ?",
        )
        .get(workshop.id) as { space_enabled: number | null; settings_json: string };
      expect(rawAfterOff.space_enabled).toBe(0);
      expect(JSON.parse(rawAfterOff.settings_json)).toEqual({ customTag: "keep" });
      expect(core.getAgentAccess().accessLevelFor(workshop.id)).toBe("none");

      // And when `access` was the only stored key, stripping leaves `{}` cleanly
      const cleanSpace = core.createSpace({ name: "CleanSpace", template: "project" }).space;
      core.setModuleConfig("agents", {
        spaceId: cleanSpace.id,
        enabled: true,
        settings: { access: "change" },
      });
      core.setModuleConfig("agents", { spaceId: cleanSpace.id, enabled: false });
      const rawCleanOff = core.conn.db
        .prepare(
          "SELECT space_enabled, settings_json FROM module_configs WHERE module_id = 'agents' AND space_id = ?",
        )
        .get(cleanSpace.id) as { space_enabled: number | null; settings_json: string };
      expect(rawCleanOff.space_enabled).toBe(0);
      expect(JSON.parse(rawCleanOff.settings_json)).toEqual({});

      // Re-enabling without explicit settings inherits global `ask` (never resurrects `change`)
      core.setModuleConfig("agents", { spaceId: workshop.id, enabled: true });
      expect(core.getAgentAccess().accessLevelFor(workshop.id)).toBe("ask");
      core.setModuleConfig("agents", { spaceId: cleanSpace.id, enabled: true });
      expect(core.getAgentAccess().accessLevelFor(cleanSpace.id)).toBe("ask");
    });

    it("defends against legacy DB rows with stale settings.access='change' when space_enabled is NULL or 0", () => {
      const legacySpace = core.createSpace({ name: "LegacySpace", template: "project" }).space;
      core.setModuleConfig("agents", { globalMode: "enabled", settings: { access: "ask" } });
      core.setModuleConfig("agents", {
        spaceId: legacySpace.id,
        enabled: true,
        settings: { access: "change" },
      });

      // Simulate a pre-fix DB row where space_enabled became NULL while settings_json still held access:"change"
      core.conn.db
        .prepare(
          "UPDATE module_configs SET space_enabled = NULL, settings_json = ? WHERE module_id = 'agents' AND space_id = ?",
        )
        .run(JSON.stringify({ access: "change" }), legacySpace.id);

      expect(core.getAgentAccess().accessLevelFor(legacySpace.id)).toBe("ask");
      expect(
        core.listEffectiveModules(legacySpace.id).find((m) => m.manifest.id === "agents")?.settings,
      ).toEqual({ access: "ask" });

      // Simulate a pre-fix disabled row with stale access:"change" and then re-enabling without settings
      core.conn.db
        .prepare(
          "UPDATE module_configs SET space_enabled = 0, settings_json = ? WHERE module_id = 'agents' AND space_id = ?",
        )
        .run(JSON.stringify({ access: "change" }), legacySpace.id);
      expect(core.getAgentAccess().accessLevelFor(legacySpace.id)).toBe("none");

      core.setModuleConfig("agents", { spaceId: legacySpace.id, enabled: true });
      expect(core.getAgentAccess().accessLevelFor(legacySpace.id)).toBe("ask");
    });
  });
});
