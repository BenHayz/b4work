import type {
  AboutPayload,
  AddSampleResult,
  BootstrapPayload,
  FirstSteps,
} from "@b4work/contracts";
import { B4WorkCore, buildWorkspaceJsonExport } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";

const HUMAN = "first-run-human-token-0123456789";
const AGENT = "first-run-agent-token-0123456789";

describe("First run", () => {
  let core: B4WorkCore;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
  });

  afterEach(() => core.close());

  async function call<T>(method: string, path: string, body?: unknown, token = HUMAN) {
    const res = await createApp(core, { authToken: HUMAN, agentToken: AGENT }).request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as T };
  }
  const bootstrap = async () => (await call<BootstrapPayload>("GET", "/api/bootstrap")).body;

  it("sets up a workspace with a sample project, which can go and come back", async () => {
    const setUp = await call<{ bootstrap: BootstrapPayload }>("POST", "/api/onboarding/complete", {
      presetId: "life_os",
      seedStarterSpaces: true,
      addSample: true,
    });
    expect(setUp.status).toBe(200);
    expect(setUp.body.bootstrap).toMatchObject({
      isFirstRun: false,
      firstSteps: { hidden: false },
      sample: { spaceId: expect.any(String) },
    });

    const removed = await call("DELETE", "/api/sample");
    expect(removed).toMatchObject({
      status: 200,
      body: { keptSpaceName: null, kept: [], removedCount: expect.any(Number) },
    });
    expect((await bootstrap()).sample).toBeNull();
    expect((await call("DELETE", "/api/sample")).status).toBe(404);

    const added = await call<AddSampleResult>("POST", "/api/sample");
    expect(added.status).toBe(201);
    const { sample, spaces } = await bootstrap();
    const space = spaces.find((entry) => entry.space.id === sample?.spaceId)?.space;
    expect(added.body.spaceSlug).toBe(space?.slug);
    expect((await call("POST", "/api/sample")).status).toBe(409);
  });

  it("remembers which first steps were opened, and whether to show them", async () => {
    await call("POST", "/api/onboarding/complete", { presetId: "custom" });
    const opened = await call<{ firstSteps: FirstSteps }>("PATCH", "/api/onboarding/first-steps", {
      opened: "open_settings",
    });
    expect(opened.body.firstSteps.steps).toContainEqual({ id: "open_settings", done: true });

    await call("PATCH", "/api/onboarding/first-steps", { hidden: true });
    expect((await bootstrap()).firstSteps).toEqual({ hidden: true, steps: [] });

    const invented = { opened: "connect_agent" };
    expect((await call("PATCH", "/api/onboarding/first-steps", invented)).status).toBe(400);
  });

  it("keeps automatic update checks off by default and persists opting in on first start", async () => {
    await call("POST", "/api/onboarding/complete", { presetId: "custom" });
    const defaultAbout = await call<AboutPayload>("GET", "/api/about");
    expect(defaultAbout.status).toBe(200);
    expect(defaultAbout.body.update.autoCheck).toBe(false);

    const optIn = await call("POST", "/api/onboarding/complete", {
      presetId: "custom",
      autoCheckUpdates: true,
    });
    expect(optIn.status).toBe(200);
    const optedInAbout = await call<AboutPayload>("GET", "/api/about");
    expect(optedInAbout.body.update.autoCheck).toBe(true);
    expect("update_settings" in buildWorkspaceJsonExport(core).appState).toBe(false);
  });

  it("is not something an agent can do", async () => {
    core.completeOnboarding({ presetId: "life_os" });
    const asAgent = async (method: string, path: string, body?: unknown) =>
      (await call(method, path, body, AGENT)).status;
    expect(await asAgent("POST", "/api/sample")).toBe(403);
    expect(await asAgent("DELETE", "/api/sample")).toBe(403);
    expect(await asAgent("PATCH", "/api/onboarding/first-steps", { hidden: true })).toBe(403);
    expect(await asAgent("POST", "/api/commands/sample.remove", {})).toBe(403);
    expect(
      await asAgent("POST", "/api/proposals", {
        title: "Tidy up",
        commandId: "sample.remove",
        payload: {},
      }),
    ).toBe(422);
  });
});
