import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAddCommand, runShowCommand, runTodayCommand } from "../cli-commands.ts";
import { openDataFile } from "../mcp/api.ts";
import { type Agent, connectAgent } from "./agent.ts";

describe("Clock times across MCP and CLI (#122)", () => {
  describe("MCP scheduledFor with local clock time", () => {
    let core: B4WorkCore;
    let agent: Agent;

    beforeEach(async () => {
      core = new B4WorkCore(":memory:");
      core.createSpace({ name: "Personal", template: "life_area" });
      agent = await connectAgent(await openDataFile(core));
    });

    afterEach(async () => {
      await agent.close();
      core.close();
    });

    it("accepts and returns YYYY-MM-DDTHH:MM on create, get, list, and update, and preserves time on date-only moves", async () => {
      const created = (await agent.use("create_item", {
        title: "Dentist",
        space: "Personal",
        scheduledFor: "2026-12-28T14:30",
      })) as { id: string; scheduledFor: string | null };
      expect(created.scheduledFor).toBe("2026-12-28T14:30");

      const fetched = (await agent.use("get_item", { itemId: created.id })) as {
        scheduledFor: string | null;
      };
      expect(fetched.scheduledFor).toBe("2026-12-28T14:30");

      const listed = (await agent.use("list_items", { space: "Personal" })) as {
        items: Array<{ id: string; scheduledFor: string | null }>;
      };
      expect(listed.items.find((i) => i.id === created.id)?.scheduledFor).toBe("2026-12-28T14:30");

      // Moving to another day with date-only scheduledFor keeps 14:30
      const moved = (await agent.use("update_item", {
        itemIds: [created.id],
        scheduledFor: "2026-12-29",
      })) as { scheduledFor: string | null };
      expect(moved.scheduledFor).toBe("2026-12-29T14:30");

      // Updating with a new date+time replaces the clock time
      const retimed = (await agent.use("update_item", {
        itemIds: [created.id],
        scheduledFor: "2026-12-29T09:15",
      })) as { scheduledFor: string | null };
      expect(retimed.scheduledFor).toBe("2026-12-29T09:15");

      // Clearing startTime keeps the day without a time
      const cleared = (await agent.use("update_item", {
        itemIds: [created.id],
        startTime: null,
      })) as { scheduledFor: string | null };
      expect(cleared.scheduledFor).toBe("2026-12-29");

      // Invalid datetime is refused with clear guidance
      expect(
        await agent.fail("create_item", {
          title: "Bad time",
          space: "Personal",
          scheduledFor: "2026-12-28T25:00",
        }),
      ).toContain("2026-12-24T14:30");
    });
  });

  describe("CLI add, show, and today with clock times", () => {
    it("parses, stores, and prints clock times via b4work add, show, and today", async () => {
      const dir = mkdtempSync(join(tmpdir(), "b4work-cli-clock-"));
      const dbPath = join(dir, "state.sqlite");
      const core = new B4WorkCore(dbPath);
      core.close();

      try {
        let out = "";
        let err = "";
        const io = {
          stdout: (chunk: string) => {
            out += chunk;
          },
          stderr: (chunk: string) => {
            err += chunk;
          },
        };

        const addCode = await runAddCommand({
          rawText: "Dentist tomorrow 14:30",
          todayKeyOverride: "2026-12-27",
          dbPath,
          explicitDbFlag: true,
          directSqliteOnly: true,
          io,
        });
        expect(addCode).toBe(0);
        expect(err).toBe("");
        expect(out).toContain('"Dentist"');
        expect(out).toContain("2026-12-28 14:30");

        const verifyCore = new B4WorkCore(dbPath);
        const created = verifyCore.listItems().find((i) => i.title === "Dentist");
        verifyCore.close();
        if (!created) throw new Error("Expected Dentist item");
        expect(created.scheduledFor).toBe("2026-12-28");
        expect(created.meta.startTime).toBe("14:30");

        out = "";
        const showCode = await runShowCommand({
          idOrPrefix: created.id.slice(0, 8),
          dbPath,
          explicitDbFlag: true,
          directSqliteOnly: true,
          io,
        });
        expect(showCode).toBe(0);
        expect(out).toContain("at 14:30");

        out = "";
        const todayCode = await runTodayCommand({
          dateKey: "2026-12-28",
          dbPath,
          explicitDbFlag: true,
          directSqliteOnly: true,
          io,
        });
        expect(todayCode).toBe(0);
        expect(out).toContain("Dentist");
        expect(out).toContain("[14:30]");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
