import { MAX_FILE_BYTES } from "@b4work/contracts/files";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { createRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageEditor } from "../editor/PageEditor.tsx";
import { ItemComments } from "../item/ItemComments.tsx";
import { ItemNotes } from "../item/ItemNotes.tsx";
import { api } from "../lib/api.ts";
import { defaultScreenshotDescription } from "../lib/date.ts";
import { filesFrom, stopStrayFiles } from "../lib/files.ts";
import { show, TODAY } from "./fixtures.tsx";
import { clickAfter, type } from "./openPages.ts";
import { type RealServer, startServer } from "./realServer.ts";

const PIXEL = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  ),
  (letter) => letter.charCodeAt(0),
);
const screenshot = (name = "image.png") => new File([PIXEL], name, { type: "image/png" });
const offer = (name = "Offer (final).pdf") => new File(["%PDF-1.4"], name);

/** What browsers give a page when someone pastes or drops something. */
const withFiles = (files: File[], html = "") => ({
  files,
  types: ["Files"],
  getData: (type: string) => (type === "text/html" ? html : ""),
});

/** A file has its content in its address, which says nothing to people. */
const readable = (text: string) => text.replaceAll(/[0-9a-f]{32}/g, "…");
const screenshotMarkdown = () => `![${defaultScreenshotDescription()}](/files/…/picture.png)`;
const OFFER = "[Offer (final).pdf](/files/…/Offer-final.pdf)";

/** Types over what is selected, which browsers do on their own. */
function insertText(text = ""): boolean {
  const box = document.activeElement;
  if (!(box instanceof HTMLTextAreaElement)) return false;
  const { selectionStart: from, selectionEnd: to, value } = box;
  fireEvent.change(box, { target: { value: value.slice(0, from) + text + value.slice(to) } });
  box.setSelectionRange(from + text.length, from + text.length);
  return true;
}

let server: RealServer;
/** Holds back the answers about new files until it is called. */
let letThrough: () => void;

beforeEach(async () => {
  window.localStorage.clear();
  document.execCommand = (_command, _showsDialog, text) => insertText(text);
  server = await startServer();
  letThrough = () => {};
});

afterEach(async () => {
  letThrough();
  cleanup();
  await server.stop();
  vi.restoreAllMocks();
});

function holdBack() {
  const held = new Promise<void>((resolve) => {
    letThrough = resolve;
  });
  server.answerInstead = async (request) => {
    if (request.startsWith("POST /api/files")) await held;
    return undefined;
  };
}

function pickInsteadOfPeople(...files: File[]) {
  const pick = function (this: HTMLInputElement) {
    Object.defineProperty(this, "files", { value: files });
    this.dispatchEvent(new Event("change"));
  };
  vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(pick);
}

const dropOn = (element: Element, ...files: File[]) =>
  fireEvent.drop(element, { dataTransfer: withFiles(files) });

describe("what someone pastes or drops", () => {
  it("is files only when it is not a text with a picture of it", () => {
    const files = [screenshot()];
    expect(filesFrom(withFiles(files) as unknown as DataTransfer)).toEqual(files);
    const picture = withFiles(files, '<meta charset="utf-8"><img src="https://example.com/a.png">');
    expect(filesFrom(picture as unknown as DataTransfer)).toEqual(files);
    const cells = withFiles(files, "<table><tr><td>Ovens</td></tr></table>");
    expect(filesFrom(cells as unknown as DataTransfer)).toEqual([]);
  });

  it("never takes the place of the app when it lands beside a text", () => {
    const allowAgain = stopStrayFiles();
    show(
      <>
        <p>Beside a text</p>
        <input type="file" aria-label="Import" />
      </>,
    );
    /** Whether the browser may do with it what it always does */
    const isAllowed = (element: Element) => dropOn(element, offer());
    expect(isAllowed(screen.getByText("Beside a text"))).toBe(false);
    expect(isAllowed(screen.getByLabelText("Import"))).toBe(true);
    const words = { types: ["text/plain"], files: [] };
    expect(fireEvent.drop(screen.getByText("Beside a text"), { dataTransfer: words })).toBe(true);
    allowAgain();
    expect(isAllowed(screen.getByText("Beside a text"))).toBe(true);
  });
});

