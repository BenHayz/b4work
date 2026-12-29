import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inferItemLinkKind,
  readItemLinks,
  T3_REFUSED_PREFIX,
  T3_SOON_PREFIX,
  T3_THREAD_PREFIX,
  T3_WAITING_PREFIX,
  validateItemLinkUrl,
} from "@b4work/contracts";
import { describe, expect, it } from "vitest";
import {
  B4WorkCore,
  buildWorkspaceJsonExport,
  CommandRegistry,
  commitWorkspaceImport,
  exportVaultMirror,
  importVaultMirror,
} from "../index.ts";

describe("Issue #104: older comments, history pagination, comment editing & human app links", () => {
  it("pages backward through >100 comments with full IDs, short prefixes, and deleted anchors", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const item = core.createItem({ title: "Plumber thread" });
      const createdIds: string[] = [];
      for (let i = 1; i <= 130; i += 1) {
        const c = core.createItemComment({
          itemId: item.id,
          kind: "note",
          body: i === 5 ? "The plumber is called Quimby" : `Comment #${i}`,
        });
        createdIds.push(c.id);
      }

      const page0 = core.getItemTimeline(item.id, { commentLimit: 100 });
      expect(page0.commentCount).toBe(130);
      expect(page0.hasMoreComments).toBe(true);
      expect(page0.comments).toHaveLength(100);
      expect(page0.comments[0]?.body).toBe("Comment #31");
      expect(page0.comments[99]?.body).toBe("Comment #130");

      // Load older page via full comment ID
      const page1 = core.getItemTimeline(item.id, {
        commentLimit: 100,
        commentsBefore: page0.comments[0]?.id,
        eventLimit: 0,
      });
      expect(page1.commentCount).toBe(130);
      expect(page1.hasMoreComments).toBe(false);
      expect(page1.comments).toHaveLength(30);
      expect(page1.comments[0]?.body).toBe("Comment #1");
      expect(page1.comments[4]?.body).toBe("The plumber is called Quimby");
      expect(page1.comments[29]?.body).toBe("Comment #30");
      expect(page1.eventCount).toBe(0);

      // Load via 8-char short ID prefix (for MCP agents)
      const anchor = page0.comments[0];
      if (!anchor) throw new Error("Expected anchor comment");
      const viaPrefix = core.listItemComments(item.id, {
        limit: 10,
        beforeId: anchor.id.slice(0, 8),
      });
      expect(viaPrefix).toHaveLength(10);
      expect(viaPrefix[0]?.body).toBe("Comment #21");
      expect(viaPrefix[9]?.body).toBe("Comment #30");

      // Soft-deleting the anchor comment still allows paging past it cleanly
      core.deleteItemComment(anchor.id, item.id);
      const afterAnchorDeleted = core.getItemTimeline(item.id, {
        commentLimit: 100,
        commentsBefore: anchor.id,
        eventLimit: 0,
      });
      expect(afterAnchorDeleted.hasMoreComments).toBe(false);
      expect(afterAnchorDeleted.comments).toHaveLength(30);
      expect(afterAnchorDeleted.comments[29]?.body).toBe("Comment #30");
    } finally {
      core.close();
    }
  });

  it("paginates >50 history changes via eventsBefore and survives >3,000 pure drag reorders", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const item = core.createItem({ title: "Busy item" });
      for (let i = 1; i <= 60; i += 1) {
        core.updateItem(item.id, { title: `Busy item v${i}` });
      }

      // Insert 3,000 pure position-only reorder events directly (well past the old 2,500 cap!)
      const insertReorder = core.conn.db.prepare(
        `INSERT INTO event_log
           (id, batch_id, actor_type, actor_id, thread_id, action, entity_type, entity_id,
            summary, patch_before_json, patch_after_json, undoes_seq, schema_version, created_at)
         VALUES (?, NULL, 'user', 'local', NULL, 'item.updated', 'item', ?, 'Reordered', ?, ?, NULL, 1, ?)`,
      );
      core.runInTransaction(() => {
        for (let i = 0; i < 3000; i += 1) {
          insertReorder.run(
            `reorder-${i}`,
            item.id,
            JSON.stringify({ position: `a${i}` }),
            JSON.stringify({ position: `a${i + 1}`, updatedAt: "2026-12-27T00:00:00.000Z" }),
            "2026-12-27T00:00:00.000Z",
          );
        }
      });

      const page0 = core.getItemTimeline(item.id, { eventLimit: 50, commentLimit: 0 });
      const events0 = page0.entries.filter((e) => e.entryType === "event");
      expect(events0).toHaveLength(50);
      expect(page0.hasMoreEvents).toBe(true);
      expect(events0[events0.length - 1]?.changes[0]?.after).toBe("Busy item v60");

      const oldestSeq0 = events0[0]?.seq;
      const page1 = core.getItemTimeline(item.id, {
        eventLimit: 50,
        eventsBefore: oldestSeq0,
        commentLimit: 0,
      });
      const events1 = page1.entries.filter((e) => e.entryType === "event");
      // 1 item.created + 60 item.updated = 61 total -> 11 remaining on page 1
      expect(events1).toHaveLength(11);
      expect(page1.hasMoreEvents).toBe(false);
      expect(events1[0]?.action).toBe("item.created");
    } finally {
      core.close();
    }
  });

  it("edits own comments with optimistic concurrency, Undo/Redo, honest History, and strict ownership/T3 guards", () => {
    let nowMs = Date.parse("2026-12-27T10:00:00.000Z");
    const core = new B4WorkCore(":memory:", { clock: () => new Date(nowMs) });
    try {
      const item = core.createItem({ title: "Fix sink" });
      const own = core.createItemComment({
        itemId: item.id,
        kind: "note",
        body: "The plumber comes at 8 with extra copper fittings and replacement washers for the kitchen tap.",
      });
      expect(own.editedAt).toBeNull();

      // No-op edit returns unchanged comment without setting editedAt or logging a history event
      const noop = core.updateItemComment({
        id: own.id,
        itemId: item.id,
        body: own.body,
        expectedBody: own.body,
        expectedUpdatedAt: own.updatedAt,
      });
      expect(noop.editedAt).toBeNull();

      // Edit own comment (even under the same frozen clock timestamp!)
      const newBody =
        "The plumber comes at 9 with extra copper fittings and replacement washers for the kitchen tap.";
      const edited = core.updateItemComment({
        id: own.id,
        itemId: item.id,
        body: newBody,
        expectedBody: own.body,
        expectedUpdatedAt: own.updatedAt,
      });
      expect(edited.body).toBe(newBody);
      expect(edited.editedAt).toBe("2026-12-27T10:00:00.000Z");

      // Optimistic concurrency catches stale edits even with identical frozen clock timestamps!
      let conflictErr: unknown;
      try {
        core.updateItemComment({
          id: own.id,
          itemId: item.id,
          body: "The plumber comes at 10.",
          expectedBody: own.body,
          expectedUpdatedAt: own.updatedAt,
        });
      } catch (err) {
        conflictErr = err;
      }
      expect(conflictErr).toMatchObject({
        code: "CONFLICT",
        details: { comment: expect.objectContaining({ id: own.id, body: newBody }) },
      });

      // FTS5 index updates immediately on edit
      expect(core.search("comes at 9").some((r) => r.id === item.id)).toBe(true);
      expect(core.search("comes at 8").some((r) => r.id === item.id)).toBe(false);

      // History formats label as "Comment" (not "Body") and keeps full text (not clipped at 72 chars!)
      const timeline = core.getItemTimeline(item.id);
      const editEvent = timeline.entries.find(
        (e) => e.entryType === "event" && e.action === "comment.updated",
      );
      expect(editEvent).toBeDefined();
      if (editEvent?.entryType === "event") {
        expect(editEvent.changes).toEqual([
          {
            field: "body",
            label: "Comment",
            before: own.body,
            after: newBody,
          },
        ]);

        // Undo restores original body AND clears editedAt back to null
        nowMs += 60_000;
        const undoEv = core.undoEvent(editEvent.id);
        const afterUndo = core.listItemComments(item.id).find((c) => c.id === own.id);
        expect(afterUndo?.body).toBe(own.body);
        expect(afterUndo?.editedAt).toBeNull();

        // Redo restores edited body AND editedAt
        core.undoEvent(undoEv.id);
        const afterRedo = core.listItemComments(item.id).find((c) => c.id === own.id);
        expect(afterRedo?.body).toBe(newBody);
        expect(afterRedo?.editedAt).toBe("2026-12-27T10:00:00.000Z");
      }

      // Agent actor cannot edit any comment
      expect(() =>
        core.updateItemComment(
          { id: own.id, itemId: item.id, body: "Hijacked" },
          { actor: { type: "agent", id: "codex" } },
        ),
      ).toThrow(/Only a human user/);

      // Cannot edit agent comments or email comments
      const agentCmt = core.createItemComment(
        { itemId: item.id, kind: "note", body: "Agent finding" },
        { actor: { type: "agent", id: "codex" } },
      );
      const emailCmt = core.createItemComment(
        { itemId: item.id, kind: "note", body: "From mail" },
        { actor: { type: "system", id: "email" } },
      );
      expect(() =>
        core.updateItemComment({ id: agentCmt.id, itemId: item.id, body: "Changed" }),
      ).toThrow(/Only your own comments/);
      expect(() =>
        core.updateItemComment({ id: emailCmt.id, itemId: item.id, body: "Changed" }),
      ).toThrow(/Only your own comments/);

      // Cannot edit replies already delivered to T3 Code or queued to be sent to T3 Code
      const sentReply = core.createItemComment(
        { itemId: item.id, kind: "answer", body: "Go ahead" },
        { threadId: `${T3_THREAD_PREFIX}chat-1` },
      );
      const waitingReply = core.createItemComment(
        { itemId: item.id, kind: "answer", body: "Wait for T3" },
        { threadId: `${T3_WAITING_PREFIX}chat-1` },
      );
      const soonReply = core.createItemComment(
        { itemId: item.id, kind: "answer", body: "Sending soon" },
        { threadId: `${T3_SOON_PREFIX}chat-1` },
      );
      const refusedReply = core.createItemComment(
        { itemId: item.id, kind: "answer", body: "Failed delivery" },
        { threadId: `${T3_REFUSED_PREFIX}chat-1` },
      );
      expect(() =>
        core.updateItemComment({ id: sentReply.id, itemId: item.id, body: "Changed" }),
      ).toThrow(/already gone to the agent/);
      expect(() =>
        core.updateItemComment({ id: waitingReply.id, itemId: item.id, body: "Changed" }),
      ).toThrow(/waiting to be sent/);
      expect(() =>
        core.updateItemComment({ id: soonReply.id, itemId: item.id, body: "Changed" }),
      ).toThrow(/waiting to be sent/);
      // Refused reply never reached an agent and isn't queued
      expect(
        core.updateItemComment({ id: refusedReply.id, itemId: item.id, body: "Corrected note" })
          .body,
      ).toBe("Corrected note");

      // Redacting a comment.updated event scrubs the old secret from comment.created snapshot too
      const secretCmt = core.createItemComment({
        itemId: item.id,
        kind: "note",
        body: "Door pin is secret-code-9876",
      });
      core.updateItemComment({
        id: secretCmt.id,
        itemId: item.id,
        body: "Door pin is in the vault",
      });
      const secretEditEv = core
        .listEvents({ entityType: "comment", limit: 10 })
        .find((e) => e.action === "comment.updated" && e.entityId === secretCmt.id);
      if (!secretEditEv) throw new Error("Expected secret edit event");
      const redacted = core.redactEvent(secretEditEv.id);
      expect(redacted.event.summary).toBe("Comment changed");
      const allEventJson = JSON.stringify(core.listEvents({ limit: 50 }));
      expect(allEventJson).not.toContain("secret-code-9876");

      // JSON export/import preserves editedAt without marking unedited comments as edited
      const exported = buildWorkspaceJsonExport(core);
      const dst = new B4WorkCore(":memory:");
      try {
        commitWorkspaceImport(dst, {
          format: "b4work_json",
          content: JSON.stringify(exported),
        });
        const importedComments = dst.listItemComments(item.id);
        expect(importedComments.find((c) => c.id === own.id)?.editedAt).toBe(
          "2026-12-27T10:00:00.000Z",
        );
        expect(importedComments.find((c) => c.id === agentCmt.id)?.editedAt).toBeNull();
      } finally {
        dst.close();
      }
    } finally {
      core.close();
    }
  });

  it("allows message:, obsidian:, and notion: ONLY for human-authored item links, never agents, proposals, imports, or mirror", () => {
    // Validator default stays strictly http(s)
    const appUrls = [
      "message://%3Cabc123@example.com%3E",
      "message:%3Cabc123@example.com%3E",
      "obsidian://open?vault=Notes&file=Kitchen%2FPlan",
      "notion://www.notion.so/workspace/Page-123",
    ];
    for (const url of appUrls) {
      expect(validateItemLinkUrl(url).ok, `strict rejects ${url}`).toBe(false);
      expect(validateItemLinkUrl(url, { allowAppSchemes: true }).ok, `human allows ${url}`).toBe(
        true,
      );
    }
    // Reject empty or malformed app URLs and unsafe schemes even with allowAppSchemes: true
    for (const bad of [
      "message:",
      "message://",
      "message:///etc/passwd",
      "obsidian:",
      "obsidian://",
      "obsidian:///etc/passwd",
      "obsidian:open",
      "obsidian://open?vault=a\\b",
      "notion:",
      "notion://",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "mailto:alex@example.com",
      "ssh://host.example.com",
    ]) {
      expect(validateItemLinkUrl(bad, { allowAppSchemes: true }).ok, `rejects ${bad}`).toBe(false);
    }

    expect(inferItemLinkKind("obsidian://open?vault=Notes")).toBe("doc");
    expect(inferItemLinkKind("notion://www.notion.so/Page-1")).toBe("doc");
    expect(inferItemLinkKind("message://%3C1@example.com%3E")).toBe("url");

    const core = new B4WorkCore(":memory:");
    const commands = new CommandRegistry(core);
    const vaultDir = mkdtempSync(join(tmpdir(), "b4work-app-links-"));
    try {
      const sp = core.createSpace({ name: "Home", template: "project" });

      // Human can add message:, obsidian:, notion: links via createItem and updateItem
      const item = core.createItem({
        spaceId: sp.space.id,
        title: "Kitchen remodel",
        meta: {
          links: [
            {
              id: "l-mail",
              url: "message://%3Cquote@example.com%3E",
              title: "Plumber quote",
              kind: "url",
            },
            {
              id: "l-web",
              url: "https://example.com/specs",
              title: "Specs",
              kind: "doc",
            },
          ],
        },
      });
      expect(readItemLinks(item.meta)).toHaveLength(2);

      const updated = core.updateItem(item.id, {
        meta: {
          links: [
            ...readItemLinks(item.meta),
            {
              id: "l-obs",
              url: "obsidian://open?vault=Home&file=Kitchen",
              title: "Kitchen note",
              kind: "doc",
            },
            {
              id: "l-not",
              url: "notion://www.notion.so/workspace/Kitchen-123",
              title: "Notion spec",
              kind: "doc",
            },
          ],
        },
      });
      expect(readItemLinks(updated.meta)).toHaveLength(4);

      // Agent CANNOT create or update items with app-scheme links (direct or via proposal)
      const agentOpts = { actor: { type: "agent" as const, id: "codex" } };
      expect(() =>
        core.createItem(
          {
            spaceId: sp.space.id,
            title: "Agent evil link",
            meta: {
              links: [{ id: "bad", url: "obsidian://open?vault=X", kind: "doc" }],
            },
          },
          agentOpts,
        ),
      ).toThrow(/http:\/\/ and https:\/\//);

      expect(() =>
        core.updateItem(
          item.id,
          {
            meta: {
              links: [
                ...readItemLinks(updated.meta),
                { id: "bad2", url: "notion://www.notion.so/evil", kind: "doc" },
              ],
            },
          },
          agentOpts,
        ),
      ).toThrow(/cannot set item meta directly/i);

      expect(() =>
        core.updateItem(
          item.id,
          { addLinks: [{ url: "message://%3Cevil@example.com%3E" }] },
          agentOpts,
        ),
      ).toThrow(/http:\/\/ and https:\/\//);

      expect(() =>
        commands.validateProposalCommand(
          "items.create",
          {
            spaceId: sp.space.id,
            title: "Proposed app link",
            meta: { links: [{ id: "p1", url: "obsidian://open?vault=X", kind: "doc" }] },
          },
          sp.space.id,
        ),
      ).toThrow(/http:\/\/ and https:\/\//);

      // Agent adding a legitimate https:// link preserves the human's existing app links intact!
      const afterAgentWebLink = core.updateItem(
        item.id,
        { addLinks: [{ url: "https://example.com/pr/9", title: "PR 9" }] },
        agentOpts,
      );
      expect(readItemLinks(afterAgentWebLink.meta).map((l) => l.url)).toEqual([
        "message://%3Cquote@example.com%3E",
        "https://example.com/specs",
        "obsidian://open?vault=Home&file=Kitchen",
        "notion://www.notion.so/workspace/Kitchen-123",
        "https://example.com/pr/9",
      ]);

      // Untrusted JSON import skips non-http(s) app-scheme links cleanly
      const exported = buildWorkspaceJsonExport(core);
      const dst = new B4WorkCore(":memory:");
      try {
        const res = commitWorkspaceImport(dst, {
          format: "b4work_json",
          content: JSON.stringify(exported),
        });
        expect(res.warnings.some((w) => w.includes("Skipped invalid reference link"))).toBe(true);
        const impItem = dst.getItem(item.id);
        expect(readItemLinks(impItem?.meta).map((l) => l.url)).toEqual([
          "https://example.com/specs",
          "https://example.com/pr/9",
        ]);
      } finally {
        dst.close();
      }

      // Vault Mirror only exports http(s) links and preserves existing human app links on re-import
      exportVaultMirror(core, vaultDir);
      const imp = importVaultMirror(core, vaultDir);
      expect(imp.conflicts).toEqual([]);
      expect(readItemLinks(core.getItem(item.id)?.meta).map((l) => l.url)).toContain(
        "obsidian://open?vault=Home&file=Kitchen",
      );
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
      core.close();
    }
  });
});
