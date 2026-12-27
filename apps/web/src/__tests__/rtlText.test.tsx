import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageEditor } from "../editor/PageEditor.tsx";
import { RawMarkdownRecovery } from "../editor/RawMarkdownRecovery.tsx";
import { markdownToSafePreviewHtml } from "../lib/markdown.ts";
import { pushToast, ToastProvider } from "../lib/toast.tsx";
import { AutoGrowTextarea } from "../ui/AutoGrowTextarea.tsx";
import { Bidi, BidiSentence, hasRtlOrBidi } from "../ui/BidiText.tsx";
import { Dialog } from "../ui/Dialog.tsx";
import { ParentBadge, WaitingBadge } from "../ui/ItemBadges.tsx";
import { ItemRow } from "../ui/ItemRow.tsx";
import { LabelPill } from "../ui/LabelPill.tsx";
import { SavedInput } from "../ui/SavedInput.tsx";
import { SearchField } from "../ui/SearchField.tsx";
import { makeItem, show, TODAY } from "./fixtures.tsx";

const HEBREW_MIXED = "לתקן את האופניים של Sam (גלגל אחורי).";
const ARABIC_TITLE = "تحديث الصفحة الرئيسية (v2).";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("BidiText helpers (#83)", () => {
  it("detects RTL scripts and explicit bidi control characters without matching plain LTR", () => {
    expect(hasRtlOrBidi("Buy milk (2 liters).")).toBe(false);
    expect(hasRtlOrBidi("Café naïve 123")).toBe(false);
    expect(hasRtlOrBidi(HEBREW_MIXED)).toBe(true);
    expect(hasRtlOrBidi(ARABIC_TITLE)).toBe(true);
    expect(hasRtlOrBidi("hello \u202E dlrow")).toBe(true);
  });

  it("wraps RTL embedded text in <bdi> while leaving pure LTR text unwrapped", () => {
    const { container, rerender } = render(
      <p>
        Waiting: <Bidi className="b4-bidi">Mr. Kim: sends the numbers</Bidi>
      </p>,
    );
    expect(container.querySelector("bdi")).toBeNull();
    expect(screen.getByText("Waiting: Mr. Kim: sends the numbers")).toBeTruthy();

    rerender(
      <p>
        Waiting: <Bidi className="b4-bidi">דני: שולח את המספרים (v2).</Bidi>
      </p>,
    );
    const bdi = container.querySelector("bdi");
    expect(bdi).not.toBeNull();
    expect(bdi?.className).toContain("b4-bidi");
    expect(bdi?.textContent).toBe("דני: שולח את המספרים (v2).");
  });

  it("isolates RTL quoted titles and unquoted RTL names in English sentences", () => {
    const cases: Array<{ input: string; expectedBdi: string[] }> = [
      {
        input: 'Moved "Buy milk" to Home',
        expectedBdi: [],
      },
      {
        input: `Moved "${HEBREW_MIXED}" to Home`,
        expectedBdi: [HEBREW_MIXED],
      },
      {
        input: `Archived “${ARABIC_TITLE}”`,
        expectedBdi: [ARABIC_TITLE],
      },
      {
        input: `Moved "${HEBREW_MIXED}" to בית (Home)`,
        expectedBdi: [HEBREW_MIXED, "בית (Home)"],
      },
      {
        input: "Archived it because בית has no canceled status.",
        expectedBdi: ["בית"],
      },
      {
        input: `Added "${ARABIC_TITLE}" to البيت, but the filters hide it.`,
        expectedBdi: [ARABIC_TITLE, "البيت"],
      },
      {
        input: "There is already a label in בית, עבודה, and משרד.",
        expectedBdi: ["בית", "עבודה", "משרד"],
      },
    ];

    for (const { input, expectedBdi } of cases) {
      const { container, unmount } = render(
        <span>
          <BidiSentence text={input} />
        </span>,
      );
      expect(container.textContent).toBe(input);
      const isolated = [...container.querySelectorAll("bdi")].map((el) => el.textContent);
      expect(isolated).toEqual(expectedBdi);
      unmount();
    }
  });
});

