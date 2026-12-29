import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";

const TOKEN = "live-sync-human-token-1234567890";
const AGENT_TOKEN = "live-sync-agent-token-1234567890";

async function openStream(
  app: ReturnType<typeof createApp>,
  headers: Record<string, string> = {},
  query = "",
  signal?: AbortSignal,
) {
  const res = await app.request(`/api/stream${query}`, {
    headers: { authorization: `Bearer ${TOKEN}`, ...headers },
    ...(signal ? { signal } : {}),
  });
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = "";
  const readUntil = async (needle: string) => {
    while (!text.includes(needle)) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`Stream ended before "${needle}"`);
      text += decoder.decode(value);
    }
    return text;
  };
  await readUntil("event: connected");
  return { readUntil, close: () => reader.cancel() };
}

describe("GET /api/stream with writes from other processes", () => {
  let dir: string;
  let daemonCore: B4WorkCore;
  let cliCore: B4WorkCore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-live-sync-"));
    daemonCore = new B4WorkCore(join(dir, "state.sqlite"));
    cliCore = new B4WorkCore(join(dir, "state.sqlite"));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    daemonCore.close();
    cliCore.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reaches every open tab, and stops checking when the last one closes", async () => {
    const app = createApp(daemonCore, { authToken: TOKEN });
    expect(vi.getTimerCount()).toBe(0);
    const first = await openStream(app);
    const second = await openStream(app);

    cliCore.createItem({ title: "Added from the terminal" });
    vi.advanceTimersByTime(1_000);
    for (const tab of [first, second]) {
      const text = await tab.readUntil("Added from the terminal");
      expect(text).toContain('"action":"item.created"');
    }

    await first.close();
    cliCore.createItem({ title: "One tab left" });
    vi.advanceTimersByTime(1_000);
    await second.readUntil("One tab left");

    await second.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the daemon alive when a check fails", async () => {
    const app = createApp(daemonCore, { authToken: TOKEN });
    const tab = await openStream(app);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const check = vi.spyOn(daemonCore, "notifyNewEvents").mockImplementationOnce(() => {
      throw new Error("disk I/O error");
    });

    expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
    expect(logged).toHaveBeenCalledOnce();

    check.mockRestore();
    logged.mockRestore();
    cliCore.createItem({ title: "After the failure" });
    vi.advanceTimersByTime(1_000);
    await tab.readUntil("After the failure");
    await tab.close();
  });
});

