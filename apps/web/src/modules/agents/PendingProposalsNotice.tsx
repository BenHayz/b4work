import type { Proposal } from "@b4work/contracts";
import { agentName } from "@b4work/contracts/agents";
import { Link } from "@tanstack/react-router";
import { ShieldAlert } from "lucide-react";
import { Bidi } from "../../ui/BidiText.tsx";

/** Quiet notice on an open item or page when an agent has a request waiting on it. */
export function PendingProposalsNotice(props: {
  proposals: readonly Proposal[];
  spaceSlug?: string;
  globalAgentsOn?: boolean;
}) {
  const { proposals, spaceSlug, globalAgentsOn = true } = props;
  if (proposals.length === 0) return null;
  const [first, ...rest] = proposals;
  if (!first) return null;

  const linkClass = "shrink-0 font-medium text-link underline-offset-2 hover:underline";

  return (
    <div
      role="note"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-surface-card px-3 py-2 text-xs text-ink-secondary"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
        <p className="min-w-0 flex-1 break-words">
          <span className="text-ink-primary">{agentName(first.requestedBy)}</span> asks:{" "}
          <span className="text-ink-primary">
            "<Bidi className="b4-bidi">{first.title}</Bidi>"
          </span>
          {rest.length > 0 && ` (+${rest.length} more)`}
        </p>
      </div>
      {!globalAgentsOn && spaceSlug ? (
        <Link
          to="/s/$slug"
          params={{ slug: spaceSlug }}
          search={{ view: "agents" }}
          className={linkClass}
        >
          Look at it
        </Link>
      ) : (
        <Link to="/agents" className={linkClass}>
          Look at it
        </Link>
      )}
    </div>
  );
}