describe("files in the page editor", () => {
  let text: string;

  function Screen({ start }: { start: string }) {
    const [value, setValue] = useState(start);
    text = readable(value);
    return <PageEditor label="Page" todayKey={TODAY} value={value} onChange={setValue} />;
  }

  const page = () => screen.getByRole("textbox") as HTMLElement & { editor: Editor };
  const paste = (...files: File[]) => fireEvent.paste(page(), { clipboardData: withFiles(files) });

  it("go where the cursor is, and pictures show right there", async () => {
    show(<Screen start={"Before\n\nAfter"} />);
    act(() => clickAfter(page(), "Before"));
    act(() => type(page(), " "));
    paste(screenshot());
    await waitFor(() => expect(text).toBe(`Before ${screenshotMarkdown()}\n\nAfter`));
    const img = page().querySelector(".picture img");
    const address = img?.getAttribute("src") ?? "";
    expect(img?.getAttribute("alt")).toMatch(
      /^Screenshot from [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M$/,
    );
    const response = await fetch(address);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PIXEL);
  });

  it("are links when browsers do not show them, and get a line each", async () => {
    show(<Screen start="" />);
    paste(screenshot("Floor plan.png"), offer());
    const picture = "![Floor plan](/files/…/Floor-plan.png)";
    await waitFor(() => expect(text).toBe(`${picture}\n${OFFER}`));
  });

  it("find their place again after someone went on writing", async () => {
    holdBack();
    show(<Screen start="The plan and the offer" />);
    act(() => clickAfter(page(), "plan"));
    paste(offer());
    expect(page().querySelector(".arriving")?.textContent).toBe("Adding “Offer (final).pdf”...");
    act(() => type(page(), " of today"));
    expect(text).toBe("The plan of today and the offer");

    letThrough();
    await waitFor(() => expect(text).toBe(`The plan${OFFER} of today and the offer`));
    expect(page().querySelector(".arriving")).toBeNull();
  });

  it("go below code, which has only text in it", async () => {
    show(<Screen start={"```\npnpm install\n```\n\nAfter"} />);
    act(() => clickAfter(page(), "pnpm"));
    paste(screenshot());
    await waitFor(() =>
      expect(text).toBe(`\`\`\`\npnpm install\n\`\`\`\n\n${screenshotMarkdown()}\n\nAfter`),
    );
  });

  it("say what did not work, and the others go in", async () => {
    show(<Screen start="" />);
    const huge = Object.defineProperty(offer("Film.mov"), "size", { value: MAX_FILE_BYTES + 1 });
    const folder = Object.assign(offer("Photos"), {
      slice: () => ({ arrayBuffer: () => Promise.reject(new Error("Not a file")) }),
    });
    paste(huge, folder, new File([], "Empty.txt"), offer());
    await screen.findByText("“Film.mov” is too large. Files can have up to 50 MB.");
    await screen.findByText("Could not read “Photos”. If it is a folder, make it a ZIP file.");
    await screen.findByText("“Empty.txt” is empty.");
    await waitFor(() => expect(text).toBe(OFFER));
  });

  it("can be picked, also for a page in Markdown", async () => {
    pickInsteadOfPeople(offer());
    show(<Screen start="" />);
    fireEvent.click(screen.getByRole("button", { name: "Insert" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "File..." }));
    await waitFor(() => expect(text).toBe(OFFER));

    fireEvent.click(screen.getByRole("button", { name: "Markdown" }));
    fireEvent.click(screen.getByRole("button", { name: "Add files" }));
    await waitFor(() => expect(text).toBe(OFFER + OFFER));
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });

  it("tell someone who left too early to add them again", async () => {
    holdBack();
    show(<Screen start="" />);
    paste(offer());
    fireEvent.click(screen.getByRole("button", { name: "Markdown" }));
    letThrough();
    await screen.findByText("You left before the file was there. Add it again.");
  });
});

