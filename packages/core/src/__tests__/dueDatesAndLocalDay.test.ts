import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { commitWorkspaceImport, previewWorkspaceImport } from "../importer.ts";
import { exportVaultMirror, importVaultMirror } from "../mirror.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function withTimeZone<T>(tz: string, fn: () => T): T {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    if (prev === undefined) Reflect.deleteProperty(process.env, "TZ");
    else process.env.TZ = prev;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("External due dates and local-day timestamps (#31)", () => {
  it("imports Trello UTC due dates on the local calendar day in Los Angeles and Sydney and reports normalized count without warnings", () => {
    withTimeZone("America/Los_Angeles", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const trello = JSON.stringify({
          name: "LA Board",
          lists: [{ id: "l1", name: "Todo", closed: false }],
          cards: [
            {
              id: "c1",
              idList: "l1",
              name: "Due 9 AM LA",
              closed: false,
              due: "2026-12-30T17:00:00.000Z",
            },
            {
              id: "c2",
              idList: "l1",
              name: "Due 5 PM LA",
              closed: false,
              due: "2026-12-31T01:00:00.000Z",
            },
            {
              id: "c3",
              idList: "l1",
              name: "Due 11:59 PM LA",
              closed: false,
              due: "2026-12-31T07:59:00.000Z",
            },
            { id: "c4", idList: "l1", name: "No due date", closed: false, due: null },
          ],
        });

        const preview = previewWorkspaceImport(core, { format: "trello_json", content: trello });
        expect(preview.dueTimesNormalized).toBe(3);
        expect(preview.warnings).toEqual([]);

        commitWorkspaceImport(core, { format: "trello_json", content: trello });
        const items = core.listItems({ limit: 50 });
        for (const title of ["Due 9 AM LA", "Due 5 PM LA", "Due 11:59 PM LA"]) {
          expect(items.find((i) => i.title === title)?.dueAt).toBe("2026-12-30T23:59:59.000Z");
        }
        expect(items.find((i) => i.title === "No due date")?.dueAt).toBeNull();
      } finally {
        core.close();
      }
    });

    withTimeZone("Australia/Sydney", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const trello = JSON.stringify({
          name: "Sydney Board",
          lists: [{ id: "l1", name: "Todo", closed: false }],
          cards: [
            {
              id: "c1",
              idList: "l1",
              name: "Due 9 AM Sydney",
              closed: false,
              due: "2026-12-29T22:00:00.000Z",
            },
            {
              id: "c2",
              idList: "l1",
              name: "Due 10:59 AM Sydney",
              closed: false,
              due: "2026-12-29T23:59:00.000Z",
            },
            {
              id: "c3",
              idList: "l1",
              name: "Due 12 PM Sydney",
              closed: false,
              due: "2026-12-30T01:00:00.000Z",
            },
          ],
        });

        const preview = previewWorkspaceImport(core, { format: "trello_json", content: trello });
        expect(preview.dueTimesNormalized).toBe(3);
        expect(preview.warnings).toEqual([]);

        commitWorkspaceImport(core, { format: "trello_json", content: trello });
        const items = core.listItems({ limit: 50 });
        for (const title of ["Due 9 AM Sydney", "Due 10:59 AM Sydney", "Due 12 PM Sydney"]) {
          expect(items.find((i) => i.title === title)?.dueAt).toBe("2026-12-30T23:59:59.000Z");
        }
      } finally {
        core.close();
      }
    });
  });

  it("normalizes CSV due dates consistently across UTC, offset, bare, and plain inputs and counts only timed due dates in preview", () => {
    const csv = [
      "Title,Status,Due Date",
      "Plain day,Todo,2026-12-30",
      "Offset LA,Todo,2026-12-30T17:00:00-08:00",
      "Bare time,Todo,2026-12-30 17:00",
      "UTC instant,Todo,2026-12-31T01:00:00Z",
    ].join("\n");

    withTimeZone("America/Los_Angeles", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const sp = core.createSpace({ name: "CsvLA", template: "project" });
        const preview = previewWorkspaceImport(core, {
          format: "generic_csv",
          content: csv,
          targetSpaceId: sp.space.id,
        });
        expect(preview.dueTimesNormalized).toBe(3);
        expect(preview.warnings).toEqual([]);

        commitWorkspaceImport(core, {
          format: "generic_csv",
          content: csv,
          targetSpaceId: sp.space.id,
        });
        const items = core.listItems({ spaceId: sp.space.id });
        expect(items.find((i) => i.title === "Plain day")?.dueAt).toBe("2026-12-30T23:59:59.000Z");
        expect(items.find((i) => i.title === "Offset LA")?.dueAt).toBe("2026-12-30T23:59:59.000Z");
        expect(items.find((i) => i.title === "Bare time")?.dueAt).toBe("2026-12-30T23:59:59.000Z");
        expect(items.find((i) => i.title === "UTC instant")?.dueAt).toBe(
          "2026-12-30T23:59:59.000Z",
        );
      } finally {
        core.close();
      }
    });

    withTimeZone("Australia/Sydney", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const sp = core.createSpace({ name: "CsvSydney", template: "project" });
        commitWorkspaceImport(core, {
          format: "generic_csv",
          content: csv,
          targetSpaceId: sp.space.id,
        });
        const items = core.listItems({ spaceId: sp.space.id });
        // Written-day inputs keep Dec 30 even in Sydney; explicit UTC 2026-12-31T01:00:00Z is Dec 31 12:00 PM in Sydney
        expect(items.find((i) => i.title === "Plain day")?.dueAt).toBe("2026-12-30T23:59:59.000Z");
        expect(items.find((i) => i.title === "Offset LA")?.dueAt).toBe("2026-12-30T23:59:59.000Z");
        expect(items.find((i) => i.title === "Bare time")?.dueAt).toBe("2026-12-30T23:59:59.000Z");
        expect(items.find((i) => i.title === "UTC instant")?.dueAt).toBe(
          "2026-12-31T23:59:59.000Z",
        );
      } finally {
        core.close();
      }
    });
  });

  it("interprets zone-less CSV completed timestamps in local time and date-only completed values as local noon so Metrics counts the right day everywhere", () => {
    const cases: Array<{ tz: string; completedCell: string; title: string }> = [
      { tz: "Australia/Sydney", completedCell: "2026-12-20 20:00", title: "Sydney evening" },
      { tz: "Europe/Berlin", completedCell: "2026-12-20 23:30", title: "Berlin late night" },
      { tz: "America/Los_Angeles", completedCell: "2026-12-20 03:00", title: "LA early morning" },
      { tz: "Pacific/Auckland", completedCell: "2026-12-20", title: "Auckland date-only" },
      { tz: "America/Los_Angeles", completedCell: "2026-12-20", title: "LA date-only" },
    ];

    for (const { tz, completedCell, title } of cases) {
      withTimeZone(tz, () => {
        const core = new B4WorkCore(":memory:", {
          clock: () => new Date(2026, 11, 22, 12, 0, 0),
        });
        try {
          const sp = core.createSpace({ name: "MetricsSpace", template: "project" });
          const csv = `Title,Completed\n${title},${completedCell}`;
          commitWorkspaceImport(core, {
            format: "generic_csv",
            content: csv,
            targetSpaceId: sp.space.id,
          });
          const summary = core.getMetricsSummary({ days: 7, dateKey: "2026-12-22" });
          const match = summary.doneItems.find((item) => item.title === title);
          expect(match, `${tz}: ${completedCell}`).toBeDefined();
          expect(match?.dateKey, `${tz}: ${completedCell}`).toBe("2026-12-20");
          expect(
            summary.days.find((d) => d.dateKey === "2026-12-20")?.itemsDone,
            `${tz}: ${completedCell}`,
          ).toBe(1);
        } finally {
          core.close();
        }
      });
    }
  });

  it("normalizes Markdown folder due_at with the same rules across Los Angeles and Sydney", () => {
    for (const [tz, utcExpectedDay] of [
      ["America/Los_Angeles", "2026-12-30"],
      ["Australia/Sydney", "2026-12-31"],
    ] as const) {
      withTimeZone(tz, () => {
        const vaultDir = makeTempDir(`b4work-mirror-due-${tz.replace("/", "-")}-`);
        const core = new B4WorkCore(":memory:");
        try {
          const sp = core.createSpace({ name: "MirrorDue", template: "project" });
          const item = core.createItem({
            spaceId: sp.space.id,
            title: "Vault Due Task",
            dueAt: "2026-12-28",
          });
          exportVaultMirror(core, vaultDir);
          const itemsDir = join(vaultDir, "Spaces", sp.space.slug, "Items");
          const itemFileName = readdirSync(itemsDir).find((f) => f.endsWith(".md"));
          if (!itemFileName) throw new Error("Expected exported item file");
          const itemFile = join(itemsDir, itemFileName);

          // Offset timestamp keeps written calendar day (Dec 30) in both LA and Sydney (never Dec 31!)
          writeFileSync(
            itemFile,
            readFileSync(itemFile, "utf8").replace(
              /due_at: .*/,
              'due_at: "2026-12-30T17:00:00-08:00"',
            ),
            "utf8",
          );
          const impOffset = importVaultMirror(core, vaultDir);
          expect(impOffset.conflicts).toEqual([]);
          expect(core.getItem(item.id)?.dueAt).toBe("2026-12-30T23:59:59.000Z");
          expect(readFileSync(itemFile, "utf8")).toContain('due_at: "2026-12-30"');

          // Explicit UTC timestamp converts to local calendar day
          writeFileSync(
            itemFile,
            readFileSync(itemFile, "utf8").replace(/due_at: .*/, 'due_at: "2026-12-31T01:00:00Z"'),
            "utf8",
          );
          const impUtc = importVaultMirror(core, vaultDir);
          expect(impUtc.conflicts).toEqual([]);
          expect(core.getItem(item.id)?.dueAt).toBe(`${utcExpectedDay}T23:59:59.000Z`);

          // Bare timestamp keeps written calendar day
          writeFileSync(
            itemFile,
            readFileSync(itemFile, "utf8").replace(/due_at: .*/, 'due_at: "2027-01-04 17:00"'),
            "utf8",
          );
          const impBare = importVaultMirror(core, vaultDir);
          expect(impBare.conflicts).toEqual([]);
          expect(core.getItem(item.id)?.dueAt).toBe("2027-01-04T23:59:59.000Z");
        } finally {
          core.close();
        }
      });
    }
  });

  it("preserves weekly repeating item due-date lead time with zero UTC-offset drift", () => {
    for (const tz of ["America/Los_Angeles", "Australia/Sydney"]) {
      withTimeZone(tz, () => {
        const core = new B4WorkCore(":memory:", {
          clock: () => new Date(2026, 11, 28, 12, 0, 0),
        });
        try {
          const item = core.createItem({
            title: "Weekly report",
            scheduledFor: "2026-12-28",
            dueAt: "2026-12-30T17:00:00-08:00",
            repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
          });
          expect(item.dueAt).toBe("2026-12-30T23:59:59.000Z");

          core.updateItem(item.id, { completedAt: core.nowIso() });
          const next = core
            .listItems({ repeating: true, includeCompleted: false })
            .find((i) => i.title === "Weekly report");
          expect(next?.scheduledFor).toBe("2027-01-04");
          expect(next?.dueAt).toBe("2027-01-06T23:59:59.000Z");
        } finally {
          core.close();
        }
      });
    }
  });

  it("migration core:19 normalizes pre-existing timed due_at rows while keeping their displayed calendar day", () => {
    withTimeZone("Australia/Sydney", () => {
      const dir = makeTempDir("b4work-mig-19-");
      const dbPath = join(dir, "state.sqlite");

      const setup = new B4WorkCore(dbPath, { allowMigrate: true });
      const activeUtc = setup.createItem({ title: "Legacy UTC", dueAt: "2026-12-30" });
      const activeOffset = setup.createItem({ title: "Legacy offset", dueAt: "2026-12-30" });
      const activeNoMs = setup.createItem({ title: "Legacy no ms", dueAt: "2026-12-30" });
      const activePlain = setup.createItem({ title: "Legacy plain", dueAt: "2026-12-30" });
      const activeCanonical = setup.createItem({ title: "Already canonical", dueAt: "2026-12-31" });
      const activeNull = setup.createItem({ title: "No due" });
      const trashed = setup.createItem({ title: "Trashed legacy", dueAt: "2026-12-29" });
      setup.deleteItem(trashed.id);
      setup.close();

      // Roll back core:19 and inject pre-upgrade legacy due_at formats directly in SQLite
      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec("DELETE FROM schema_migrations WHERE namespace = 'core' AND id = 19;");
        const setDue = raw.prepare("UPDATE items SET due_at = ? WHERE id = ?");
        setDue.run("2026-12-30T17:00:00.000Z", activeUtc.id);
        setDue.run("2026-12-30T17:00:00-08:00", activeOffset.id);
        setDue.run("2026-12-30T23:59:59Z", activeNoMs.id);
        setDue.run("2026-12-30", activePlain.id);
        setDue.run("2026-12-29T01:00:00.000Z", trashed.id);
      } finally {
        raw.close();
      }

      const upgraded = new B4WorkCore(dbPath, { allowMigrate: true, backupBeforeMigrate: false });
      try {
        // Every migrated row keeps its previously displayed calendar day (substr(due_at, 1, 10))
        expect(upgraded.getItem(activeUtc.id)?.dueAt).toBe("2026-12-30T23:59:59.000Z");
        expect(upgraded.getItem(activeOffset.id)?.dueAt).toBe("2026-12-30T23:59:59.000Z");
        expect(upgraded.getItem(activeNoMs.id)?.dueAt).toBe("2026-12-30T23:59:59.000Z");
        expect(upgraded.getItem(activePlain.id)?.dueAt).toBe("2026-12-30T23:59:59.000Z");
        expect(upgraded.getItem(activeCanonical.id)?.dueAt).toBe("2026-12-31T23:59:59.000Z");
        expect(upgraded.getItem(activeNull.id)?.dueAt).toBeNull();

        const trashedRow = upgraded.conn.db
          .prepare("SELECT due_at FROM items WHERE id = ?")
          .get(trashed.id) as { due_at: string | null };
        expect(trashedRow.due_at).toBe("2026-12-29T23:59:59.000Z");
      } finally {
        upgraded.close();
      }
    });
  });

  it("formats due date changes in History as plain days rather than times on the same day", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const item = core.createItem({ title: "Renew license", dueAt: "2026-12-25" });
      core.updateItem(item.id, { dueAt: "2026-12-28" });
      const latest = core.listHistory({ limit: 1 })[0];
      expect(latest?.changes).toEqual([
        { field: "dueAt", label: "Due date", before: "2026-12-25", after: "2026-12-28" },
      ]);

      // Legacy pre-upgrade event with two different times on the same day must never display HH:MM
      core.conn.db
        .prepare(
          `INSERT INTO event_log
             (id, batch_id, actor_type, actor_id, thread_id, action, entity_type, entity_id, summary, patch_before_json, patch_after_json, undoes_seq, schema_version, created_at)
           VALUES (?, NULL, 'user', 'human', NULL, 'item.updated', 'item', ?, 'Legacy same-day due edit', ?, ?, NULL, 1, ?)`,
        )
        .run(
          "legacy-same-day-ev",
          item.id,
          JSON.stringify({ dueAt: "2026-12-25T09:00:00.000Z" }),
          JSON.stringify({ dueAt: "2026-12-25T23:00:00.000Z" }),
          core.nowIso(),
        );
      const legacySameDay = core.listHistory({ limit: 1 })[0];
      expect(legacySameDay?.id).toBe("legacy-same-day-ev");
      expect(legacySameDay?.changes).toEqual([]);

      // Legacy pre-upgrade event with different days shows plain days only
      core.conn.db
        .prepare(
          `INSERT INTO event_log
             (id, batch_id, actor_type, actor_id, thread_id, action, entity_type, entity_id, summary, patch_before_json, patch_after_json, undoes_seq, schema_version, created_at)
           VALUES (?, NULL, 'user', 'human', NULL, 'item.updated', 'item', ?, 'Legacy cross-day due edit', ?, ?, NULL, 1, ?)`,
        )
        .run(
          "legacy-cross-day-ev",
          item.id,
          JSON.stringify({ dueAt: "2026-12-25T09:00:00.000Z" }),
          JSON.stringify({ dueAt: "2026-12-27T17:00:00.000Z" }),
          core.nowIso(),
        );
      const legacyCrossDay = core.listHistory({ limit: 1 })[0];
      expect(legacyCrossDay?.changes).toEqual([
        { field: "dueAt", label: "Due date", before: "2026-12-25", after: "2026-12-27" },
      ]);
    } finally {
      core.close();
    }
  });
});
