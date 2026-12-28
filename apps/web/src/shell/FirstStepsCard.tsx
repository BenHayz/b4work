import type { BootstrapPayload, FirstStepId } from "@b4work/contracts";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, Circle, Copy, X } from "lucide-react";
import type { ReactNode } from "react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useToast } from "../lib/toast.tsx";
import { useCopyText } from "../lib/useCopyText.ts";
import { useUpdateFirstSteps } from "../lib/useFirstSteps.ts";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { SampleButton } from "./SampleButton.tsx";

/** Copyable starter sentence shown in First steps once an agent is connected (#147). */
export const SETUP_AGENT_PROMPT =
  "Set up B4Work for me: ask about my projects, routines, and rules for agents, then propose my Spaces, statuses, fields, templates, and habits.";

const STEPS: Record<FirstStepId, { title: string; hint: string }> = {
  add_item: {
    title: "Add something to do",
    hint: "On other pages, press C for the same",
  },
  complete_item: {
    title: "Finish something",
    hint: "Click the circle in front of it",
  },
  open_space: {
    title: "Open a Space",
    hint: "What belongs together, as a list or a board",
  },
  write_page: {
    title: "Write a page",
    hint: "Notes, plans, or how your day went",
  },
  connect_agent: {
    title: "Connect an AI agent",
    hint: "Claude Code, Codex and others can do work for you",
  },
  open_settings: {
    title: "Make it yours",
    hint: "Turn modules on or off, and pick a theme",
  },
};

const STEP = "flex w-full items-start gap-2.5 rounded-md px-2 py-1.5 text-left";
const STEP_LINK = `${STEP} focus-visible:outline-hidden hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-accent`;

/** On Today in a new workspace: what to try first, ticked off as it happens. */
export function FirstStepsCard(props: { bootstrap: BootstrapPayload; onAddItem: () => void }) {
  const { firstSteps, sample, spaces, counts } = props.bootstrap;
  const update = useUpdateFirstSteps();
  const toast = useToast();
  const copy = useCopyText();
  const visibleSteps = firstSteps && !firstSteps.hidden ? firstSteps.steps : [];
  const connectStep = visibleSteps.find((step) => step.id === "connect_agent");
  const { data: connections } = useQuery({
    queryKey: queryKeys.agentConnections(),
    queryFn: () => api.getAgentConnections(),
    enabled: Boolean(connectStep && !connectStep.done),
    retry: false,
    staleTime: 60_000,
  });
  if (!firstSteps || firstSteps.hidden) return null;

  const { steps } = firstSteps;
  const doneCount = steps.filter((step) => step.done).length;
  const space = (spaces.find((s) => s.space.id === sample?.spaceId) ?? spaces[0])?.space;
  const agentConnected =
    Boolean(connectStep?.done) ||
    Boolean(connections?.agents.some((agent) => agent.status === "connected"));

  function hide() {
    update.mutate(
      { hidden: true },
      {
        onSuccess: () =>
          toast.push({
            tone: "info",
            message: "You can show the first steps again under Settings > General",
            actionLabel: "Undo",
            onAction: () => update.mutate({ hidden: false }),
          }),
      },
    );
  }

  function renderTarget(id: FirstStepId, content: ReactNode): ReactNode {
    switch (id) {
      case "add_item":
        return (
          <button type="button" onClick={props.onAddItem} className={STEP_LINK}>
            {content}
          </button>
        );
      case "open_space":
        return space ? (
          <Link to="/s/$slug" params={{ slug: space.slug }} className={STEP_LINK}>
            {content}
          </Link>
        ) : null;
      case "write_page":
        return (
          <Link to="/pages" className={STEP_LINK}>
            {content}
          </Link>
        );
      case "connect_agent":
        return (
          <Link to="/agents" className={STEP_LINK}>
            {content}
          </Link>
        );
      case "open_settings":
        return (
          <Link to="/settings/$section" params={{ section: "modules" }} className={STEP_LINK}>
            {content}
          </Link>
        );
      case "complete_item":
        return <div className={STEP}>{content}</div>;
    }
  }

  return (
    <section
      aria-labelledby="first-steps-title"
      className="rounded-lg border border-border-subtle bg-surface-elevated p-3"
    >
      <div className="flex items-center justify-between gap-2 pl-2">
        <h2 id="first-steps-title" className="text-sm font-semibold text-ink-primary">
          First steps
          <span className="ml-2 text-xs font-normal text-ink-secondary">
            {doneCount === steps.length ? "All done" : `${doneCount} of ${steps.length} done`}
          </span>
        </h2>
        <button type="button" disabled={update.isPending} onClick={hide} className={QUIET_BUTTON}>
          <X className="h-3.5 w-3.5" />
          Hide
        </button>
      </div>

      <ul className="mt-1 grid gap-x-3 sm:grid-cols-2 lg:grid-cols-3">
        {steps.map(({ id, done }) => (
          <li key={id}>
            {renderTarget(
              id,
              <>
                {done ? (
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-success" strokeWidth={3} />
                ) : (
                  <Circle className="mt-0.5 h-4 w-4 shrink-0 text-ink-muted" />
                )}
                <span className="min-w-0">
                  <span
                    className={`block text-sm ${done ? "text-ink-secondary" : "text-ink-primary"}`}
                  >
                    {STEPS[id].title}
                    {done && <span className="sr-only"> (done)</span>}
                  </span>
                  <span className="block text-xs text-ink-secondary">{STEPS[id].hint}</span>
                </span>
              </>,
            )}
          </li>
        ))}
      </ul>

      {agentConnected && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-2.5 pl-2">
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="text-xs font-medium text-ink-primary">Ask your agent to set B4Work up</p>
            <p className="text-xs break-words text-ink-secondary">“{SETUP_AGENT_PROMPT}”</p>
          </div>
          <button
            type="button"
            onClick={() => void copy(SETUP_AGENT_PROMPT, "the setup sentence")}
            className={SECONDARY_BUTTON}
          >
            <Copy className="h-3.5 w-3.5" />
            Copy
          </button>
        </div>
      )}

      {(sample || counts.openItems === 0) && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-2.5 pl-2 text-xs text-ink-secondary">
          {sample
            ? "The examples are from a sample project. What you add or change yourself stays when you remove it."
            : "Do you want to look around first?"}
          <SampleButton sample={sample} />
        </div>
      )}
    </section>
  );
}
