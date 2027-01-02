import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DesktopMenuBarState,
  formatMenuBarFocusDisplay,
  formatMenuBarTrayTitle,
  parseB4WorkUrl,
  USUAL_ADD_KEYS,
} from "@b4work/contracts/desktop";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fileTitleOf, kindOf, shouldUseExplicitPageTitle } from "../addresses.ts";
import {
  buildDockMenuItems,
  buildGoMenuItems,
  buildHelpMenuItems,
  buildTrayMenuItems,
  escapeMenuLabel,
  truncateMenuLabel,
} from "../menuTemplates.ts";
import { authenticateDesktopSession, resolveBrowserOpenUrl } from "../session.ts";
import { openStore } from "../store.ts";
import { terminalPath } from "../terminalPath.ts";
import { isOlder } from "../versions.ts";

let folder: string;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "b4work-desktop-"));
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("the desktop app", () => {
  it("replaces a B4Work that is older than its own, including prerelease semver", () => {
    const pairs = [
      ["1.6.0", "1.7.0"],
      ["1.9.0", "1.10.0"],
      ["1.9.9", "2.0.0"],
      ["1.7.0-beta.1", "1.7.0"],
      ["1.7.0-alpha.1", "1.7.1"],
      ["v1.6.0", "1.7.0"],
    ] as const;
    for (const [older, newer] of pairs) {
      expect(isOlder(older, newer), `${older} is older than ${newer}`).toBe(true);
      expect(isOlder(newer, older), `${newer} is older than ${older}`).toBe(false);
    }
    expect(isOlder("1.7.0", "1.7.0")).toBe(false);
    expect(isOlder("1.7.0-beta.1", "1.7.0-beta.1")).toBe(false);
    expect(isOlder("not-a-version", "1.7.0")).toBe(false);
  });

  it("opens every address where it belongs", () => {
    const home = "http://127.0.0.1:4310";
    const kinds = {
      "http://127.0.0.1:4310/today?item=1": "page",
      "http://127.0.0.1:4310/files/3fa9/plan.png": "file",
      "https://example.com/files/plan.png": "outside",
      "http://127.0.0.1:4311/today": "outside",
      "http://127.0.0.1:4310@example.com/": "outside",
      "mailto:alex@example.com": "outside",
      "tel:+15551234567": "outside",
      "message://%3Cabc123@example.com%3E": "outside",
      "message:%3Cabc123@example.com%3E": "outside",
      "obsidian://open?vault=Notes&file=Kitchen%2FPlan": "outside",
      "notion://www.notion.so/workspace/Page-123": "outside",
      "message:": null,
      "message://": null,
      "obsidian://": null,
      "notion://": null,
      "ssh://host.example.com": null,
      "file:///Applications/Calculator.app": null,
      "javascript:alert(1)": null,
      "some words": null,
    };
    for (const [address, kind] of Object.entries(kinds)) {
      expect(kindOf(address, home), address).toBe(kind);
    }
  });

  it("extracts decoded filenames from /files/ addresses for standalone file window titles", () => {
    const id = "3fa9c2e17b04d8153fa9c2e17b04d815";
    const cases: ReadonlyArray<readonly [string, string | null]> = [
      [`http://127.0.0.1:4310/files/${id}/notes.txt`, "notes.txt"],
      [`http://127.0.0.1:4310/files/${id}/plan.svg`, "plan.svg"],
      [`http://127.0.0.1:4310/files/${id}/offer.pdf?download=1#page=2`, "offer.pdf"],
      [`http://127.0.0.1:4310/files/${id}/Floor%20plan%20%28v2%29.svg`, "Floor plan (v2).svg"],
      [`http://127.0.0.1:4310/files/${id}/%C3%9Cbersicht.md`, "Übersicht.md"],
      [`http://127.0.0.1:4310/files/${id}/a+b.txt`, "a+b.txt"],
      [`/files/${id}/plan.svg`, "plan.svg"],
      ["http://127.0.0.1:4310/files/3fa9/plan.png", "plan.png"],
      [`http://127.0.0.1:4310/files/${id}/%E0%A4%A.txt`, "%E0%A4%A.txt"],
      [`http://127.0.0.1:4310/files/${id}/report%20%E2%80%AEfdp.txt`, "report fdp.txt"],
      [`http://127.0.0.1:4310/files/${id}/`, null],
      ["http://127.0.0.1:4310/files/", null],
      [`http://127.0.0.1:4310/files/${id}/..`, null],
      [`http://127.0.0.1:4310/files/${id}/..%2Fsecret.txt`, null],
      [`http://127.0.0.1:4310/files/${id}/%20%20`, null],
      ["http://127.0.0.1:4310/today", null],
      ["https://example.com/notes.txt", null],
      ["not a url", null],
    ];
    for (const [address, expected] of cases) {
      expect(fileTitleOf(address), address).toBe(expected);
    }

    expect(shouldUseExplicitPageTitle("offer.pdf", true)).toBe(true);
    expect(shouldUseExplicitPageTitle("photo.png (600×400)", true)).toBe(true);
    expect(shouldUseExplicitPageTitle("127.0.0.1:4310/files/id/notes.txt", false)).toBe(false);
    expect(shouldUseExplicitPageTitle("", true)).toBe(false);
    expect(shouldUseExplicitPageTitle("   \u200b  ", true)).toBe(false);
  });

  it("remembers what someone has chosen, also after its file got damaged", () => {
    const file = join(folder, "settings.json");
    const usual = { addKeys: USUAL_ADD_KEYS, theme: "system", menuBarBadge: "waiting" };
    expect(openStore(file).read()).toEqual(usual);
    openStore(file).change({ theme: "dark" });
    openStore(file).change({ addKeys: null });
    openStore(file).change({ menuBarBadge: "today" });
    expect(openStore(file).read()).toEqual({
      addKeys: null,
      theme: "dark",
      menuBarBadge: "today",
    });

    writeFileSync(file, readFileSync(file, "utf8").slice(0, 20));
    expect(openStore(file).read()).toEqual(usual);
  });

  it("formats focus timer display calmly in minutes and final-minute seconds (#119)", () => {
    const startedAt = "2026-12-28T10:00:00.000Z";
    const startMs = Date.parse(startedAt);
    const focus = { id: "f1", label: "Write the offer", startedAt, plannedMinutes: 25 };

    expect(formatMenuBarFocusDisplay(focus, startMs + 29_000)).toMatchObject({
      trayTitle: "25 min",
      menuLeft: "25 min left",
      nextTickMs: 31_000,
      isDone: false,
      canExtend: true,
    });
    expect(formatMenuBarFocusDisplay(focus, startMs + 60_000)).toMatchObject({
      trayTitle: "24 min",
      menuLeft: "24 min left",
      nextTickMs: 60_000,
    });
    // At exactly 60s remaining, switches to 1s tick to enter the final-minute countdown
    expect(formatMenuBarFocusDisplay(focus, startMs + 24 * 60_000)).toMatchObject({
      trayTitle: "1 min",
      menuLeft: "1 min left",
      nextTickMs: 1_000,
    });
    expect(formatMenuBarFocusDisplay(focus, startMs + 24 * 60_000 + 15_000)).toMatchObject({
      trayTitle: "0:45",
      menuLeft: "0:45 left",
      nextTickMs: 1_000,
    });
    expect(formatMenuBarFocusDisplay(focus, startMs + 25 * 60_000)).toMatchObject({
      trayTitle: "Done",
      menuLeft: "Time is up",
      nextTickMs: 60_000,
      isDone: true,
      isOvertime: false,
      canExtend: true,
    });
    // Overtime timed session reports elapsed minutes in the menu while staying calm in the bar
    expect(formatMenuBarFocusDisplay(focus, startMs + 40 * 60_000)).toMatchObject({
      trayTitle: "Done",
      menuLeft: "Time is up (40 min elapsed)",
      isDone: true,
      isOvertime: true,
      canExtend: true,
    });

    // Paused timed session freezes the bar on "Paused" with zero timer wakeups
    const pausedFocus = {
      ...focus,
      status: "paused" as const,
      pausedAt: new Date(startMs + 11 * 60_000).toISOString(),
      pausedMs: 0,
    };
    expect(formatMenuBarFocusDisplay(pausedFocus, startMs + 30 * 60_000)).toMatchObject({
      trayTitle: "Paused",
      menuLeft: "Paused · 14 min left",
      nextTickMs: null,
      isPaused: true,
      canExtend: true,
    });

    // Open-ended ("Until I stop") session counts up calmly in minutes and prompts at 3 hours
    const openEnded = { id: "f2", label: "Deep work", startedAt, plannedMinutes: null };
    expect(formatMenuBarFocusDisplay(openEnded, startMs + 20_000)).toMatchObject({
      trayTitle: "<1 min",
      menuLeft: "<1 min so far",
      nextTickMs: 40_000,
      isOpenEnded: true,
      canExtend: false,
    });
    expect(formatMenuBarFocusDisplay(openEnded, startMs + 14 * 60_000)).toMatchObject({
      trayTitle: "14 min",
      menuLeft: "14 min so far",
      isOpenEnded: true,
      canExtend: false,
    });
    expect(formatMenuBarFocusDisplay(openEnded, startMs + 180 * 60_000)).toMatchObject({
      trayTitle: "Still there?",
      menuLeft: "180 min · Still focusing?",
      isOpenEnded: true,
    });
    expect(
      formatMenuBarFocusDisplay(
        {
          ...openEnded,
          status: "paused" as const,
          pausedAt: new Date(startMs + 14 * 60_000).toISOString(),
        },
        startMs + 25 * 60_000,
      ),
    ).toMatchObject({
      trayTitle: "Paused",
      menuLeft: "Paused · 14 min so far",
      nextTickMs: null,
      isPaused: true,
      isOpenEnded: true,
    });

    const state: DesktopMenuBarState = {
      waitingCount: 3,
      waitingItems: [],
      todayEnabled: true,
      today: { doneCount: 3, totalCount: 7, openCount: 4, nextItems: [] },
      focus: null,
      places: [],
    };
    expect(formatMenuBarTrayTitle(state, "waiting", startMs)).toBe("3");
    expect(formatMenuBarTrayTitle(state, "today", startMs)).toBe("4");
    expect(formatMenuBarTrayTitle(state, "none", startMs)).toBe("");
    // Active focus timer always replaces the badge number
    expect(formatMenuBarTrayTitle({ ...state, focus }, "none", startMs + 60_000)).toBe("24 min");
    expect(
      formatMenuBarTrayTitle({ ...state, focus: pausedFocus }, "waiting", startMs + 30 * 60_000),
    ).toBe("Paused");
  });

  it("builds tray, Dock, Go, and Help menu templates with live items and focus controls (#119)", () => {
    const startedAt = "2026-12-28T10:00:00.000Z";
    const nowMs = Date.parse(startedAt) + 60_000;
    const state: DesktopMenuBarState = {
      waitingCount: 6,
      waitingItems: [
        { kind: "item", id: "item-1", label: "Fence: 20 or 30 metres?" },
        {
          kind: "proposal",
          id: "prop-1",
          label: "Approve: Delete 12 items",
          path: "/agents",
        },
        { kind: "item", id: "item-2", label: "Order gravel" },
        { kind: "item", id: "item-3", label: "Confirm paint color" },
        { kind: "item", id: "item-4", label: "Check delivery day" },
      ],
      todayEnabled: true,
      today: {
        doneCount: 3,
        totalCount: 7,
        openCount: 4,
        nextItems: [
          { id: "t1", title: "Write the offer" },
          { id: "t2", title: "Call the supplier" },
          { id: "t3", title: "Send the invoice" },
          { id: "t4", title: "Should not appear (max 3)" },
        ],
      },
      focus: {
        id: "f1",
        label: "Write the offer",
        startedAt,
        plannedMinutes: 25,
        status: "running",
      },
      places: [
        { id: "today", name: "Today", path: "/today", key: "T", section: "pages" },
        { id: "intake", name: "Intake", path: "/intake", key: "I", section: "pages" },
        { id: "space:1", name: "Garden", path: "/s/garden", key: "1", section: "spaces" },
        { id: "history", name: "History", path: "/activity", key: "U", section: "bottom" },
      ],
    };

    const calls: string[] = [];
    const trayCallbacks = {
      addKeys: USUAL_ADD_KEYS,
      nowMs,
      onOpenMain: () => calls.push("main"),
      onToggleAdd: () => calls.push("add"),
      onOpenItem: (id: string) => calls.push(`item:${id}`),
      onOpenApproval: (path: string) => calls.push(`approval:${path}`),
      onOpenToday: () => calls.push("today"),
      onOpenFocus: () => calls.push("focusOpen"),
      onPauseFocus: () => calls.push("focusPause"),
      onResumeFocus: () => calls.push("focusResume"),
      onExtendFocus5: () => calls.push("focusExtend5"),
      onStopFocus: () => calls.push("focusStop"),
      onOpenSettings: () => calls.push("settings"),
    };
    const tray = buildTrayMenuItems(state, trayCallbacks);

    const trayLabels = tray.filter((item) => item.label).map((item) => item.label);
    expect(trayLabels).toEqual([
      "Write the offer · 24 min left",
      "Pause",
      "+5 minutes",
      "Stop",
      "Fence: 20 or 30 metres?",
      "Approve: Delete 12 items",
      "Order gravel",
      "Confirm paint color",
      "Check delivery day",
      "and 1 more…",
      "3 of 7 done",
      "Write the offer",
      "Call the supplier",
      "Send the invoice",
      "Open B4Work",
      "Add an Item…",
      "Settings…",
      "Quit B4Work",
    ]);

    const clickLabel = (items: typeof tray, label: string) => {
      const found = items.find((item) => item.label === label);
      expect(found, `missing menu item "${label}"`).toBeDefined();
      found?.click?.(undefined as never, undefined as never, undefined as never);
    };
    clickLabel(tray, "Fence: 20 or 30 metres?");
    clickLabel(tray, "Approve: Delete 12 items");
    clickLabel(tray, "Pause");
    clickLabel(tray, "+5 minutes");
    clickLabel(tray, "Stop");
    clickLabel(tray, "Write the offer");
    expect(calls).toEqual([
      "item:item-1",
      "approval:/agents",
      "focusPause",
      "focusExtend5",
      "focusStop",
      "item:t1",
    ]);

    // Open-ended paused session shows Resume and omits +5 minutes
    const openEndedPausedTray = buildTrayMenuItems(
      {
        ...state,
        focus: {
          id: "f2",
          label: "Deep work",
          startedAt,
          plannedMinutes: null,
          status: "paused",
          pausedAt: new Date(nowMs).toISOString(),
        },
      },
      trayCallbacks,
    );
    const openEndedLabels = openEndedPausedTray
      .filter((item) => item.label)
      .map((item) => item.label);
    expect(openEndedLabels.slice(0, 3)).toEqual([
      "Deep work · Paused · 1 min so far",
      "Resume",
      "Stop",
    ]);
    expect(openEndedLabels).not.toContain("+5 minutes");

    // Dock menu keeps Add an Item… at index 0 and adds Today + Start/Pause/Resume/Stop Focus
    const dockCallbacks = {
      addKeys: USUAL_ADD_KEYS,
      onToggleAdd: () => calls.push("dock:add"),
      onOpenToday: () => calls.push("dock:today"),
      onStartFocus: () => calls.push("dock:start"),
      onPauseFocus: () => calls.push("dock:pause"),
      onResumeFocus: () => calls.push("dock:resume"),
      onStopFocus: () => calls.push("dock:stop"),
    };
    const dockRunning = buildDockMenuItems(state, dockCallbacks);
    expect(dockRunning.map((item) => item.label)).toEqual([
      "Add an Item…",
      "Today",
      "Pause Focus",
      "Stop Focus",
    ]);
    const dockPaused = buildDockMenuItems(
      {
        ...state,
        focus: {
          id: "f1",
          label: "Write the offer",
          startedAt,
          plannedMinutes: 25,
          status: "paused",
          pausedAt: new Date(nowMs).toISOString(),
        },
      },
      dockCallbacks,
    );
    expect(dockPaused.map((item) => item.label)).toEqual([
      "Add an Item…",
      "Today",
      "Resume Focus",
      "Stop Focus",
    ]);
    const dockIdle = buildDockMenuItems({ ...state, focus: null }, dockCallbacks);
    expect(dockIdle.map((item) => item.label)).toEqual(["Add an Item…", "Today", "Start Focus"]);

    // Go menu renders enabled pages, Spaces, and History with "G then …" shortcut text
    const navigated: string[] = [];
    const goItems = buildGoMenuItems(state.places, {
      onNavigate: (target) => navigated.push(target.path),
    });
    expect(goItems.map((item) => item.label ?? "---")).toEqual([
      "Today · G then T",
      "Intake · G then I",
      "---",
      "Garden · G then 1",
      "---",
      "History · G then U",
    ]);
    clickLabel(goItems, "Garden · G then 1");
    expect(navigated).toEqual(["/s/garden"]);

    // Help menu includes Guide, Keyboard Shortcuts, What's New, and Report a Problem…
    const helpItems = buildHelpMenuItems({
      onOpenGuide: () => {},
      onOpenShortcuts: () => {},
      onOpenWhatsNew: () => {},
      onOpenTroubleshooting: () => {},
    });
    expect(helpItems.map((item) => item.label ?? "---")).toEqual([
      "B4Work Guide",
      "Keyboard Shortcuts",
      "---",
      "What's New",
      "Report a Problem…",
    ]);
  });

  it("parses b4work:// capture, item, and route links safely (#108)", () => {
    expect(
      parseB4WorkUrl(
        "b4work://add?text=How%20to%20oil%20teak&url=https%3A%2F%2Fexample.com%2Fteak%3Futm_source%3Dweb&notes=Line%20one%0ALine%20two",
      ),
    ).toEqual({
      kind: "add",
      draft: {
        text: "How to oil teak",
        url: "https://example.com/teak",
        notes: "Line one\nLine two",
      },
    });
    // Unsafe URLs inside b4work://add are dropped cleanly
    expect(parseB4WorkUrl("b4work://add?capture=Safe%20title&url=javascript%3Aalert(1)")).toEqual({
      kind: "add",
      draft: { text: "Safe title" },
    });
    expect(parseB4WorkUrl("b4work://item/abc-123_45")).toEqual({
      kind: "item",
      itemId: "abc-123_45",
    });
    expect(parseB4WorkUrl("b4work://items/abc-123")).toEqual({
      kind: "item",
      itemId: "abc-123",
    });
    expect(parseB4WorkUrl("b4work://today")).toEqual({ kind: "navigate", path: "/today" });
    expect(parseB4WorkUrl("b4work://history")).toEqual({ kind: "navigate", path: "/activity" });
    expect(parseB4WorkUrl("b4work://open")).toEqual({ kind: "open" });
    expect(parseB4WorkUrl("b4work://item/../secret")).toBeNull();
    expect(parseB4WorkUrl("b4work://unknown/route")).toBeNull();
    expect(parseB4WorkUrl("https://example.com/add")).toBeNull();
  });

  it("authenticates the Electron session cookie from daemon.token without exposing the raw token", async () => {
    const dbDir = mkdtempSync(join(folder, "session-"));
    const dbPath = join(dbDir, "state.sqlite");
    const daemonToken = "desktop-test-daemon-token-1234567890";
    const sessionValue = "a".repeat(64);
    const setCookie = vi.fn(async () => {});
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("http://127.0.0.1:4399/api/auth/session");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ token: daemonToken });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": `b4work_token=${sessionValue}; HttpOnly; SameSite=Strict; Path=/`,
        },
      });
    });

    // No daemon.token file and no env var: no-op without calling fetch
    expect(
      await authenticateDesktopSession({
        url: "http://127.0.0.1:4399",
        dbPath,
        cookies: { set: setCookie },
        env: {},
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    ).toBe(false);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(setCookie).not.toHaveBeenCalled();

    // With daemon.token present, sets HttpOnly SameSite=Strict cookie with the opaque session ID
    writeFileSync(join(dbDir, "daemon.token"), `${daemonToken}\n`, { mode: 0o600 });
    expect(
      await authenticateDesktopSession({
        url: "http://127.0.0.1:4399/",
        dbPath,
        cookies: { set: setCookie },
        env: {},
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    ).toBe(true);
    expect(setCookie).toHaveBeenCalledWith({
      url: "http://127.0.0.1:4399",
      name: "b4work_token",
      value: sessionValue,
      httpOnly: true,
      sameSite: "strict",
      path: "/",
    });
  });

  it("escapes ampersands after truncation on all dynamic Go and Tray menu labels", () => {
    expect(escapeMenuLabel("R&D & Ops")).toBe("R&&D && Ops");
    // Escaping after truncation preserves visible length and never splits "&&"
    const nearBoundary = `${"a".repeat(8)}&${"b".repeat(5)}`;
    expect(escapeMenuLabel(truncateMenuLabel(nearBoundary, 10))).toBe(`${"a".repeat(8)}&&…`);

    const goItems = buildGoMenuItems(
      [
        { id: "space:1", name: "R&D", path: "/s/rd", key: "1", section: "spaces" },
        { id: "space:2", name: "Sales & Support", path: "/s/sales", section: "spaces" },
      ],
      { onNavigate: () => {} },
    );
    expect(goItems.map((item) => item.label)).toEqual(["R&&D · G then 1", "Sales && Support"]);

    const startedAt = "2026-12-28T10:00:00.000Z";
    const tray = buildTrayMenuItems(
      {
        waitingCount: 2,
        waitingItems: [
          { kind: "item", id: "i1", label: "Q&A: review A&B" },
          { kind: "proposal", id: "p1", label: "Approve: Merge R&D & Ops", path: "/agents" },
        ],
        todayEnabled: true,
        today: {
          doneCount: 0,
          totalCount: 1,
          openCount: 1,
          nextItems: [{ id: "t1", title: "Buy milk & eggs" }],
        },
        focus: {
          id: "f1",
          label: "Plan Q&A & demo",
          startedAt,
          plannedMinutes: 25,
          status: "running",
        },
        places: [],
      },
      {
        addKeys: null,
        nowMs: Date.parse(startedAt) + 60_000,
        onOpenMain: () => {},
        onToggleAdd: () => {},
        onOpenItem: () => {},
        onOpenApproval: () => {},
        onOpenToday: () => {},
        onOpenFocus: () => {},
        onPauseFocus: () => {},
        onResumeFocus: () => {},
        onExtendFocus5: () => {},
        onStopFocus: () => {},
        onOpenSettings: () => {},
      },
    );
    const labels = tray.filter((item) => item.label).map((item) => item.label);
    expect(labels).toContain("Plan Q&&A && demo · 24 min left");
    expect(labels).toContain("Q&&A: review A&&B");
    expect(labels).toContain("Approve: Merge R&&D && Ops");
    expect(labels).toContain("Buy milk && eggs");
  });

  it("routes the tray waiting overflow link cleanly when Today is off in per-Space Agents mode", () => {
    const calls: string[] = [];
    const baseCallbacks = {
      addKeys: null,
      onOpenMain: () => calls.push("main"),
      onToggleAdd: () => {},
      onOpenItem: () => {},
      onOpenApproval: (path: string, search?: Record<string, string>) =>
        calls.push(`${path}${search ? `?${new URLSearchParams(search).toString()}` : ""}`),
      onOpenToday: () => calls.push("today"),
      onOpenFocus: () => {},
      onPauseFocus: () => {},
      onResumeFocus: () => {},
      onExtendFocus5: () => {},
      onStopFocus: () => {},
      onOpenSettings: () => {},
    };
    const clickMore = (state: DesktopMenuBarState) => {
      const items = buildTrayMenuItems(state, baseCallbacks);
      const more = items.find((item) => item.label?.startsWith("and "));
      expect(more).toBeDefined();
      more?.click?.(undefined as never, undefined as never, undefined as never);
    };

    // 1. Explicit waitingOverflowTarget from per-Space Agents mode
    clickMore({
      waitingCount: 6,
      waitingItems: [{ kind: "item", id: "i1", label: "Check spec" }],
      waitingOverflowTarget: { path: "/s/work", search: { view: "agents" } },
      todayEnabled: false,
      today: null,
      focus: null,
      places: [{ id: "space:work", name: "Work", path: "/s/work", key: "1", section: "spaces" }],
    });
    expect(calls.at(-1)).toBe("/s/work?view=agents");

    // 2. Without waitingOverflowTarget, falls back to a proposal's per-Space route (never disabled /agents)
    clickMore({
      waitingCount: 6,
      waitingItems: [
        {
          kind: "proposal",
          id: "p1",
          label: "Approve: Move card",
          path: "/s/lab",
          search: { view: "agents" },
        },
      ],
      todayEnabled: false,
      today: null,
      focus: null,
      places: [{ id: "space:lab", name: "Lab", path: "/s/lab", key: "1", section: "spaces" }],
    });
    expect(calls.at(-1)).toBe("/s/lab?view=agents");

    // 3. Global Agents in places routes to /agents
    clickMore({
      waitingCount: 6,
      waitingItems: [{ kind: "item", id: "i1", label: "Check spec" }],
      todayEnabled: false,
      today: null,
      focus: null,
      places: [{ id: "agents", name: "Agents", path: "/agents", key: "A", section: "pages" }],
    });
    expect(calls.at(-1)).toBe("/agents");

    // 4. Neither global /agents nor a Space route opens main instead of a disabled /agents route
    clickMore({
      waitingCount: 6,
      waitingItems: [{ kind: "item", id: "i1", label: "Check spec" }],
      todayEnabled: false,
      today: null,
      focus: null,
      places: [],
    });
    expect(calls.at(-1)).toBe("main");
  });

  it("exchanges a single-use auth handoff code for File -> Open in Browser and falls back safely", async () => {
    const dbDir = mkdtempSync(join(folder, "browser-handoff-"));
    const dbPath = join(dbDir, "state.sqlite");
    const daemonToken = "desktop-handoff-token-1234567890";
    writeFileSync(join(dbDir, "daemon.token"), `${daemonToken}\n`, { mode: 0o600 });

    const fetchOk = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("http://127.0.0.1:4399/api/auth/handoff");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toMatchObject({ authorization: `Bearer ${daemonToken}` });
      return new Response(JSON.stringify({ code: "one-time-code-xyz" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    });

    expect(
      await resolveBrowserOpenUrl({
        url: "http://127.0.0.1:4399/today?item=abc",
        dbPath,
        env: {},
        fetchFn: fetchOk as unknown as typeof fetch,
      }),
    ).toBe("http://127.0.0.1:4399/today?item=abc&handoff=one-time-code-xyz");

    // Falls back cleanly to raw URL on HTTP error
    const fetchErr = vi.fn(async () => new Response("nope", { status: 401 }));
    expect(
      await resolveBrowserOpenUrl({
        url: "http://127.0.0.1:4399/settings",
        dbPath,
        env: {},
        fetchFn: fetchErr as unknown as typeof fetch,
      }),
    ).toBe("http://127.0.0.1:4399/settings");

    // Never leaks daemon.token to untrusted B4WORK_URL
    const fetchSpy = vi.fn();
    expect(
      await resolveBrowserOpenUrl({
        url: "https://attacker.example/today",
        dbPath,
        env: { B4WORK_URL: "https://attacker.example" },
        fetchFn: fetchSpy as unknown as typeof fetch,
      }),
    ).toBe("https://attacker.example/today");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform === "win32")("where the terminal looks for programs", () => {
  /** A shell that does this before it runs the command that it gets. */
  function shell(script: string): string {
    const file = join(folder, "shell");
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
    return file;
  }

  it("is what the shell of this person says, without its greeting", async () => {
    const path = "/Users/alex/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
    const talkative = shell(`echo "Welcome back"\nPATH=${path}\neval "$2"\necho "Bye"`);
    expect(await terminalPath(talkative)).toBe(path);
  });

  it("reads the exported colon-separated PATH even in fish-like shells and preserves system directories", async () => {
    const expected = "/opt/homebrew/bin:/Users/alex/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
    // Simulate a shell where expanding `$PATH` directly would corrupt the list, while exported
    // environment PATH (read via `/usr/bin/printenv PATH`) stays colon-separated.
    const fishLike = shell(
      `echo "Welcome to fish"\nexport PATH="/opt/homebrew/bin:/Users/alex/.local/bin"\n/bin/sh -c "$2"`,
    );
    expect(await terminalPath(fishLike)).toBe(expected);
  });

  it("is where most people have their programs when the shell doesn't say it", async () => {
    const path = `${process.env.PATH}:/opt/homebrew/bin:/usr/local/bin`;
    expect(await terminalPath(shell("exit 1"))).toBe(path);
    expect(await terminalPath(join(folder, "no-such-shell"))).toBe(path);
  });
});