describe("files in a comment", () => {
  const box = () => screen.getByLabelText<HTMLTextAreaElement>("Write a comment");
  const send = () => screen.getByRole<HTMLButtonElement>("button", { name: "Comment" });

  function clickBefore(words: string) {
    const place = box().value.indexOf(words);
    box().setSelectionRange(place, place);
  }

  async function open() {
    const { item } = await api.createItem({ title: "Buy ovens" });
    show(
      <ItemComments
        item={item}
        agentsOn={false}
        hasChat={false}
        boxRef={createRef()}
        onAccept={vi.fn()}
        onOpenItem={vi.fn()}
      />,
    );
    await waitFor(() => expect(box()).toBeTruthy());
  }

  it("go where the cursor was, and the cursor stays in its words", async () => {
    holdBack();
    await open();
    box().focus();
    insertText("The plan  and the offer");
    clickBefore(" and");
    fireEvent.paste(box(), { clipboardData: withFiles([offer()]) });
    screen.getByText("Adding “Offer (final).pdf”...");
    clickBefore("offer");
    insertText("rest of the ");

    letThrough();
    await waitFor(() =>
      expect(readable(box().value)).toBe(`The plan ${OFFER} and the rest of the offer`),
    );
    expect(box().value.slice(box().selectionStart)).toBe("offer");
  });

  it("take the place of what is selected, and the comment waits for them", async () => {
    holdBack();
    await open();
    box().focus();
    insertText("See THIS");
    box().setSelectionRange("See ".length, "See THIS".length);
    fireEvent.paste(box(), { clipboardData: withFiles([screenshot()]) });
    expect(box().value).toBe("See ");
    expect(send().disabled).toBe(true);
    fireEvent.submit(send());

    letThrough();
    await waitFor(() => expect(send().disabled).toBe(false));
    const expectedAlt = defaultScreenshotDescription();
    expect(readable(box().value)).toBe(`See ![${expectedAlt}](/files/…/picture.png)`);
    fireEvent.click(send());
    const picture = await screen.findByRole("button", { name: expectedAlt });
    expect(readable(picture.innerHTML)).toContain('src="/files/…/picture.png"');
    expect(picture.querySelector("img")?.getAttribute("alt")).toBe(expectedAlt);
    expect(box().value).toBe("");
  });

  it("formats local screenshot alt text cleanly and separates consecutive pasted screenshots with a blank line (#67)", async () => {
    expect(defaultScreenshotDescription(new Date(2026, 11, 25, 19, 52, 0))).toBe(
      "Screenshot from Dec 25, 7:52 PM",
    );

    await open();
    box().focus();
    const expected = screenshotMarkdown();

    // Two back-to-back pastes in a comment get separated by a blank line
    fireEvent.paste(box(), { clipboardData: withFiles([screenshot()]) });
    await waitFor(() => expect(readable(box().value)).toBe(expected));
    fireEvent.paste(box(), { clipboardData: withFiles([screenshot()]) });
    await waitFor(() => expect(readable(box().value)).toBe(`${expected}\n\n${expected}`));

    // Submitting renders them in separate paragraphs instead of touching seamlessly
    fireEvent.click(send());
    await waitFor(() => expect(box().value).toBe(""));
    const buttons = await screen.findAllByRole("button", {
      name: defaultScreenshotDescription(),
    });
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.closest("p")).not.toBe(buttons[1]?.closest("p"));

    // Pasting two screenshots together in one paste also separates them with a blank line
    fireEvent.paste(box(), { clipboardData: withFiles([screenshot(), screenshot()]) });
    await waitFor(() => expect(readable(box().value)).toBe(`${expected}\n\n${expected}`));
  });

  it("can be dropped, unless the text gets too long", async () => {
    await open();
    fireEvent.dragEnter(box(), { dataTransfer: withFiles([]) });
    expect(box().hasAttribute("data-drop")).toBe(true);
    dropOn(box(), offer());
    expect(box().hasAttribute("data-drop")).toBe(false);
    await waitFor(() => expect(readable(box().value)).toBe(OFFER));

    insertText("a".repeat(3950));
    const before = box().value;
    dropOn(box(), offer());
    await screen.findByText("The text is too long for another file.");
    expect(box().value).toBe(before);
  });
});

describe("files in the notes of an item", () => {
  const save = vi.fn();
  let notes: string;

  function Notes({ start }: { start: string }) {
    const [value, setValue] = useState(start);
    notes = value;
    return (
      <>
        <ItemNotes
          value={value}
          onChange={setValue}
          onSave={save}
          todayKey={TODAY}
          spaceId={null}
          onOpenItem={vi.fn()}
        />
        <button type="button">Elsewhere</button>
      </>
    );
  }

  beforeEach(() => save.mockReset());

  it("go to the end of a text that nobody is writing in", async () => {
    show(<Notes start="Ask the mill" />);
    dropOn(screen.getByText("Ask the mill"), offer());
    await waitFor(() => expect(readable(notes)).toBe(`Ask the mill\n\n${OFFER}`));
    const link = screen.getByRole("link", { name: "Offer (final).pdf" });
    expect(link.getAttribute("target")).toBe("_blank");
  });

  it("start the notes when there are none", async () => {
    pickInsteadOfPeople(offer());
    show(<Notes start="" />);
    fireEvent.click(screen.getByRole("button", { name: "Add files" }));
    await waitFor(() => expect(readable(notes)).toBe(OFFER));
  });

  it("have the editor of pages, which opens with a click and closes with Escape", async () => {
    show(<Notes start="" />);
    fireEvent.click(screen.getByRole("button", { name: "Add notes" }));
    const editor = await screen.findByRole<HTMLElement & { editor: Editor }>("textbox", {
      name: "Notes",
    });
    await waitFor(() => expect(document.activeElement).toBe(editor));
    act(() => type({ editor: editor.editor }, "Ask for the keys"));
    expect(notes).toBe("Ask for the keys");
    expect(save).not.toHaveBeenCalled();
    screen.getByRole("button", { name: "Elsewhere" }).focus();
    expect(save).toHaveBeenCalledOnce();

    // Escape in a dialog of the editor only closes that dialog
    fireEvent.click(screen.getByRole("button", { name: "Link" }));
    fireEvent.keyDown(screen.getByLabelText("Address"), { key: "Escape" });
    screen.getByRole("textbox", { name: "Notes", hidden: true });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.keyDown(editor, { key: "Escape" });
    expect(screen.queryByRole("textbox")).toBeNull();
    screen.getByText("Ask for the keys");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit notes" }));
  });
});
