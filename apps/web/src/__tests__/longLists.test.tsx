import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { SpaceView } from "../shell/SpaceView.tsx";
import { itemPage, makeItem, makeSpace, show } from "./fixtures.tsx";

vi.mock("@tanstack/react-router", () => ({ Link: "a" }));

interface Place {
  target: Element;
  isIntersecting: boolean;
  boundingClientRect: { height: number };
}

const rows = new Set<Element>();
let tellRows: (places: Place[]) => void = () => {};

/** Browsers tell when something comes near the screen, or is far from it. Here, the tests do. */
class FakeObserver {
  constructor(onChange: (places: Place[]) => void) {
    tellRows = onChange;
  }
  observe(row: Element) {
    rows.add(row);
  }
  unobserve(row: Element) {
    rows.delete(row);
  }
}
vi.stubGlobal("IntersectionObserver", FakeObserver);

const rowOf = (title: string) => {
  const row = [...rows].find((place) => within(place as HTMLElement).queryByText(title));
  if (!row) throw new Error(`No row with the title "${title}"`);
  return row as HTMLElement;
};

const isComplete = (title: string) => {
  expect(screen.getByText(title)).toBeTruthy(); // Always there
  return screen.queryByRole("button", { name: `Mark "${title}" as complete` }) !== null;
};

const scroll = (title: string, to: "near" | "far", height = 42) =>
  act(() =>
    tellRows([
      { target: rowOf(title), isIntersecting: to === "near", boundingClientRect: { height } },
    ]),
  );

describe.each(["list", "kanban", "table"] as const)("A long list, shown as %s", (view) => {
  const open = async (length = 101) => {
    const items = Array.from({ length }, (_, index) =>
      makeItem(`Item ${index + 1}`, { spaceId: "app", statusId: "todo" }),
    );
    vi.spyOn(api, "listItems").mockResolvedValue(itemPage(items));
    show(<SpaceView entry={makeSpace("app", "App")} initialView={view} onOpenItem={() => {}} />);
    await screen.findByText("Item 90");
  };

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("only has the titles of what is far from the screen", async () => {
    await open();
    expect(isComplete("Item 1")).toBe(true);
    expect(isComplete("Item 90")).toBe(false);

    scroll("Item 90", "near");
    expect(isComplete("Item 90")).toBe(true);
    scroll("Item 90", "far", 56);
    expect(isComplete("Item 90")).toBe(false);
    expect(rowOf("Item 90").style.height).toBe("56px"); // So that the page doesn't move
    scroll("Item 90", "near");
    expect(rowOf("Item 90").style.height).toBe("");
  });

  it("has everything about what a filter leaves", async () => {
    await open(300);
    const search = (value: string) =>
      fireEvent.change(screen.getByLabelText("Search items"), { target: { value } });
    search("item 2"); // Still more than a hundred, and those from 200 on come to the top
    expect(screen.queryByText("Item 1")).toBeNull();
    expect(isComplete("Item 200")).toBe(true);
    expect(isComplete("Item 299")).toBe(false);
    search("item 29");
    expect(isComplete("Item 299")).toBe(true);
  });

  it("is complete as long as it isn't that long", async () => {
    await open(100);
    expect(screen.getAllByRole("button", { name: /^Mark / })).toHaveLength(100);
    expect(rows.size).toBe(0); // Nobody has to tell where they are
  });

  it("keeps what someone is using", async () => {
    await open();
    const button = screen.getByRole("button", { name: 'Mark "Item 2" as complete' });
    button.focus();
    scroll("Item 2", "far");
    expect(document.activeElement).toBe(button);
    button.blur();
    scroll("Item 2", "far");
    expect(isComplete("Item 2")).toBe(false);
  });

  it.skipIf(view === "kanban")("can be gone through with the Tab key", async () => {
    await open();
    const title = screen.getByRole("button", { name: "Item 90" });
    title.focus();
    scroll("Item 90", "near");
    expect(isComplete("Item 90")).toBe(true);
    expect(document.activeElement).toBe(title);
  });
});