describe("displayed user text and UI chrome (#83)", () => {
  it("applies b4-bidi on ItemRow titles and isolates RTL titles after titlePrefix", () => {
    const hebrewItem = makeItem(HEBREW_MIXED);
    const { container, rerender } = render(
      <ItemRow item={hebrewItem} onToggleDone={() => {}} onOpen={() => {}} badges={null} />,
    );
    const titleBtn = container.querySelector("button span.b4-bidi");
    expect(titleBtn?.textContent).toBe(HEBREW_MIXED);

    rerender(
      <ItemRow
        item={hebrewItem}
        titlePrefix="Ask again:"
        onToggleDone={() => {}}
        onOpen={() => {}}
        badges={null}
      />,
    );
    const bdi = container.querySelector("bdi.b4-bidi");
    expect(bdi?.textContent).toBe(HEBREW_MIXED);
  });

  it("isolates RTL text in WaitingBadge, ParentBadge, and applies b4-bidi on LabelPill", () => {
    const { container } = render(
      <div>
        <WaitingBadge waitingOn="other" note="דני: שולח את המספרים." />
        <ParentBadge
          item={{
            parentId: "parent-1",
            parentTitle: ARABIC_TITLE,
          }}
        />
        <LabelPill label={{ name: "דחוף!", color: "#e5484d" }} />
      </div>,
    );

    const bdis = [...container.querySelectorAll("bdi.b4-bidi")].map((el) => el.textContent);
    expect(bdis).toEqual(["דני: שולח את המספרים.", ARABIC_TITLE]);
    const pill = container.querySelector("span.b4-bidi");
    expect(pill?.textContent).toBe("דחוף!");
  });

  it("wraps RTL titles in <bdi> inside toasts and confirmation dialogs", () => {
    const { container } = render(
      <ToastProvider>
        <Dialog title={`Restore "${HEBREW_MIXED}"?`} onClose={() => {}}>
          Body
        </Dialog>
      </ToastProvider>,
    );
    act(() => {
      pushToast({ tone: "info", message: `Moved "${HEBREW_MIXED}" to בית` });
    });

    const headingBdi = container.querySelector("h2 bdi");
    expect(headingBdi?.textContent).toBe(HEBREW_MIXED);

    const status = screen.getByRole("status");
    const toastBdis = [...status.querySelectorAll("bdi")].map((el) => el.textContent);
    expect(toastBdis).toEqual([HEBREW_MIXED, "בית"]);
    expect(status.textContent).toContain(`Moved "${HEBREW_MIXED}" to בית`);
  });
});

describe("text input auto-direction (#83)", () => {
  it("sets dir=auto on user-text inputs and keeps URL/LTR overrides LTR", () => {
    render(
      <div>
        <AutoGrowTextarea aria-label="Item title" value="" onChange={() => {}} />
        <SavedInput aria-label="Space name" value="" onSave={async () => {}} />
        <SavedInput aria-label="Website" type="url" value="" onSave={async () => {}} />
        <SavedInput aria-label="Project folder" dir="ltr" value="" onSave={async () => {}} />
        <SearchField label="Filter items" value="" onChange={() => {}} />
        <RawMarkdownRecovery
          label="Broken page"
          value=""
          onSave={async () => {}}
          onRetry={() => {}}
        />
      </div>,
    );

    expect(screen.getByLabelText("Item title").getAttribute("dir")).toBe("auto");
    expect(screen.getByLabelText("Space name").getAttribute("dir")).toBe("auto");
    expect(screen.getByLabelText("Website").getAttribute("dir")).toBe("ltr");
    expect(screen.getByLabelText("Project folder").getAttribute("dir")).toBe("ltr");
    expect(screen.getByLabelText("Filter items").getAttribute("dir")).toBe("auto");
    const recovery = screen.getByLabelText("Broken page, as Markdown");
    expect(recovery.getAttribute("dir")).toBe("auto");
    expect(recovery.className).toContain("b4-bidi");
  });
});

