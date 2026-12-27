import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

export function NavItem(props: {
  to: string;
  active: boolean;
  icon: ReactNode;
  label: string;
  badge?: number | string | null;
}) {
  return (
    <Link
      to={props.to}
      aria-current={props.active ? "page" : undefined}
      className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[13px] transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-accent ${
        props.active
          ? "bg-surface-hover font-medium text-ink-primary"
          : "text-ink-secondary hover:bg-surface-hover/60 hover:text-ink-primary"
      }`}
    >
      <span className="flex min-w-0 items-center gap-2.5">
        <span className="shrink-0">{props.icon}</span>
        <span className="b4-bidi truncate">{props.label}</span>
      </span>
      {props.badge !== null && props.badge !== undefined && (
        <span className="rounded-md bg-surface-card px-1.5 py-0.5 text-[11px] tabular-nums text-ink-muted">
          {props.badge}
        </span>
      )}
    </Link>
  );
}
