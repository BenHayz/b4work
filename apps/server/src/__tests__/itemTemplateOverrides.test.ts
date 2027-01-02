import { parseQuickCapture } from "@b4work/contracts/quickParse";
import { B4WorkCore } from "@b4work/core";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { openDataFile } from "../mcp/api.ts";
import { connectAgent } from "./agent.ts";

const HUMAN_TOKEN = "human-token-template-overrides-1234";
const AGENT_TOKEN = "agent-token-template-overrides-1234";

function humanHeaders(): Record<string, string> {
  return {
    authorization: `Bearer ${HUMAN_TOKEN}`,
    "content-type": "application/json",
  };
}

function agentHeaders(): Record<string, string> {
  return {
    authorization: `Bearer ${AGENT_TOKEN}`,
    "content-type": "application/json",
    "x-b4work-actor-id": "planner-agent",
  };
}

describe("Item template quick-capture overrides (#105)", () => {
  it("overlays typed fields onto template defaults via HTTP and Core, merges labels without duplicates, preserves metadata-only template title, and undoes atomically", async () => {
    const core = new B4WorkCore(":memory:");
    const app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
    try {
      const events = core.createSpace({ name: "Events", template: "project" });
      const secondList = core.createList({ spaceId: events.space.id, name: "Bookings" });
      const venueLabel = core.createLabel({
        spaceId: events.space.id,
        name: "venue",
        color: "#0ea5e9",
      });
      const cateringLabel = core.createLabel({
        spaceId: events.space.id,
        name: "catering",
        color: "#10b981",
      });
      const vipLabel = core.createLabel({ spaceId: null, name: "vip", color: "#f59e0b" });
      const deletedLabel = core.createLabel({
        spaceId: events.space.id,
        name: "old-tag",
        color: "#ef4444",
      });
      const otherSpace = core.createSpace({ name: "Other", template: "project" });
      const otherSpaceLabel = core.createLabel({
        spaceId: otherSpace.space.id,
        name: "other-only",
        color: "#8b5cf6",
      });

      const { template } = core.createSpaceItemTemplate({
        spaceId: events.space.id,
        name: "New couple",
        title: "New couple intake",
        description: "Checklist for onboarding a couple",
        priority: "medium",
        labelIds: [venueLabel.id, cateringLabel.id, deletedLabel.id],
        subtasks: ["Send welcome packet", "Schedule tasting", "Confirm contract"],
      });
      core.deleteLabel(deletedLabel.id);

      // 1. Typed title + due date + scheduled day/time + daySlot + priority + estimate + repeat + waiting + agentRef + links + overlapping/new labels
      const res = await app.request(
        `/api/spaces/${events.space.id}/item-templates/${template.id}/run`,
        {
          method: "POST",
          headers: humanHeaders(),
          body: JSON.stringify({
            listId: secondList.id,
            title: "Smith wedding",
            priority: "high",
            dueAt: "2026-12-25",
            scheduledFor: "2026-12-23",
            startTime: "14:30",
            daySlot: "afternoon",
            estimatedMinutes: 90,
            repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
            waitingOn: "other",
            waitingNote: "Pat",
            agentRef: "venue-thread-1",
            labelIds: [cateringLabel.id, vipLabel.id, vipLabel.id],
            meta: {
              links: [
                {
                  id: "lnk-1",
                  url: "https://example.com/venue",
                  title: "Venue notes",
                  kind: "url",
                },
              ],
            },
          }),
        },
      );
      expect(res.status).toBe(201);
      const created = (await res.json()) as {
        item: {
          id: string;
          title: string;
          description: string;
          listId: string;
          priority: string;
          dueAt: string | null;
          scheduledFor: string | null;
          daySlot: string | null;
          estimatedMinutes: number | null;
          repeatRule: { frequency: string; interval: number; from: string } | null;
          waitingOn: string | null;
          waitingNote: string | null;
          agentRef: string | null;
          labelIds: string[];
          meta: Record<string, unknown>;
        };
        subtasks: Array<{ id: string; parentId: string | null; listId: string; title: string }>;
        batchId: string;
        skippedLabelIds: string[];
      };

      expect(created.item).toMatchObject({
        title: "Smith wedding",
        description: "Checklist for onboarding a couple",
        listId: secondList.id,
        priority: "high",
        dueAt: "2026-12-25T23:59:59.000Z",
        scheduledFor: "2026-12-23",
        daySlot: "afternoon",
        estimatedMinutes: 90,
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
        waitingOn: "other",
        waitingNote: "Pat",
        agentRef: "venue-thread-1",
        labelIds: [venueLabel.id, cateringLabel.id, vipLabel.id],
      });
      expect(created.item.meta).toMatchObject({
        startTime: "14:30",
        templateId: template.id,
        templateName: "New couple",
        links: [
          { id: "lnk-1", url: "https://example.com/venue", title: "Venue notes", kind: "url" },
        ],
      });
      expect(created.skippedLabelIds).toEqual([deletedLabel.id]);
      expect(created.subtasks.map((s) => s.title)).toEqual([
        "Send welcome packet",
        "Schedule tasting",
        "Confirm contract",
      ]);
      expect(created.subtasks.every((s) => s.parentId === created.item.id)).toBe(true);
      expect(created.subtasks.every((s) => s.listId === secondList.id)).toBe(true);

      // Single Undo removes parent + all subtasks; Redo restores parent (with overrides) + all subtasks
      core.undoBatch(created.batchId);
      expect(core.getItem(created.item.id)).toBeNull();
      expect(core.listSubtasks(created.item.id)).toHaveLength(0);

      core.redoBatch(created.batchId);
      const restored = core.getItem(created.item.id);
      expect(restored).toMatchObject({
        title: "Smith wedding",
        priority: "high",
        dueAt: "2026-12-25T23:59:59.000Z",
        scheduledFor: "2026-12-23",
        labelIds: [venueLabel.id, cateringLabel.id, vipLabel.id],
      });
      expect(core.listSubtasks(created.item.id)).toHaveLength(3);

      // 2. Metadata-only input (no title, priority "none") preserves template title & priority while applying due/labels
      const metaOnlyParsed = parseQuickCapture(
        "due:fri #vip",
        "2026-12-22",
        [],
        [venueLabel, cateringLabel, vipLabel],
        { defaultSpaceId: events.space.id, allowEmptyTitle: true },
      );
      expect(metaOnlyParsed).toMatchObject({
        title: "",
        dueAt: "2026-12-25T23:59:59.000Z",
        labelIds: [vipLabel.id],
        hasMetadata: true,
      });

      // Default parseQuickCapture keeps literal title when no title words remain
      const defaultMetaOnly = parseQuickCapture(
        "due:fri #vip",
        "2026-12-22",
        [],
        [venueLabel, cateringLabel, vipLabel],
        { defaultSpaceId: events.space.id },
      );
      expect(defaultMetaOnly).toMatchObject({
        title: "due:fri #vip",
        labelIds: [],
        hasMetadata: false,
      });

      const metaOnlyRes = await app.request(
        `/api/spaces/${events.space.id}/item-templates/${template.id}/run`,
        {
          method: "POST",
          headers: humanHeaders(),
          body: JSON.stringify({
            priority: "none",
            dueAt: metaOnlyParsed.dueAt,
            labelIds: metaOnlyParsed.labelIds,
          }),
        },
      );
      expect(metaOnlyRes.status).toBe(201);
      const metaOnlyBody = (await metaOnlyRes.json()) as {
        item: { title: string; priority: string; dueAt: string | null; labelIds: string[] };
        subtasks: Array<{ id: string }>;
      };
      expect(metaOnlyBody.item).toMatchObject({
        title: "New couple intake",
        priority: "medium",
        dueAt: "2026-12-25T23:59:59.000Z",
        labelIds: [venueLabel.id, cateringLabel.id, vipLabel.id],
      });
      expect(metaOnlyBody.subtasks).toHaveLength(3);

      // 3. Explicit invalid/cross-Space override labels are rejected cleanly (never silently dropped)
      const missingLabelRes = await app.request(
        `/api/spaces/${events.space.id}/item-templates/${template.id}/run`,
        {
          method: "POST",
          headers: humanHeaders(),
          body: JSON.stringify({ labelIds: ["nonexistent-label-id"] }),
        },
      );
      expect(missingLabelRes.status).toBe(404);

      const crossSpaceLabelRes = await app.request(
        `/api/spaces/${events.space.id}/item-templates/${template.id}/run`,
        {
          method: "POST",
          headers: humanHeaders(),
          body: JSON.stringify({ labelIds: [otherSpaceLabel.id] }),
        },
      );
      expect(crossSpaceLabelRes.status).toBe(422);
    } finally {
      core.close();
    }
  });

  it("enforces agent closed-Space label/list scope and meta allowlist on items.instantiate_template", async () => {
    const core = new B4WorkCore(":memory:");
    const app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
    try {
      core.setModuleConfig("agents", { globalMode: "per_space" });
      const openSpace = core.createSpace({ name: "Open", template: "project" });
      const closedSpace = core.createSpace({ name: "Closed", template: "project" });
      core.setModuleConfig("agents", { spaceId: openSpace.space.id, enabled: true });
      core.setModuleConfig("agents", { spaceId: closedSpace.space.id, enabled: false });

      const openLabel = core.createLabel({
        spaceId: openSpace.space.id,
        name: "ready",
        color: "#10b981",
      });
      const closedLabel = core.createLabel({
        spaceId: closedSpace.space.id,
        name: "secret",
        color: "#ef4444",
      });
      const closedList = core.listLists(closedSpace.space.id)[0];
      if (!closedList) throw new Error("Expected closed Space default list");

      const { template } = core.createSpaceItemTemplate({
        spaceId: openSpace.space.id,
        name: "Brief",
        title: "Write brief",
        priority: "low",
        subtasks: ["Draft"],
      });

      // Agent cannot reference closed-Space labelId
      const badLabel = await app.request("/api/commands/items.instantiate_template", {
        method: "POST",
        headers: agentHeaders(),
        body: JSON.stringify({
          spaceId: openSpace.space.id,
          templateId: template.id,
          labelIds: [closedLabel.id],
        }),
      });
      expect(badLabel.status).toBe(403);

      // Agent cannot reference closed-Space listId
      const badList = await app.request("/api/commands/items.instantiate_template", {
        method: "POST",
        headers: agentHeaders(),
        body: JSON.stringify({
          spaceId: openSpace.space.id,
          templateId: template.id,
          listId: closedList.id,
        }),
      });
      expect(badList.status).toBe(403);

      // Agent cannot spoof internal or email metadata
      const badMeta = await app.request("/api/commands/items.instantiate_template", {
        method: "POST",
        headers: agentHeaders(),
        body: JSON.stringify({
          spaceId: openSpace.space.id,
          templateId: template.id,
          meta: { connector: "email", email: { from: "alex@example.com" } },
        }),
      });
      expect(badMeta.status).toBe(403);

      // Agent CAN pass allowed overrides (priority, open-Space label, scheduledFor/startTime, links)
      const ok = await app.request("/api/commands/items.instantiate_template", {
        method: "POST",
        headers: agentHeaders(),
        body: JSON.stringify({
          spaceId: openSpace.space.id,
          templateId: template.id,
          title: "Launch brief",
          priority: "high",
          scheduledFor: "2026-12-24",
          startTime: "10:00",
          estimatedMinutes: 45,
          labelIds: [openLabel.id],
          meta: {
            links: [{ id: "lnk-a", url: "https://example.com/brief", title: "Brief", kind: "url" }],
          },
        }),
      });
      expect(ok.status).toBe(200);
      const body = (await ok.json()) as {
        result: {
          item: {
            title: string;
            priority: string;
            scheduledFor: string | null;
            estimatedMinutes: number | null;
            labelIds: string[];
            meta: Record<string, unknown>;
          };
          subtasks: Array<{ title: string }>;
        };
      };
      expect(body.result.item).toMatchObject({
        title: "Launch brief",
        priority: "high",
        scheduledFor: "2026-12-24",
        estimatedMinutes: 45,
        labelIds: [openLabel.id],
      });
      expect(body.result.item.meta).toMatchObject({
        startTime: "10:00",
        templateId: template.id,
        templateName: "Brief",
        links: [{ id: "lnk-a", url: "https://example.com/brief", title: "Brief", kind: "url" }],
      });
      expect(body.result.subtasks.map((s) => s.title)).toEqual(["Draft"]);
    } finally {
      core.close();
    }
  });

  it("supports template overrides (priority, labels, schedule, estimate, links) in MCP b4work_create_item", async () => {
    const core = new B4WorkCore(":memory:");
    const events = core.createSpace({ name: "Events", template: "project" });
    const venueLabel = core.createLabel({
      spaceId: events.space.id,
      name: "venue",
      color: "#0ea5e9",
    });
    core.createLabel({ spaceId: null, name: "vip", color: "#f59e0b" });
    core.createSpaceItemTemplate({
      spaceId: events.space.id,
      name: "New couple",
      title: "New couple intake",
      priority: "low",
      labelIds: [venueLabel.id],
      subtasks: ["Welcome email", "Tasting"],
    });
    const agent = await connectAgent(await openDataFile(core));
    try {
      const created = await agent.use("create_item", {
        template: "New couple",
        space: "Events",
        title: "Smith wedding",
        priority: "high",
        labels: ["venue", "vip"],
        dueOn: "2026-12-25",
        scheduledFor: "2026-12-23",
        startTime: "14:30",
        estimatedMinutes: 60,
        links: [{ url: "https://example.com/venue", title: "Venue" }],
      });
      expect(created).toMatchObject({
        title: "Smith wedding",
        priority: "high",
        dueOn: "2026-12-25",
        scheduledFor: "2026-12-23T14:30",
        estimatedMinutes: 60,
        subtasks: [{ title: "Welcome email" }, { title: "Tasting" }],
      });
      expect([...(created.labels as string[])].sort()).toEqual(["venue", "vip"]);
      const full = await agent.use("get_item", { itemId: created.id });
      expect(full).toMatchObject({
        links: [{ url: "https://example.com/venue", title: "Venue" }],
      });
    } finally {
      await agent.close();
      core.close();
    }
  });
});