describe("Markdown preview and TipTap editor block auto-direction (#83)", () => {
  const rtlMarkdown = [
    "# כותרת ראשית",
    "",
    HEBREW_MIXED,
    "",
    "- פריט ראשון",
    "- פריט שני",
    "",
    "1. שלב ראשון",
    "2. שלב שני",
    "",
    "- [ ] משימה לבדיקה",
    "- [x] הושלם",
    "",
    "> ציטוט בעברית עם Sam באמצע.",
    "",
    "> [!NOTE] הערה חשובה",
    "> תוכן בעברית בתוך תיבה.",
    "",
    "| עמודה א | עמודה ב |",
    "| --- | --- |",
    "| ערך 1 | ערך 2 |",
    "",
    "```ts",
    "const x = 1;",
    "```",
  ].join("\n");

  it("sets dir=auto on top-level rendered Markdown blocks without nested dir=auto breaking containers", () => {
    const box = document.createElement("div");
    box.innerHTML = markdownToSafePreviewHtml(rtlMarkdown, { interactiveChecklists: true });

    expect(box.querySelector("h1")?.getAttribute("dir")).toBe("auto");
    expect(box.querySelector(":scope > p")?.getAttribute("dir")).toBe("auto");
    const lists = [...box.querySelectorAll(":scope > ul, :scope > ol")];
    expect(lists.length).toBe(3);
    for (const list of lists) {
      expect(list.getAttribute("dir")).toBe("auto");
      // Children must NOT have dir="auto", otherwise HTML5 skips them when resolving the list's own dir="auto"
      expect(list.querySelector("[dir]")).toBeNull();
    }

    const quote = box.querySelector(":scope > blockquote");
    expect(quote?.getAttribute("dir")).toBe("auto");
    expect(quote?.querySelector("[dir]")).toBeNull();

    const callout = box.querySelector(":scope > div[data-callout]");
    expect(callout?.getAttribute("dir")).toBe("auto");
    expect(callout?.querySelector("[dir]")).toBeNull();

    const tableWrapper = box.querySelector(":scope > .tableWrapper");
    expect(tableWrapper?.getAttribute("dir")).toBe("auto");
    expect(tableWrapper?.querySelector("[dir]")).toBeNull();

    // Code blocks stay LTR
    expect(box.querySelector("pre")?.getAttribute("dir")).toBeNull();
  });

  it("applies dir=auto to top-level blocks in TipTap PageEditor without nested dir=auto", () => {
    const { container } = show(
      <PageEditor label="Notes" todayKey={TODAY} value={rtlMarkdown} onChange={() => {}} />,
    );
    const editorRoot = container.querySelector(".ProseMirror");
    expect(editorRoot).not.toBeNull();

    expect(editorRoot?.querySelector(":scope > h1")?.getAttribute("dir")).toBe("auto");
    expect(editorRoot?.querySelector(":scope > p")?.getAttribute("dir")).toBe("auto");
    expect(
      editorRoot?.querySelector(':scope > ul:not([data-type="taskList"])')?.getAttribute("dir"),
    ).toBe("auto");
    expect(editorRoot?.querySelector(":scope > ol")?.getAttribute("dir")).toBe("auto");
    expect(
      editorRoot?.querySelector(':scope > ul[data-type="taskList"]')?.getAttribute("dir"),
    ).toBe("auto");

    const quote = editorRoot?.querySelector(":scope > blockquote");
    expect(quote?.getAttribute("dir")).toBe("auto");
    expect(quote?.querySelector("[dir]")).toBeNull();

    const callout = editorRoot?.querySelector(":scope > div[data-callout]");
    expect(callout?.getAttribute("dir")).toBe("auto");
    expect(callout?.querySelector("[dir]")).toBeNull();

    const tableWrapper = editorRoot?.querySelector(":scope > .tableWrapper");
    expect(tableWrapper?.getAttribute("dir")).toBe("auto");
    expect(tableWrapper?.querySelector("[dir]")).toBeNull();

    // Code blocks stay LTR
    expect(editorRoot?.querySelector(":scope > pre")?.getAttribute("dir")).toBeNull();
  });
});