describe("GET /api/stream when an agent needs the user", () => {
  const ALERT = 'event: alert\ndata: {"id"';
  const claude = { actor: { type: "agent", id: "claude-code" } } as const;
  let core: B4WorkCore;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    core.completeOnboarding({ presetId: "builder_pm" });
    app = createApp(core, { authToken: TOKEN, agentToken: AGENT_TOKEN });
  });

  afterEach(() => core.close());

  it("tells people with ?alerts=1, stays silent without it, and refuses agents", async () => {
    const person = await openStream(app, {}, "?alerts=1");
    const silentTab = await openStream(app);
    const agentRes = await app.request("/api/stream", {
      headers: { authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(agentRes.status).toBe(403);
    core.askHuman({ question: "Blue or green?" }, claude);
    core.createItem({ title: "The end" });

    const text = await person.readUntil("The end");
    expect(text).toContain(ALERT);
    expect(text).toContain('"title":"Claude Code has a question","text":"Blue or green?"');

    const silentText = await silentTab.readUntil("The end");
    expect(silentText).not.toContain("event: alert");

    await person.close();
    await silentTab.close();
  });

  it("doesn't come back to it with a window that was away", async () => {
    const { seq } = core.listEvents({ limit: 1 })[0] ?? { seq: 0 };
    core.askHuman({ question: "Blue or green?" }, claude);
    const tab = await openStream(app, { "last-event-id": String(seq) }, "?alerts=1");
    core.createItem({ title: "The end" });
    const text = await tab.readUntil("The end");
    expect(text).toContain("Blue or green?");
    expect(text).not.toContain("event: alert");
    await tab.close();
  });

  it("sends opt-in morning and timed reminders only to ?alerts=1 clients and persists markers only after delivery", async () => {
    let now = new Date(2026, 11, 27, 9, 15);
    const morningCore = new B4WorkCore(":memory:", {
      clock: () => now,
    });
    try {
      morningCore.completeOnboarding({ presetId: "builder_pm" });
      morningCore.updateReminderSettings({
        morningReminderEnabled: true,
        morningReminderTime: "09:00",
        timedItemReminderEnabled: true,
      });
      morningCore.createItem({ title: "Pay the rent", dueAt: "2026-12-27T23:59:59.000Z" });
      morningCore.createItem({ title: "Dentist", scheduledFor: "2026-12-27T09:20" });
      const morningApp = createApp(morningCore, {
        authToken: TOKEN,
        agentToken: AGENT_TOKEN,
        sseWriteTimeoutMs: 50,
      });

      // 1. A non-?alerts=1 stream (Notifications off/blocked/HTTP) must NOT register or consume reminders
      const silentTab = await openStream(morningApp);
      expect(morningCore.hasAlertListeners()).toBe(false);
      morningCore.createItem({ title: "Silent marker" });
      const silentText = await silentTab.readUntil("Silent marker");
      expect(silentText).not.toContain("event: alert");
      await silentTab.close();

      // 2. A stalled/dead half-open ?alerts=1 stream (never reading after connected) must NOT mark reminders sent
      now = new Date(2026, 11, 27, 8, 55);
      const deadTab = await openStream(morningApp, {}, "?alerts=1");
      await vi.waitFor(() => expect(morningCore.hasAlertListeners()).toBe(true));
      now = new Date(2026, 11, 27, 9, 15);
      expect(await morningCore.deliverMorningReminder()).toBeNull();
      expect(await morningCore.deliverTimedItemReminders()).toEqual([]);
      expect(morningCore.hasAlertListeners()).toBe(false);
      await deadTab.close().catch(() => {});

      // 3. A subsequent healthy ?alerts=1 client receives BOTH reminders and persists the markers
      const first = await openStream(morningApp, {}, "?alerts=1");
      const firstText = await first.readUntil("Dentist");
      expect(firstText).toContain("event: alert");
      expect(firstText).toContain('"title":"Due today"');
      expect(firstText).toContain('"text":"Pay the rent"');
      expect(firstText).toContain('"route":"/today"');
      expect(firstText).toContain('"title":"At 09:20"');
      expect(firstText).toContain('"text":"Dentist"');
      await first.close();

      // 4. Reconnecting on the same local day does not send them again
      const second = await openStream(morningApp, {}, "?alerts=1");
      morningCore.createItem({ title: "Marker item" });
      const secondText = await second.readUntil("Marker item");
      expect(secondText).not.toContain("event: alert");
      await second.close();
    } finally {
      morningCore.close();
    }
  });

  it("coalesces bursts of >= 64 live mutations into a single workspace.burst SSE frame", async () => {
    const tab = await openStream(app);
    for (let i = 1; i <= 70; i += 1) {
      core.createItem({ title: `Burst item ${i}` });
    }
    const latestSeq = core.listEvents({ limit: 1 })[0]?.seq ?? 0;
    const text = await tab.readUntil('"action":"workspace.burst"');
    expect(text).toContain('"entityType":"*"');
    expect(text).toContain('"entityId":"*"');
    expect(text).toContain(`"seq":${latestSeq}`);
    expect(text).not.toContain("Burst item 70");
    await tab.close();
  });

  it("reports 200, 401, and 429 (with Retry-After) accurately on HEAD /api/stream probes", async () => {
    const unauthHead = await app.request("/api/stream", { method: "HEAD" });
    expect(unauthHead.status).toBe(401);

    const okHead = await app.request("/api/stream", {
      method: "HEAD",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(okHead.status).toBe(200);
    expect(okHead.headers.get("content-type")).toContain("text/event-stream");

    const shutdown = new AbortController();
    const cappedApp = createApp(core, { authToken: TOKEN, shutdownSignal: shutdown.signal });
    const tabs: Array<Awaited<ReturnType<typeof openStream>>> = [];
    try {
      for (let i = 0; i < 32; i += 1) {
        tabs.push(await openStream(cappedApp));
      }
      const cappedHead = await cappedApp.request("/api/stream", {
        method: "HEAD",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(cappedHead.status).toBe(429);
      expect(cappedHead.headers.get("retry-after")).toBe("5");
    } finally {
      shutdown.abort();
      await Promise.all(tabs.map((tab) => tab.close().catch(() => {})));
    }
  });

  it("broadcasts secret-free out-of-band SSE refresh events on POST /api/trash/purge and POST /api/events/:id/redact", async () => {
    const item = core.createItem({
      title: "Secret SSE item-901",
      description: "Contains secret-sse-payload-901",
    });
    core.updateItem(item.id, { description: "Cleaned description" });
    const [editEv] = core.listEvents({ limit: 1 });

    const tab = await openStream(app);

    // 1. Redact history event -> emits secret-free event.redacted notification
    const redactRes = await app.request(`/api/events/${editEv?.id}/redact`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(redactRes.status).toBe(200);
    const afterRedact = await tab.readUntil('"action":"event.redacted"');
    expect(afterRedact).toContain('"entityType":"*"');
    expect(afterRedact).toContain('"entityId":"*"');
    expect(afterRedact).toContain('"summary":""');
    expect(afterRedact).not.toContain("secret-sse-payload-901");
    expect(afterRedact).not.toContain("Secret SSE item-901");

    // 2. Delete and permanently purge item -> emits secret-free workspace.purged notification
    const delItem = core.createItem({ title: "Purge SSE secret-902" });
    core.deleteItem(delItem.id);
    const tab2 = await openStream(app);

    const purgeRes = await app.request("/api/trash/purge", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ entityType: "item", id: delItem.id }),
    });
    expect(purgeRes.status).toBe(200);
    const afterPurge = await tab2.readUntil('"action":"workspace.purged"');
    expect(afterPurge).toContain('"entityType":"*"');
    expect(afterPurge).toContain('"entityId":"*"');
    expect(afterPurge).toContain('"summary":""');
    expect(afterPurge).not.toContain("Purge SSE secret-902");
    expect(afterPurge).not.toContain(delItem.id);

    await tab.close();
    await tab2.close();
  });
});
