import type { PagesGraphNode } from "@b4work/contracts";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { PageGraph } from "../modules/pages/PageGraph.tsx";
import {
  arrange,
  fit,
  type Place,
  placeTitles,
  TITLE_WIDTH,
  type TitlePlace,
} from "../modules/pages/pageGraphLayout.ts";
import { show } from "./fixtures.tsx";
import { Dice } from "./randomPages.ts";
import { type RealServer, startServer } from "./realServer.ts";

const SIZE = { width: 900, height: 500 };

/** Pages in groups. Those of a group are linked with each other, and with nothing else. */
function groups(dice: Dice, count: number) {
  const nodes = Array.from({ length: count }, (_, index) => ({
    id: `page-${index}`,
    title: `Page ${index} ${"about something ".repeat(dice.below(3))}`.trim(),
    degree: 0,
  })) as PagesGraphNode[];
  const edges = nodes.flatMap(({ id }, index) =>
    index < 3
      ? []
      : [{ source: id, target: `page-${dice.below(Math.floor(index / 3)) * 3 + (index % 3)}` }],
  );
  for (const node of nodes) {
    node.degree = edges.filter(({ source, target }) => [source, target].includes(node.id)).length;
  }
  return { nodes, edges };
}

const distance = (a: Place, b: Place) => Math.hypot(a.x - b.x, a.y - b.y);
const average = (values: number[]) => values.reduce((sum, each) => sum + each, 0) / values.length;

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const overlap = (a: Box, b: Box) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** About what the titles cover, in an 11 px font. */
function titleBoxes(places: readonly Place[], titles: ReadonlyMap<string, TitlePlace>) {
  return places.flatMap(({ node: { id, title } }) => {
    const place = titles.get(id);
    if (!place) return [];
    const length = Math.min(TITLE_WIDTH, title.length * 6);
    const left = place.x + (place.shift / 100) * length;
    return [{ id, left, right: left + length, top: place.y - 6, bottom: place.y + 6 }];
  });
}

describe("the places of pages in the picture", () => {
  it.each([1, 2, 5, 12, 40])("keeps %i pages apart, and linked ones close", (count) => {
    const { nodes, edges } = groups(new Dice(count), count);
    const places = fit(nodes, arrange(nodes, edges), SIZE);
    const pairs = places.flatMap((a, index) => places.slice(index + 1).map((b) => [a, b] as const));
    for (const [a, b] of pairs) expect(distance(a, b)).toBeGreaterThan(a.radius + b.radius);
    for (const { x, y, radius } of places) {
      expect(x - radius).toBeGreaterThan(0);
      expect(x + radius).toBeLessThan(SIZE.width);
      expect(y - radius).toBeGreaterThan(0);
      expect(y + radius).toBeLessThan(SIZE.height);
    }
    if (count > 5) {
      const linked = new Set(edges.map(({ source, target }) => `${target} ${source}`));
      const isLinked = ([a, b]: readonly [Place, Place]) => linked.has(`${a.node.id} ${b.node.id}`);
      const far = average(pairs.filter((pair) => !isLinked(pair)).map(([a, b]) => distance(a, b)));
      const near = average(pairs.filter(isLinked).map(([a, b]) => distance(a, b)));
      expect(near).toBeLessThan(far / 2);
    }
    expect(fit(nodes, arrange(nodes, edges), SIZE)).toEqual(places);
  });

  it("shows titles where there is room, and always those of the most linked pages", () => {
    const { nodes, edges } = groups(new Dice(7), 150);
    const places = fit(nodes, arrange(nodes, edges), SIZE);
    const titles = placeTitles(places, SIZE, "page-140");
    expect(titles.has("page-140")).toBe(true);
    const mostLinked = [...nodes].sort((a, b) => b.degree - a.degree).slice(0, 3);
    for (const { id } of mostLinked) expect(titles.has(id)).toBe(true);
    expect(titles.size).toBeGreaterThan(20);
    expect(titles.size).toBeLessThan(150);

    const boxes = titleBoxes(places, titles);
    for (const [index, box] of boxes.entries()) {
      for (const other of boxes.slice(index + 1)) expect(overlap(box, other)).toBe(false);
    }
    const always = new Set(["page-140", ...mostLinked.map(({ id }) => id)]);
    for (const box of boxes.filter(({ id }) => !always.has(id))) {
      for (const { x, y, radius } of places) {
        const dot = { left: x - radius, right: x + radius, top: y - radius, bottom: y + radius };
        expect(overlap(box, dot)).toBe(false);
      }
    }
  });

  it("keeps all titles inside the picture of a phone", () => {
    const { nodes, edges } = groups(new Dice(3), 12);
    const phone = { width: 320, height: 400 };
    const places = fit(nodes, arrange(nodes, edges), phone);
    const boxes = titleBoxes(places, placeTitles(places, phone, null));
    expect(boxes.length).toBeGreaterThan(5);
    for (const { left, right, top, bottom } of boxes) {
      expect(left).toBeGreaterThanOrEqual(0);
      expect(right).toBeLessThanOrEqual(phone.width);
      expect(top).toBeGreaterThanOrEqual(0);
      expect(bottom).toBeLessThanOrEqual(phone.height);
    }
  });
});

