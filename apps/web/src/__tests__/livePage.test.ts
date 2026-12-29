import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { currentChecklistLine } from "../editor/lists.ts";
import { LivePage } from "../editor/livePage.ts";

const PAGE = `# Opening the second bakery

Some words about **what we want** and a [web site](https://example.com/plan).
We link to [[Recipe ideas]] and to [[Shops|some shops]], and that is it.

- Find a place
- Talk to the landlord
  - About the rent

1. First this
2. Then that

- [x] Ask for three offers
- [ ] Choose the ovens

| What | Euro |
| --- | --: |
| Rent | 1,200 |

> [!TIP] Ask twice
> The second offer is often better.

> A quote

\`\`\`js
const cakes = ["cheese"];

console.log(cakes);
\`\`\`

The end
`;

let open: LivePage[] = [];

function openPage(markdown: string, onChange?: (markdown: string) => void): LivePage {
  const page = new LivePage(markdown, { onChange });
  open.push(page);
  return page;
}

/** Puts the cursor before these words. */
function clickOn(page: LivePage, words: string): void {
  let place: number | undefined;
  page.editor.state.doc.descendants((node, start) => {
    const index = node.isText ? (node.text ?? "").indexOf(words) : -1;
    if (index >= 0) place ??= start + index;
  });
  if (place === undefined) throw new Error(`Not on the page: ${words}`);
  page.editor.commands.setTextSelection(place);
}

beforeEach(() => {
  open = [];
});

afterEach(() => {
  for (const page of open) page.editor.destroy();
  vi.restoreAllMocks();
});

