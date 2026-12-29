import type { PagesGraphEdge, PagesGraphNode } from "@b4work/contracts";
import { sanitizeLabelColor } from "@b4work/contracts/labels";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { type CSSProperties, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { Dialog } from "../../ui/Dialog.tsx";
import { LoadError } from "../../ui/LoadError.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { arrange, fit, placeTitles, TITLE_WIDTH } from "./pageGraphLayout.ts";

type OpenPage = (page: { id: string; spaceId: string | null }) => void;

const colorOf = ({ spaceColor }: PagesGraphNode) =>
  spaceColor ? sanitizeLabelColor(spaceColor) : "var(--color-ink-muted)";

/** Shows which pages link to each other. */
export function PageGraph(props: {
  /** Leaves out the pages of other Spaces */
  spaceId: string | undefined;
  openId: string | undefined;
  onOpenPage: OpenPage;
  onClose: () => void;
}) {
  const { spaceId, openId, onClose } = props;
  const [shown, setShown] = useState<"all" | "around">("all");
  const params = shown === "around" ? { focusPageId: openId, depth: 2 as const } : { spaceId };
  const { data, isError, refetch } = useQuery({
    queryKey: queryKeys.pagesGraph(params),
    queryFn: () => api.getPagesGraph(params),
    placeholderData: keepPreviousData,
  });
  const graphData = isError ? undefined : data;
  const linked = useMemo(
    () => graphData?.nodes.filter(({ isOrphan }) => !isOrphan) ?? [],
    [graphData],
  );
  // With more pages than the answer has room for, those without links are left out
  const alone = graphData?.truncated
    ? []
    : (graphData?.nodes.filter(({ isOrphan, kind }) => isOrphan && kind === "doc") ?? []);
  const isCut = graphData?.truncated && linked.length === graphData.nodes.length;
  const openIsAlone = graphData?.nodes.some(({ id, isOrphan }) => id === openId && isOrphan);
  const spaces = [...new Map(linked.map((node) => [node.spaceName ?? "No Space", node])).entries()];

  const open: OpenPage = (page) => {
    onClose();
    props.onOpenPage(page);
  };

  return (
    <Dialog title="How pages are linked" closeLabel="Close" full onClose={onClose}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p>
          {isCut
            ? `These are the ${linked.length} pages with the most links.`
            : "Each dot is a page, and the ones with more links are bigger."}{" "}
          Choose one to open it.
        </p>
        {openId && !openIsAlone && (
          <SegmentedControl
            label="Show"
            value={shown}
            onChange={setShown}
            options={[
              { value: "all", label: "All pages" },
              { value: "around", label: "Around this page" },
            ]}
          />
        )}
      </div>
      {isError ? (
        <LoadError message="Could not load the pages." onRetry={() => void refetch()} />
      ) : !graphData ? (
        <p>Loading...</p>
      ) : linked.length > 0 ? (
        <Picture nodes={linked} edges={graphData.edges} openId={openId} onOpenPage={open} />
      ) : (
        <p className="rounded-md border border-border-subtle bg-surface-base p-6 text-center">
          No page links to another one yet. To link to one, type [[ in a page.
        </p>
      )}
      {spaces.length > 1 && (
        <ul aria-label="Colors" className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
          {spaces.map(([name, node]) => (
            <li key={name} className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: colorOf(node) }} />
              <span className="b4-bidi">{name}</span>
            </li>
          ))}
        </ul>
      )}
      {alone.length > 0 && (
        <section aria-label="Pages without links" className="text-xs">
          <h3>Not linked with another page:</h3>
          <ul className="mt-1 flex max-h-24 flex-wrap gap-x-3 gap-y-1 overflow-y-auto">
            {alone.map((page) => (
              <li key={page.id} className="max-w-full">
                <button
                  type="button"
                  onClick={() => open(page)}
                  className="b4-bidi text-link block max-w-full truncate rounded -outline-offset-1 hover:underline"
                >
                  {page.title}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </Dialog>
  );
}

const isLinkOf =
  (pageId: string | null) =>
  ({ source, target }: PagesGraphEdge) =>
    source === pageId || target === pageId;

function Picture(props: {
  nodes: readonly PagesGraphNode[];
  edges: readonly PagesGraphEdge[];
  openId: string | undefined;
  onOpenPage: OpenPage;
}) {
  const { nodes, edges, openId } = props;
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const measure = () => {
      setWidth(box.clientWidth);
      setHeight(box.clientHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  const points = useMemo(() => arrange(nodes, edges), [nodes, edges]);
  const places = useMemo(
    () => fit(nodes, points, { width, height }),
    [nodes, points, width, height],
  );
  const placeOf = useMemo(() => new Map(places.map((place) => [place.node.id, place])), [places]);

  /** The page that someone points at */
  const [activeId, setActiveId] = useState<string | null>(null);
  /** That page, and those that it is linked with */
  const active = useMemo(() => {
    if (!activeId) return null;
    const links = edges.filter(isLinkOf(activeId));
    return new Set([activeId, ...links.flatMap(({ source, target }) => [source, target])]);
  }, [activeId, edges]);
  const titles = useMemo(() => {
    const near = active ? places.filter(({ node }) => active.has(node.id)) : places;
    return placeTitles(near, { width, height }, activeId ?? openId);
  }, [places, active, width, height, activeId, openId]);

  return (
    <div
      ref={boxRef}
      className="relative h-[45dvh] overflow-hidden rounded-md border border-border-subtle bg-surface-base sm:h-[55dvh]"
    >
      <svg aria-hidden="true" className="absolute inset-0 h-full w-full">
        {edges.map((edge) => {
          const from = placeOf.get(edge.source);
          const to = placeOf.get(edge.target);
          if (!from || !to) return null;
          const isActive = isLinkOf(activeId)(edge);
          return (
            <line
              key={`${edge.source} ${edge.target}`}
              x1={from.x}
              y1={from.y}
              x2={to.x}
              y2={to.y}
              className={
                isActive
                  ? "stroke-accent stroke-2"
                  : `stroke-border-strong ${active ? "opacity-30" : ""}`
              }
            />
          );
        })}
      </svg>
      <ul aria-label="Linked pages">
        {places.map(({ node, x, y, radius }) => {
          const isOpen = node.id === openId;
          const title = titles.get(node.id);
          const leave = () => setActiveId((id) => (id === node.id ? null : id));
          return (
            <li key={node.id}>
              <button
                type="button"
                aria-label={node.title}
                aria-current={isOpen ? "page" : undefined}
                onClick={() => props.onOpenPage(node)}
                onPointerEnter={() => setActiveId(node.id)}
                onPointerLeave={leave}
                onFocus={() => setActiveId(node.id)}
                onBlur={leave}
                style={{ left: x, top: y }}
                className={`absolute flex h-7 w-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full ${
                  active && !active.has(node.id) ? "opacity-30" : title ? "z-10" : ""
                }`}
              >
                <span
                  className={`rounded-full bg-(--node-color) ${
                    isOpen
                      ? "ring-2 ring-accent ring-offset-2 ring-offset-surface-base forced-colors:border-2 forced-colors:border-[Highlight] forced-colors:bg-[Highlight]"
                      : "forced-colors:border forced-colors:border-[ButtonText] forced-colors:bg-[ButtonFace]"
                  }`}
                  style={
                    {
                      width: radius * 2,
                      height: radius * 2,
                      "--node-color": colorOf(node),
                    } as CSSProperties
                  }
                />
                {title && (
                  <span
                    className={`b4-bidi absolute truncate rounded bg-surface-base/80 px-1 text-2xs ${
                      isOpen || node.id === activeId
                        ? "font-semibold text-ink-primary"
                        : "text-ink-secondary"
                    }`}
                    style={{
                      maxWidth: TITLE_WIDTH,
                      left: 14 + title.x - x,
                      top: 14 + title.y - y,
                      transform: `translate(${title.shift}%, -50%)`,
                    }}
                  >
                    {node.title}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