describe("the picture of linked pages", () => {
  let server: RealServer;
  const close = vi.fn();
  const openPage = vi.fn();

  beforeEach(async () => {
    server = await startServer();
  });

  afterEach(async () => {
    cleanup();
    await server.stop();
    close.mockReset();
    openPage.mockReset();
  });

  const add = async (title: string, contentMd = "") =>
    (await api.createPage({ title, contentMd })).page;
  const open = (openId?: string, spaceId?: string) =>
    show(<PageGraph openId={openId} spaceId={spaceId} onOpenPage={openPage} onClose={close} />);
  const pages = () =>
    within(screen.getByRole("dialog"))
      .getAllByRole("listitem")
      .flatMap((entry) => within(entry).queryAllByRole("button"))
      .map((page) => page.getAttribute("aria-label") ?? page.textContent);

  it("shows linked pages, lists the others, and opens the one that someone picks", async () => {
    const plan = await add("Plan", "See [[Costs]]");
    await add("Costs", "See [[Rent]]");
    await add("Rent");
    const shopping = await add("Shopping");
    await api.upsertDailyLog({ dateKey: "2026-12-22", spaceId: null });
    open(plan.id);
    const alone = await screen.findByRole("region", { name: "Pages without links" });
    expect(within(alone).getAllByRole("button")).toHaveLength(1);
    expect(pages().sort()).toEqual(["Costs", "Plan", "Rent", "Shopping"]);
    expect(screen.getByRole("button", { current: "page" }).getAttribute("aria-label")).toBe("Plan");
    expect(document.querySelectorAll("line")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Shopping" }));
    expect(close).toHaveBeenCalledOnce();
    expect(openPage).toHaveBeenCalledWith(expect.objectContaining({ id: shopping.id }));
  });

  it("shows what a page is linked with when someone points at it", async () => {
    await add("Plan", "See [[Costs]]");
    await add("Costs", "See [[Rent]]");
    await add("Rent");
    open();
    const plan = await screen.findByRole("button", { name: "Plan" });
    const isFaint = (name: string) =>
      screen.getByRole("button", { name }).className.includes("opacity-30");
    fireEvent.pointerEnter(plan);
    expect(["Plan", "Costs", "Rent"].map(isFaint)).toEqual([false, false, true]);
    fireEvent.pointerLeave(plan);
    expect(["Plan", "Costs", "Rent"].map(isFaint)).toEqual([false, false, false]);
  });

  it("can show only the pages around the open one, or those of a Space", async () => {
    const { space } = await api.createSpace({ name: "Bakery", template: "project" });
    const plan = await add("Plan", "See [[Costs]]");
    await add("Costs");
    await add("Bread", "See [[Flour]]");
    const { page: flour } = await api.createPage({ title: "Flour", spaceId: space.id });
    await api.createPage({ title: "Mill", contentMd: "For [[Flour]]", spaceId: space.id });
    open(plan.id);
    await waitFor(() => expect(pages()).toHaveLength(5));
    expect(screen.getByRole("list", { name: "Colors" }).textContent).toContain("Bakery");
    fireEvent.click(screen.getByRole("radio", { name: "Around this page" }));
    await waitFor(() => expect(pages().sort()).toEqual(["Costs", "Plan"]));
    cleanup();

    open(flour.id, space.id);
    await waitFor(() => expect(pages().sort()).toEqual(["Flour", "Mill"]));
    // What it is linked with can be anywhere
    fireEvent.click(screen.getByRole("radio", { name: "Around this page" }));
    await waitFor(() => expect(pages().sort()).toEqual(["Bread", "Flour", "Mill"]));
  });

  it("explains how to link pages while there are no links", async () => {
    const plan = await add("Plan");
    open(plan.id);
    await screen.findByText(/^No page links to another one yet/);
    expect(screen.queryByRole("radio")).toBeNull();
    expect(pages()).toEqual(["Plan"]);
  });

  it("shows a retryable error instead of stale graph data when switching modes fails", async () => {
    const plan = await add("Plan", "See [[Costs]]");
    await add("Costs");
    await add("Shopping");
    open(plan.id);
    await waitFor(() => expect(pages().sort()).toEqual(["Costs", "Plan", "Shopping"]));

    server.answerInstead = (request) =>
      request.startsWith("GET /api/pages/graph")
        ? Response.json({ error: "Busy", code: "INTERNAL" }, { status: 500 })
        : undefined;
    fireEvent.click(screen.getByRole("radio", { name: "Around this page" }));

    await screen.findByText("Could not load the pages.");
    expect(screen.queryByRole("region", { name: "Pages without links" })).toBeNull();

    server.answerInstead = null;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(pages().sort()).toEqual(["Costs", "Plan"]));
  });
});
