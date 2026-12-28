import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readRootFontScale } from "../lib/rootFontScale.ts";
import { useIsNarrow } from "../modules/calendar/useIsNarrow.ts";
import { DueBadge } from "../ui/DueBadge.tsx";
import { Badge } from "../ui/ItemBadges.tsx";
import { Key } from "../ui/Key.tsx";
import { LabelPill } from "../ui/LabelPill.tsx";
import { PriorityBadge } from "../ui/PriorityBadge.tsx";

// Loaded dynamically because apps/web uses browser-only TypeScript lib types.
const FS = "node:fs";
const PATH = "node:path";
const PROCESS = "node:process";

interface DirEntryLike {
  name: string;
  isDirectory(): boolean;
  isFile(): boolean;
}

const [{ existsSync, readdirSync, readFileSync }, { join, relative, resolve }, { cwd }] =
  (await Promise.all([
    import(/* @vite-ignore */ FS),
    import(/* @vite-ignore */ PATH),
    import(/* @vite-ignore */ PROCESS),
  ])) as [
    {
      existsSync: (path: string) => boolean;
      readdirSync: (dir: string, options: { withFileTypes: true }) => DirEntryLike[];
      readFileSync: (path: string, encoding: "utf8") => string;
    },
    {
      join: (...parts: string[]) => string;
      relative: (from: string, to: string) => string;
      resolve: (...parts: string[]) => string;
    },
    {
      cwd: () => string;
    },
  ];

const webSrcDir = existsSync(resolve(cwd(), "apps/web/src"))
  ? resolve(cwd(), "apps/web/src")
  : resolve(cwd(), "src");

function collectSourceFiles(dir: string, out: Record<string, string> = {}): Record<string, string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__") continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, out);
    } else if (entry.isFile() && /\.(?:ts|tsx|css)$/.test(entry.name)) {
      const rel = relative(webSrcDir, fullPath).replaceAll("\\", "/");
      out[rel] = readFileSync(fullPath, "utf8");
    }
  }
  return out;
}

const sourceFiles = collectSourceFiles(webSrcDir);

const MIN_REM = 0.6875; // 11px at the default 16px browser root font size

afterEach(() => {
  cleanup();
  document.documentElement.style.fontSize = "";
  vi.restoreAllMocks();
});

