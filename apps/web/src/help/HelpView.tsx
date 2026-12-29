import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { useEffect, useRef } from "react";
import { MarkdownPreview } from "../ui/MarkdownPreview.tsx";
import { HELP_TOPIC_MARKDOWN } from "./content.ts";
import { findHelpTopic, HELP_TOPICS, type HelpTopicId } from "./sections.ts";

/** GitHub-compatible heading anchor slug (handles repeated headings with `-1`, `-2`, ...). */
function assignHeadingIds(root: HTMLElement): void {
  const counts = new Map<string, number>();
  for (const heading of root.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")) {
    const base = (heading.textContent ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
      .replace(/ /g, "-");
    if (!base) continue;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    heading.id = seen === 0 ? base : `${base}-${seen}`;
  }
}

const GUIDE_LINK_RE = /^(?:\.\/)?([a-z0-9-]+)\.md(?:#(.+))?$/i;

/** Offline in-app guide rendered from `docs/guide/*.md` bundled at build time. */
export function HelpView(props: { topicId: HelpTopicId }) {
  const { topicId } = props;
  const navigate = useNavigate();
  const hash = useRouterState({ select: (state) => state.location.hash });
  const activeLinkRef = useRef<HTMLAnchorElement | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);

  const index = HELP_TOPICS.findIndex((topic) => topic.id === topicId);
  const prevTopic = index > 0 ? HELP_TOPICS[index - 1] : null;
  const nextTopic = index >= 0 && index < HELP_TOPICS.length - 1 ? HELP_TOPICS[index + 1] : null;
  const markdown = HELP_TOPIC_MARKDOWN[topicId];

  // Keep active topic pill visible on narrow screens where the nav scrolls horizontally.
  // biome-ignore lint/correctness/useExhaustiveDependencies: another link is active after switching topic
  useEffect(() => {
    activeLinkRef.current?.scrollIntoView?.({ block: "nearest", inline: "center" });
  }, [topicId]);

  // Assign heading IDs and scroll to the requested anchor (or top of the article).
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when markdown/topic/hash changes
  useEffect(() => {
    const article = articleRef.current;
    if (!article) return;
    assignHeadingIds(article);
    const targetId = hash.replace(/^#/, "");
    if (targetId) {
      const target = document.getElementById(targetId);
      if (target) {
        target.scrollIntoView?.({ block: "start" });
        return;
      }
    }
    article.closest("main")?.scrollTo?.({ top: 0 });
  }, [topicId, hash, markdown]);

  // Turn cross-links between `docs/guide/*.md` pages and same-page `#anchors` into in-app navigation.
  useEffect(() => {
    const article = articleRef.current;
    if (!article) return;
    const onClick = (event: MouseEvent) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      const anchor = target?.closest<HTMLAnchorElement>("a[href]");
      if (!anchor) return;
      const href = anchor.getAttribute("href");
      if (!href) return;

      if (href.startsWith("#")) {
        const id = href.slice(1);
        const el = id ? document.getElementById(id) : null;
        if (el) {
          event.preventDefault();
          el.scrollIntoView?.({ block: "start" });
        }
        return;
      }

      const match = GUIDE_LINK_RE.exec(href);
      if (!match?.[1]) return;
      const linked = findHelpTopic(match[1].toLowerCase());
      if (!linked) return;
      event.preventDefault();
      void navigate({
        to: "/help/$topic",
        params: { topic: linked.id },
        hash: match[2] || undefined,
      });
    };
    article.addEventListener("click", onClick);
    return () => article.removeEventListener("click", onClick);
  }, [navigate]);

  return (
    <div className="@container mx-auto max-w-4xl space-y-5">
      <div className="space-y-1">
        <h1 className="text-xl font-semibold text-ink-primary">Help</h1>
        <p className="text-sm text-ink-secondary">
          A guide to using B4Work. Everything here is built into the app and works offline.
        </p>
      </div>

      <div className="grid gap-5 @2xl:grid-cols-[13.5rem_minmax(0,1fr)] @2xl:gap-8">
        <nav
          aria-label="Help topics"
          className="-mx-(--page-side) flex gap-1 overflow-x-auto px-(--page-side) py-1 @2xl:sticky @2xl:top-0 @2xl:mx-0 @2xl:flex-col @2xl:self-start @2xl:overflow-visible @2xl:p-0"
        >
          {HELP_TOPICS.map(({ id, label, icon: Icon }) => {
            const active = id === topicId;
            return (
              <Link
                key={id}
                ref={active ? activeLinkRef : undefined}
                to="/help/$topic"
                params={{ topic: id }}
                aria-current={active ? "page" : undefined}
                className={`flex shrink-0 items-center gap-2.5 whitespace-nowrap rounded-md px-2.5 py-1.5 text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-accent ${
                  active
                    ? "bg-surface-hover text-ink-primary forced-colors:bg-[Highlight] forced-colors:font-medium forced-colors:text-[HighlightText]"
                    : "text-ink-secondary hover:bg-surface-hover/60 hover:text-ink-primary"
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                {label}
              </Link>
            );
          })}
        </nav>

        <div className="min-w-0 space-y-6">
          <article
            ref={articleRef}
            className="rounded-xl border border-border-subtle bg-surface-elevated p-5 text-sm text-ink-primary sm:p-6"
          >
            <MarkdownPreview markdown={markdown} linkRemoteImages allowGuideLinks />
          </article>

          {(prevTopic || nextTopic) && (
            <nav
              aria-label="Adjacent guide pages"
              className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-4 text-sm"
            >
              {prevTopic ? (
                <Link
                  to="/help/$topic"
                  params={{ topic: prevTopic.id }}
                  className="inline-flex items-center gap-2 rounded-md px-2.5 py-1.5 text-ink-secondary transition-colors focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <ArrowLeft className="h-4 w-4 shrink-0" />
                  <span>{prevTopic.label}</span>
                </Link>
              ) : (
                <span />
              )}
              {nextTopic && (
                <Link
                  to="/help/$topic"
                  params={{ topic: nextTopic.id }}
                  className="inline-flex items-center gap-2 rounded-md px-2.5 py-1.5 text-ink-secondary transition-colors focus-visible:outline-hidden hover:bg-surface-hover hover:text-ink-primary focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <span>{nextTopic.label}</span>
                  <ArrowRight className="h-4 w-4 shrink-0" />
                </Link>
              )}
            </nav>
          )}
        </div>
      </div>
    </div>
  );
}
