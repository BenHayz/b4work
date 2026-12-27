import { describe, expect, it } from "vitest";
import { type ParseQuickCaptureOptions, parseQuickCapture } from "../quickParse.ts";

const TODAY = "2026-12-22"; // A Tuesday
const SPACES = [{ id: "work", slug: "work", name: "Work" }];
const LABELS = [
  { id: "bug", name: "Bug", spaceId: null },
  { id: "bug-at-work", name: "Bug", spaceId: "work" },
  { id: "ux", name: "UX polish", spaceId: "work" },
];

const parse = (text: string, options: ParseQuickCaptureOptions = {}) =>
  parseQuickCapture(text, TODAY, SPACES, LABELS, options);

describe("an item typed in one line", () => {
  it("takes everything about it out of the title", () => {
    expect(
      parse(
        "Review PR #work #ux-polish ~1.5h due:fri every 2 weeks @morning @other !high tomorrow",
      ),
    ).toEqual({
      title: "Review PR",
      scheduledFor: "2026-12-23",
      dueAt: "2026-12-25T23:59:59.000Z",
      dueDateKey: "2026-12-25",
      estimatedMinutes: 90,
      daySlot: "morning",
      repeatRule: { frequency: "weekly", interval: 2, from: "scheduled" },
      priority: "high",
      spaceId: "work",
      spaceName: "Work",
      labelIds: ["ux"],
      labelNames: ["UX polish"],
      waitingOn: "other",
      warnings: [],
      hasMetadata: true,
    });
  });

  it("understands several ways to say a day, a length and a priority", () => {
    const days = { "next fri": "2026-12-25", "next tuesday": "2026-12-29", "+3d": "2026-12-25" };
    for (const [words, day] of Object.entries(days)) {
      expect(parse(`Call Alex ${words}`), words).toMatchObject({
        title: "Call Alex",
        scheduledFor: day,
        warnings: [],
      });
    }
    expect(parse("Call Alex due:+2w").dueDateKey).toBe("2027-01-05");
    expect(parse("Deep work ~2h30m").estimatedMinutes).toBe(150);
    expect(parse("Deep work est:45m").estimatedMinutes).toBe(45);
    expect(parse("Crash p1 @me")).toMatchObject({ priority: "urgent", waitingOn: "me" });
    expect(parse("Water the plants every weekday").repeatRule?.frequency).toBe("weekdays");
  });

  it("never cuts words before an apostrophe or hyphen", () => {
    for (const title of [
      "Prepare for next Monday's meeting",
      "Prepare for next Monday’s meeting",
      "Check every day's sales numbers",
      "Check every day’s sales numbers",
      "Do the every month-end close",
      "Plan every 2 weeks' sprint",
      "Run p1-review checklist",
      "Prep today's standup",
      "Review tomorrow-ish timeline",
    ]) {
      expect(parse(title), title).toMatchObject({
        title,
        scheduledFor: undefined,
        repeatRule: undefined,
        priority: undefined,
        warnings: [],
        hasMetadata: false,
      });
    }

    expect(parse("Check every day's numbers every week")).toMatchObject({
      title: "Check every day's numbers",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      warnings: [],
      hasMetadata: true,
    });
  });

  it("keeps quoted words and phrases literal and strips the quotes cleanly", () => {
    expect(parse('Watch "The Day After Tomorrow"')).toMatchObject({
      title: "Watch The Day After Tomorrow",
      scheduledFor: undefined,
      warnings: [],
      hasMetadata: false,
    });
    expect(parse('Watch The Day After "Tomorrow"')).toMatchObject({
      title: "Watch The Day After Tomorrow",
      scheduledFor: undefined,
      hasMetadata: false,
    });
    expect(parse('Ask about the "P1" incident')).toMatchObject({
      title: "Ask about the P1 incident",
      priority: undefined,
      hasMetadata: false,
    });
    expect(parse('Email "@me" the report')).toMatchObject({
      title: "Email @me the report",
      waitingOn: undefined,
      hasMetadata: false,
    });
    expect(parse('Review "tomorrow" tomorrow')).toMatchObject({
      title: "Review tomorrow",
      scheduledFor: "2026-12-23",
      hasMetadata: true,
    });
    expect(parse('Plan "next Monday" standup every week')).toMatchObject({
      title: "Plan next Monday standup",
      scheduledFor: undefined,
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      hasMetadata: true,
    });
    expect(parse('Fix "due:foo" and "~9h" parser')).toMatchObject({
      title: "Fix due:foo and ~9h parser",
      warnings: [],
      hasMetadata: false,
    });
    expect(parse('"tomorrow"')).toMatchObject({
      title: "tomorrow",
      scheduledFor: undefined,
      hasMetadata: false,
    });
    expect(parse('Fix 5" pipe tomorrow')).toMatchObject({
      title: 'Fix 5" pipe',
      scheduledFor: "2026-12-23",
      hasMetadata: true,
    });
    expect(parse('Say "hello tomorrow')).toMatchObject({
      title: 'Say "hello',
      scheduledFor: "2026-12-23",
      hasMetadata: true,
    });
    expect(parse('Fix "" tomorrow and "P1"')).toMatchObject({
      title: 'Fix "" and P1',
      scheduledFor: "2026-12-23",
      priority: undefined,
      warnings: [],
      hasMetadata: true,
    });
    expect(parse('Fix "foo tomorrow bar"-baz')).toMatchObject({
      title: "Fix foo tomorrow bar-baz",
      scheduledFor: undefined,
      warnings: [],
      hasMetadata: false,
    });
    expect(parse('Fix "foo tomorrow bar"/baz')).toMatchObject({
      title: "Fix foo tomorrow bar/baz",
      scheduledFor: undefined,
      warnings: [],
      hasMetadata: false,
    });
    expect(parse('Fix {"tomorrow"} and ("P1") and ("next Monday" or Tuesday)')).toMatchObject({
      title: "Fix {tomorrow} and (P1) and (next Monday or Tuesday)",
      scheduledFor: undefined,
      priority: undefined,
      warnings: [],
      hasMetadata: false,
    });
    expect(parse('Fix "foo"bar tomorrow and "P1"')).toMatchObject({
      title: 'Fix "foo"bar and P1',
      scheduledFor: "2026-12-23",
      priority: undefined,
      warnings: [],
      hasMetadata: true,
    });
  });

  it("warns when a date, offset, repeat, or time estimate wasn't understood", () => {
    const badCal = parse("Renew passport due:2027-02-30");
    expect(badCal).toMatchObject({
      title: "Renew passport due:2027-02-30",
      dueDateKey: undefined,
      hasMetadata: false,
    });
    expect(badCal.warnings).toEqual([
      { token: "due:2027-02-30", reason: expect.stringMatching(/valid calendar date/i) },
    ]);

    const badDue = parse("Renew passport due:feb-3");
    expect(badDue).toMatchObject({
      title: "Renew passport due:feb-3",
      dueDateKey: undefined,
      hasMetadata: false,
    });
    expect(badDue.warnings).toEqual([
      { token: "due:feb-3", reason: expect.stringMatching(/wasn't understood as a date/i) },
    ]);

    const overEst = parse("Deep work ~9h");
    expect(overEst).toMatchObject({
      title: "Deep work ~9h",
      estimatedMinutes: undefined,
      hasMetadata: false,
    });
    expect(overEst.warnings).toEqual([
      { token: "~9h", reason: expect.stringMatching(/8-hour limit/i) },
    ]);

    const zeroEst = parse("Quick task ~0m");
    expect(zeroEst.warnings).toEqual([
      { token: "~0m", reason: expect.stringMatching(/at least 1m/i) },
    ]);

    expect(parse("Quick task ~0h0m").warnings).toEqual([
      { token: "~0h0m", reason: expect.stringMatching(/at least 1m/i) },
    ]);
    expect(parse("Quick task ~0.001h").warnings).toEqual([
      { token: "~0.001h", reason: expect.stringMatching(/at least 1m/i) },
    ]);

    const badEst = parse("Audit est:foo");
    expect(badEst.warnings).toEqual([
      { token: "est:foo", reason: expect.stringMatching(/wasn't understood as a time/i) },
    ]);

    const badOffsets = parse("Check +0d +366d +53w");
    expect(badOffsets.warnings.map((w) => w.token)).toEqual(["+0d", "+366d", "+53w"]);

    const badRepeat = parse("Backup every 400 days");
    expect(badRepeat).toMatchObject({
      title: "Backup every 400 days",
      repeatRule: undefined,
      hasMetadata: false,
    });
    expect(badRepeat.warnings).toEqual([
      { token: "every 400 days", reason: expect.stringMatching(/out of range/i) },
    ]);

    // Repeated invalid tokens emit a single deduplicated warning
    const dupDue = parse("Compare due:feb-3 vs due:feb-3");
    expect(dupDue.warnings).toHaveLength(1);
    expect(dupDue.warnings[0]?.token).toBe("due:feb-3");

    const dupEst = parse("Try ~9h vs ~9h");
    expect(dupEst.warnings).toHaveLength(1);
    expect(dupEst.warnings[0]?.token).toBe("~9h");

    const distinctDue = parse("Compare due:feb-3 vs due:mar-4");
    expect(distinctDue.warnings.map((w) => w.token)).toEqual(["due:feb-3", "due:mar-4"]);
  });

  it("leaves alone what means something else without false warnings", () => {
    for (const title of [
      "Fix 2m timeout bug after 1h and check every PR",
      "Payments due: check bank",
      "Migrate ~100 users for ~$50 about ~approx scope",
      "Email user@morning.example about ~approx scope",
      "Ship release #unknown",
    ]) {
      expect(parse(title), title).toMatchObject({ title, warnings: [], hasMetadata: false });
    }
    expect(parse("Try ~0m ~9h due:2026-02-30 +0d +366d +53w")).toMatchObject({
      title: "Try ~0m ~9h due:2026-02-30 +0d +366d +53w",
      hasMetadata: false,
    });
  });

  it("stays as it was typed when nothing else would be left", () => {
    for (const title of ["every day", "tomorrow ~30m"]) {
      expect(parse(title)).toEqual({
        title,
        labelIds: [],
        labelNames: [],
        warnings: [],
        hasMetadata: false,
      });
    }
  });

  it("leaves @agent alone where agents are off", () => {
    expect(parse("Review logs @agent")).toMatchObject({ title: "Review logs", waitingOn: "agent" });
    const withoutAgents = parse("Review logs @agent p1", { allowAgent: false });
    expect(withoutAgents).toMatchObject({ title: "Review logs @agent", priority: "urgent" });
    expect(withoutAgents.waitingOn).toBeUndefined();
  });

  it("prefers the labels of the Space, and doesn't take those of another one", () => {
    expect(parse("Crash #bug #work").labelIds).toEqual(["bug-at-work"]);
    expect(parse("Crash #bug", { defaultSpaceId: "work" }).labelIds).toEqual(["bug-at-work"]);
    expect(parse("Crash #bug #ux-polish")).toMatchObject({
      title: "Crash #ux-polish",
      labelIds: ["bug"],
    });
  });

  it("understands trailing 'waiting for <person>' while leaving quoted phrases untouched", () => {
    expect(parse("Get the key back waiting for Mr. Kim")).toMatchObject({
      title: "Get the key back",
      waitingOn: "other",
      waitingNote: "Mr. Kim",
      hasMetadata: true,
    });
    expect(parse("Quote for the roof WAITING FOR Mr. Kim: sends the numbers")).toMatchObject({
      title: "Quote for the roof",
      waitingOn: "other",
      waitingNote: "Mr. Kim: sends the numbers",
      hasMetadata: true,
    });
    expect(parse("Get the key back, waiting for Mr. Kim")).toMatchObject({
      title: "Get the key back",
      waitingOn: "other",
      waitingNote: "Mr. Kim",
      hasMetadata: true,
    });
    expect(parse("Get the key back - waiting for Mr. Kim")).toMatchObject({
      title: "Get the key back",
      waitingOn: "other",
      waitingNote: "Mr. Kim",
      hasMetadata: true,
    });
    expect(parse("Get the key back waiting for Mr. Kim #work !high tomorrow")).toMatchObject({
      title: "Get the key back",
      spaceId: "work",
      priority: "high",
      scheduledFor: "2026-12-23",
      waitingOn: "other",
      waitingNote: "Mr. Kim",
      hasMetadata: true,
    });
    expect(parse('See "Waiting for Godot" waiting for Mr. Kim')).toMatchObject({
      title: "See Waiting for Godot",
      waitingOn: "other",
      waitingNote: "Mr. Kim",
      hasMetadata: true,
    });
    expect(parse('Read "waiting for Godot"')).toMatchObject({
      title: "Read waiting for Godot",
      waitingOn: undefined,
      waitingNote: undefined,
      hasMetadata: false,
    });
    expect(parse('"waiting for Godot"')).toMatchObject({
      title: "waiting for Godot",
      waitingOn: undefined,
      waitingNote: undefined,
      hasMetadata: false,
    });
    expect(parse('Read "waiting" for Godot')).toMatchObject({
      title: "Read waiting for Godot",
      waitingOn: undefined,
      waitingNote: undefined,
      hasMetadata: false,
    });
    // Nothing before or nothing after "waiting for" stays part of the title
    expect(parse("Waiting for Mr. Kim")).toMatchObject({
      title: "Waiting for Mr. Kim",
      waitingOn: undefined,
      waitingNote: undefined,
      hasMetadata: false,
    });
    expect(parse("Check what we are waiting for")).toMatchObject({
      title: "Check what we are waiting for",
      waitingOn: undefined,
      waitingNote: undefined,
      hasMetadata: false,
    });
    // Explicit @agent or @me takes precedence over "waiting for"
    expect(parse("Review PR waiting for CI @agent")).toMatchObject({
      title: "Review PR waiting for CI",
      waitingOn: "agent",
      waitingNote: undefined,
      hasMetadata: true,
    });
  });
});
