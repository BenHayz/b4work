import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageEditor, type PageEditorProps } from "../editor/PageEditor.tsx";
import { useEditableText } from "../editor/useEditableText.tsx";
import { api } from "../lib/api.ts";
import { makePage, show, TODAY } from "./fixtures.tsx";
import { clickAfter, clickBefore, press, select, type } from "./openPages.ts";

const changed = vi.fn();

/** A screen that keeps the text of a page, and that can get another text from outside. */
function Screen({ start, ...props }: Partial<PageEditorProps> & { start: string }) {
  const [text, setText] = useState(start);
  return (
    <>
      <button type="button" onClick={() => setText("One\n\nTwo\n\nFrom an agent")}>
        Changed by an agent
      </button>
      <PageEditor
        label="Page"
        todayKey={TODAY}
        value={text}
        onChange={(markdown) => {
          changed(markdown);
          setText(markdown);
        }}
        {...props}
      />
    </>
  );
}

const open = (start = "", props: Partial<PageEditorProps> = {}) =>
  show(<Screen start={start} {...props} />);

const formatted = () => screen.getByRole("textbox", { name: "Page" });
const asMarkdown = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: /as Markdown/ });
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const write = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

/** Does something with the text, as the helpers for open pages do. */
function inText(change: (page: { editor: Editor }) => void): void {
  act(() => change(formatted() as HTMLElement & { editor: Editor }));
}

/** Writes at the cursor. The lists for "/" and "[[" only open while the text has the keyboard. */
async function typeInText(text: string) {
  inText(({ editor }) => editor.commands.focus());
  await waitFor(() => expect(document.activeElement).toBe(formatted()));
  inText((page) => type(page, text));
}

const pickFrom = (menu: string, entry: string) => {
  click(menu);
  fireEvent.click(within(screen.getByRole("menu")).getByText(entry));
};
const options = () => screen.getAllByRole("option").map((option) => option.textContent);
const pickedOption = () => screen.getByRole("option", { selected: true }).textContent;

