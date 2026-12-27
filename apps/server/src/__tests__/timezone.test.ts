import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TimeZoneSchema,
  canonicalizeIanaTimeZone,
  isGenericUtcTimeZone,
  isValidIanaTimeZone,
} from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { connectToDaemon, openDataFile } from "../mcp/api.ts";
import { toLocalTime } from "../mcp/describe.ts";
import { startRoutineScheduler } from "../scheduler.ts";
import {
  createTimezoneSync,
  detectSystemTimeZone,
  parseEtcTimezone,
  parseZoneInfoPath,
} from "../timezone.ts";
import { connectAgent } from "./agent.ts";

const HUMAN_TOKEN = "tz-test-human-token-0123456789";
const AGENT_TOKEN = "tz-test-agent-token-0123456789";

function authHeaders(token = HUMAN_TOKEN, extra: Record<string, string> = {}) {
  return {
    authorization: `Bearer ${token}`,
    host: "127.0.0.1:4311",
    ...extra,
  };
}

async function openSseStream(app: ReturnType<typeof createApp>) {
  const res = await app.request("/api/stream", { headers: authHeaders() });
  expect(res.status).toBe(200);
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = "";
  const readUntil = async (needle: string) => {
    while (!text.includes(needle)) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`Stream ended before "${needle}". Received:\n${text}`);
      text += decoder.decode(value);
    }
    return text;
  };
  await readUntil("event: connected");
  return { readUntil, getText: () => text, close: () => reader.cancel() };
}

