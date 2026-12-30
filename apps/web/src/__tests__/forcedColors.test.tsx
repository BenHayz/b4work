import type { HabitWithProgress } from "@b4work/contracts";
import { shiftDateKey } from "@b4work/contracts/date";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { createQueryClient } from "../lib/queryClient.ts";
import { HabitChecks } from "../modules/habits/HabitChecks.tsx";
import { HabitDetails } from "../modules/habits/HabitDetails.tsx";
import { HabitRow } from "../modules/habits/HabitRow.tsx";
import { PageGraph } from "../modules/pages/PageGraph.tsx";
import { SidePanel } from "../shell/SidePanel.tsx";
import { CompleteButton } from "../ui/CompleteButton.tsx";
import { Pill } from "../ui/Pill.tsx";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { Switch } from "../ui/Switch.tsx";

const sourceFiles = import.meta.glob<string>(["../*.{ts,tsx}", "../**/*.{ts,tsx}", "!./**"], {
  query: "?raw",
  import: "default",
  eager: true,
});

const FS = "node:fs";
const PATH = "node:path";
const PROCESS = "node:process";

const [{ existsSync, readFileSync }, { resolve }, { cwd }] = (await Promise.all([
  import(/* @vite-ignore */ FS),
  import(/* @vite-ignore */ PATH),
  import(/* @vite-ignore */ PROCESS),
])) as [
  {
    existsSync: (path: string) => boolean;
    readFileSync: (path: string, encoding: "utf8") => string;
  },
  { resolve: (...parts: string[]) => string },
  { cwd: () => string },
];

const documentCssPath = existsSync(resolve(cwd(), "apps/web/src/ui/document.css"))
  ? resolve(cwd(), "apps/web/src/ui/document.css")
  : resolve(cwd(), "src/ui/document.css");
const documentCss = readFileSync(documentCssPath, "utf8");

/** Extracts JSX opening tags cleanly across `{...}` attribute expressions (including `=>`). */
function extractJsxOpeningTags(source: string): string[] {
  const tags: string[] = [];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] !== "<") continue;
    const next = source[i + 1];
    if (!next || !/[A-Za-z]/.test(next)) continue;
    let j = i + 1;
    let braceDepth = 0;
    let quote: string | null = null;
    while (j < source.length) {
      const ch = source[j];
      if (quote) {
        if (ch === "\\" && quote !== "`") j += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
      } else if (ch === "{") {
        braceDepth += 1;
      } else if (ch === "}") {
        if (braceDepth > 0) braceDepth -= 1;
      } else if (ch === ">" && braceDepth === 0) {
        tags.push(source.slice(i, j + 1));
        break;
      }
      j += 1;
    }
  }
  return tags;
}

