import { INVALID_DUE_DATE_MESSAGE } from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.ts";

const TOKEN = "test-human-token-due-dates";
const AUTH_HEADERS = {
  authorization: `Bearer ${TOKEN}`,
  "content-type": "application/json",
};

function withTimeZone<T>(tz: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  return fn().finally(() => {
    if (prev === undefined) Reflect.deleteProperty(process.env, "TZ");
    else process.env.TZ = prev;
  });
}

describe("HTTP API dueAt normalization and validation (#31)", () => {
  it("accepts plain dates, normalizes UTC and offset timestamps by zone, and returns a helpful example on invalid dueAt", async () => {
    await withTimeZone("America/Los_Angeles", async () => {
      const core = new B4WorkCore(":memory:");
      const app = createApp(core, { authToken: TOKEN });
      try {
        // Plain YYYY-MM-DD on POST /api/items
        const plainRes = await app.request("/api/items", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ title: "Plain due", dueAt: "2026-12-30" }),
        });
        expect(plainRes.status).toBe(201);
        const plainBody = (await plainRes.json()) as { item: { id: string; dueAt: string } };
        expect(plainBody.item.dueAt).toBe("2026-12-30T23:59:59.000Z");

        // Explicit UTC timestamp -> local calendar day in LA (Dec 30)
        const utcRes = await app.request("/api/items", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ title: "UTC due LA", dueAt: "2026-12-31T01:00:00Z" }),
        });
        expect(utcRes.status).toBe(201);
        const utcBody = (await utcRes.json()) as { item: { id: string; dueAt: string } };
        expect(utcBody.item.dueAt).toBe("2026-12-30T23:59:59.000Z");

        // Explicit offset keeps written day
        const offsetRes = await app.request("/api/items", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ title: "Offset due", dueAt: "2026-12-30T17:00:00-08:00" }),
        });
        expect(offsetRes.status).toBe(201);
        const offsetBody = (await offsetRes.json()) as { item: { dueAt: string } };
        expect(offsetBody.item.dueAt).toBe("2026-12-30T23:59:59.000Z");

        // Plain YYYY-MM-DD on PATCH /api/items/:id
        const patchRes = await app.request(`/api/items/${plainBody.item.id}`, {
          method: "PATCH",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ dueAt: "2027-01-05" }),
        });
        expect(patchRes.status).toBe(200);
        const patchBody = (await patchRes.json()) as { item: { dueAt: string } };
        expect(patchBody.item.dueAt).toBe("2027-01-05T23:59:59.000Z");

        // Bulk update accepts plain YYYY-MM-DD
        const bulkRes = await app.request("/api/items/bulk", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            action: "update",
            ids: [plainBody.item.id, utcBody.item.id],
            patch: { dueAt: "2027-01-08" },
          }),
        });
        expect(bulkRes.status).toBe(200);
        expect(core.getItem(plainBody.item.id)?.dueAt).toBe("2027-01-08T23:59:59.000Z");
        expect(core.getItem(utcBody.item.id)?.dueAt).toBe("2027-01-08T23:59:59.000Z");

        // Malformed dueAt gives a clear error with a YYYY-MM-DD example
        const badCreateRes = await app.request("/api/items", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ title: "Bad due", dueAt: "next friday" }),
        });
        expect(badCreateRes.status).toBe(400);
        const badCreateBody = (await badCreateRes.json()) as {
          code: string;
          issues: Array<{ path: string[]; message: string }>;
        };
        expect(badCreateBody.code).toBe("VALIDATION");
        expect(badCreateBody.issues[0]?.path).toEqual(["dueAt"]);
        expect(badCreateBody.issues[0]?.message).toBe(INVALID_DUE_DATE_MESSAGE);

        const badPatchRes = await app.request(`/api/items/${plainBody.item.id}`, {
          method: "PATCH",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ dueAt: "2026-02-30" }),
        });
        expect(badPatchRes.status).toBe(400);
        const badPatchBody = (await badPatchRes.json()) as {
          issues: Array<{ message: string }>;
        };
        expect(badPatchBody.issues[0]?.message).toBe(INVALID_DUE_DATE_MESSAGE);

        // Import preview exposes dueTimesNormalized cleanly outside warnings
        const previewRes = await app.request("/api/import/preview", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({
            format: "trello_json",
            content: JSON.stringify({
              name: "Preview Board",
              lists: [{ id: "l1", name: "Todo", closed: false }],
              cards: [
                {
                  id: "c1",
                  idList: "l1",
                  name: "Evening card",
                  closed: false,
                  due: "2026-12-31T01:00:00.000Z",
                },
              ],
            }),
          }),
        });
        expect(previewRes.status).toBe(200);
        const previewBody = (await previewRes.json()) as {
          preview: {
            dueTimesNormalized?: number;
            warnings: string[];
            sampleItems: Array<{ dueAt: string | null }>;
          };
        };
        expect(previewBody.preview.dueTimesNormalized).toBe(1);
        expect(previewBody.preview.warnings).toEqual([]);
        expect(previewBody.preview.sampleItems[0]?.dueAt).toBe("2026-12-30T23:59:59.000Z");
      } finally {
        core.close();
      }
    });

    await withTimeZone("Australia/Sydney", async () => {
      const core = new B4WorkCore(":memory:");
      const app = createApp(core, { authToken: TOKEN });
      try {
        // Sydney 9 AM Dec 30 in UTC -> Dec 30
        const utcRes = await app.request("/api/items", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ title: "UTC due Sydney", dueAt: "2026-12-29T22:00:00Z" }),
        });
        expect(utcRes.status).toBe(201);
        const utcBody = (await utcRes.json()) as { item: { dueAt: string } };
        expect(utcBody.item.dueAt).toBe("2026-12-30T23:59:59.000Z");

        // Offset -08:00 keeps written Dec 30 even in Sydney
        const offsetRes = await app.request("/api/items", {
          method: "POST",
          headers: AUTH_HEADERS,
          body: JSON.stringify({ title: "Offset in Sydney", dueAt: "2026-12-30T17:00:00-08:00" }),
        });
        expect(offsetRes.status).toBe(201);
        const offsetBody = (await offsetRes.json()) as { item: { dueAt: string } };
        expect(offsetBody.item.dueAt).toBe("2026-12-30T23:59:59.000Z");
      } finally {
        core.close();
      }
    });
  });
});
