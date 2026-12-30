import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatQuickCaptureMarkdownTable } from "@b4work/contracts/quickParse";
import { describe, expect, it } from "vitest";
import { HELP_COMMANDS } from "../cli-help.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../");

const DOC_FILES = [
  "README.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "AGENTS.md",
  ...listMarkdownFiles("docs"),
  ...listMarkdownFiles("docs/guide"),
];

const CLI_CHECKED_DOCS = [
  "README.md",
  "CONTRIBUTING.md",
  "docs/EMAIL.md",
  "docs/RELEASING.md",
  ...listMarkdownFiles("docs/guide"),
];

const BUILTIN_CLI_COMMANDS = new Set(["help", "version"]);
const VAULT_FRONTMATTER_KEYS = new Set([
  "b4work_id",
  "b4work_labels",
  "b4work_links",
  "b4work_list",
  "b4work_project",
]);
const RUNTIME_DATA_FILENAMES = new Set([
  "apps/web/dist",
  "backup-status.json",
  ".b4work-mirror.json",
  "email-agent.json",
  "update-install.json",
  "daemon.token",
  "email.password",
  "state.sqlite",
  "daemon.log",
  "email-agent.log",
]);

function listMarkdownFiles(relDir: string): string[] {
  const fullDir = join(ROOT, relDir);
  if (!existsSync(fullDir)) return [];
  return readdirSync(fullDir)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => `${relDir}/${name}`);
}

function walkRepoFiles(dir: string, out: string[] = []): string[] {
  const SKIP = new Set(["node_modules", ".git", "dist", ".turbo", ".b4work", "coverage"]);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRepoFiles(full, out);
    } else if (entry.isFile()) {
      out.push(relative(ROOT, full).replace(/\\/g, "/"));
    }
  }
  return out;
}

