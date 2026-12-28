import { formatQuickCaptureMarkdownTable } from "@b4work/contracts/quickParse";
import aDayWithB4WorkMd from "../../../../docs/guide/a-day-with-b4work.md?raw";
import datesAndRepeatsMd from "../../../../docs/guide/dates-and-repeats.md?raw";
import theWordsMd from "../../../../docs/guide/the-words.md?raw";
import typingDetailsMd from "../../../../docs/guide/typing-details.md?raw";
import whenSomethingIsWrongMd from "../../../../docs/guide/when-something-is-wrong.md?raw";
import workingWithAgentsMd from "../../../../docs/guide/working-with-agents.md?raw";
import yourDataMd from "../../../../docs/guide/your-data.md?raw";
import type { HelpTopicId } from "./sections.ts";

const QUICK_SYNTAX_BLOCK_RE =
  /<!-- quick-capture-syntax:start -->[\s\S]*?<!-- quick-capture-syntax:end -->/;

const NEXT_FOOTER_RE = /\n---\n\nNext: \[[^\]]+\]\([^)]+\)\s*$/;

function prepareGuideMarkdown(raw: string): string {
  return raw.replace(NEXT_FOOTER_RE, "").trimEnd();
}

function injectQuickCaptureTable(raw: string): string {
  const table = formatQuickCaptureMarkdownTable();
  const replaced = raw.replace(
    QUICK_SYNTAX_BLOCK_RE,
    `<!-- quick-capture-syntax:start -->\n${table}\n<!-- quick-capture-syntax:end -->`,
  );
  return prepareGuideMarkdown(replaced);
}

/** Offline Markdown content for every in-app Help topic, bundled at build time from `docs/guide/`. */
export const HELP_TOPIC_MARKDOWN: Record<HelpTopicId, string> = {
  "the-words": prepareGuideMarkdown(theWordsMd),
  "a-day-with-b4work": prepareGuideMarkdown(aDayWithB4WorkMd),
  "dates-and-repeats": prepareGuideMarkdown(datesAndRepeatsMd),
  "typing-details": injectQuickCaptureTable(typingDetailsMd),
  "working-with-agents": prepareGuideMarkdown(workingWithAgentsMd),
  "your-data": prepareGuideMarkdown(yourDataMd),
  "when-something-is-wrong": prepareGuideMarkdown(whenSomethingIsWrongMd),
};