beforeEach(() => {
  changed.mockReset();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the page editor", () => {
  it("changes nothing by itself, and only what someone changes", () => {
    open("Title\n=====\n\n* One\n* Two");
    expect(changed).not.toHaveBeenCalled();

    inText((page) => clickAfter(page, "Two"));
    inText((page) => type(page, "!"));

    expect(changed).toHaveBeenCalledExactlyOnceWith("Title\n=====\n\n* One\n* Two!");
  });

  it("shows a text from outside, and goes on from there", () => {
    open("One\n\nTwo");
    inText((page) => clickAfter(page, "One"));

    click("Changed by an agent");

    expect(formatted().textContent).toContain("From an agent");
    expect(changed).not.toHaveBeenCalled();
    inText((page) => type(page, "!"));
    expect(changed).toHaveBeenLastCalledWith("One!\n\nTwo\n\nFrom an agent");
  });

  it("also shows the Markdown, at the same place, and does so again the next time", () => {
    const onSave = vi.fn();
    open("# Costs\n\nThe **rent** and the ovens", { onSave });
    inText((page) => clickBefore(page, "ovens"));

    click("Markdown");

    expect(asMarkdown().value).toBe("# Costs\n\nThe **rent** and the ovens");
    expect(asMarkdown().value.slice(asMarkdown().selectionStart)).toBe("ovens");
    fireEvent.change(asMarkdown(), { target: { value: "# Costs\n\nThe **rent** for March" } });
    expect(changed).toHaveBeenLastCalledWith("# Costs\n\nThe **rent** for March");
    fireEvent.keyDown(asMarkdown(), { key: "s", ctrlKey: true });
    expect(onSave).toHaveBeenCalledOnce();
    // Non-Latin layout (Russian Ctrl+ы on KeyS) also saves
    fireEvent.keyDown(asMarkdown(), { key: "ы", code: "KeyS", ctrlKey: true });
    expect(onSave).toHaveBeenCalledTimes(2);

    cleanup();
    open("# Costs\n\nThe **rent** for March");
    const place = asMarkdown().value.indexOf("March");
    asMarkdown().setSelectionRange(place, place);
    click("Markdown");
    expect(formatted().querySelector("strong")?.textContent).toBe("rent");
    inText((page) => type(page, "next "));
    expect(changed).toHaveBeenLastCalledWith("# Costs\n\nThe **rent** for next March");
  });

  it("saves with the keyboard", () => {
    const onSave = vi.fn();
    open("One", { onSave });
    inText((page) => press(page, "Ctrl+s"));
    expect(onSave).toHaveBeenCalledOnce();
  });

  it("ticks a checkbox with a click", () => {
    open("- [ ] Ask the landlord\n- [x] Find a place");
    expect(screen.getByText("1 of 2 done")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Ask the landlord" }));
    expect(changed).toHaveBeenCalledExactlyOnceWith("- [x] Ask the landlord\n- [x] Find a place");
    expect(screen.getByText("2 of 2 done")).toBeTruthy();
  });

  it("marks links to pages that do not exist", () => {
    open("[[Recipes]] and [[Shops#Bern]]", { missingPages: ["shops"] });
    const missing = [...formatted().querySelectorAll("a")].filter((link) => link.title);
    expect(missing.map((link) => [link.textContent, link.title])).toEqual([
      ["Shops#Bern", "This page does not exist yet"],
    ]);
  });

  it("only shows the text when nobody may change it", () => {
    open("One", { readOnly: true });
    expect(formatted().contentEditable).toBe("false");
    expect(screen.queryByRole("toolbar")).toBeNull();
  });
});

describe("the toolbar", () => {
  it("shows what the text at the cursor is, and what is not possible there", () => {
    open("## Costs\n\nThe **rent**\n\n| What |\n| --- |\n| Ovens |\n\n```\ncode\n```");
    const isPressed = (name: RegExp) => button(name).getAttribute("aria-pressed") === "true";

    inText((page) => clickAfter(page, "Cos"));
    expect(button("Text style: Heading 2")).toBeTruthy();
    expect(isPressed(/^Bold/)).toBe(false);

    inText((page) => clickAfter(page, "ren"));
    expect(button("Text style: Text")).toBeTruthy();
    expect(isPressed(/^Bold/)).toBe(true);
    expect(screen.queryByRole("button", { name: "Table" })).toBeNull();

    inText((page) => clickAfter(page, "Ov"));
    expect(button("Bullets").disabled).toBe(true);
    pickFrom("Table", "Add row below");
    expect(changed).toHaveBeenLastCalledWith(expect.stringContaining("| Ovens |\n|  |"));

    inText((page) => clickAfter(page, "cod"));
    expect(button(/^Bold/).disabled).toBe(true);
    expect(button("Insert").disabled).toBe(true);
  });

  it("formats the text at the cursor", () => {
    open("The rent");
    inText((page) => select(page, "rent"));
    click(/^Bold/);
    expect(changed).toHaveBeenLastCalledWith("The **rent**");
    pickFrom("Text style: Text", "Heading 1");
    expect(changed).toHaveBeenLastCalledWith("# The **rent**");
    pickFrom("Text style: Heading 1", "Text");
    click("Checklist");
    expect(changed).toHaveBeenLastCalledWith("- [ ] The **rent**");
  });

  it("adds to the end of the page before someone clicked anywhere", () => {
    open("One\n\nTwo");
    pickFrom("Insert", "Today's date");
    expect(changed).toHaveBeenLastCalledWith("One\n\nTwoTue, Dec 22");
  });

  it("adds a template, with those of someone's own first", () => {
    open("", { templates: [{ name: "Shift plan", contentMd: "# Shift plan\n\n- [ ] Morning" }] });
    pickFrom("Insert", "Shift plan");
    expect(changed).toHaveBeenLastCalledWith("# Shift plan\n\n- [ ] Morning");
  });

  it("is one stop for the Tab key, and has the arrow keys for the rest", () => {
    open("One");
    const toolbar = screen.getByRole("toolbar", { name: "Formatting" });
    const stops = () =>
      within(toolbar)
        .getAllByRole("button")
        .filter((each) => each.tabIndex === 0);
    expect(stops()).toEqual([button("Text style: Text")]);

    button("Text style: Text").focus();
    fireEvent.keyDown(button("Text style: Text"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(button(/^Bold/));
    expect(stops()).toEqual([button(/^Bold/)]);
    fireEvent.keyDown(button(/^Bold/), { key: "End" });
    expect(document.activeElement).toBe(button("Markdown"));
  });

  it("skips hidden responsive toolbar buttons (Strikethrough/Code) during roving arrow navigation", () => {
    open("One");
    const italic = button(/^Italic/);
    const strike = button("Strikethrough");
    const code = button(/^Code/);
    const link = button("Link");

    // Simulate narrow container / Item Notes hiding @max-md:hidden rare buttons
    strike.style.display = "none";
    code.style.display = "none";

    italic.focus();
    fireEvent.keyDown(italic, { key: "ArrowRight" });
    expect(document.activeElement).toBe(link);
    expect(strike.tabIndex).toBe(-1);
    expect(code.tabIndex).toBe(-1);

    fireEvent.keyDown(link, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(italic);
  });

  it("makes an item of the line, and puts it there", async () => {
    let finish = (_id: string) => {};
    const saved = vi.fn();
    const onMakeItem: PageEditorProps["onMakeItem"] = async (_text, addMention) => {
      const id = await new Promise<string>((resolve) => {
        finish = resolve;
      });
      saved(addMention(id));
    };
    const makeItem = vi.fn(onMakeItem);
    open("Costs\n\n- [ ] Order the ovens\n- [ ] Paint", { onMakeItem: makeItem });
    inText((page) => clickAfter(page, "Costs"));
    expect(screen.queryByRole("button", { name: "Make an item" })).toBeNull();
    inText((page) => clickAfter(page, "Order"));

    click("Make an item");
    expect(makeItem).toHaveBeenCalledExactlyOnceWith("Order the ovens", expect.any(Function));
    // Someone goes on writing while the item is made
    inText((page) => type(page, " all"));
    await act(async () => finish("1234abcd-0000-4000-8000-000000000000"));

    const text =
      "Costs\n\n- [ ] Order all the ovens [Order the ovens](b4work://item/1234abcd-0000-4000-8000-000000000000)\n- [ ] Paint";
    expect(saved).toHaveBeenCalledExactlyOnceWith(text);
    expect(changed).toHaveBeenLastCalledWith(text);
    expect(screen.queryByRole("button", { name: "Make an item" })).toBeNull();
  });
});

describe("the dialogs", () => {
  it("link the selected words, but not to something that is no address", async () => {
    open("The new menu");
    inText((page) => select(page, "new menu"));
    click("Link");
    const dialog = screen.getByRole("dialog", { name: "Add a link" });
    expect(within(dialog).queryByLabelText("Text")).toBeNull();

    write("Address", "javascript:alert(1)");
    click("Save");
    expect(screen.getByRole("alert").textContent).toBe(
      "This is not an address that a link can open.",
    );
    write("Address", "example.com/menu");
    expect(screen.queryByRole("alert")).toBeNull();
    click("Save");

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(changed).toHaveBeenCalledExactlyOnceWith("The [new menu](https://example.com/menu)");
  });

  it("change a link, or take it away", async () => {
    open("The [menu](https://example.com/menu)");
    inText((page) => clickAfter(page, "me"));
    click("Link");
    expect(screen.getByLabelText<HTMLInputElement>("Address").value).toBe(
      "https://example.com/menu",
    );
    write("Text", "new menu");
    click("Save");
    expect(changed).toHaveBeenLastCalledWith("The [new menu](https://example.com/menu)");

    inText((page) => clickAfter(page, "new"));
    click("Link");
    click("Remove link");
    expect(changed).toHaveBeenLastCalledWith("The new menu");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("add a picture with a web address", () => {
    open("Plan: ");
    pickFrom("Insert", "Picture...");
    write("Or its address on the web", "plan");
    click("Save");
    expect(screen.getByRole("alert").textContent).toContain("A picture needs a web address");
    write("Or its address on the web", "https://example.com/plan.png");
    write("What it shows, for people who cannot see it", "The kitchen");
    click("Save");
    expect(changed).toHaveBeenCalledExactlyOnceWith(
      "Plan: ![The kitchen](https://example.com/plan.png)",
    );
  });
});

describe("the list for /", () => {
  it("finds what goes into a page by name or by other words for it", async () => {
    open();
    await typeInText("/");
    expect(screen.getByRole("listbox", { name: "Insert" })).toBeTruthy();
    expect(options()).toContain("Heading 1");
    expect(options()).not.toContain("Callout: Tip");

    await typeInText("tip");
    expect(options()).toEqual(["Callout: Tip"]);
    inText((page) => press(page, "Enter"));

    expect(changed).toHaveBeenLastCalledWith("> [!TIP]");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("says which option the arrow keys picked", async () => {
    open();
    await typeInText("/head");
    expect(options()).toEqual(["Heading 1", "Heading 2", "Heading 3"]);
    const active = () =>
      document.getElementById(formatted().getAttribute("aria-activedescendant") ?? "");
    expect(active()?.textContent).toBe("Heading 1");
    inText((page) => press(page, "ArrowUp"));
    expect(active()?.textContent).toBe("Heading 3");
    inText((page) => press(page, "ArrowUp"));
    expect(pickedOption()).toBe("Heading 2");
    inText((page) => press(page, "Tab"));
    await typeInText("Costs");
    expect(changed).toHaveBeenLastCalledWith("## Costs");
  });

  it("stays closed after Escape, and in the middle of a word", async () => {
    open();
    await typeInText("/tab");
    inText((page) => press(page, "Escape"));
    expect(screen.queryByRole("listbox")).toBeNull();
    await typeInText("le and/or");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(changed).toHaveBeenLastCalledWith("/table and/or");
  });

  it("only offers what fits into a table while the cursor is in one", async () => {
    open("| What |\n| --- |\n| Ovens |");
    inText((page) => clickAfter(page, "Ovens"));
    await typeInText(" /");
    expect(options()).toEqual(["Picture...", "File...", "Today's date"]);
  });
});

describe("the list for [[", () => {
  const pages = ["Our recipes", "Recipe ideas", "Recipe [old]", "Shops", "This page"].map((title) =>
    makePage(title, { spaceId: title === "Our recipes" ? "bakery" : "personal" }),
  );
  const onOpenPage = vi.fn();

  beforeEach(() => {
    vi.spyOn(api, "listPages").mockImplementation(async (filter) => {
      const term = (filter?.titleContains ?? filter?.q ?? "").toLowerCase();
      return {
        pages: pages.filter((page) => page.title.toLowerCase().includes(term)),
      };
    });
  });

  it("offers pages, the best one first, and links the one that someone picks", async () => {
    open("See ", { onOpenPage, pageId: "This page", spaceId: "bakery" });
    await typeInText("[[recipe");
    await screen.findByRole("option", { name: "Recipe ideas" });
    // A page cannot be linked when its title has signs in it that mean something in a link
    expect(options()).toEqual(["Recipe ideas", "Our recipes", "Link to a new page “recipe”"]);

    fireEvent.click(screen.getByRole("option", { name: "Our recipes" }));

    expect(changed).toHaveBeenLastCalledWith("See [[Our recipes]]");
  });

  it("links to a page that does not exist yet", async () => {
    open("See ", { onOpenPage });
    await typeInText("[[Bakeries");
    await screen.findByRole("option", { name: "Link to a new page “Bakeries”" });
    inText((page) => press(page, "Enter"));
    inText((page) => type(page, "first"));
    expect(changed).toHaveBeenLastCalledWith("See [[Bakeries]] first");
  });

  it("does not offer the page itself", async () => {
    open("", { onOpenPage, pageId: "This page" });
    await typeInText("[[");
    expect(screen.getByText("Type the title of a page")).toBeTruthy();
    await screen.findByRole("option", { name: "Shops" });
    expect(options()).not.toContain("This page");
  });

  it("opens from the menu too, and not where pages cannot open", async () => {
    open("", { onOpenPage });
    pickFrom("Insert", "Link to a page");
    await screen.findByRole("option", { name: "Shops" });
    cleanup();

    open("");
    await typeInText("[[");
    expect(screen.queryByRole("listbox")).toBeNull();
    click("Insert");
    expect(screen.queryByRole("menuitem", { name: "Link to a page" })).toBeNull();
  });
});

describe("find and replace (#149)", () => {
  it("opens on Ctrl+F, steps matches, respects capital letters, replaces one or all, and undoes Replace all in one step", () => {
    const start =
      "Beekeeper notes: the beekeeper checks every **beekeeper** hive, and another beekeeper agrees.";
    open(start);
    inText((page) => clickBefore(page, "Beekeeper"));

    fireEvent.keyDown(formatted(), { key: "f", ctrlKey: true });
    const bar = screen.getByRole("search", { name: "Find and replace" });
    const findInput = within(bar).getByRole<HTMLInputElement>("searchbox", { name: "Find" });
    const replaceInput = within(bar).getByRole<HTMLInputElement>("textbox", {
      name: "Replace with",
    });
    expect(document.activeElement).toBe(findInput);

    // Case-insensitive by default: matches "Beekeeper" + 3 "beekeeper"
    fireEvent.change(findInput, { target: { value: "beekeeper" } });
    expect(within(bar).getByText("1 of 4")).toBeTruthy();
    expect(formatted().querySelectorAll(".b4-find-match")).toHaveLength(4);
    expect(formatted().querySelector(".b4-find-match-current")?.textContent).toBe("Beekeeper");

    // Next / Previous cycle matches cleanly
    fireEvent.keyDown(findInput, { key: "Enter" });
    expect(within(bar).getByText("2 of 4")).toBeTruthy();
    expect(formatted().querySelector(".b4-find-match-current")?.textContent).toBe("beekeeper");
    fireEvent.keyDown(findInput, { key: "Enter", shiftKey: true });
    expect(within(bar).getByText("1 of 4")).toBeTruthy();

    // Match capital letters excludes "Beekeeper" so sentence-initial capitals stay untouched
    const matchCaseBtn = within(bar).getByRole("button", { name: "Match capital letters" });
    fireEvent.click(matchCaseBtn);
    expect(matchCaseBtn.getAttribute("aria-pressed")).toBe("true");
    expect(within(bar).getByText("1 of 3")).toBeTruthy();

    // Replace all replaces all 3 lowercase matches in ONE undo step and reports "3 replaced"
    fireEvent.change(replaceInput, { target: { value: "bee keeper" } });
    const replaceAllBtn = within(bar).getByRole("button", { name: "Replace all" });
    fireEvent.click(replaceAllBtn);
    expect(within(bar).getByText("3 replaced")).toBeTruthy();
    expect(within(bar).getByText("No matches")).toBeTruthy();
    expect(changed).toHaveBeenLastCalledWith(
      "Beekeeper notes: the bee keeper checks every **bee keeper** hive, and another bee keeper agrees.",
    );

    // Single Ctrl+Z right from the Replace all button undoes all 3 replacements at once
    fireEvent.keyDown(replaceAllBtn, { key: "z", ctrlKey: true });
    expect(changed).toHaveBeenLastCalledWith(start);
    expect(within(bar).getByText("1 of 3")).toBeTruthy();

    // Single Replace replaces only the active match and advances
    fireEvent.click(within(bar).getByRole("button", { name: "Replace" }));
    expect(within(bar).getByText("1 replaced")).toBeTruthy();
    expect(within(bar).getByText("1 of 2")).toBeTruthy();
    expect(changed).toHaveBeenLastCalledWith(
      "Beekeeper notes: the bee keeper checks every **beekeeper** hive, and another beekeeper agrees.",
    );

    // Escape closes the bar and returns focus to the editor
    fireEvent.keyDown(findInput, { key: "Escape" });
    expect(screen.queryByRole("search", { name: "Find and replace" })).toBeNull();
    expect(document.activeElement).toBe(formatted());
  });

  it("works in Markdown mode with case matching, Replace all count, and single-step Ctrl+Z undo", () => {
    window.localStorage.setItem("b4-edit-markdown", "true");
    const twelve = Array.from({ length: 12 }, (_, i) => `Line ${i + 1}: beekeeper`).join("\n");
    const start = `Beekeeper intro\n${twelve}`;
    open(start);

    fireEvent.keyDown(asMarkdown(), { key: "f", ctrlKey: true });
    const bar = screen.getByRole("search", { name: "Find and replace" });
    fireEvent.change(within(bar).getByRole("searchbox", { name: "Find" }), {
      target: { value: "beekeeper" },
    });
    expect(within(bar).getByText("1 of 13")).toBeTruthy();

    fireEvent.click(within(bar).getByRole("button", { name: "Match capital letters" }));
    expect(within(bar).getByText("1 of 12")).toBeTruthy();

    fireEvent.change(within(bar).getByRole("textbox", { name: "Replace with" }), {
      target: { value: "bee keeper" },
    });
    fireEvent.click(within(bar).getByRole("button", { name: "Replace all" }));
    expect(within(bar).getByText("12 replaced")).toBeTruthy();
    expect(asMarkdown().value).toContain("Beekeeper intro");
    expect(asMarkdown().value).not.toContain(": beekeeper");

    // Undo from textarea restores all 12 in one step
    fireEvent.keyDown(asMarkdown(), { key: "z", ctrlKey: true });
    expect(asMarkdown().value).toBe(start);
  });

  it("closes only Find & replace on Escape inside item notes without leaving edit mode", async () => {
    function NotesHost() {
      const [value, setValue] = useState("One beekeeper and two beekeeper");
      const { text, tools } = useEditableText({
        label: "Notes",
        value,
        onChange: setValue,
        placeholder: "Add notes…",
        startLabel: "Add notes",
        editLabel: "Edit notes",
        todayKey: TODAY,
      });
      return (
        <div>
          {tools}
          {text}
        </div>
      );
    }

    show(<NotesHost />);
    fireEvent.click(screen.getByRole("button", { name: "Edit notes" }));
    const notesBox = await screen.findByRole("textbox", { name: "Notes" });

    fireEvent.keyDown(notesBox, { key: "f", ctrlKey: true });
    const bar = screen.getByRole("search", { name: "Find and replace" });
    fireEvent.change(within(bar).getByRole("searchbox", { name: "Find" }), {
      target: { value: "beekeeper" },
    });
    expect(within(bar).getByText("1 of 2")).toBeTruthy();

    // First Escape closes Find & replace and keeps the notes editor open
    fireEvent.keyDown(within(bar).getByRole("searchbox", { name: "Find" }), { key: "Escape" });
    expect(screen.queryByRole("search", { name: "Find and replace" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Notes" })).toBeTruthy();

    // Second Escape leaves the notes editor
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Notes" }), { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Notes" })).toBeNull();
  });

  it("reports selected word count cleanly in formatted and Markdown modes", () => {
    const onSelectionChange = vi.fn();
    open("The wild bees gather honey in spring", { onSelectionChange });

    inText((page) => select(page, "wild bees gather"));
    expect(onSelectionChange).toHaveBeenLastCalledWith({ words: 3, characters: 16 });

    inText((page) => clickBefore(page, "wild"));
    expect(onSelectionChange).toHaveBeenLastCalledWith(null);
  });

  it("hides Replace controls when readOnly is true", () => {
    open("One two one", { readOnly: true });
    fireEvent.keyDown(formatted(), { key: "f", ctrlKey: true });
    const bar = screen.getByRole("search", { name: "Find in text" });
    expect(within(bar).queryByRole("textbox", { name: "Replace with" })).toBeNull();
    expect(within(bar).queryByRole("button", { name: "Replace all" })).toBeNull();
  });

  it.each([
    ["bullet list", "- alpha\n- beta", "beta"],
    ["checklist", "- [ ] alpha\n- [ ] beta", "beta"],
    ["code block", "```js\nconst alpha = 1;\n```", "alpha"],
    ["table", "| Col |\n| --- |\n| alpha |", "alpha"],
  ])(
    "closes Find & replace on Escape inside a %s on Pages and keeps Item Notes open",
    async (_kind, content, targetWord) => {
      // 1. Page editor: Escape inside a list/checklist/code block/table closes Find & replace
      open(content);
      inText((page) => clickAfter(page, targetWord));
      fireEvent.keyDown(formatted(), { key: "f", ctrlKey: true });
      expect(screen.getByRole("search", { name: "Find and replace" })).toBeTruthy();

      inText((page) => {
        clickAfter(page, targetWord);
        page.editor.view.focus();
      });
      fireEvent.keyDown(formatted(), { key: "Escape" });
      expect(screen.queryByRole("search", { name: "Find and replace" })).toBeNull();

      cleanup();

      // 2. Item Notes (useEditableText): first Escape closes Find & replace, second leaves Notes
      function NotesHost() {
        const [value, setValue] = useState(content);
        const { text, tools } = useEditableText({
          label: "Notes",
          value,
          onChange: setValue,
          placeholder: "Add notes…",
          startLabel: "Add notes",
          editLabel: "Edit notes",
          todayKey: TODAY,
        });
        return (
          <div>
            {tools}
            {text}
          </div>
        );
      }

      show(<NotesHost />);
      fireEvent.click(screen.getByRole("button", { name: "Edit notes" }));
      const notesBox = (await screen.findByRole("textbox", { name: "Notes" })) as HTMLElement & {
        editor: Editor;
      };
      act(() => clickAfter(notesBox, targetWord));

      fireEvent.keyDown(notesBox, { key: "f", ctrlKey: true });
      expect(screen.getByRole("search", { name: "Find and replace" })).toBeTruthy();

      act(() => {
        clickAfter(notesBox, targetWord);
        notesBox.editor.view.focus();
      });
      fireEvent.keyDown(notesBox, { key: "Escape" });
      expect(screen.queryByRole("search", { name: "Find and replace" })).toBeNull();
      expect(screen.getByRole("textbox", { name: "Notes" })).toBeTruthy();

      fireEvent.keyDown(screen.getByRole("textbox", { name: "Notes" }), { key: "Escape" });
      expect(screen.queryByRole("textbox", { name: "Notes" })).toBeNull();
    },
  );

  it("scopes EditorFindBar window Escape away from ItemPanel overlays, app FindBar, and secondary editors, and preserves external focus", () => {
    const panelEscape = vi.fn();
    function Host() {
      const [pageText, setPageText] = useState("Alpha beta");
      const [secondText, setSecondText] = useState("Second text");
      const [showAppFind, setShowAppFind] = useState(false);
      const [showPanel, setShowPanel] = useState(false);
      return (
        <div>
          <button type="button">Outside button</button>
          <button type="button" onClick={() => setShowAppFind((v) => !v)}>
            Toggle app find
          </button>
          <button type="button" onClick={() => setShowPanel((v) => !v)}>
            Toggle panel
          </button>
          {showAppFind && <div data-find-bar="app">App find</div>}
          <PageEditor label="Page" todayKey={TODAY} value={pageText} onChange={setPageText} />
          <PageEditor label="Second" todayKey={TODAY} value={secondText} onChange={setSecondText} />
          {showPanel && (
            <aside
              data-item-panel
              data-overlay="true"
              tabIndex={-1}
              aria-label="Overlay item"
              onKeyDown={(event) => {
                if (event.key === "Escape") panelEscape();
              }}
            >
              <button type="button">Inside panel</button>
            </aside>
          )}
        </div>
      );
    }

    show(<Host />);
    const pageBox = screen.getByRole("textbox", { name: "Page" });
    const secondBox = screen.getByRole("textbox", { name: "Second" });
    fireEvent.keyDown(pageBox, { key: "f", ctrlKey: true });
    expect(screen.getByRole("search", { name: "Find and replace" })).toBeTruthy();

    // 1. Escape while focus is in a secondary editor does not close the first editor's FindBar
    secondBox.focus();
    fireEvent.keyDown(secondBox, { key: "Escape" });
    expect(screen.getByRole("search", { name: "Find and replace" })).toBeTruthy();
    expect(document.activeElement).toBe(secondBox);

    // 2. Escape when app FindBar is open does not close EditorFindBar
    fireEvent.click(button("Toggle app find"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("search", { name: "Find and replace" })).toBeTruthy();
    fireEvent.click(button("Toggle app find"));

    // 3. Escape when an overlay ItemPanel is open does not hijack Escape or steal focus
    fireEvent.click(button("Toggle panel"));
    const panelBtn = button("Inside panel");
    panelBtn.focus();
    fireEvent.keyDown(panelBtn, { key: "Escape" });
    expect(panelEscape).toHaveBeenCalledOnce();
    expect(screen.getByRole("search", { name: "Find and replace" })).toBeTruthy();
    expect(document.activeElement).toBe(panelBtn);
    fireEvent.click(button("Toggle panel"));

    // 4. Escape when focus is on an outside control closes FindBar WITHOUT stealing focus to the editor
    const outsideBtn = button("Outside button");
    outsideBtn.focus();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("search", { name: "Find and replace" })).toBeNull();
    expect(document.activeElement).toBe(outsideBtn);
  });

  it("wires combobox ARIA, scrolls active option into view, and flips above in Markdown [[ autocomplete", async () => {
    window.localStorage.setItem("b4-edit-markdown", "true");
    const list = [makePage("Alpha notes"), makePage("Alps trip"), makePage("Almond cake")];
    vi.spyOn(api, "listPages").mockResolvedValue({ pages: list });
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    open("", { onOpenPage: vi.fn() });
    const box = asMarkdown();

    // Closed state: aria-expanded="false", no dangling aria-controls / aria-activedescendant
    expect(box.getAttribute("aria-expanded")).toBe("false");
    expect(box.getAttribute("aria-controls")).toBeNull();
    expect(box.getAttribute("aria-activedescendant")).toBeNull();

    // Position textarea near bottom of viewport so popup flips above (bottom-full mb-1)
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(600);
    vi.spyOn(box, "getBoundingClientRect").mockReturnValue({
      top: 500,
      bottom: 570,
      left: 0,
      right: 300,
      width: 300,
      height: 70,
      x: 0,
      y: 500,
      toJSON: () => ({}),
    });

    box.focus();
    fireEvent.change(box, { target: { value: "See [[Al" } });
    box.setSelectionRange("See [[Al".length, "See [[Al".length);
    fireEvent.select(box);

    const listbox = await screen.findByRole("listbox", { name: "Pages" });
    await within(listbox).findByRole("option", { name: "Alpha notes" });

    expect(box.getAttribute("aria-expanded")).toBe("true");
    expect(box.getAttribute("aria-controls")).toBe(listbox.id);
    const firstActiveId = box.getAttribute("aria-activedescendant");
    expect(firstActiveId).toBeTruthy();
    expect(document.getElementById(firstActiveId ?? "")?.textContent).toContain("Al");
    expect(listbox.className).toContain("bottom-full");
    expect(listbox.className).toContain("mb-1");

    // Moving selection updates aria-activedescendant and scrolls active option into view
    scrollIntoView.mockClear();
    fireEvent.keyDown(box, { key: "ArrowDown" });
    const secondActiveId = box.getAttribute("aria-activedescendant");
    expect(secondActiveId).not.toBe(firstActiveId);
    expect(document.getElementById(secondActiveId ?? "")?.getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  });
});