describe("IANA time zone validation", () => {
  it("accepts valid IANA zones and canonicalizes aliases", () => {
    expect(isValidIanaTimeZone("America/New_York")).toBe(true);
    expect(isValidIanaTimeZone("Europe/Lisbon")).toBe(true);
    expect(isValidIanaTimeZone("Asia/Tokyo")).toBe(true);
    expect(isValidIanaTimeZone("America/Argentina/Buenos_Aires")).toBe(true);
    expect(isValidIanaTimeZone("Etc/GMT+5")).toBe(true);
    expect(isValidIanaTimeZone("UTC")).toBe(true);
    expect(isValidIanaTimeZone("Etc/UTC")).toBe(true);

    expect(canonicalizeIanaTimeZone("US/Eastern")).toBe("America/New_York");
    expect(canonicalizeIanaTimeZone("Asia/Kolkata")).toBe(
      canonicalizeIanaTimeZone("Asia/Calcutta"),
    );
    expect(canonicalizeIanaTimeZone("Etc/UTC")).toBe("UTC");
  });

  it("distinguishes generic UTC aliases from geographic UTC+0 zones", () => {
    for (const utc of ["UTC", "Etc/UTC", "GMT", "Etc/GMT", "Etc/GMT+0", "Etc/Universal"]) {
      expect(isGenericUtcTimeZone(utc), utc).toBe(true);
    }
    for (const real of ["Europe/London", "Europe/Lisbon", "Atlantic/Reykjavik", "Africa/Abidjan"]) {
      expect(isGenericUtcTimeZone(real), real).toBe(false);
    }
  });

  it("rejects malformed, traversal, offset, and unknown strings", () => {
    const bad = [
      "",
      "   ",
      "America/New_York\n",
      " America/New_York",
      "../../etc/passwd",
      "/America/New_York",
      "America//New_York",
      ":America/New_York",
      "EST5EDT,M3.2.0,M11.1.0",
      "+05:30",
      "+0500",
      "-04:00",
      "Mars/Olympus_Mons",
      "posixrules",
      "<script>alert(1)</script>",
      "A/".repeat(60),
    ];
    for (const value of bad) {
      expect(TimeZoneSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
    expect(isValidIanaTimeZone("../../etc/passwd")).toBe(false);
    expect(isValidIanaTimeZone("+05:30")).toBe(false);
    expect(isValidIanaTimeZone("+0500")).toBe(false);
    expect(isValidIanaTimeZone("Mars/Olympus_Mons")).toBe(false);
  });
});

describe("POSIX host time zone parsing & detection", () => {
  it("parses macOS and Linux /etc/localtime zoneinfo paths", () => {
    expect(parseZoneInfoPath("/var/db/timezone/zoneinfo/America/New_York")).toBe(
      "America/New_York",
    );
    expect(parseZoneInfoPath("/private/var/db/timezone/tz/2026f.1.0/zoneinfo/Europe/Lisbon")).toBe(
      "Europe/Lisbon",
    );
    expect(parseZoneInfoPath("../usr/share/zoneinfo/Asia/Tokyo")).toBe("Asia/Tokyo");
    expect(parseZoneInfoPath("/usr/share/zoneinfo/posix/America/Argentina/Buenos_Aires")).toBe(
      "America/Argentina/Buenos_Aires",
    );
    expect(parseZoneInfoPath("/usr/share/zoneinfo/right/Europe/Berlin")).toBe("Europe/Berlin");
    expect(parseZoneInfoPath("/usr/share/zoneinfo.default/America/Chicago")).toBe(
      "America/Chicago",
    );
    expect(parseZoneInfoPath("/usr/share/zoneinfo/Etc/UTC/")).toBe("Etc/UTC");

    expect(parseZoneInfoPath("/tmp/not-zoneinfo")).toBeNull();
    expect(parseZoneInfoPath("/usr/share/zoneinfo/../../etc/passwd")).toBeNull();
    expect(parseZoneInfoPath("/usr/share/zoneinfo/posixrules")).toBeNull();
    expect(parseZoneInfoPath("/usr/share/zoneinfo/Not/A_Zone")).toBeNull();
    expect(parseZoneInfoPath("")).toBeNull();
  });

  it("parses /etc/timezone contents and skips blanks and comments", () => {
    expect(parseEtcTimezone("Europe/Lisbon\n")).toBe("Europe/Lisbon");
    expect(parseEtcTimezone("# system zone\n\n  America/Chicago  \n")).toBe("America/Chicago");
    expect(parseEtcTimezone("Not/A_Real_Zone\n")).toBeNull();
    expect(parseEtcTimezone("../../../etc/passwd\n")).toBeNull();
    expect(parseEtcTimezone("   \n# only comments\n")).toBeNull();
  });

  it("follows realpath when /etc/localtime is a chained symlink and falls back to /etc/timezone", () => {
    // 1. Direct readlink match
    expect(
      detectSystemTimeZone({
        platform: "darwin",
        fs: {
          readlinkSync: () => "/var/db/timezone/zoneinfo/America/New_York",
          realpathSync: () => {
            throw new Error("should not call realpath");
          },
          readFileSync: () => {
            throw new Error("should not read /etc/timezone");
          },
        },
      }),
    ).toBe("America/New_York");

    // 2. Multi-hop symlink where readlink doesn't name zoneinfo/
    expect(
      detectSystemTimeZone({
        platform: "darwin",
        fs: {
          readlinkSync: () => "/var/db/timezone/localtime",
          realpathSync: () => "/private/var/db/timezone/tz/2026f.1.0/zoneinfo/Europe/Lisbon",
          readFileSync: () => {
            throw new Error("should not read /etc/timezone");
          },
        },
      }),
    ).toBe("Europe/Lisbon");

    // 3. Regular copied /etc/localtime file -> falls back to /etc/timezone (Debian/Ubuntu)
    expect(
      detectSystemTimeZone({
        platform: "linux",
        fs: {
          readlinkSync: () => {
            throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
          },
          realpathSync: () => "/etc/localtime",
          readFileSync: () => "Europe/Berlin\n",
        },
      }),
    ).toBe("Europe/Berlin");

    // 4. Windows returns null without probing POSIX files
    const readlink = vi.fn();
    const readFile = vi.fn();
    expect(
      detectSystemTimeZone({
        platform: "win32",
        fs: { readlinkSync: readlink, realpathSync: readlink, readFileSync: readFile },
      }),
    ).toBeNull();
    expect(readlink).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it("reads real temporary symlinks and fallback /etc/timezone files on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-tz-fs-"));
    try {
      const localtime = join(dir, "localtime");
      const etcTz = join(dir, "timezone");

      // POSIX symlinks use forward slashes (Windows normalizes symlink targets to backslashes
      // and never probes /etc/localtime at runtime).
      if (process.platform !== "win32") {
        symlinkSync("/var/db/timezone/zoneinfo/Europe/Lisbon", localtime);
        expect(
          detectSystemTimeZone({
            platform: "linux",
            localtimePath: localtime,
            etcTimezonePath: etcTz,
          }),
        ).toBe("Europe/Lisbon");
        rmSync(localtime);
      }

      writeFileSync(localtime, "copied-tzif-placeholder", "utf8");
      writeFileSync(etcTz, "America/Los_Angeles\n", "utf8");
      expect(
        detectSystemTimeZone({
          platform: "linux",
          localtimePath: localtime,
          etcTimezonePath: etcTz,
        }),
      ).toBe("America/Los_Angeles");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createTimezoneSync", () => {
  it("respects an explicit startup TZ and never overwrites it", () => {
    const env: Record<string, string | undefined> = { TZ: "Europe/Lisbon" };
    const readlink = vi.fn(() => "/usr/share/zoneinfo/America/New_York");
    const onChange = vi.fn();

    const sync = createTimezoneSync({
      platform: "darwin",
      env,
      fs: { readlinkSync: readlink },
    });
    sync.onChange(onChange);

    expect(sync.pinned).toBe(true);
    expect(sync.getCurrentTimeZone()).toBe("Europe/Lisbon");
    expect(sync.syncIfDue()).toBe(false);
    expect(sync.syncNow()).toBe(false);
    expect(sync.applyBrowserHint("America/New_York")).toBe(false);
    expect(sync.applyDaemonHint("America/New_York")).toBe(false);
    expect(readlink).not.toHaveBeenCalled();
    expect(env.TZ).toBe("Europe/Lisbon");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("throttles filesystem checks, bypasses throttle in syncNow, and avoids spurious alias reloads", () => {
    const env: Record<string, string | undefined> = {};
    let clockMs = 10_000;
    let hostLink = "/usr/share/zoneinfo/Asia/Kolkata";
    const readlink = vi.fn(() => hostLink);
    const changes: Array<{ previous: string; current: string }> = [];

    const sync = createTimezoneSync({
      platform: "linux",
      env,
      initialTimeZone: "Asia/Calcutta",
      minIntervalMs: 5_000,
      now: () => clockMs,
      fs: { readlinkSync: readlink },
    });
    const unsubscribe = sync.onChange((ev) => changes.push(ev));

    // Initial check: Asia/Kolkata canonicalizes to Asia/Calcutta -> no spurious change!
    expect(sync.syncIfDue()).toBe(false);
    expect(readlink).toHaveBeenCalledTimes(1);
    expect(env.TZ).toBeUndefined();
    expect(changes).toEqual([]);

    // Host switches to New York, but we are still inside the 5s throttle window
    hostLink = "/usr/share/zoneinfo/America/New_York";
    clockMs = 14_999;
    expect(sync.syncIfDue()).toBe(false);
    expect(readlink).toHaveBeenCalledTimes(1);

    // At 5000ms elapsed, syncIfDue checks again and updates TZ
    clockMs = 15_000;
    expect(sync.syncIfDue()).toBe(true);
    expect(readlink).toHaveBeenCalledTimes(2);
    expect(env.TZ).toBe("America/New_York");
    expect(sync.getCurrentTimeZone()).toBe("America/New_York");
    expect(changes).toEqual([{ previous: "Asia/Calcutta", current: "America/New_York" }]);

    // Another check right after is throttled, while syncNow bypasses the throttle
    hostLink = "/usr/share/zoneinfo/Europe/Lisbon";
    clockMs = 15_500;
    expect(sync.syncIfDue()).toBe(false);
    expect(readlink).toHaveBeenCalledTimes(2);
    expect(sync.syncNow()).toBe(true);
    expect(readlink).toHaveBeenCalledTimes(3);
    expect(env.TZ).toBe("Europe/Lisbon");
    expect(changes).toEqual([
      { previous: "Asia/Calcutta", current: "America/New_York" },
      { previous: "America/New_York", current: "Europe/Lisbon" },
    ]);

    // Unsubscribing stops notifications
    unsubscribe();
    hostLink = "/usr/share/zoneinfo/Asia/Tokyo";
    expect(sync.syncNow()).toBe(true);
    expect(env.TZ).toBe("Asia/Tokyo");
    expect(changes).toHaveLength(2);
  });

  it("adopts validated non-UTC browser hints only on Windows and rejects invalid/UTC hints", () => {
    const winEnv: Record<string, string | undefined> = {};
    const winEvents: Array<{ previous: string; current: string }> = [];
    const winSync = createTimezoneSync({
      platform: "win32",
      env: winEnv,
      initialTimeZone: "Asia/Tokyo",
    });
    winSync.onChange((ev) => winEvents.push(ev));

    // Rejects malformed / invalid / generic UTC hints
    expect(winSync.applyBrowserHint("UTC")).toBe(false);
    expect(winSync.applyBrowserHint("Etc/UTC")).toBe(false);
    expect(winSync.applyBrowserHint("GMT")).toBe(false);
    expect(winSync.applyBrowserHint("../../etc/passwd")).toBe(false);
    expect(winSync.applyBrowserHint("+05:30")).toBe(false);
    expect(winSync.applyBrowserHint("Mars/Phobos")).toBe(false);
    expect(winEnv.TZ).toBeUndefined();
    expect(winEvents).toEqual([]);

    // Accepts a real geographic browser zone on Windows
    expect(winSync.applyBrowserHint("America/New_York")).toBe(true);
    expect(winEnv.TZ).toBe("America/New_York");
    expect(winEvents).toEqual([{ previous: "Asia/Tokyo", current: "America/New_York" }]);

    // Repeating the same zone does not re-emit
    expect(winSync.applyBrowserHint("America/New_York")).toBe(false);
    expect(winEvents).toHaveLength(1);

    // Daemon hint on Windows allows even UTC if the daemon is genuinely in UTC
    expect(winSync.applyDaemonHint("UTC")).toBe(true);
    expect(winEnv.TZ).toBe("UTC");

    // On macOS/Linux, browser hints are always ignored
    const macEnv: Record<string, string | undefined> = {};
    const macSync = createTimezoneSync({
      platform: "darwin",
      env: macEnv,
      initialTimeZone: "Asia/Tokyo",
    });
    expect(macSync.applyBrowserHint("America/New_York")).toBe(false);
    expect(macSync.applyDaemonHint("America/New_York")).toBe(false);
    expect(macEnv.TZ).toBeUndefined();
  });
});

describe("Server HTTP, SSE, scheduler, and two-timezone integration (issue #76)", () => {
  const originalTz = process.env.TZ;

  afterEach(() => {
    if (originalTz === undefined) {
      Reflect.deleteProperty(process.env, "TZ");
    } else {
      process.env.TZ = originalTz;
    }
  });

  it("rejects malformed tz query params on /api/bootstrap and ignores hints from agents or non-loopback binds", async () => {
    const core = new B4WorkCore(":memory:");
    try {
      const env: Record<string, string | undefined> = {};
      const winSync = createTimezoneSync({
        platform: "win32",
        env,
        initialTimeZone: "Asia/Tokyo",
      });
      const app = createApp(core, {
        authToken: HUMAN_TOKEN,
        agentToken: AGENT_TOKEN,
        timezoneSync: winSync,
      });

      for (const bad of ["", "../../etc/passwd", "+05:30", "Mars/Phobos", "EST5EDT,M3.2.0"]) {
        const res = await app.request(`/api/bootstrap?tz=${encodeURIComponent(bad)}`, {
          headers: authHeaders(),
        });
        expect(res.status, bad).toBe(400);
      }

      // Generic UTC is a valid IANA zone (200 OK) but must not overwrite Windows server TZ
      const utcRes = await app.request("/api/bootstrap?tz=UTC", { headers: authHeaders() });
      expect(utcRes.status).toBe(200);
      expect(env.TZ).toBeUndefined();

      // Agents cannot spoof server timezone via /api/bootstrap?tz=...
      const agentRes = await app.request("/api/bootstrap?tz=America/New_York", {
        headers: authHeaders(AGENT_TOKEN),
      });
      expect(agentRes.status).toBe(200);
      expect(env.TZ).toBeUndefined();

      // Remote / non-loopback daemon binds (allowAutoCookie: false) also ignore browser hints
      const remoteApp = createApp(core, {
        authToken: HUMAN_TOKEN,
        allowAutoCookie: false,
        timezoneSync: winSync,
      });
      const remoteRes = await remoteApp.request("/api/bootstrap?tz=America/New_York", {
        headers: authHeaders(),
      });
      expect(remoteRes.status).toBe(200);
      expect(env.TZ).toBeUndefined();

      // Local human request on Windows adopts the valid zone
      const humanRes = await app.request("/api/bootstrap?tz=America/New_York", {
        headers: authHeaders(),
      });
      expect(humanRes.status).toBe(200);
      expect(humanRes.headers.get("x-b4work-time-zone")).toBe("America/New_York");
      expect(env.TZ).toBe("America/New_York");
    } finally {
      core.close();
    }
  });

  it("syncs runtime time zone on the 5-minute scheduler tick before evaluating due routines", async () => {
    const core = new B4WorkCore(":memory:");
    try {
      const env: Record<string, string | undefined> = {};
      let hostLink = "/usr/share/zoneinfo/America/New_York";
      const sync = createTimezoneSync({
        platform: "linux",
        env,
        initialTimeZone: "Europe/Lisbon",
        fs: { readlinkSync: () => hostLink },
      });
      const syncSpy = vi.spyOn(sync, "syncNow");

      for (const r of core.listRoutines()) {
        core.updateRoutine(r.id, { enabled: false });
      }

      const controller = new AbortController();
      const handle = startRoutineScheduler(core, {
        intervalMs: 60_000,
        shutdownSignal: controller.signal,
        timezoneSync: sync,
      });
      await handle.tickNow();
      expect(syncSpy).toHaveBeenCalledTimes(1);
      expect(env.TZ).toBe("America/New_York");

      hostLink = "/usr/share/zoneinfo/Asia/Tokyo";
      await handle.tickNow();
      expect(env.TZ).toBe("Asia/Tokyo");
      handle.stop();
    } finally {
      core.close();
    }
  });

  it("syncs server from Tokyo to New York on a POSIX host: daily item repeats next day, Metrics counts today, and SSE notifies open views", async () => {
    // Friday, Dec 25, 2026 9:00 PM in New York = Saturday, Dec 26, 2026 11:00 AM in Tokyo
    const instantIso = "2026-12-26T02:00:00.000Z";
    process.env.TZ = "Asia/Tokyo";

    let nowMs = 1_000;
    let hostLink = "/var/db/timezone/zoneinfo/Asia/Tokyo";
    const timezoneSync = createTimezoneSync({
      platform: "darwin",
      pinnedTz: null,
      initialTimeZone: "Asia/Tokyo",
      minIntervalMs: 5_000,
      now: () => nowMs,
      fs: { readlinkSync: () => hostLink },
    });

    const core = new B4WorkCore(":memory:", { clock: () => new Date(instantIso) });
    const app = createApp(core, { authToken: HUMAN_TOKEN, timezoneSync });

    try {
      // Before landing: server is in Tokyo (Saturday Dec 26) while browser in NY is on Dec 25
      expect(core.todayDateKey()).toBe("2026-12-26");

      const stretch = core.createItem({
        title: "Stretch",
        scheduledFor: "2026-12-25",
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      });
      const filter = core.createItem({
        title: "Change the filter",
        scheduledFor: "2026-12-25",
        repeatRule: { frequency: "daily", interval: 3, from: "completion" },
      });

      const stream = await openSseStream(app);
      expect(stream.getText()).toContain('"timeZone":"Asia/Tokyo"');

      // Laptop lands in New York and macOS updates /etc/localtime
      hostLink = "/var/db/timezone/zoneinfo/America/New_York";
      nowMs += 5_000;

      // User immediately checks off both items on Friday evening in New York (no restart, before 5m tick)
      const completeStretch = await app.request(`/api/items/${stretch.id}`, {
        method: "PATCH",
        headers: authHeaders(HUMAN_TOKEN, { "content-type": "application/json" }),
        body: JSON.stringify({ completedAt: instantIso }),
      });
      expect(completeStretch.status).toBe(200);
      expect(completeStretch.headers.get("x-b4work-time-zone")).toBe("America/New_York");

      const completeFilter = await app.request(`/api/items/${filter.id}`, {
        method: "PATCH",
        headers: authHeaders(HUMAN_TOKEN, { "content-type": "application/json" }),
        body: JSON.stringify({ completedAt: instantIso }),
      });
      expect(completeFilter.status).toBe(200);

      // Open SSE stream received the timezone change broadcast
      const sseText = await stream.readUntil("event: timezone");
      expect(sseText).toContain('"previous":"Asia/Tokyo","current":"America/New_York"');
      await stream.close();

      // Server process is now in New York -> today is Dec 25
      expect(process.env.TZ).toBe("America/New_York");
      expect(core.todayDateKey()).toBe("2026-12-25");

      // Daily recurring item comes back tomorrow (Dec 26), NOT skipping to Dec 27!
      const openItems = core.listItems({ includeCompleted: false });
      const nextStretch = openItems.find((it) => it.title === "Stretch");
      const nextFilter = openItems.find((it) => it.title === "Change the filter");
      expect(nextStretch?.scheduledFor).toBe("2026-12-26");
      expect(nextFilter?.scheduledFor).toBe("2026-12-28");

      // Metrics for browser day Dec 25 counts both items on today (Dec 25), not "Nothing was finished"!
      const metricsRes = await app.request("/api/metrics?days=14&date=2026-12-25", {
        headers: authHeaders(),
      });
      expect(metricsRes.status).toBe(200);
      const { metrics } = (await metricsRes.json()) as {
        metrics: {
          total: { itemsDone: number };
          days: Array<{ dateKey: string; itemsDone: number }>;
          doneItems: Array<{ title: string; dateKey: string }>;
        };
      };
      expect(metrics.total.itemsDone).toBe(2);
      expect(metrics.days.find((d) => d.dateKey === "2026-12-25")?.itemsDone).toBe(2);
      expect(metrics.doneItems.map((d) => [d.title, d.dateKey])).toEqual(
        expect.arrayContaining([
          ["Stretch", "2026-12-25"],
          ["Change the filter", "2026-12-25"],
        ]),
      );

      // Weekly review and evening recap agree too
      const reviewRes = await app.request("/api/weekly-review?date=2026-12-25&week=this", {
        headers: authHeaders(),
      });
      expect(reviewRes.status).toBe(200);
      const { review } = (await reviewRes.json()) as {
        review: { done: { total: { itemsDone: number } } };
      };
      expect(review.done.total.itemsDone).toBe(2);

      const recapRes = await app.request("/api/today/evening-draft?date=2026-12-25", {
        headers: authHeaders(),
      });
      expect(recapRes.status).toBe(200);
      const { draft } = (await recapRes.json()) as {
        draft: { completedItems: Array<{ title: string }> };
      };
      expect(draft.completedItems.map((i) => i.title)).toEqual(
        expect.arrayContaining(["Stretch", "Change the filter"]),
      );
    } finally {
      core.close();
    }
  });

  it("syncs server from Tokyo to New York via Windows /api/bootstrap browser hint and fixes recurrence & Metrics", async () => {
    const instantIso = "2026-12-26T02:00:00.000Z";
    process.env.TZ = "Asia/Tokyo";

    const timezoneSync = createTimezoneSync({
      platform: "win32",
      pinnedTz: null,
      initialTimeZone: "Asia/Tokyo",
    });

    const core = new B4WorkCore(":memory:", { clock: () => new Date(instantIso) });
    const app = createApp(core, { authToken: HUMAN_TOKEN, timezoneSync });

    try {
      const stretch = core.createItem({
        title: "Stretch",
        scheduledFor: "2026-12-25",
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      });

      const stream = await openSseStream(app);

      // Browser opens on Windows in New York and sends its IANA time zone on /api/bootstrap
      const bootRes = await app.request("/api/bootstrap?date=2026-12-25&tz=America%2FNew_York", {
        headers: authHeaders(),
      });
      expect(bootRes.status).toBe(200);
      expect(bootRes.headers.get("x-b4work-time-zone")).toBe("America/New_York");
      const sseText = await stream.readUntil("event: timezone");
      expect(sseText).toContain('"current":"America/New_York"');
      await stream.close();

      // Completing daily item schedules Dec 26, and Metrics counts it on Dec 25
      const completeRes = await app.request(`/api/items/${stretch.id}`, {
        method: "PATCH",
        headers: authHeaders(HUMAN_TOKEN, { "content-type": "application/json" }),
        body: JSON.stringify({ completedAt: instantIso }),
      });
      expect(completeRes.status).toBe(200);

      const nextStretch = core
        .listItems({ includeCompleted: false })
        .find((it) => it.title === "Stretch");
      expect(nextStretch?.scheduledFor).toBe("2026-12-26");

      const metricsRes = await app.request("/api/metrics?days=14&date=2026-12-25", {
        headers: authHeaders(),
      });
      const { metrics } = (await metricsRes.json()) as {
        metrics: { total: { itemsDone: number }; doneItems: Array<{ dateKey: string }> };
      };
      expect(metrics.total.itemsDone).toBe(1);
      expect(metrics.doneItems[0]?.dateKey).toBe("2026-12-25");
    } finally {
      core.close();
    }
  });

  it("syncs server in the reverse direction (New York to Tokyo) so Metrics counts today on Dec 26 instead of Yesterday", async () => {
    const instantIso = "2026-12-26T02:00:00.000Z";
    process.env.TZ = "America/New_York";

    let nowMs = 1_000;
    let hostLink = "/usr/share/zoneinfo/America/New_York";
    const timezoneSync = createTimezoneSync({
      platform: "linux",
      pinnedTz: null,
      initialTimeZone: "America/New_York",
      minIntervalMs: 5_000,
      now: () => nowMs,
      fs: { readlinkSync: () => hostLink },
    });

    const core = new B4WorkCore(":memory:", { clock: () => new Date(instantIso) });
    const app = createApp(core, { authToken: HUMAN_TOKEN, timezoneSync });

    try {
      const stretch = core.createItem({
        title: "Stretch",
        scheduledFor: "2026-12-26",
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      });

      hostLink = "/usr/share/zoneinfo/Asia/Tokyo";
      nowMs += 5_000;

      const completeRes = await app.request(`/api/items/${stretch.id}`, {
        method: "PATCH",
        headers: authHeaders(HUMAN_TOKEN, { "content-type": "application/json" }),
        body: JSON.stringify({ completedAt: instantIso }),
      });
      expect(completeRes.status).toBe(200);

      const nextStretch = core
        .listItems({ includeCompleted: false })
        .find((it) => it.title === "Stretch");
      expect(nextStretch?.scheduledFor).toBe("2026-12-27");

      const metricsRes = await app.request("/api/metrics?days=14&date=2026-12-26", {
        headers: authHeaders(),
      });
      const { metrics } = (await metricsRes.json()) as {
        metrics: { total: { itemsDone: number }; doneItems: Array<{ dateKey: string }> };
      };
      expect(metrics.total.itemsDone).toBe(1);
      expect(metrics.doneItems[0]?.dateKey).toBe("2026-12-26");
    } finally {
      core.close();
    }
  });
});

describe("MCP server runtime time zone refresh", () => {
  const originalTz = process.env.TZ;
  let cleanups: Array<() => unknown>;

  beforeEach(() => {
    cleanups = [];
  });

  afterEach(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    if (originalTz === undefined) {
      Reflect.deleteProperty(process.env, "TZ");
    } else {
      process.env.TZ = originalTz;
    }
  });

  it("refreshes local times across tools, resources, prompts, and toLocalTime in a long-lived MCP session", async () => {
    const instantIso = "2026-12-26T02:00:00.000Z";
    process.env.TZ = "Asia/Tokyo";

    let nowMs = 1_000;
    let hostLink = "/var/db/timezone/zoneinfo/Asia/Tokyo";
    const timezoneSync = createTimezoneSync({
      platform: "darwin",
      pinnedTz: null,
      initialTimeZone: "Asia/Tokyo",
      minIntervalMs: 5_000,
      now: () => nowMs,
      fs: { readlinkSync: () => hostLink },
    });

    const core = new B4WorkCore(":memory:", { clock: () => new Date(instantIso) });
    cleanups.push(() => core.close());
    const item = core.createItem({ title: "Done on the flight" });
    core.updateItem(item.id, { completedAt: instantIso });

    const api = await openDataFile(core, { timezoneSync });
    const agent = await connectAgent(api, { timezoneSync });
    cleanups.push(agent.close);

    // Initially in Tokyo (Sat Dec 26, 11:00)
    expect(await agent.use("get_briefing")).toMatchObject({ date: "2026-12-26, Saturday" });
    expect(await agent.use("get_item", { itemId: item.id })).toMatchObject({
      completedAt: "2026-12-26 11:00",
    });
    expect(toLocalTime(instantIso, timezoneSync)).toBe("2026-12-26 11:00");

    // Host moves to New York (Fri Dec 25, 21:00)
    hostLink = "/var/db/timezone/zoneinfo/America/New_York";
    nowMs += 5_000;

    expect(await agent.use("get_briefing")).toMatchObject({ date: "2026-12-25, Friday" });
    expect(await agent.use("get_item", { itemId: item.id })).toMatchObject({
      completedAt: "2026-12-25 21:00",
    });
    expect(toLocalTime(instantIso, timezoneSync)).toBe("2026-12-25 21:00");

    // Resource read also reflects the updated timezone
    const resource = await agent.client.readResource({ uri: "b4work://briefing" });
    const firstContent = resource.contents[0];
    const parsed = JSON.parse(firstContent && "text" in firstContent ? firstContent.text : "{}");
    expect(parsed.date).toBe("2026-12-25, Friday");

    // Host moves back to Tokyo and prompt check picks it up directly (even without calling a tool first)
    hostLink = "/var/db/timezone/zoneinfo/Asia/Tokyo";
    nowMs += 5_000;
    const prompt = await agent.client.getPrompt({ name: "weekly_review" });
    expect(prompt.messages.length).toBeGreaterThan(0);
    expect(process.env.TZ).toBe("Asia/Tokyo");
    expect(toLocalTime(instantIso, timezoneSync)).toBe("2026-12-26 11:00");
  });

  it("propagates Windows daemon time zone updates to a long-lived connectToDaemon MCP client", async () => {
    const instantIso = "2026-12-26T02:00:00.000Z";
    process.env.TZ = "Asia/Tokyo";

    const daemonTz = createTimezoneSync({
      platform: "win32",
      pinnedTz: null,
      initialTimeZone: "Asia/Tokyo",
    });
    const mcpEnv: Record<string, string | undefined> = {};
    const mcpTz = createTimezoneSync({
      platform: "win32",
      pinnedTz: null,
      initialTimeZone: "Asia/Tokyo",
      env: mcpEnv,
    });

    const core = new B4WorkCore(":memory:", { clock: () => new Date(instantIso) });
    cleanups.push(() => core.close());
    const app = createApp(core, {
      authToken: HUMAN_TOKEN,
      agentToken: AGENT_TOKEN,
      timezoneSync: daemonTz,
    });
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const api = connectToDaemon(baseUrl, AGENT_TOKEN, { timezoneSync: mcpTz });
    const agent = await connectAgent(api, { timezoneSync: mcpTz });
    cleanups.push(agent.close);

    expect(mcpTz.getCurrentTimeZone()).toBe("Asia/Tokyo");

    // Human browser opens in New York and updates the Windows daemon
    const bootRes = await fetch(`${baseUrl}/api/bootstrap?date=2026-12-25&tz=America%2FNew_York`, {
      headers: { authorization: `Bearer ${HUMAN_TOKEN}` },
    });
    expect(bootRes.status).toBe(200);

    // Next MCP tool call receives X-B4Work-Time-Zone and updates the MCP process too
    const briefing = await agent.use("get_briefing");
    expect(briefing.date).toBe("2026-12-25, Friday");
    expect(mcpEnv.TZ).toBe("America/New_York");
    expect(mcpTz.getCurrentTimeZone()).toBe("America/New_York");
  });
});