/** Extracts the balanced `{...}` expression after `style=` inside a JSX opening tag. */
function extractStyleExpr(tag: string): string | null {
  const match = /\bstyle\s*=\s*\{/.exec(tag);
  if (!match) return null;
  let depth = 0;
  let quote: string | null = null;
  const start = match.index + match[0].length - 1;
  for (let i = start; i < tag.length; i += 1) {
    const ch = tag[i];
    if (quote) {
      if (ch === "\\" && quote !== "`") i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return tag.slice(start + 1, i);
    }
  }
  return null;
}

function makeHabitEntry(overrides: Partial<HabitWithProgress> = {}): HabitWithProgress {
  return {
    habit: {
      id: "habit-1",
      spaceId: "space-default",
      title: "Stretch",
      description: "",
      color: "#10b981",
      targetPerWeek: 5,
      dailyTarget: null,
      unit: "",
      position: "a0",
      targetHistory: [],
      breaks: [],
      archivedAt: null,
      deletedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    completedToday: false,
    valueToday: undefined,
    completedThisWeek: 1,
    targetThisWeek: 5,
    daysToSpare: 2,
    totalThisWeek: 0,
    totalLastWeek: 0,
    weeksInARow: 1,
    mostWeeksInARow: 1,
    totalCompletions: 3,
    onBreak: false,
    activeBreak: null,
    recentDays: [
      { dateKey: "2026-12-21", completed: true },
      { dateKey: "2026-12-22", completed: false },
    ],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("forced-colors accessibility invariants", () => {
  it("never uses unconditional outline hidden or focus-visible outline none in web source", () => {
    // Split the class token so Tailwind's content scanner doesn't emit a dead rule from this test.
    const bareOutlineHidden = new RegExp(`(?<![:\\w-])outline-${"hidden"}\\b`);
    const focusVisibleOutlineNone = new RegExp(`\\bfocus-visible:outline-${"none"}\\b`);
    const entries = Object.entries(sourceFiles);
    expect(entries.length).toBeGreaterThan(50);
    const offenders: string[] = [];
    for (const [file, content] of entries) {
      if (bareOutlineHidden.test(content)) {
        offenders.push(`${file}: unconditional outline hidden`);
      }
      if (focusVisibleOutlineNone.test(content)) {
        offenders.push(`${file}: focus-visible outline none`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("never pairs bare outline none with focus-visible ring in web source", () => {
    const bareOutlineNone = new RegExp(`(?<![:\\w-])outline-${"none"}\\b`);
    const focusVisibleRing = new RegExp(`\\bfocus-visible:${"ring"}-`);
    const offenders: string[] = [];
    for (const [file, content] of Object.entries(sourceFiles)) {
      if (!file.endsWith(".tsx")) continue;
      for (const tag of extractJsxOpeningTags(content)) {
        if (bareOutlineNone.test(tag) && focusVisibleRing.test(tag)) {
          offenders.push(`${file}: bare outline none paired with focus-visible ring`);
          break;
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("never pairs inline backgroundColor or borderColor with forced-colors utility overrides on the same element", () => {
    const forcedBg = new RegExp(`\\bforced-colors:(?:[\\w-]+:)*${"bg"}-`);
    const forcedBorder = new RegExp(`\\bforced-colors:(?:[\\w-]+:)*${"border"}-`);
    const offenders: string[] = [];
    for (const [file, content] of Object.entries(sourceFiles)) {
      if (!file.endsWith(".tsx")) continue;
      for (const tag of extractJsxOpeningTags(content)) {
        const rawStyle = extractStyleExpr(tag);
        if (!rawStyle) continue;
        let resolvedStyle = rawStyle;
        const ident = /^([A-Za-z_$][\w$]*)$/.exec(rawStyle.trim());
        if (ident) {
          const decl = new RegExp(`\\b(?:const|let)\\s+${ident[1]}\\s*=([^;]+);`).exec(content);
          if (decl?.[1]) resolvedStyle = decl[1];
        }
        if (/\bbackgroundColor\s*:/.test(resolvedStyle) && forcedBg.test(tag)) {
          offenders.push(`${file}: inline backgroundColor paired with forced-colors bg`);
        }
        if (/\bborderColor\s*:/.test(resolvedStyle) && forcedBorder.test(tag)) {
          offenders.push(`${file}: inline borderColor paired with forced-colors border`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("preserves keyboard focus indication for ProseMirror in forced-colors mode", () => {
    const forcedBlock = /@media\s*\(\s*forced-colors\s*:\s*active\s*\)\s*\{([\s\S]*)\}\s*$/.exec(
      documentCss,
    );
    expect(forcedBlock?.[1]).toBeDefined();
    expect(forcedBlock?.[1]).toMatch(
      /\.ProseMirror:focus-visible\s*\{[^}]*outline\s*:\s*2px\s+solid\s+transparent\s*;/,
    );
  });

  it("HabitChecks, HabitRow, HabitDetails, PageGraph, and SidePanel avoid inline colors that defeat forced-colors", async () => {
    const client = createQueryClient();
    client.setDefaultOptions({ queries: { retry: false } });
    const historyDays = Array.from({ length: 177 }, (_, index) => {
      const dateKey = shiftDateKey("2026-06-29", index);
      if (dateKey === "2026-12-21") return { dateKey, completed: true, value: 30 };
      if (dateKey === "2026-12-22") return { dateKey, completed: false, value: 10 };
      return { dateKey, completed: false };
    });
    vi.spyOn(api, "getHabitHistory").mockResolvedValue({ days: historyDays });
    vi.spyOn(api, "listHabitNotes").mockResolvedValue({ notes: [] });
    vi.spyOn(api, "getPagesGraph").mockResolvedValue({
      nodes: [
        {
          id: "p1",
          title: "Plan",
          spaceId: null,
          spaceName: null,
          spaceColor: "#346bf1",
          kind: "doc",
          degree: 1,
          isOrphan: false,
        },
        {
          id: "p2",
          title: "Notes",
          spaceId: null,
          spaceName: null,
          spaceColor: "#10b981",
          kind: "doc",
          degree: 1,
          isOrphan: false,
        },
      ],
      edges: [{ source: "p1", target: "p2" }],
      truncated: false,
      totalNodes: 2,
    });

    const yesNo = makeHabitEntry({ completedToday: true });
    const numeric = makeHabitEntry({
      habit: {
        ...makeHabitEntry().habit,
        id: "habit-2",
        title: "Push-ups",
        dailyTarget: 30,
        unit: "reps",
      },
      completedToday: false,
      valueToday: 10,
      recentDays: [
        { dateKey: "2026-12-21", completed: true, value: 30 },
        { dateKey: "2026-12-22", completed: false, value: 10 },
      ],
    });

    render(
      <QueryClientProvider client={client}>
        <HabitChecks habits={[yesNo, numeric]} dateKey="2026-12-22" />
        <ul>
          <HabitRow
            entry={numeric}
            todayKey="2026-12-22"
            onEdit={vi.fn()}
            onTakeBreak={vi.fn()}
            onEndBreak={vi.fn()}
          />
        </ul>
        <HabitDetails entry={numeric} todayKey="2026-12-22" />
        <PageGraph spaceId={undefined} openId="p1" onOpenPage={vi.fn()} onClose={vi.fn()} />
        <SidePanel hasSidebar={false}>
          <aside>Panel</aside>
        </SidePanel>
      </QueryClientProvider>,
    );

    // HabitChecks yes/no circle uses CSS custom properties, never inline backgroundColor/borderColor
    const yesNoBtn = screen.getByRole("button", { name: /Stretch/ });
    const yesNoCircle = yesNoBtn.querySelector("span") as HTMLElement;
    expect(yesNoCircle.style.backgroundColor).toBe("");
    expect(yesNoCircle.style.borderColor).toBe("");
    expect(yesNoCircle.style.getPropertyValue("--habit-color")).toBe("#10b981");
    expect(yesNoCircle.className).toContain("forced-colors:bg-[Highlight]");
    expect(yesNoCircle.className).toContain("forced-colors:border-[Highlight]");

    // HabitChecks numeric partial circle
    const numericBtn = screen.getByRole("button", { name: /Push-ups, 10 of 30 reps/ });
    const numericCircle = numericBtn.querySelector("span") as HTMLElement;
    expect(numericCircle.style.backgroundColor).toBe("");
    expect(numericCircle.style.borderColor).toBe("");
    expect(numericCircle.style.getPropertyValue("--habit-bg")).toBe("#10b98145");

    // HabitRow DayButton uses CSS custom properties
    const doneDay = screen.getByRole("button", { name: /Push-ups, yesterday/ });
    expect(doneDay.style.backgroundColor).toBe("");
    expect(doneDay.style.borderColor).toBe("");
    expect(doneDay.style.getPropertyValue("--habit-bg")).toBe("#10b981");
    expect(doneDay.className).toContain("forced-colors:bg-[Highlight]");

    // HabitDetails calendar radio squares use CSS custom properties
    const doneRadio = await screen.findByRole("radio", { name: /Mon, Dec 21.*done/ });
    expect(doneRadio.style.backgroundColor).toBe("");
    expect(doneRadio.style.getPropertyValue("--habit-bg")).toBe("#10b981");
    expect(doneRadio.className).toContain("forced-colors:bg-[CanvasText]");

    // PageGraph node dot uses CSS custom property
    const planNode = await screen.findByRole("button", { name: "Plan" });
    const nodeDot = planNode.querySelector("span") as HTMLElement;
    expect(nodeDot.style.backgroundColor).toBe("");
    expect(nodeDot.style.getPropertyValue("--node-color")).toBe("#346bf1");
    expect(nodeDot.className).toContain("forced-colors:bg-[Highlight]");

    // SidePanel splitter handle gets forced-colors Highlight styling
    const splitter = screen.getByRole("separator", { name: "Width of the item" });
    expect(splitter.className).toContain("forced-colors:after:bg-[Highlight]");
    expect(splitter.className).toContain("focus-visible:outline-hidden");
  });

  it("CompleteButton hides the checkmark without text-transparent when open and highlights when done", () => {
    const bareOutlineHidden = new RegExp(`(?<![:\\w-])outline-${"hidden"}\\b`);
    const { rerender } = render(
      <CompleteButton title="Write tests" done={false} onToggle={vi.fn()} />,
    );
    const openBtn = screen.getByRole("button", { name: 'Mark "Write tests" as complete' });
    const openCircle = openBtn.querySelector("span");
    const openSvg = openBtn.querySelector("svg");

    expect(openBtn.className).toContain("focus-visible:outline-hidden");
    expect(openBtn.className).not.toMatch(bareOutlineHidden);
    expect(openCircle?.className).not.toContain("text-transparent");
    expect(openSvg?.getAttribute("class")).toContain("hidden");
    expect(openSvg?.getAttribute("class")).toContain(
      "not-forced-colors:group-hover/complete:block",
    );

    rerender(<CompleteButton title="Write tests" done={true} onToggle={vi.fn()} />);
    const doneBtn = screen.getByRole("button", { name: 'Mark "Write tests" as incomplete' });
    const doneCircle = doneBtn.querySelector("span");
    const doneSvg = doneBtn.querySelector("svg");
    expect(doneCircle?.className).toContain("forced-colors:bg-[Highlight]");
    expect(doneCircle?.className).toContain("forced-colors:text-[HighlightText]");
    expect(doneSvg?.getAttribute("class")).not.toContain("hidden");
  });

  it("Switch gives track and knob distinct forced-colors styles for on, off, and disabled states", () => {
    const { rerender } = render(
      <Switch checked={false} onChange={vi.fn()} label="Notifications" />,
    );
    const sw = screen.getByRole("switch", { name: "Notifications" });
    const knob = sw.querySelector("span");

    expect(sw.className).toContain("focus-visible:outline-hidden");
    expect(sw.className).toContain("forced-colors:border-[ButtonText]");
    expect(sw.className).toContain("forced-colors:bg-[ButtonFace]");
    expect(knob?.className).toContain("forced-colors:border-[ButtonText]");
    expect(knob?.className).toContain("forced-colors:bg-[ButtonText]");

    rerender(<Switch checked={true} onChange={vi.fn()} label="Notifications" />);
    expect(sw.className).toContain("forced-colors:border-[Highlight]");
    expect(sw.className).toContain("forced-colors:bg-[Highlight]");
    expect(knob?.className).toContain("forced-colors:border-[HighlightText]");
    expect(knob?.className).toContain("forced-colors:bg-[HighlightText]");

    rerender(<Switch checked={true} disabled onChange={vi.fn()} label="Notifications" />);
    expect(sw.className).toContain("forced-colors:border-[GrayText]");
    expect(knob?.className).toContain("forced-colors:bg-[GrayText]");
  });

  it("SegmentedControl and Pill mark the active option with system Highlight colors", () => {
    render(
      <>
        <SegmentedControl
          label="View"
          value="list"
          onChange={vi.fn()}
          options={[
            { value: "list", label: "List" },
            { value: "time", label: "Time of day" },
          ]}
        />
        <Pill pressed={true} onClick={vi.fn()}>
          Urgent
        </Pill>
        <Pill pressed={false} onClick={vi.fn()}>
          Low
        </Pill>
      </>,
    );

    const listLabel = screen.getByLabelText("List").closest("label");
    expect(listLabel?.className).toContain("forced-colors:has-checked:bg-[Highlight]");
    expect(listLabel?.className).toContain("forced-colors:has-checked:text-[HighlightText]");
    expect(screen.getByLabelText("List").className).toContain("focus-visible:outline-hidden");

    const urgent = screen.getByRole("button", { name: "Urgent" });
    const low = screen.getByRole("button", { name: "Low" });
    expect(urgent.className).toContain("forced-colors:bg-[Highlight]");
    expect(urgent.className).toContain("forced-colors:text-[HighlightText]");
    expect(low.className).not.toContain("forced-colors:bg-[Highlight]");
  });
});
