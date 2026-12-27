import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runSearchCommand } from "../cli-commands.ts";

const HUMAN_TOKEN = "labels-test-human-token-1234567890";
const AGENT_TOKEN = "labels-test-agent-token-0987654321";

describe("Labels HTTP API, agent policy, and CLI search (#103)", () => {
  let core: B4WorkCore;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
  });

  afterEach(() => {
    core.close();
  });

  function req(token: string, method: string, path: string, body?: unknown) {
    const hasBody = method !== "GET" && method !== "DELETE";
    return app.request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(hasBody ? { body: JSON.stringify(body ?? {}) } : {}),
    });
  }

  it("supports multi-label /api/search via labelIds and comma-separated labelId in the 3-label scenario", async () => {
    const home = core.createSpace({ name: "Home", template: "project" }).space;
    const shop = core.createSpace({ name: "Shop", template: "project" }).space;
    const homePhone = core.createLabel({ spaceId: home.id, name: "phone" });
    const shopPhone = core.createLabel({ spaceId: shop.id, name: "phone" });
    const globalPhone = core.createLabel({ spaceId: null, name: "phone" });

    const h1 = core.createItem({
      spaceId: home.id,
      title: "Call plumber",
      labelIds: [homePhone.id],
    });
    const h2 = core.createItem({
      spaceId: home.id,
      title: "Call roofer",
      labelIds: [homePhone.id],
    });
    const s1 = core.createItem({ spaceId: shop.id, title: "Call baker", labelIds: [shopPhone.id] });

    const byLabelIds = await req(
      HUMAN_TOKEN,
      "GET",
      `/api/search?labelIds=${[homePhone.id, shopPhone.id, globalPhone.id].join(",")}`,
    );
    expect(byLabelIds.status).toBe(200);
    const body = (await byLabelIds.json()) as { results: Array<{ id: string }> };
    expect(body.results.map((r) => r.id).sort()).toEqual([h1.id, h2.id, s1.id].sort());

    const byCommaLabelId = await req(
      HUMAN_TOKEN,
      "GET",
      `/api/search?labelId=${homePhone.id},${shopPhone.id}`,
    );
    expect(byCommaLabelId.status).toBe(200);
    const commaBody = (await byCommaLabelId.json()) as { results: Array<{ id: string }> };
    expect(commaBody.results.map((r) => r.id).sort()).toEqual([h1.id, h2.id, s1.id].sort());

    const inHome = await req(
      HUMAN_TOKEN,
      "GET",
      `/api/search?spaceId=${home.id}&labelIds=${homePhone.id},${globalPhone.id}`,
    );
    expect(inHome.status).toBe(200);
    const homeBody = (await inHome.json()) as { results: Array<{ id: string }> };
    expect(homeBody.results.map((r) => r.id).sort()).toEqual([h1.id, h2.id].sort());

    expect((await req(HUMAN_TOKEN, "GET", "/api/search?labelIds=")).status).toBe(422);
  });

  it("exposes human-only promote/merge routes, usage counts, and delete affectedItemCount while blocking agent tokens", async () => {
    core.setModuleConfig("agents", { globalMode: "enabled" });
    const { space: home, statuses } = core.createSpace({ name: "Home", template: "project" });
    const shop = core.createSpace({ name: "Shop", template: "project" }).space;
    const doneStatus = statuses.find((s) => s.group === "done");
    if (!doneStatus) throw new Error("Expected done status");

    const homePhone = core.createLabel({ spaceId: home.id, name: "phone" });
    const shopPhone = core.createLabel({ spaceId: shop.id, name: "phone" });
    const homeCalls = core.createLabel({ spaceId: home.id, name: "calls" });

    core.createItem({ spaceId: home.id, title: "Open call", labelIds: [homePhone.id] });
    core.createItem({
      spaceId: home.id,
      title: "Done call",
      statusId: doneStatus.id,
      labelIds: [homePhone.id],
    });
    core.createItem({ spaceId: shop.id, title: "Shop call", labelIds: [shopPhone.id] });

    // Human gets counts on /api/labels?includeCounts=true and /api/bootstrap
    const humanLabelsRes = await req(HUMAN_TOKEN, "GET", "/api/labels?includeCounts=true");
    expect(humanLabelsRes.status).toBe(200);
    const humanLabels = (
      (await humanLabelsRes.json()) as {
        labels: Array<{ id: string; totalCount?: number; openCount?: number }>;
      }
    ).labels;
    expect(humanLabels.find((l) => l.id === homePhone.id)).toMatchObject({
      totalCount: 2,
      openCount: 1,
    });

    // Agent does NOT get cross-Space label counts on /api/labels or /api/bootstrap
    const agentLabelsRes = await req(AGENT_TOKEN, "GET", "/api/labels?includeCounts=true");
    expect(agentLabelsRes.status).toBe(200);
    const agentLabels = (
      (await agentLabelsRes.json()) as {
        labels: Array<{ id: string; totalCount?: number; openCount?: number }>;
      }
    ).labels;
    expect(agentLabels.find((l) => l.id === homePhone.id)?.totalCount).toBeUndefined();

    const agentBootstrapRes = await req(AGENT_TOKEN, "GET", "/api/bootstrap");
    expect(agentBootstrapRes.status).toBe(200);
    const agentBootstrap = (await agentBootstrapRes.json()) as {
      labels: Array<{ id: string; totalCount?: number }>;
    };
    expect(agentBootstrap.labels.every((l) => l.totalCount === undefined)).toBe(true);

    // Agent token is blocked with 403 on promote & merge
    expect(
      (
        await req(AGENT_TOKEN, "POST", `/api/labels/${homePhone.id}/promote`, {
          mergeMatching: true,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await req(AGENT_TOKEN, "POST", "/api/labels/merge", {
          sourceIds: [homeCalls.id],
          targetId: homePhone.id,
        })
      ).status,
    ).toBe(403);

    // Human can promote & merge, undo via /api/undo/latest, and delete with affectedItemCount
    const promoteRes = await req(HUMAN_TOKEN, "POST", `/api/labels/${homePhone.id}/promote`, {
      mergeMatching: true,
    });
    expect(promoteRes.status).toBe(200);
    expect(await promoteRes.json()).toMatchObject({
      label: { id: homePhone.id, spaceId: null },
      mergedIds: [shopPhone.id],
      updatedItemCount: 1,
    });

    const undoRes = await req(HUMAN_TOKEN, "POST", "/api/undo/latest", {});
    expect(undoRes.status).toBe(200);
    expect(core.getLabel(homePhone.id)?.spaceId).toBe(home.id);
    expect(core.getLabel(shopPhone.id)?.spaceId).toBe(shop.id);

    const mergeRes = await req(HUMAN_TOKEN, "POST", "/api/labels/merge", {
      sourceIds: [homePhone.id],
      targetId: homeCalls.id,
    });
    expect(mergeRes.status).toBe(200);
    expect(await mergeRes.json()).toMatchObject({
      label: { id: homeCalls.id },
      mergedIds: [homePhone.id],
      updatedItemCount: 2,
    });

    const delRes = await req(HUMAN_TOKEN, "DELETE", `/api/labels/${homeCalls.id}`);
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toMatchObject({ deleted: true, affectedItemCount: 2 });
  });

  it("CLI `b4work search #phone` and `in:home #phone` match all labels in the 3-label scenario", async () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-cli-labels-"));
    const dbPath = join(dir, "test.sqlite");
    try {
      const cliCore = new B4WorkCore(dbPath);
      const home = cliCore.createSpace({ name: "Home", template: "project" }).space;
      const shop = cliCore.createSpace({ name: "Shop", template: "project" }).space;
      const homePhone = cliCore.createLabel({ spaceId: home.id, name: "phone" });
      const shopPhone = cliCore.createLabel({ spaceId: shop.id, name: "phone" });
      cliCore.createLabel({ spaceId: null, name: "phone" }); // 0 items
      const h1 = cliCore.createItem({
        spaceId: home.id,
        title: "Call plumber",
        labelIds: [homePhone.id],
      });
      const s1 = cliCore.createItem({
        spaceId: shop.id,
        title: "Call baker",
        labelIds: [shopPhone.id],
      });
      cliCore.close();

      let stdout = "";
      const io = {
        stdout: (t: string) => {
          stdout += t;
        },
        stderr: () => {},
      };

      const codeAll = await runSearchCommand({
        query: "#phone",
        json: true,
        dbPath,
        directSqliteOnly: true,
        io,
      });
      expect(codeAll).toBe(0);
      expect(
        (JSON.parse(stdout) as { results: Array<{ id: string }> }).results.map((r) => r.id).sort(),
      ).toEqual([h1.id, s1.id].sort());

      stdout = "";
      const codeHome = await runSearchCommand({
        query: "in:home #phone",
        json: true,
        dbPath,
        directSqliteOnly: true,
        io,
      });
      expect(codeHome).toBe(0);
      expect(
        (JSON.parse(stdout) as { results: Array<{ id: string }> }).results.map((r) => r.id),
      ).toEqual([h1.id]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