describe("scalable text invariants", () => {
  it("never uses pixel or fixed physical font sizes in web source or CSS", () => {
    // Split tokens so Tailwind's content scanner never emits dead utilities from this test.
    const twFixedFontSize = new RegExp(
      `(?:^|[\\s"'\\x60:])${"text"}-\\[\\s*(?:length:)?([0-9.]+)(px|pt|pc|cm|mm|in)\\s*\\]`,
      "gi",
    );
    const cssFixedFontSize = /\bfont-size\s*:\s*([0-9.]+)(px|pt|pc|cm|mm|in)\b/gi;
    const themeFixedFontSize = /--text-[a-z0-9-]+\s*:\s*([0-9.]+)(px|pt|pc|cm|mm|in)\b/gi;
    const jsFixedFontSize =
      /\bfontSize\s*:\s*(?:["'`]\s*([0-9.]+)(px|pt|pc|cm|mm|in)\s*["'`]|([0-9.]+)\s*(?:,|}|$))/gm;

    const entries = Object.entries(sourceFiles);
    expect(entries.length).toBeGreaterThan(50);

    const offenders: string[] = [];
    for (const [file, content] of entries) {
      for (const match of content.matchAll(twFixedFontSize)) {
        offenders.push(`${file}: ${match[0].trim()}`);
      }
      for (const match of content.matchAll(cssFixedFontSize)) {
        offenders.push(`${file}: ${match[0].trim()}`);
      }
      for (const match of content.matchAll(themeFixedFontSize)) {
        offenders.push(`${file}: ${match[0].trim()}`);
      }
      for (const match of content.matchAll(jsFixedFontSize)) {
        offenders.push(`${file}: ${match[0].trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("never sizes UI text below 0.6875rem (11px at default 16px root)", () => {
    const twRemFontSize = new RegExp(
      `(?:^|[\\s"'\\x60:])${"text"}-\\[\\s*(?:length:)?([0-9.]+)rem\\s*\\]`,
      "gi",
    );
    const cssRemFontSize = /\bfont-size\s*:\s*([0-9.]+)rem\b/gi;
    const themeRemFontSize = /--text-([a-z0-9-]+)\s*:\s*([0-9.]+)rem\b/gi;

    const offenders: string[] = [];
    for (const [file, content] of Object.entries(sourceFiles)) {
      for (const match of content.matchAll(twRemFontSize)) {
        const rem = Number.parseFloat(match[1] ?? "0");
        if (rem < MIN_REM) offenders.push(`${file}: ${match[0].trim()} (< ${MIN_REM}rem)`);
      }
      for (const match of content.matchAll(cssRemFontSize)) {
        const rem = Number.parseFloat(match[1] ?? "0");
        if (rem < MIN_REM) offenders.push(`${file}: ${match[0].trim()} (< ${MIN_REM}rem)`);
      }
      for (const match of content.matchAll(themeRemFontSize)) {
        if ((match[1] ?? "").endsWith("--line-height")) continue;
        const rem = Number.parseFloat(match[2] ?? "0");
        if (rem < MIN_REM) offenders.push(`${file}: ${match[0].trim()} (< ${MIN_REM}rem)`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("defines scalable rem typography tokens in index.css", () => {
    const indexCss = sourceFiles["index.css"];
    const documentCss = sourceFiles["ui/document.css"];
    expect(indexCss).toBeDefined();
    expect(documentCss).toBeDefined();
    expect(documentCss?.length).toBeGreaterThan(100);
    expect(indexCss).toContain("--text-2xs: 0.6875rem;");
    expect(indexCss).toContain("--text-compact: 0.8125rem;");
    expect(indexCss).toContain("--text-prose: 0.9375rem;");
  });

  it("avoids fixed pixel heights on calendar entries and habit squares", () => {
    const fixedBoxPx = new RegExp(`(?:^|[\\s"'\\x60:])(?:${"h"}|${"w"}|${"size"})-\\[[0-9.]+px\\]`);
    for (const file of [
      "modules/calendar/EntryCard.tsx",
      "modules/calendar/BigCalendar.tsx",
      "modules/habits/HabitDetails.tsx",
    ]) {
      const content = sourceFiles[file];
      expect(content).toBeDefined();
      expect(content).not.toMatch(fixedBoxPx);
    }
  });

  it("renders badges, labels, and keyboard keys with scalable rem utility classes", () => {
    render(
      <>
        <PriorityBadge priority="urgent" />
        <DueBadge dueAt="2026-12-22T23:59:59.000Z" todayKey="2026-12-22" />
        <LabelPill label={{ name: "Release", color: "#346bf1" }} compact />
        <LabelPill label={{ name: "Docs", color: "#10b981" }} />
        <Badge>Work</Badge>
        <Key>K</Key>
      </>,
    );

    expect(screen.getByText("urgent").className).toContain("text-2xs");
    expect(screen.getByText("Due today").className).toContain("text-2xs");
    expect(screen.getByText("Release").parentElement?.className).toContain("text-2xs");
    expect(screen.getByText("Docs").parentElement?.className).toContain("text-xs");
    expect(screen.getByText("Work").parentElement?.className).toContain("text-2xs");
    expect(screen.getByText("K").className).toContain("text-2xs");
  });

  it("scales calendar narrow-layout threshold when root font size doubles", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(700);
    vi.spyOn(window, "getComputedStyle").mockImplementation(
      () =>
        ({
          fontSize: document.documentElement.style.fontSize === "200%" ? "32px" : "16px",
        }) as CSSStyleDeclaration,
    );

    function Probe() {
      const [ref, isNarrow] = useIsNarrow();
      return (
        <div ref={ref} data-testid="probe">
          {isNarrow ? "narrow" : "wide"}
        </div>
      );
    }

    render(<Probe />);
    expect(readRootFontScale()).toBe(1);
    expect(screen.getByTestId("probe").textContent).toBe("wide");

    document.documentElement.style.fontSize = "200%";
    expect(readRootFontScale()).toBe(2);
    await waitFor(() => {
      expect(screen.getByTestId("probe").textContent).toBe("narrow");
    });
  });
});