function stripFencedCodeBlocks(markdown: string): string {
  return markdown.replace(/^(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?^(?:`{3,}|~{3,})[ \t]*$/gm, "");
}

function stripInlineCode(markdown: string): string {
  return markdown.replace(/`[^`\n]+`/g, "");
}

/** GitHub-compatible heading anchor slugs for a Markdown file (handling duplicate `-1`, `-2`). */
function collectHeadingAnchors(markdown: string): Set<string> {
  const cleaned = stripFencedCodeBlocks(markdown);
  const anchors = new Set<string>();
  const counts = new Map<string, number>();

  for (const match of cleaned.matchAll(/^#{1,6}[ \t]+(.+?)[ \t]*#*$/gm)) {
    const raw = (match[1] ?? "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[`*_~]/g, "")
      .trim()
      .toLowerCase();
    const base = raw.replace(/[^\p{L}\p{N}\s_-]+/gu, "").replace(/ /g, "-");
    if (!base) continue;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return anchors;
}

/** Extracts relative targets from Markdown links `[text](target)` and HTML `src`/`srcset`. */
function extractRelativeLinks(markdown: string): string[] {
  const body = stripInlineCode(stripFencedCodeBlocks(markdown));
  const targets: string[] = [];

  for (const match of body.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = match[1]?.trim();
    if (target) targets.push(target);
  }
  for (const match of body.matchAll(/\b(?:src|srcset)="([^"]+)"/g)) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    // `srcset` may contain comma-separated entries with width/density descriptors.
    for (const part of raw.split(",")) {
      const target = part.trim().split(/\s+/)[0];
      if (target) targets.push(target);
    }
  }

  return targets.filter(
    (target) => !/^(?:https?:|mailto:|b4work:|data:)/i.test(target) && !target.startsWith("/"),
  );
}

/** Expands simple `{a,b,c}` brace patterns in doc path references. */
function expandBraces(pattern: string): string[] {
  const match = /^(.*)\{([^}]+)\}(.*)$/.exec(pattern);
  if (!match) return [pattern];
  const [, prefix = "", inner = "", suffix = ""] = match;
  return inner.split(",").flatMap((part) => expandBraces(`${prefix}${part.trim()}${suffix}`));
}

/** Reads every MCP tool name registered in `apps/server/src/mcp/*.ts`. */
function collectMcpToolNames(): Set<string> {
  const mcpDir = join(ROOT, "apps/server/src/mcp");
  const tools = new Set<string>();
  for (const name of readdirSync(mcpDir)) {
    if (!name.endsWith(".ts")) continue;
    const text = readFileSync(join(mcpDir, name), "utf8");
    for (const match of text.matchAll(/\bname:\s*"(b4work_[a-z0-9_]+)"/g)) {
      if (match[1]) tools.add(match[1]);
    }
  }
  return tools;
}

/** Reads every top-level command dispatched by `apps/server/src/cli.ts`. */
function collectCliParserCommands(): Set<string> {
  const cliSource = readFileSync(join(ROOT, "apps/server/src/cli.ts"), "utf8");
  const commands = new Set<string>();
  const appFlagsMatch = /const APP_FLAGS = \{([\s\S]*?)\} satisfies/.exec(cliSource);
  if (appFlagsMatch?.[1]) {
    for (const m of appFlagsMatch[1].matchAll(/^\s{2}([a-z][a-z0-9_-]*):/gm)) {
      if (m[1]) commands.add(m[1]);
    }
  }
  for (const m of cliSource.matchAll(/command === "([a-z][a-z0-9_-]*)"/g)) {
    if (m[1]) commands.add(m[1]);
  }
  return commands;
}

describe("documentation integrity (#13, #68)", () => {
  it("resolves every relative Markdown link, image, and heading anchor across all docs", () => {
    const anchorCache = new Map<string, Set<string>>();
    const readAnchors = (absPath: string) => {
      let cached = anchorCache.get(absPath);
      if (!cached) {
        cached = collectHeadingAnchors(readFileSync(absPath, "utf8"));
        anchorCache.set(absPath, cached);
      }
      return cached;
    };

    const broken: string[] = [];
    for (const relFile of DOC_FILES) {
      const absFile = join(ROOT, relFile);
      const text = readFileSync(absFile, "utf8");
      for (const target of extractRelativeLinks(text)) {
        const [rawPath = "", rawHash = ""] = target.split("#");
        const resolved = rawPath ? resolve(dirname(absFile), rawPath) : absFile;
        if (!existsSync(resolved)) {
          broken.push(`${relFile}: broken link target "${target}"`);
          continue;
        }
        if (rawHash && resolved.endsWith(".md") && statSync(resolved).isFile()) {
          const anchors = readAnchors(resolved);
          const wanted = decodeURIComponent(rawHash).toLowerCase();
          if (!anchors.has(wanted)) {
            broken.push(`${relFile}: missing heading anchor "#${rawHash}" in "${target}"`);
          }
        }
      }
    }

    expect(broken).toEqual([]);
  });

  it("uses only real CLI subcommands in README, guides, and CLI docs", () => {
    const parserCommands = collectCliParserCommands();
    const validCommands = new Set([...HELP_COMMANDS, ...BUILTIN_CLI_COMMANDS]);

    // Every command documented in cli-help.ts must exist in cli.ts too.
    const undocumentedInParser = [...HELP_COMMANDS].filter((cmd) => !parserCommands.has(cmd));
    expect(undocumentedInParser).toEqual([]);

    const unknown: string[] = [];
    const cmdRe = /\bb4work[ \t]+([a-z][a-z0-9-]*)\b/g;

    for (const relFile of CLI_CHECKED_DOCS) {
      const text = readFileSync(join(ROOT, relFile), "utf8");
      for (const match of text.matchAll(cmdRe)) {
        const subcommand = match[1];
        if (!subcommand) continue;
        // Skip prose phrases like "b4work command" or file paths like "b4work.mjs".
        const before = text.slice(Math.max(0, (match.index ?? 0) - 20), match.index ?? 0);
        if (before.endsWith(".") || before.endsWith("/") || before.endsWith("-")) continue;
        if (subcommand === "command" || subcommand === "commands") continue;
        if (!validCommands.has(subcommand) || !parserCommands.has(subcommand)) {
          unknown.push(`${relFile}: unknown CLI subcommand "b4work ${subcommand}"`);
        }
      }
    }

    expect(unknown).toEqual([]);
  });

  it("keeps code file paths and MCP tool names accurate in ARCHITECTURE.md, ROADMAP.md, and docs", () => {
    const repoFiles = walkRepoFiles(ROOT);
    const knownSuffixes = new Set<string>();
    for (const file of repoFiles) {
      const parts = file.split("/");
      for (let i = 0; i < parts.length; i += 1) {
        knownSuffixes.add(parts.slice(i).join("/"));
      }
    }

    const mcpTools = collectMcpToolNames();
    expect(mcpTools.size).toBeGreaterThanOrEqual(15);

    const missingFiles: string[] = [];
    for (const relFile of ["docs/ARCHITECTURE.md", "docs/ROADMAP.md"]) {
      const text = stripFencedCodeBlocks(readFileSync(join(ROOT, relFile), "utf8"));
      for (const match of text.matchAll(/`([^`\n]+)`/g)) {
        const token = match[1]?.trim() ?? "";
        if (!token || token.includes(" ") || /[*<>]/.test(token)) continue;
        const looksLikePath =
          /^(?:apps|packages|scripts|tests|docs|\.github)\//.test(token) ||
          /^[A-Za-z0-9_./-]+\.(?:ts|tsx|mts|mjs|js|css|json|sql|yml|yaml|md|html|svg)$/.test(token);
        if (!looksLikePath) continue;
        if (RUNTIME_DATA_FILENAMES.has(token)) continue;

        for (const candidate of expandBraces(token)) {
          const clean = candidate.replace(/\/+$/, "");
          if (existsSync(join(ROOT, clean)) || knownSuffixes.has(clean)) continue;
          missingFiles.push(`${relFile}: "${token}" (${clean}) does not match a repo file`);
        }
      }
    }
    expect(missingFiles).toEqual([]);

    const missingTools: string[] = [];
    for (const relFile of [
      "docs/ARCHITECTURE.md",
      "docs/ROADMAP.md",
      "README.md",
      ...listMarkdownFiles("docs/guide"),
    ]) {
      const text = stripFencedCodeBlocks(readFileSync(join(ROOT, relFile), "utf8"));
      for (const match of text.matchAll(/`(b4work_[a-z0-9_]+)`/g)) {
        const tool = match[1];
        if (!tool || VAULT_FRONTMATTER_KEYS.has(tool)) continue;
        if (!mcpTools.has(tool)) {
          missingTools.push(`${relFile}: unknown MCP tool "${tool}"`);
        }
      }
    }
    expect(missingTools).toEqual([]);
  });

  it("keeps docs/guide/typing-details.md in sync with QUICK_CAPTURE_SYNTAX", () => {
    const typingDoc = readFileSync(join(ROOT, "docs/guide/typing-details.md"), "utf8");
    const match =
      /<!-- quick-capture-syntax:start -->\n([\s\S]*?)\n<!-- quick-capture-syntax:end -->/.exec(
        typingDoc,
      );
    expect(match?.[1]).toBe(formatQuickCaptureMarkdownTable());
  });

  it("pins every external GitHub Action in .github/workflows/*.yml to a 40-char commit SHA", () => {
    const workflowsDir = join(ROOT, ".github/workflows");
    const unpinned: string[] = [];
    for (const file of readdirSync(workflowsDir)
      .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
      .sort()) {
      const text = readFileSync(join(workflowsDir, file), "utf8");
      for (const match of text.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
        const ref = match[1];
        if (!ref || ref.startsWith("./")) continue;
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$/.test(ref)) {
          unpinned.push(`${file}: ${ref}`);
        }
      }
    }
    expect(unpinned).toEqual([]);
  });
});
