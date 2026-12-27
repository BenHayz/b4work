import { Link } from "@tanstack/react-router";
import type { LucideIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";

/** The sections of some settings, and the one that is open. Each has an address of its own. */
export function SettingsLayout(props: {
  head: ReactNode;
  sections: readonly { id: string; label: string; icon: LucideIcon }[];
  activeId: string;
  /** Where the sections are, such as "/settings". */
  path: string;
  children: ReactNode;
}) {
  const { activeId } = props;
  const activeLink = useRef<HTMLAnchorElement | null>(null);

  // On a phone the sections are in a row that can be wider than the screen
  // biome-ignore lint/correctness/useExhaustiveDependencies: another link is active after a change
  useEffect(() => {
    activeLink.current?.scrollIntoView?.({ block: "nearest", inline: "center" });
  }, [activeId]);

  return (
    <div className="@container mx-auto max-w-4xl space-y-5">
      {props.head}
      <div className="grid gap-5 @2xl:grid-cols-[10rem_minmax(0,1fr)] @2xl:gap-8">
        <nav
          aria-label="Settings sections"
          className="-mx-(--page-side) flex gap-1 overflow-x-auto px-(--page-side) py-1 @2xl:sticky @2xl:top-0 @2xl:mx-0 @2xl:flex-col @2xl:self-start @2xl:overflow-visible @2xl:p-0"
        >
          {props.sections.map(({ id, label, icon: Icon }) => {
            const active = id === activeId;
            return (
              <Link
                key={id}
                ref={active ? activeLink : undefined}
                to={`${props.path}/${id}`}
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
        <div className="min-w-0 space-y-4">{props.children}</div>
      </div>
    </div>
  );
}
