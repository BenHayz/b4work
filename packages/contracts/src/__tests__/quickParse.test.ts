import { describe, expect, it } from "vitest";
import { findWebUrlsInText, stripTrackingParams } from "../itemLinks.ts";
import {
  extractLinksFromTitle,
  type ParseQuickCaptureOptions,
  parseQuickCapture,
} from "../quickParse.ts";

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
      links: [],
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

  it("keeps quotation marks on ordinary text and only strips them around escaped keywords (#63)", () => {
    // Every non-keyword example from #63 stays as typed
    for (const title of [
      'Fix the "Save" button',
      'Read "Dune" by Friday',
      'Error "disk full" on start',
      'He said "no", then left',
      'Print 4" x 6" photos',
      'Say "hello',
      "Fix the “Save” button",
      "Fix the 'Save' button",
      'Click the "Next" button',
      'Check "every" option',
      'Say "morning" to Sam',
      'Fix ("Save") and {"Cancel"} and "Save"-button',
      'Fix "#unknown" error',
      'Ask what we are "waiting for"',
      'Review "tomorrow\'s" notes and "p1-review" checklist',
    ]) {
      expect(parse(title), title).toMatchObject({
        title,
        scheduledFor: undefined,
        dueDateKey: undefined,
        estimatedMinutes: undefined,
        daySlot: undefined,
        repeatRule: undefined,
        priority: undefined,
        spaceId: undefined,
        labelIds: [],
        waitingOn: undefined,
        waitingNote: undefined,
        warnings: [],
        hasMetadata: false,
      });
    }

    // Ordinary quotes stay intact alongside real quick-capture settings
    expect(parse('Reply "yes" to Sam tomorrow')).toMatchObject({
      title: 'Reply "yes" to Sam',
      scheduledFor: "2026-12-23",
      warnings: [],
      hasMetadata: true,
    });
    expect(parse('Fix the "Save" button and "P1" bug tomorrow')).toMatchObject({
      title: 'Fix the "Save" button and P1 bug',
      scheduledFor: "2026-12-23",
      priority: undefined,
      warnings: [],
      hasMetadata: true,
    });
    expect(parse('Ask Sam waiting for "yes" from Alice')).toMatchObject({
      title: "Ask Sam",
      waitingOn: "other",
      waitingNote: '"yes" from Alice',
      hasMetadata: true,
    });
    expect(parse('He said "no", waiting for Sam')).toMatchObject({
      title: 'He said "no"',
      waitingOn: "other",
      waitingNote: "Sam",
      hasMetadata: true,
    });

    // Quotes protecting recognized keywords and phrases strip cleanly
    const withHome = [...SPACES, { id: "home", slug: "home", name: "Home" }];
    expect(
      parseQuickCapture(
        'Check "P1" "tomorrow" "@me" "#home" "due:fri" "~30m" "every week" "@morning" "waiting for Godot"',
        TODAY,
        withHome,
        LABELS,
      ),
    ).toMatchObject({
      title: "Check P1 tomorrow @me #home due:fri ~30m every week @morning waiting for Godot",
      scheduledFor: undefined,
      dueDateKey: undefined,
      estimatedMinutes: undefined,
      daySlot: undefined,
      repeatRule: undefined,
      priority: undefined,
      spaceId: undefined,
      waitingOn: undefined,
      waitingNote: undefined,
      warnings: [],
      hasMetadata: false,
    });

    // Cross-token keyword protection ("next" Monday, every "2" weeks, "waiting" for ...) strips quotes
    expect(parse('Plan "next" Monday and next "Friday"')).toMatchObject({
      title: "Plan next Monday and next Friday",
      scheduledFor: undefined,
      hasMetadata: false,
    });
    expect(parse('Run "every" week and every "2" weeks')).toMatchObject({
      title: "Run every week and every 2 weeks",
      repeatRule: undefined,
      hasMetadata: false,
    });
    expect(parse('Read waiting "for" Godot')).toMatchObject({
      title: "Read waiting for Godot",
      waitingOn: undefined,
      waitingNote: undefined,
      hasMetadata: false,
    });

    // Context-sensitive keywords (@agent off, Space-scoped label out of scope) keep quotes when unquoted wouldn't parse
    expect(parse('Email "@agent" the report', { allowAgent: false })).toMatchObject({
      title: 'Email "@agent" the report',
      waitingOn: undefined,
      hasMetadata: false,
    });
    expect(parse('Email "@agent" the report', { allowAgent: true })).toMatchObject({
      title: "Email @agent the report",
      waitingOn: undefined,
      hasMetadata: false,
    });
    expect(parse('Keep "#ux-polish" literal')).toMatchObject({
      title: 'Keep "#ux-polish" literal',
      labelIds: [],
      hasMetadata: false,
    });
    expect(parse('Keep "#ux-polish" literal #work')).toMatchObject({
      title: "Keep #ux-polish literal",
      spaceId: "work",
      labelIds: [],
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

    expect(parse("Deep work ~10h")).toMatchObject({
      title: "Deep work",
      estimatedMinutes: 600,
      hasMetadata: true,
    });
    expect(parse("Renovate kitchen ~2d")).toMatchObject({
      title: "Renovate kitchen",
      estimatedMinutes: 960,
      hasMetadata: true,
    });
    expect(parse("Renovate kitchen ~2 days")).toMatchObject({
      title: "Renovate kitchen",
      estimatedMinutes: 960,
      hasMetadata: true,
    });
    expect(parse("Build deck ~3 days")).toMatchObject({
      title: "Build deck",
      estimatedMinutes: 1440,
      hasMetadata: true,
    });
    expect(parse("Big migration ~1w")).toMatchObject({
      title: "Big migration",
      estimatedMinutes: 2400,
      hasMetadata: true,
    });
    expect(parse("Big migration ~a week")).toMatchObject({
      title: "Big migration",
      estimatedMinutes: 2400,
      hasMetadata: true,
    });
    expect(parse("Big migration est:2 days")).toMatchObject({
      title: "Big migration",
      estimatedMinutes: 960,
      hasMetadata: true,
    });

    const overEst = parse("Deep work ~500h");
    expect(overEst).toMatchObject({
      title: "Deep work ~500h",
      estimatedMinutes: undefined,
      hasMetadata: false,
    });
    expect(overEst.warnings).toEqual([
      { token: "~500h", reason: expect.stringMatching(/400-hour limit/i) },
    ]);

    const overWeeks = parse("Deep work ~11 weeks");
    expect(overWeeks).toMatchObject({
      title: "Deep work ~11 weeks",
      estimatedMinutes: undefined,
      hasMetadata: false,
    });
    expect(overWeeks.warnings).toEqual([
      { token: "~11 weeks", reason: expect.stringMatching(/400-hour limit/i) },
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

    const dupEst = parse("Try ~500h vs ~500h");
    expect(dupEst.warnings).toHaveLength(1);
    expect(dupEst.warnings[0]?.token).toBe("~500h");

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
    expect(parse("Try ~0m ~500h due:2026-02-30 +0d +366d +53w")).toMatchObject({
      title: "Try ~0m ~500h due:2026-02-30 +0d +366d +53w",
      hasMetadata: false,
    });
  });

  it("stays as it was typed when nothing else would be left", () => {
    for (const title of ["every day", "tomorrow ~30m"]) {
      expect(parse(title)).toEqual({
        title,
        labelIds: [],
        labelNames: [],
        links: [],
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

  it("matches exact label names first across alphabets, symbols, and emojis, and never collides on empty or ambiguous slugs", () => {
    const unicodeSpaces = [
      { id: "cafe", slug: "cafe", name: "Café" },
      { id: "dacha", slug: "space", name: "Дача" },
      { id: "bike", slug: "space-2", name: "自行车店" },
      { id: "shop", slug: "space-3", name: "ψώνια" },
    ];
    const unicodeLabels = [
      { id: "home", name: "дом", spaceId: null },
      { id: "urgent", name: "срочно", spaceId: null },
      { id: "naive", name: "naïve", spaceId: null },
      { id: "c", name: "C", spaceId: null },
      { id: "csharp", name: "C#", spaceId: null },
      { id: "cpp", name: "C++", spaceId: null },
      { id: "fire", name: "🔥", spaceId: null },
      { id: "size", name: "Größe", spaceId: null },
      { id: "multi", name: "Срочно дома", spaceId: null },
    ];
    const parseUnicode = (text: string, options: ParseQuickCaptureOptions = {}) =>
      parseQuickCapture(text, TODAY, unicodeSpaces, unicodeLabels, options);

    // Exact match wins over earlier non-ASCII / shared-slug labels
    expect(parseUnicode("Позвонить в банк #срочно")).toMatchObject({
      title: "Позвонить в банк",
      labelIds: ["urgent"],
      labelNames: ["срочно"],
      hasMetadata: true,
    });
    expect(parseUnicode("Позвонить в банк #СРОЧНО")).toMatchObject({
      title: "Позвонить в банк",
      labelIds: ["urgent"],
      labelNames: ["срочно"],
    });
    expect(parseUnicode("Hotfix #🔥")).toMatchObject({
      title: "Hotfix",
      labelIds: ["fire"],
      labelNames: ["🔥"],
    });
    expect(parseUnicode("Port parser #C++")).toMatchObject({
      title: "Port parser",
      labelIds: ["cpp"],
      labelNames: ["C++"],
    });
    expect(parseUnicode("Port parser #C#")).toMatchObject({
      title: "Port parser",
      labelIds: ["csharp"],
      labelNames: ["C#"],
    });
    expect(parseUnicode("Port parser #C")).toMatchObject({
      title: "Port parser",
      labelIds: ["c"],
      labelNames: ["C"],
    });
    expect(parseUnicode("Check #größe and #naïve")).toMatchObject({
      title: "Check and",
      labelIds: ["size", "naive"],
      labelNames: ["Größe", "naïve"],
    });
    // Decomposed (NFD) accented input still matches NFC label cleanly
    expect(parseUnicode("Check #nai\u0308ve")).toMatchObject({
      title: "Check",
      labelIds: ["naive"],
      labelNames: ["naïve"],
    });

    // Accent-insensitive and hyphenated Unicode look-alikes match when unique
    expect(parseUnicode("Read paper #naive")).toMatchObject({
      title: "Read paper",
      labelIds: ["naive"],
      labelNames: ["naïve"],
    });
    expect(parseUnicode("Check #große")).toMatchObject({
      title: "Check",
      labelIds: ["size"],
      labelNames: ["Größe"],
    });
    expect(parseUnicode("Уборка #срочно-дома")).toMatchObject({
      title: "Уборка",
      labelIds: ["multi"],
      labelNames: ["Срочно дома"],
    });

    // Nonexistent non-ASCII or punctuation-only tokens never match and stay in the title
    for (const title of [
      "Check #紧急",
      "Check #عاجل",
      "Check #東京",
      "Check #!!",
      "Check #—",
      "Check #🚀",
    ]) {
      expect(parseUnicode(title), title).toMatchObject({
        title,
        labelIds: [],
        labelNames: [],
        warnings: [],
        hasMetadata: false,
      });
    }

    // Ambiguous look-alikes (C, C#, C++ all fold to "c") match none and stay in the title
    for (const title of ["Port parser #C--", "Port parser #C!"]) {
      expect(parseUnicode(title), title).toMatchObject({
        title,
        labelIds: [],
        labelNames: [],
        warnings: [],
        hasMetadata: false,
      });
    }

    // Single emoji-only label never steals unrelated non-ASCII or punctuation #tokens
    const emojiOnly = [{ id: "fire", name: "🔥", spaceId: null }];
    expect(parseQuickCapture("Hot #🔥", TODAY, [], emojiOnly)).toMatchObject({
      title: "Hot",
      labelIds: ["fire"],
    });
    for (const title of ["Check #срочно", "Check #紧急", "Check #!!", "Check #—", "Check #🚀"]) {
      expect(parseQuickCapture(title, TODAY, [], emojiOnly), title).toMatchObject({
        title,
        labelIds: [],
        hasMetadata: false,
      });
    }

    // Spaces in every alphabet work alongside Unicode labels without regressing
    expect(parseUnicode("Купить доски #Дача #срочно")).toMatchObject({
      title: "Купить доски",
      spaceId: "dacha",
      spaceName: "Дача",
      labelIds: ["urgent"],
      labelNames: ["срочно"],
    });
    expect(parseUnicode("Repair brake #自行车店")).toMatchObject({
      title: "Repair brake",
      spaceId: "bike",
      spaceName: "自行车店",
    });
    expect(parseUnicode("Buy olive oil #ψώνια")).toMatchObject({
      title: "Buy olive oil",
      spaceId: "shop",
      spaceName: "ψώνια",
    });
    expect(parseUnicode("Order beans #cafe #naive")).toMatchObject({
      title: "Order beans",
      spaceId: "cafe",
      spaceName: "Café",
      labelIds: ["naive"],
      labelNames: ["naïve"],
    });
    expect(parseUnicode("Order beans #Cafe\u0301")).toMatchObject({
      title: "Order beans",
      spaceId: "cafe",
      spaceName: "Café",
    });

    // Quoted Unicode/symbol #tokens stay literal in the title
    expect(parseUnicode('Keep "#срочно" and "#C++" and "#🔥"')).toMatchObject({
      title: "Keep #срочно and #C++ and #🔥",
      labelIds: [],
      hasMetadata: false,
    });
  });

  it("checks exact matches across Space and global labels before look-alikes, and rejects cross-scope ambiguity", () => {
    const spaces = [{ id: "work", slug: "work", name: "Work" }];
    const labels = [
      { id: "work-c", name: "C", spaceId: "work" },
      { id: "global-cpp", name: "C++", spaceId: null },
      { id: "work-ux", name: "UX polish", spaceId: "work" },
      { id: "global-ux", name: "UX polish", spaceId: null },
      { id: "global-naive-1", name: "naïve", spaceId: null },
      { id: "global-naive-2", name: "naîve", spaceId: null },
    ];

    // Exact global match beats Space look-alike
    expect(parseQuickCapture("Fix #C++ #work", TODAY, spaces, labels)).toMatchObject({
      title: "Fix",
      spaceId: "work",
      labelIds: ["global-cpp"],
      labelNames: ["C++"],
    });

    // Ambiguous look-alike across Space ("C") and global ("C++") matches none
    expect(parseQuickCapture("Fix #C-- #work", TODAY, spaces, labels)).toMatchObject({
      title: "Fix #C--",
      spaceId: "work",
      labelIds: [],
      labelNames: [],
    });

    // Ambiguous accent look-alikes ("naïve" vs "naîve") match none unless typed exactly
    expect(parseQuickCapture("Check #naive", TODAY, spaces, labels)).toMatchObject({
      title: "Check #naive",
      labelIds: [],
      hasMetadata: false,
    });
    expect(parseQuickCapture("Check #naïve", TODAY, spaces, labels)).toMatchObject({
      title: "Check",
      labelIds: ["global-naive-1"],
    });

    // Same-name Space label shadowing a global label still resolves cleanly by look-alike
    expect(parseQuickCapture("Polish #ux-polish #work", TODAY, spaces, labels)).toMatchObject({
      title: "Polish",
      spaceId: "work",
      labelIds: ["work-ux"],
      labelNames: ["UX polish"],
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

  it("extracts web addresses and Markdown links cleanly while stripping click-tracking params (#108)", () => {
    expect(
      parse(
        "How to oil a teak table https://example.com/garden/teak-table?utm_source=news&utm_medium=email&page=2&fbclid=abc&gclid=xyz",
      ),
    ).toMatchObject({
      title: "How to oil a teak table",
      links: [
        {
          url: "https://example.com/garden/teak-table?page=2",
          title: "example.com/garden/teak-table",
          kind: "url",
        },
      ],
      hasMetadata: true,
    });

    // Bare URL only uses its short form as the title (without any network lookup)
    expect(parse("https://example.com/recipes/bread")).toMatchObject({
      title: "example.com/recipes/bread",
      links: [
        {
          url: "https://example.com/recipes/bread",
          title: "example.com/recipes/bread",
          kind: "url",
        },
      ],
      hasMetadata: true,
    });

    // URL-only combined with quick-capture metadata keeps the metadata and short title
    expect(parse("https://example.com/recipes/bread tomorrow #work !high")).toMatchObject({
      title: "example.com/recipes/bread",
      scheduledFor: "2026-12-23",
      spaceId: "work",
      priority: "high",
      links: [
        {
          url: "https://example.com/recipes/bread",
          title: "example.com/recipes/bread",
          kind: "url",
        },
      ],
      hasMetadata: true,
    });

    // Markdown link sets title from label and extracts the cleaned URL
    expect(
      parse("[Teak guide](https://example.com/garden/teak-table?utm_campaign=spring)"),
    ).toMatchObject({
      title: "Teak guide",
      links: [
        {
          url: "https://example.com/garden/teak-table",
          title: "Teak guide",
          kind: "url",
        },
      ],
      hasMetadata: true,
    });

    // Keywords inside a Markdown link's label stay part of the title
    expect(parse("Read [Plan for tomorrow](https://example.com/plan) #work")).toMatchObject({
      title: "Read Plan for tomorrow",
      scheduledFor: undefined,
      spaceId: "work",
      links: [
        {
          url: "https://example.com/plan",
          title: "Plan for tomorrow",
          kind: "url",
        },
      ],
      hasMetadata: true,
    });

    // Wrapped URLs, balanced Wikipedia parens, trailing punctuation, and trailing dash separator
    expect(parse("Oil teak table (https://example.com/teak?utm_source=x)")).toMatchObject({
      title: "Oil teak table",
      links: [{ url: "https://example.com/teak", title: "example.com/teak", kind: "url" }],
    });
    expect(parse("How to oil teak - https://example.com/teak")).toMatchObject({
      title: "How to oil teak",
      links: [{ url: "https://example.com/teak", title: "example.com/teak", kind: "url" }],
    });
    expect(parse("Read https://en.wikipedia.org/wiki/Teak_(wood).")).toMatchObject({
      title: "Read",
      links: [
        {
          url: "https://en.wikipedia.org/wiki/Teak_(wood)",
          title: "en.wikipedia.org/wiki/Teak_(wood)",
          kind: "url",
        },
      ],
    });

    // Ordinary quotes stay untouched while URLs still become links with forge kind inference
    expect(parse('Fix the "Save" button https://github.com/acme/app/issues/42')).toMatchObject({
      title: 'Fix the "Save" button',
      links: [
        {
          url: "https://github.com/acme/app/issues/42",
          title: "github.com/issues/42",
          kind: "issue",
        },
      ],
    });

    // Quoted URLs and quoted Markdown links stay literal in the title (outer quotes stripped)
    expect(parse('"https://example.com/recipes/bread"')).toMatchObject({
      title: "https://example.com/recipes/bread",
      links: [],
      hasMetadata: false,
    });
    expect(parse('"[Teak guide](https://example.com/teak)"')).toMatchObject({
      title: "[Teak guide](https://example.com/teak)",
      links: [],
      hasMetadata: false,
    });
    expect(parse('Check "https://example.com/a" tomorrow')).toMatchObject({
      title: "Check https://example.com/a",
      scheduledFor: "2026-12-23",
      links: [],
      hasMetadata: true,
    });

    // Unsafe schemes are never extracted as links
    expect(parse("Check javascript:alert(1) and [x](file:///etc/passwd)")).toMatchObject({
      title: "Check javascript:alert(1) and [x](file:///etc/passwd)",
      links: [],
      hasMetadata: false,
    });

    // Duplicate URLs (including tracking variants) deduplicate cleanly
    expect(
      parse("Compare https://example.com/a and https://example.com/a?utm_source=x"),
    ).toMatchObject({
      title: "Compare and",
      links: [{ url: "https://example.com/a", title: "example.com/a", kind: "url" }],
    });

    // URLs combine cleanly with #100 repeat rules and #122 clock times without stripping times inside URLs or link labels
    expect(parse("https://example.com/plants every mon and thu")).toMatchObject({
      title: "example.com/plants",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled", weekdays: ["mon", "thu"] },
      links: [{ url: "https://example.com/plants", title: "example.com/plants", kind: "url" }],
      warnings: [],
    });
    expect(parse("Water plants weekly - https://example.com/care")).toMatchObject({
      title: "Water plants",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      links: [{ url: "https://example.com/care", title: "example.com/care", kind: "url" }],
      warnings: [],
    });
    expect(parse("[Weekly notes](https://example.com/notes) every fri until jan 10")).toMatchObject(
      {
        title: "Weekly notes",
        repeatRule: {
          frequency: "weekly",
          interval: 1,
          from: "scheduled",
          weekdays: ["fri"],
          until: "2027-01-10",
        },
        links: [{ url: "https://example.com/notes", title: "Weekly notes", kind: "url" }],
        warnings: [],
      },
    );
    expect(parse("Call Alex https://example.com tomorrow 3pm")).toMatchObject({
      title: "Call Alex",
      scheduledFor: "2026-12-23",
      startTime: "15:00",
      links: [{ url: "https://example.com", title: "example.com", kind: "url" }],
      warnings: [],
    });
    expect(parse("Call Alex 3pm https://example.com")).toMatchObject({
      title: "Call Alex",
      scheduledFor: TODAY,
      startTime: "15:00",
      links: [{ url: "https://example.com", title: "example.com", kind: "url" }],
      warnings: [],
    });
    expect(parse("Dentist 14:30 - https://example.com/map")).toMatchObject({
      title: "Dentist",
      scheduledFor: TODAY,
      startTime: "14:30",
      links: [{ url: "https://example.com/map", title: "example.com/map", kind: "url" }],
      warnings: [],
    });
    expect(parse("https://example.com/14:30")).toMatchObject({
      title: "example.com/14:30",
      scheduledFor: undefined,
      startTime: undefined,
      links: [{ url: "https://example.com/14:30", title: "example.com/14:30", kind: "url" }],
      warnings: [],
    });
    expect(parse("https://example.com/14:30 tomorrow 3pm")).toMatchObject({
      title: "example.com/14:30",
      scheduledFor: "2026-12-23",
      startTime: "15:00",
      links: [{ url: "https://example.com/14:30", title: "example.com/14:30", kind: "url" }],
      warnings: [],
    });
    expect(
      parse("[Standup at 14:30](https://example.com/standup) every mon and thu 9:00"),
    ).toMatchObject({
      title: "Standup at 14:30",
      scheduledFor: "2026-12-24",
      startTime: "09:00",
      repeatRule: {
        frequency: "weekly",
        interval: 1,
        from: "scheduled",
        weekdays: ["mon", "thu"],
      },
      links: [{ url: "https://example.com/standup", title: "Standup at 14:30", kind: "url" }],
      warnings: [],
    });
  });

  it("extracts links from plain agent titles without stripping quick-capture keywords (#108)", () => {
    expect(
      extractLinksFromTitle(
        "Ship release tomorrow #work https://github.com/acme/repo/pull/9?utm_source=ci",
      ),
    ).toEqual({
      title: "Ship release tomorrow #work",
      links: [
        {
          url: "https://github.com/acme/repo/pull/9",
          title: "github.com/pull/9",
          kind: "pr",
        },
      ],
    });
    expect(extractLinksFromTitle("[Teak guide](https://example.com/teak)")).toEqual({
      title: "Teak guide",
      links: [{ url: "https://example.com/teak", title: "Teak guide", kind: "url" }],
    });
    expect(extractLinksFromTitle('Keep "https://example.com/literal" as text')).toEqual({
      title: "Keep https://example.com/literal as text",
      links: [],
    });
    expect(extractLinksFromTitle('Fix the "Save" button')).toEqual({
      title: 'Fix the "Save" button',
      links: [],
    });
  });

  it("finds web URLs in existing titles and strips only click-tracking params (#108)", () => {
    expect(
      findWebUrlsInText(
        "Check https://example.com/plan. and [Guide](https://example.com/guide) plus https://en.wikipedia.org/wiki/Teak_(wood)",
      ),
    ).toEqual([
      { url: "https://example.com/plan" },
      { url: "https://example.com/guide", label: "Guide" },
      { url: "https://en.wikipedia.org/wiki/Teak_(wood)" },
    ]);
    expect(stripTrackingParams("https://example.com/path?keep=1&ref=docs")).toBe(
      "https://example.com/path?keep=1&ref=docs",
    );
    expect(stripTrackingParams("https://example.com?utm_source=newsletter&fbclid=1&gclid=2")).toBe(
      "https://example.com",
    );
  });

  it("parses clock times next to a day or at the end of the line, without touching ordinary numbers (#122)", () => {
    expect(parse("Dentist tomorrow 14:30")).toMatchObject({
      title: "Dentist",
      scheduledFor: "2026-12-23",
      startTime: "14:30",
      daySlot: undefined,
      hasMetadata: true,
    });
    expect(parse("Dentist 14:30 tomorrow")).toMatchObject({
      title: "Dentist",
      scheduledFor: "2026-12-23",
      startTime: "14:30",
      hasMetadata: true,
    });
    expect(parse("Call the bank today at 3pm")).toMatchObject({
      title: "Call the bank",
      scheduledFor: TODAY,
      startTime: "15:00",
      hasMetadata: true,
    });
    expect(parse("Dentist 3 pm")).toMatchObject({
      title: "Dentist",
      scheduledFor: TODAY,
      startTime: "15:00",
      hasMetadata: true,
    });
    expect(parse("Dentist 2:30pm")).toMatchObject({
      title: "Dentist",
      scheduledFor: TODAY,
      startTime: "14:30",
      hasMetadata: true,
    });
    expect(parse("Dentist 9:00")).toMatchObject({
      title: "Dentist",
      scheduledFor: TODAY,
      startTime: "09:00",
      hasMetadata: true,
    });
    expect(parse("Dentist at 9")).toMatchObject({
      title: "Dentist",
      scheduledFor: TODAY,
      startTime: "09:00",
      hasMetadata: true,
    });
    expect(parse("Midnight deploy 12am")).toMatchObject({
      title: "Midnight deploy",
      scheduledFor: TODAY,
      startTime: "00:00",
      hasMetadata: true,
    });
    expect(parse("Lunch 12pm")).toMatchObject({
      title: "Lunch",
      scheduledFor: TODAY,
      startTime: "12:00",
      hasMetadata: true,
    });
    expect(parse("Call the bank at 3pm #work ~30m")).toMatchObject({
      title: "Call the bank",
      spaceId: "work",
      scheduledFor: TODAY,
      startTime: "15:00",
      estimatedMinutes: 30,
      hasMetadata: true,
    });
    expect(parse("Standup 9:00 every weekday #work")).toMatchObject({
      title: "Standup",
      spaceId: "work",
      scheduledFor: TODAY,
      startTime: "09:00",
      repeatRule: { frequency: "weekdays", interval: 1, from: "scheduled" },
      hasMetadata: true,
    });
    expect(parse("Standup 9:00 every mon and thu")).toMatchObject({
      title: "Standup",
      scheduledFor: "2026-12-24",
      startTime: "09:00",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled", weekdays: ["mon", "thu"] },
      hasMetadata: true,
    });
    expect(parse("Standup 9:00 daily")).toMatchObject({
      title: "Standup",
      scheduledFor: TODAY,
      startTime: "09:00",
      repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      hasMetadata: true,
    });
    expect(parse("Standup daily 9:00")).toMatchObject({
      title: "Standup",
      scheduledFor: TODAY,
      startTime: "09:00",
      repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      hasMetadata: true,
    });
    expect(parse("Take pills every day at 9 until jan 10")).toMatchObject({
      title: "Take pills",
      scheduledFor: TODAY,
      startTime: "09:00",
      repeatRule: { frequency: "daily", interval: 1, from: "scheduled", until: "2027-01-10" },
      hasMetadata: true,
    });
    expect(parse("Check the 14:30 train daily")).toMatchObject({
      title: "Check the 14:30 train",
      scheduledFor: undefined,
      startTime: undefined,
      repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      hasMetadata: true,
    });
    expect(parse("Call Alex 14:30 waiting for Kim")).toMatchObject({
      title: "Call Alex",
      scheduledFor: TODAY,
      startTime: "14:30",
      waitingOn: "other",
      waitingNote: "Kim",
      hasMetadata: true,
    });

    // Respects defaultDateKey when adding onto a specific calendar/Today day without typing a day
    expect(parse("Dentist 14:30", { defaultDateKey: "2026-12-29" })).toMatchObject({
      title: "Dentist",
      scheduledFor: "2026-12-29",
      startTime: "14:30",
      hasMetadata: true,
    });
    expect(parse("Dentist tomorrow 14:30", { defaultDateKey: "2026-12-29" })).toMatchObject({
      title: "Dentist",
      scheduledFor: "2026-12-23",
      startTime: "14:30",
      hasMetadata: true,
    });

    // Keeps titles with numbers or middle-of-sentence times intact
    expect(parse("Read 1984 at 9")).toMatchObject({
      title: "Read 1984",
      scheduledFor: TODAY,
      startTime: "09:00",
      hasMetadata: true,
    });
    for (const title of [
      "Watch 24",
      "Buy 9",
      "Read 1984",
      "Look at 9 options",
      "Check the 14:30 train",
      "Meet at 25:00",
      "Call 13pm",
    ]) {
      expect(parse(title), title).toMatchObject({
        title,
        scheduledFor: undefined,
        startTime: undefined,
        hasMetadata: false,
      });
    }
    expect(parse("Catch the 14:30 train tomorrow")).toMatchObject({
      title: "Catch the 14:30 train",
      scheduledFor: "2026-12-23",
      startTime: undefined,
      hasMetadata: true,
    });

    // Escaping a clock time with double quotes strips protective quotes while keeping ordinary quotes
    expect(parse('Dentist tomorrow "14:30"')).toMatchObject({
      title: "Dentist 14:30",
      scheduledFor: "2026-12-23",
      startTime: undefined,
      hasMetadata: true,
    });
    expect(parse('Read 1984 "at 9"')).toMatchObject({
      title: "Read 1984 at 9",
      scheduledFor: undefined,
      startTime: undefined,
      hasMetadata: false,
    });
    expect(parse('Read "1984" at 9')).toMatchObject({
      title: 'Read "1984"',
      scheduledFor: TODAY,
      startTime: "09:00",
      hasMetadata: true,
    });
    expect(parse('Check the "14:30" train')).toMatchObject({
      title: 'Check the "14:30" train',
      scheduledFor: undefined,
      startTime: undefined,
      hasMetadata: false,
    });

    // Bare time with no remaining title stays literal
    expect(parse("tomorrow 14:30")).toEqual({
      title: "tomorrow 14:30",
      labelIds: [],
      labelNames: [],
      links: [],
      warnings: [],
      hasMetadata: false,
    });
  });
  it("understands weekdays, monthly ordinals, yearly, ends, breaks, and trailing single-word repeats (#100)", () => {
    expect(parse("The bins every mon, thu")).toMatchObject({
      title: "The bins",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled", weekdays: ["mon", "thu"] },
      warnings: [],
    });
    expect(parse("The bins every monday and thursday")).toMatchObject({
      title: "The bins",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled", weekdays: ["mon", "thu"] },
      warnings: [],
    });
    expect(parse("Choir practice every tue")).toMatchObject({
      title: "Choir practice",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled", weekdays: ["tue"] },
      warnings: [],
    });
    expect(parse("Recycling every other week")).toMatchObject({
      title: "Recycling",
      repeatRule: { frequency: "weekly", interval: 2, from: "scheduled" },
      warnings: [],
    });
    expect(parse("The bins every 2 weeks on mon and thu")).toMatchObject({
      title: "The bins",
      repeatRule: { frequency: "weekly", interval: 2, from: "scheduled", weekdays: ["mon", "thu"] },
      warnings: [],
    });
    expect(parse("Book club every first tue")).toMatchObject({
      title: "Book club",
      repeatRule: {
        frequency: "monthly",
        interval: 1,
        from: "scheduled",
        monthWeekday: { week: 1, weekday: "tue" },
      },
      warnings: [],
    });
    expect(parse("Book club every first Tuesday of the month")).toMatchObject({
      title: "Book club",
      repeatRule: {
        frequency: "monthly",
        interval: 1,
        from: "scheduled",
        monthWeekday: { week: 1, weekday: "tue" },
      },
      warnings: [],
    });
    expect(parse("Retro every last fri")).toMatchObject({
      title: "Retro",
      repeatRule: {
        frequency: "monthly",
        interval: 1,
        from: "scheduled",
        monthWeekday: { week: -1, weekday: "fri" },
      },
      warnings: [],
    });
    expect(parse("Send invoice every last day")).toMatchObject({
      title: "Send invoice",
      repeatRule: {
        frequency: "monthly",
        interval: 1,
        from: "scheduled",
        monthLastDay: true,
      },
      warnings: [],
    });
    expect(parse("Birthday every year")).toMatchObject({
      title: "Birthday",
      repeatRule: { frequency: "yearly", interval: 1, from: "scheduled" },
      warnings: [],
    });
    expect(parse("Check the mail every day until jan 10")).toMatchObject({
      title: "Check the mail",
      repeatRule: {
        frequency: "daily",
        interval: 1,
        from: "scheduled",
        until: "2027-01-10",
      },
      warnings: [],
    });
    expect(parse("Check the mail every day until june")).toMatchObject({
      title: "Check the mail",
      repeatRule: {
        frequency: "daily",
        interval: 1,
        from: "scheduled",
        until: "2027-06-01",
      },
      warnings: [],
    });
    expect(parse("Physio every week for 10 times")).toMatchObject({
      title: "Physio",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled", count: 10 },
      warnings: [],
    });
    expect(parse("Choir every tue not from March 8 to 14")).toMatchObject({
      title: "Choir",
      repeatRule: {
        frequency: "weekly",
        interval: 1,
        from: "scheduled",
        weekdays: ["tue"],
        breaks: [{ from: "2027-03-08", to: "2027-03-14" }],
      },
      warnings: [],
    });

    // Single-word daily/weekly/monthly/yearly count at the end or before metadata/until, NEVER in the middle
    expect(parse("Water the plants weekly")).toMatchObject({
      title: "Water the plants",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
    });
    expect(parse("Take vitamins daily until jan 10 #work @morning")).toMatchObject({
      title: "Take vitamins",
      spaceId: "work",
      daySlot: "morning",
      repeatRule: { frequency: "daily", interval: 1, from: "scheduled", until: "2027-01-10" },
    });
    expect(parse("Pay rent monthly #work")).toMatchObject({
      title: "Pay rent",
      spaceId: "work",
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
    });
    expect(parse("Renew passport yearly")).toMatchObject({
      title: "Renew passport",
      repeatRule: { frequency: "yearly", interval: 1, from: "scheduled" },
    });
    expect(parse("Take medicine daily until tomorrow")).toMatchObject({
      title: "Take medicine",
      scheduledFor: undefined,
      repeatRule: { frequency: "daily", interval: 1, from: "scheduled", until: "2026-12-23" },
    });

    // Mid-title words and non-repeating prose stay untouched
    for (const title of [
      "Weekly review notes",
      "Daily standup meeting",
      "Monthly budget review",
      "Yearly tax summary",
      "Wait until jan 10 to order",
      "Away not from March 8 to 14",
      'Read the "Weekly" column',
    ]) {
      expect(parse(title), title).toMatchObject({
        title,
        repeatRule: undefined,
        warnings: [],
      });
    }
    expect(parse("Take pills 2 times every day")).toMatchObject({
      title: "Take pills 2 times",
      repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
    });
    expect(parse('Water the plants "weekly"')).toMatchObject({
      title: "Water the plants weekly",
      repeatRule: undefined,
    });
  });

  describe("calendar-anchored timed repeats, repeat modifiers, and renamed #space matching (#284)", () => {
    it("anchors timed repeating items onto the first matching cadence date on or after defaultDateKey/todayKey", () => {
      // TODAY = 2026-12-22 (Tuesday)
      expect(parse("Standup every mon and thu 9:00")).toMatchObject({
        title: "Standup",
        scheduledFor: "2026-12-24", // Thursday
        startTime: "09:00",
        repeatRule: {
          frequency: "weekly",
          interval: 1,
          from: "scheduled",
          weekdays: ["mon", "thu"],
        },
        warnings: [],
      });
      expect(
        parseQuickCapture("Standup every mon and thu 9:00", TODAY, SPACES, LABELS, {
          defaultDateKey: "2026-12-25", // Friday -> next Monday
        }),
      ).toMatchObject({
        title: "Standup",
        scheduledFor: "2026-12-28",
        startTime: "09:00",
      });
      expect(
        parseQuickCapture("Standup every weekday 9:00", "2026-12-26", SPACES, LABELS), // Saturday -> Monday
      ).toMatchObject({
        title: "Standup",
        scheduledFor: "2026-12-28",
        startTime: "09:00",
      });
      expect(parse("Standup every weekday 9:00")).toMatchObject({
        title: "Standup",
        scheduledFor: TODAY, // Tuesday already matches weekdays
        startTime: "09:00",
      });
      expect(parse("Send invoice every last day 10:00")).toMatchObject({
        title: "Send invoice",
        scheduledFor: "2026-12-31",
        startTime: "10:00",
      });
      expect(parse("Retro every first tue 14:00")).toMatchObject({
        title: "Retro",
        scheduledFor: "2027-01-05",
        startTime: "14:00",
      });
      expect(parse("Retro every last fri 14:00")).toMatchObject({
        title: "Retro",
        scheduledFor: "2026-12-25",
        startTime: "14:00",
      });
      // Explicit date overrides the cadence default
      expect(parse("Standup tomorrow every mon and thu 9:00")).toMatchObject({
        title: "Standup",
        scheduledFor: "2026-12-23",
        startTime: "09:00",
      });
    });

    it("warns and preserves duplicate until/count modifiers and resolves until <current month> <year> to month end", () => {
      const dupUntil = parse("Pay rent every month until jan 10 until feb 10");
      expect(dupUntil.title).toBe("Pay rent until feb 10");
      expect(dupUntil.repeatRule).toEqual({
        frequency: "monthly",
        interval: 1,
        from: "scheduled",
        until: "2027-01-10",
      });
      expect(dupUntil.warnings).toEqual([
        { token: "until feb 10", reason: "A repeat can only have one end date" },
      ]);

      const dupCount = parse("Exercises daily for 5 times for 10 times");
      expect(dupCount.title).toBe("Exercises for 10 times");
      expect(dupCount.repeatRule).toEqual({
        frequency: "daily",
        interval: 1,
        from: "scheduled",
        count: 5,
      });
      expect(dupCount.warnings).toEqual([
        { token: "for 10 times", reason: "A repeat can only have one repeat count" },
      ]);

      // Current month + year resolves to the last day of that month (never pre-expired)
      expect(parse("Standup every day until dec 2026")).toMatchObject({
        title: "Standup",
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled", until: "2026-12-31" },
        warnings: [],
      });
      expect(
        parseQuickCapture("Standup every day until feb 2028", "2028-02-15", SPACES, LABELS),
      ).toMatchObject({
        title: "Standup",
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled", until: "2028-02-29" },
        warnings: [],
      });
      // Future month + year keeps the 1st of that month
      expect(parse("Standup every day until june 2027")).toMatchObject({
        title: "Standup",
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled", until: "2027-06-01" },
        warnings: [],
      });
    });

    it("matches renamed multi-word and accented Space names via normalized #space slugs", () => {
      const renamedSpaces = [
        { id: "s1", slug: "work", name: "Client Ops" },
        { id: "s2", slug: "notes", name: "Café Notes" },
      ];
      expect(parseQuickCapture("Send report #client-ops", TODAY, renamedSpaces, [])).toMatchObject({
        title: "Send report",
        spaceId: "s1",
        spaceName: "Client Ops",
      });
      expect(parseQuickCapture("Send report #work", TODAY, renamedSpaces, [])).toMatchObject({
        title: "Send report",
        spaceId: "s1",
        spaceName: "Client Ops",
      });
      expect(parseQuickCapture("Roast list #cafe-notes", TODAY, renamedSpaces, [])).toMatchObject({
        title: "Roast list",
        spaceId: "s2",
        spaceName: "Café Notes",
      });
      expect(
        parseQuickCapture('Keep "#client-ops" literal', TODAY, renamedSpaces, []),
      ).toMatchObject({
        title: "Keep #client-ops literal",
        spaceId: undefined,
      });

      // Ambiguous normalized slug across two Spaces does not guess
      const ambiguousSpaces = [
        { id: "a", slug: "s-a", name: "Client Ops" },
        { id: "b", slug: "s-b", name: "Client-Ops" },
      ];
      expect(
        parseQuickCapture("Send report #client_ops", TODAY, ambiguousSpaces, []),
      ).toMatchObject({
        title: "Send report #client_ops",
        spaceId: undefined,
      });
    });

    it("protects today/tomorrow inside repeat breaks and parses interleaved single-word repeats with clock times and modifiers", () => {
      expect(parse("Choir every day not from today to dec 30")).toMatchObject({
        title: "Choir",
        scheduledFor: undefined,
        repeatRule: {
          frequency: "daily",
          interval: 1,
          from: "scheduled",
          breaks: [{ from: "2026-12-22", to: "2026-12-30" }],
        },
        warnings: [],
      });
      expect(parse("Choir every day not from tomorrow to dec 30")).toMatchObject({
        title: "Choir",
        scheduledFor: undefined,
        repeatRule: {
          frequency: "daily",
          interval: 1,
          from: "scheduled",
          breaks: [{ from: "2026-12-23", to: "2026-12-30" }],
        },
        warnings: [],
      });
      expect(parse("Choir every day not from dec 22 to tomorrow")).toMatchObject({
        title: "Choir",
        scheduledFor: undefined,
        repeatRule: {
          frequency: "daily",
          interval: 1,
          from: "scheduled",
          breaks: [{ from: "2026-12-22", to: "2026-12-23" }],
        },
        warnings: [],
      });
      expect(parse("Choir daily not from today to tomorrow")).toMatchObject({
        title: "Choir",
        scheduledFor: undefined,
        repeatRule: {
          frequency: "daily",
          interval: 1,
          from: "scheduled",
          breaks: [{ from: "2026-12-22", to: "2026-12-23" }],
        },
        warnings: [],
      });
      expect(parse("Choir every day not from today to dec 30 today")).toMatchObject({
        title: "Choir",
        scheduledFor: TODAY,
        repeatRule: {
          frequency: "daily",
          interval: 1,
          from: "scheduled",
          breaks: [{ from: "2026-12-22", to: "2026-12-30" }],
        },
        warnings: [],
      });

      // Interleaved <daily/weekly/monthly/yearly> <clock time> <repeat modifier>
      expect(parse("Standup daily 9:00 until jan 10")).toMatchObject({
        title: "Standup",
        scheduledFor: TODAY,
        startTime: "09:00",
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled", until: "2027-01-10" },
        warnings: [],
      });
      expect(parse("Standup weekly at 3 pm for 5 times")).toMatchObject({
        title: "Standup",
        scheduledFor: TODAY,
        startTime: "15:00",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled", count: 5 },
        warnings: [],
      });
      expect(parse("Choir daily 18:30 not from today to dec 30")).toMatchObject({
        title: "Choir",
        scheduledFor: "2026-12-31",
        startTime: "18:30",
        repeatRule: {
          frequency: "daily",
          interval: 1,
          from: "scheduled",
          breaks: [{ from: "2026-12-22", to: "2026-12-30" }],
        },
        warnings: [],
      });
      expect(parse("Standup daily 9:00 until jan 10 #work")).toMatchObject({
        title: "Standup",
        spaceId: "work",
        scheduledFor: TODAY,
        startTime: "09:00",
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled", until: "2027-01-10" },
      });
      expect(parse('Standup "daily" 9:00 until jan 10')).toMatchObject({
        title: "Standup daily 9:00 until jan 10",
        repeatRule: undefined,
        startTime: undefined,
      });
    });
  });
});