describe("a page in the editor", () => {
  it("starts with the cursor at the end, and without a change", () => {
    const onChange = vi.fn();
    const page = openPage("One\n\nTwo", onChange);

    page.editor.commands.insertContent("!");

    expect(onChange).toHaveBeenCalledExactlyOnceWith("One\n\nTwo!");
    expect(page.markdown).toBe("One\n\nTwo!");
  });

  it("finds the cursor in the Markdown", () => {
    const page = openPage(PAGE);
    const words = [
      "second bakery",
      "words about",
      "we want",
      "site",
      "that is it",
      "place",
      "landlord",
      "the rent",
      "First this",
      "that",
      "three offers",
      "ovens",
      "What",
      "Euro",
      "1,200",
      "twice",
      "offer is",
      "quote",
      "cakes =",
      "console",
      "end",
    ];
    for (const each of words) {
      clickOn(page, each);
      expect(page.markdown.slice(page.place).startsWith(each), each).toBe(true);
    }
    expect(page.markdown).toBe(PAGE);
  });

  it("counts a Windows line break as one character, as a text box does", () => {
    const page = openPage("One\r\n\r\nTwo");

    clickOn(page, "Two");

    expect(page.place).toBe(5);
    page.goToPlace(1);
    expect(page.editor.state.selection.head).toBe(2);
  });

  it("highlights matching search words in a long page and clears the highlight on edit", () => {
    const steps = Array.from({ length: 100 }, (_, i) =>
      i === 96
        ? "Step 97: wind the **cuckoo** clock above the café counter."
        : `Step ${i + 1}: ordinary step.`,
    ).join("\n\n");
    const page = openPage(steps);
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    expect(page.findText("cuckoo cafe")).toBe(true);
    const hits = [...page.editor.view.dom.querySelectorAll(".b4-search-hit")].map(
      (el) => el.textContent,
    );
    expect(hits).toEqual(["cuckoo", "café"]);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });

    // Editing clears the transient highlight
    page.editor.commands.insertContent("!");
    expect(page.editor.view.dom.querySelectorAll(".b4-search-hit")).toHaveLength(0);
  });

  it("finds each place of the text again after going to the Markdown and back", () => {
    const page = openPage(PAGE);
    const { doc } = page.editor.state;
    const places: number[] = [];
    doc.descendants((node, start) => {
      if (!node.isTextblock) return;
      for (let offset = 0; offset <= node.content.size; offset += 1)
        places.push(start + 1 + offset);
    });

    for (const place of places) {
      page.editor.commands.setTextSelection(place);
      page.goToPlace(page.place);
      const { head } = page.editor.state.selection;
      // Next to a link, the cursor can be on either side of its signs
      expect(Math.abs(head - place), doc.textBetween(Math.max(0, place - 8), place)).toBeLessThan(
        2,
      );
    }
  });

  it("goes near a place in the Markdown that has no text", () => {
    const page = openPage(PAGE);
    const wordsAt = (sign: string, offset = 0) => {
      page.goToPlace(PAGE.indexOf(sign) + offset);
      return page.editor.state.selection.$head.parent.textContent;
    };

    expect(wordsAt("# Opening")).toBe("Opening the second bakery");
    expect(wordsAt("- Talk")).toBe("Talk to the landlord");
    expect(wordsAt("- About")).toBe("About the rent");
    expect(wordsAt("- [ ]", 3)).toBe("Choose the ovens");
    expect(wordsAt("https://example.com", 10)).toContain("web site");
    expect(wordsAt("| Rent")).toBe("Rent");
    expect(wordsAt("> [!TIP]")).toContain("Ask twice");
    expect(wordsAt("```js", 4)).toContain("const cakes");
  });

  it("shows another text without touching the rest, and without a change", () => {
    const onChange = vi.fn();
    const page = openPage("# Title\n\nOne\n\nTwo", onChange);
    clickOn(page, "wo");

    page.show("# Title\n\nOne and more\n\nTwo");

    expect(page.editor.state.selection.$head.parent.textContent).toBe("Two");
    expect(page.editor.state.selection.$head.parentOffset).toBe(1);
    expect(onChange).not.toHaveBeenCalled();
    page.editor.commands.insertContent("_");
    expect(onChange).toHaveBeenCalledExactlyOnceWith("# Title\n\nOne and more\n\nT_wo");
  });

  it("keeps the cursor while lines before and after it change", () => {
    const changes = [
      ["- [ ] One\n\nHere we are\n\nLast", "- [x] One\n\nHere we are\n\nLast\n\nAnd more"],
      ["One\n\nHere we are\n\nLast", "One and two\n\nHere we are now\n\nThe last"],
      [
        "- [ ] One\n- [ ] Here we are\n- [ ] Two",
        "- [x] One\n- [x] Here we are\n- [ ] Two\n  - New",
      ],
      [
        "| A | B |\n| --- | --- |\n| Here we are | c |",
        "| A | b |\n| --- | --- |\n| Here we are | C |\n| d |  |",
      ],
      ["> [!TIP]\n> Here we are\n>\n> Two", "> [!NOTE] Title\n> Here we are\n>\n> Three"],
      ["# One\n\nHere we are\n\nTwo", "Here we are\n\nTwo\n\n# One"],
    ] as const;
    for (const [before, after] of changes) {
      const page = openPage(before);
      clickOn(page, "we are");

      page.show(after);

      expect(page.markdown).toBe(after);
      page.editor.commands.insertContent("_");
      expect(page.markdown).toBe(after.replace("we are", "_we are"));
    }
  });

  it("does not undo what came from outside", () => {
    const page = openPage("One");
    page.editor.commands.insertContent(" word");
    page.show("One word\n\nFrom an agent");

    page.editor.commands.undo();

    expect(page.markdown).toBe("One\n\nFrom an agent");
  });

  it("goes to a line, such as the second of two headings with the same words", () => {
    const page = openPage("## Notes\n\nA\n\n## [[Notes]]\n\nB");
    const next = () => {
      const { $head } = page.editor.state.selection;
      return page.editor.state.doc.child($head.index(0) + 1).textContent;
    };

    page.goToLine(5);
    expect(next()).toBe("B");
    page.goToLine(1);
    expect(next()).toBe("A");
  });

  it("puts an item at the end of its line, also when the text went on in the meantime", () => {
    const page = openPage("- [ ] Choose the ovens\n  - [ ] Measure\n- [ ] Order signs");
    clickOn(page, "Choose");
    const line = currentChecklistLine(page.editor.state);
    if (!line) throw new Error("No line");
    expect(line).toMatchObject({ text: "Choose the ovens", hasItem: false });
    const mention = page.mentionAt(line);

    page.editor.commands.insertContent("Then: ");
    clickOn(page, "ovens");
    page.editor.commands.insertContent("two ");

    const id = "1234abcd-0000-4000-8000-000000000000";
    expect(mention.add(id)).toBe(
      `- [ ] Then: Choose the two ovens [Choose the ovens](b4work://item/${id})\n  - [ ] Measure\n- [ ] Order signs`,
    );
    mention.stop();
    clickOn(page, "Choose");
    expect(currentChecklistLine(page.editor.state)).toMatchObject({
      text: "Then: Choose the two ovens",
      hasItem: true,
    });
  });

  it("persists code-block leading indentation edits (2->4 spaces and tabs->spaces)", () => {
    const onChange = vi.fn();
    const page = openPage("```python\ndef f():\n  return 1\n```", onChange);
    clickOn(page, "return 1");
    page.editor.commands.insertContent("  ");
    expect(page.markdown).toBe("```python\ndef f():\n    return 1\n```");
    expect(onChange).toHaveBeenCalledWith("```python\ndef f():\n    return 1\n```");
    // Reloading the saved Markdown keeps the edited indentation
    expect(openPage(page.markdown).markdown).toBe("```python\ndef f():\n    return 1\n```");

    const tabbed = openPage("```go\n\tfmt.Println(1)\n```");
    const { state, view } = tabbed.editor;
    let tabPos = -1;
    state.doc.descendants((node, start) => {
      const idx = node.isText ? (node.text ?? "").indexOf("\t") : -1;
      if (idx >= 0 && tabPos < 0) tabPos = start + idx;
    });
    view.dispatch(state.tr.insertText("  ", tabPos, tabPos + 1));
    expect(tabbed.markdown).toBe("```go\n  fmt.Println(1)\n```");
  });

  it("maps compound position-shifted checklist toggles, syncs markdown without echo loops, and reconciles undo", async () => {
    const id = "2a1ced57-1111-4000-8000-000000000001";
    const onChange = vi.fn();
    const onToggleLinkedItem = vi.fn();
    const page = new LivePage(`Intro\n\n- [ ] Task [Task](b4work://item/${id})`, {
      onChange,
      onToggleLinkedItem,
    });
    open.push(page);

    // 1. Compound transaction: insert text above AND toggle the taskItem in one dispatch
    let taskPos = -1;
    page.editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "taskItem") taskPos = pos;
    });
    const tr = page.editor.state.tr;
    tr.insertText("Expanded ", 1);
    const shiftedPos = tr.mapping.map(taskPos, 1);
    const taskNode = tr.doc.nodeAt(shiftedPos);
    tr.setNodeMarkup(shiftedPos, undefined, { ...taskNode?.attrs, checked: true });
    page.editor.view.dispatch(tr);
    await Promise.resolve();
    expect(onToggleLinkedItem).toHaveBeenCalledExactlyOnceWith(id, true);
    expect(page.markdown).toBe(`Expanded Intro\n\n- [x] Task [Task](b4work://item/${id})`);

    // 2. ProseMirror undo reconciles the linked item toggle and keeps live.markdown in sync
    onToggleLinkedItem.mockClear();
    page.editor.commands.undo();
    await Promise.resolve();
    expect(onToggleLinkedItem).toHaveBeenCalledExactlyOnceWith(id, false);
    expect(page.markdown).toBe(`Intro\n\n- [ ] Task [Task](b4work://item/${id})`);

    // 3. Authoritative itemSync (editable) updates live.markdown + onChange WITHOUT firing onToggleLinkedItem
    onChange.mockClear();
    onToggleLinkedItem.mockClear();
    const doneMap = new Map([[id, { completedAt: "2026-12-22T10:00:00.000Z" }]]);
    expect(page.syncLinkedCheckboxes(doneMap, { persist: true })).toBe(true);
    await Promise.resolve();
    expect(page.markdown).toBe(`Intro\n\n- [x] Task [Task](b4work://item/${id})`);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(
      `Intro\n\n- [x] Task [Task](b4work://item/${id})`,
    );
    expect(onToggleLinkedItem).not.toHaveBeenCalled();

    // 4. Authoritative itemSync (readOnly / persist: false) still keeps live.markdown synced without onChange
    onChange.mockClear();
    const openMap = new Map([[id, { completedAt: null }]]);
    expect(page.syncLinkedCheckboxes(openMap, { persist: false })).toBe(true);
    await Promise.resolve();
    expect(page.markdown).toBe(`Intro\n\n- [ ] Task [Task](b4work://item/${id})`);
    expect(onChange).not.toHaveBeenCalled();
    expect(onToggleLinkedItem).not.toHaveBeenCalled();
  });
});
