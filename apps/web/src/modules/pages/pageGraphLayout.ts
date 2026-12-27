import type { PagesGraphEdge, PagesGraphNode } from "@b4work/contracts";

interface Point {
  x: number;
  y: number;
}

/** Where a page is in the picture. */
export interface Place extends Point {
  node: PagesGraphNode;
  radius: number;
}

interface Size {
  width: number;
  height: number;
}

/** Longer titles are cut. */
export const TITLE_WIDTH = 140;
const TITLE_GAP = 5;
const TITLE_HEIGHT = 16;
const LETTER_WIDTH = 6;

const STEPS = 150;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
/** Holds together what no link holds together. */
const PULL_TO_THE_MIDDLE = 0.12;
/** How far apart two linked pages are, where there is room for it. */
const LONGEST_LINK = { x: 170, y: 120 };

/**
 * Brings linked pages close together, and keeps all of them apart. The same pages always end up in
 * the same places. About 1 is between two pages that are linked.
 */
export function arrange(
  nodes: readonly PagesGraphNode[],
  edges: readonly PagesGraphEdge[],
): Point[] {
  // They start in a spiral, with the first ones in the middle
  const points = nodes.map((_, index) => {
    const angle = index * GOLDEN_ANGLE;
    const distance = 0.7 * Math.sqrt(index + 0.5);
    return { x: Math.cos(angle) * distance, y: Math.sin(angle) * distance };
  });
  const indexOf = new Map(nodes.map(({ id }, index) => [id, index]));
  const links = edges.flatMap(({ source, target }) => {
    const from = indexOf.get(source);
    const to = indexOf.get(target);
    return from === undefined || to === undefined ? [] : [[from, to] as const];
  });

  for (let step = 0; step < STEPS; step += 1) {
    const moves = points.map(({ x, y }) => ({
      x: -x * PULL_TO_THE_MIDDLE,
      y: -y * PULL_TO_THE_MIDDLE,
    }));
    const push = (i: number, j: number, strength: (distance: number) => number) => {
      const [a, b, moveA, moveB] = [points[i], points[j], moves[i], moves[j]];
      if (!a || !b || !moveA || !moveB) return;
      const x = a.x - b.x;
      const y = a.y - b.y;
      const by = strength(Math.max(0.05, Math.hypot(x, y)));
      moveA.x += x * by;
      moveA.y += y * by;
      moveB.x -= x * by;
      moveB.y -= y * by;
    };
    for (let i = 0; i < points.length; i += 1) {
      for (let j = i + 1; j < points.length; j += 1) push(i, j, (distance) => 1 / distance ** 2);
    }
    for (const [i, j] of links) push(i, j, (distance) => -distance);

    const longest = 0.5 * (1 - step / STEPS); // Smaller and smaller moves, until all is still
    points.forEach((point, index) => {
      const { x, y } = moves[index] as Point;
      const length = Math.hypot(x, y);
      const by = length > longest ? longest / length : 1;
      point.x += x * by;
      point.y += y * by;
    });
  }
  return points;
}

/** Fits the pages into a picture of this size. */
export function fit(
  nodes: readonly PagesGraphNode[],
  points: readonly Point[],
  { width, height }: Size,
): Place[] {
  const side = Math.min(TITLE_WIDTH / 2, width / 8);
  const middle = { x: width / 2, y: (height - TITLE_HEIGHT) / 2 };
  const alongX = spread(points.map(({ x }) => x));
  const alongY = spread(points.map(({ y }) => y));
  const scaleX = Math.min(LONGEST_LINK.x, (width - 2 * side) / alongX.length);
  const scaleY = Math.min(LONGEST_LINK.y, (height - TITLE_HEIGHT - 44) / alongY.length);
  return nodes.map((node, index) => {
    const { x, y } = points[index] as Point;
    return {
      node,
      x: middle.x + (x - alongX.middle) * scaleX,
      y: middle.y + (y - alongY.middle) * scaleY,
      radius: Math.min(14, 5 + 2 * Math.sqrt(node.degree)),
    };
  });
}

function spread(values: readonly number[]): { middle: number; length: number } {
  const least = Math.min(...values);
  const most = Math.max(...values);
  return { middle: (least + most) / 2, length: Math.max(0.01, most - least) };
}

/** Where a title is. */
export interface TitlePlace extends Point {
  /** How far the title goes to the left of `x`, in percent of its width; `y` is its middle */
  shift: 0 | -50 | -100;
}

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const sharedArea = (a: Box, b: Box) =>
  Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
  Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

/** Below its page, or else above it, to the right or to the left. */
function spotsAround(
  { node, x, y, radius }: Place,
  width: number,
): { place: TitlePlace; box: Box }[] {
  const length = Math.min(TITLE_WIDTH, node.title.length * LETTER_WIDTH + 8);
  const away = radius + TITLE_GAP;
  const middle = Math.max(length / 2, Math.min(width - length / 2, x));
  const places: TitlePlace[] = [
    { x: middle, y: y + away + TITLE_HEIGHT / 2, shift: -50 },
    { x: middle, y: y - away - TITLE_HEIGHT / 2, shift: -50 },
    { x: x + away, y, shift: 0 },
    { x: x - away, y, shift: -100 },
  ];
  return places.map((place) => {
    const left = place.x + (place.shift / 100) * length;
    const top = place.y - TITLE_HEIGHT / 2;
    return { place, box: { left, right: left + length, top, bottom: top + TITLE_HEIGHT } };
  });
}

/** The pages with the most links have a title in any case. */
const ALWAYS_NAMED = 4;

/**
 * Finds room for titles, first for those of pages with many links. Only the titles of the few most
 * important pages may cover other pages, and no title covers another one.
 */
export function placeTitles(
  places: readonly Place[],
  { width, height }: Size,
  mostImportantId: string | null | undefined,
): Map<string, TitlePlace> {
  const titles = new Map<string, TitlePlace>();
  const taken: Box[] = [];
  const dots: Box[] = places.map(({ x, y, radius }) => ({
    left: x - radius,
    right: x + radius,
    top: y - radius,
    bottom: y + radius,
  }));
  const rank = ({ node }: Place) => (node.id === mostImportantId ? 1_000 : node.degree);
  const ranked = [...places].sort((a, b) => rank(b) - rank(a));
  for (const [index, page] of ranked.entries()) {
    const spots = spotsAround(page, width)
      .filter(({ box }) => box.left >= 0 && box.right <= width)
      .filter(({ box }) => box.top >= 0 && box.bottom <= height)
      .filter(({ box }) => !taken.some((other) => sharedArea(box, other) > 0))
      .map((spot) => ({
        ...spot,
        covers: dots.reduce((sum, dot) => sum + sharedArea(spot.box, dot), 0),
      }))
      .sort((a, b) => a.covers - b.covers);
    const [best] = spots;
    if (!best || (best.covers > 0 && index >= ALWAYS_NAMED)) continue;
    titles.set(page.node.id, best.place);
    taken.push(best.box);
  }
  return titles;
}
