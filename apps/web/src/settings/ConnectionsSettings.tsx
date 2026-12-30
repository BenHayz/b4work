import type {
  BootstrapPayload,
  PrQueueScope,
  SpaceWithMeta,
  UpdateBrowserAccessSettingsInput,
  UpdatePrQueueSettingsInput,
} from "@b4work/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Bookmark, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { buildBrowserBookmarklet } from "../lib/bookmarklet.ts";
import { formatMoment } from "../lib/date.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useCopyText } from "../lib/useCopyText.ts";
import { useRunRoutine } from "../lib/useRunRoutine.ts";
import { AgentConnections } from "../modules/agents/AgentConnections.tsx";
import { CalendarAppDialog } from "../modules/calendar/CalendarAppDialog.tsx";
import { SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { Switch } from "../ui/Switch.tsx";
import { EmailCard } from "./EmailCard.tsx";
import { SettingsCard } from "./SettingsCard.tsx";
import { LabeledSelect, SpaceSelect } from "./selects.tsx";
import { T3Card } from "./T3Card.tsx";
import { useRoutine } from "./useRoutine.ts";

export function ConnectionsSettings(props: { bootstrap: BootstrapPayload }) {
  const enabled = new Set(
    props.bootstrap.modules.filter((m) => m.effectiveEnabled).map((m) => m.manifest.id),
  );
  const agentsMode =
    props.bootstrap.modules.find((m) => m.manifest.id === "agents")?.globalMode ?? "disabled";
  const agentsActive = agentsMode !== "disabled";
  return (
    <>
      <SettingsCard
        title="AI agents"
        description="Claude Code, Codex, Cursor and others can read your work, take items and report back. They ask before deleting anything, and you can undo everything they did."
      >
        {agentsActive ? (
          <AgentConnections />
        ) : (
          <div className="space-y-3">
            <TurnOn module="Agents" />
            <AgentConnections disconnectOnly />
          </div>
        )}
      </SettingsCard>
      {agentsActive && <T3Card />}
      <SettingsCard
        title="Your calendar app"
        description="Apple Calendar and other calendar apps can show what you planned here next to your appointments."
        action={enabled.has("calendar") && <CalendarAppButton />}
      >
        {!enabled.has("calendar") && <TurnOn module="Calendar" />}
      </SettingsCard>
      <GithubCard
        spaces={props.bootstrap.spaces}
        prReviewQueueEnabled={Boolean(props.bootstrap.prReviewQueueEnabled)}
      />
      <EmailCard spaces={props.bootstrap.spaces} />
      <BrowserBookmarkCard />
      <BrowserAccessCard />
    </>
  );
}

function BrowserBookmarkCard() {
  const copyText = useCopyText();
  const [target, setTarget] = useState<"web" | "desktop">(() =>
    window.b4workDesktop ? "desktop" : "web",
  );
  const [dragHint, setDragHint] = useState(false);
  const linkRef = useRef<HTMLAnchorElement | null>(null);
  const bookmarklet = buildBrowserBookmarklet(
    target === "desktop" ? { kind: "desktop" } : { kind: "web", origin: window.location.origin },
  );

  // Set the bookmarklet `href` imperatively so browsers allow dragging it to the bookmarks bar
  // without React warning on `javascript:` props or CSP firing if someone clicks it in-app.
  useEffect(() => {
    linkRef.current?.setAttribute("href", bookmarklet);
  }, [bookmarklet]);

  return (
    <SettingsCard
      title="Browser bookmark"
      description="Drag this button into your browser's bookmarks bar. Clicking it on any page sends the page title, address, and selected text to B4Work without saving until you press Enter."
      action={
        <SegmentedControl
          label="Open bookmark in"
          value={target}
          onChange={(next) => {
            setTarget(next);
            setDragHint(false);
          }}
          options={[
            { value: "web", label: "Browser" },
            { value: "desktop", label: "Mac app" },
          ]}
        />
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <a
          ref={linkRef}
          href={target === "desktop" ? "b4work://add" : `${window.location.origin}/?capture=`}
          draggable
          onClick={(event) => {
            event.preventDefault();
            setDragHint(true);
          }}
          className={`${SECONDARY_BUTTON} cursor-grab active:cursor-grabbing`}
        >
          <Bookmark className="h-3.5 w-3.5" aria-hidden="true" />
          Add to B4Work
        </a>
        <button
          type="button"
          onClick={() =>
            void copyText(
              bookmarklet,
              "the bookmark",
              "Paste it as the address of a new bookmark in your browser.",
            )
          }
          className={SECONDARY_BUTTON}
        >
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
          Copy bookmark
        </button>
      </div>
      {dragHint && (
        <p role="status" className="text-xs text-ink-secondary">
          Drag “Add to B4Work” onto your browser's bookmarks bar, or click Copy bookmark to add it
          by hand.
        </p>
      )}
    </SettingsCard>
  );
}

function BrowserAccessCard() {
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: queryKeys.authSettings(),
    queryFn: () => api.getAuthSettings(),
  });
  const save = useMutation({
    mutationFn: (input: UpdateBrowserAccessSettingsInput) => api.updateAuthSettings(input),
    onSuccess: (saved) => {
      queryClient.setQueryData(queryKeys.authSettings(), saved);
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    },
    meta: { showsOwnError: true },
  });
  if (!data) return null;

  const { requireBrowserToken, tokenPath, tokenFromEnv, autoCookieAllowed } = data;
  const effectiveChecked = !autoCookieAllowed || requireBrowserToken;
  const description = !autoCookieAllowed
    ? "B4Work is listening on the network, so every new browser has to enter your key once."
    : requireBrowserToken
      ? "New browsers on this computer have to enter your key once. B4Work on this computer and b4work open still sign you in."
      : "Anyone who uses this computer can open B4Work, from other accounts too.";

  return (
    <SettingsCard title="Browser access" description={description}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-xs font-medium text-ink-primary">
          Ask for the key in a new browser
        </span>
        <Switch
          label="Ask for the key in a new browser"
          checked={effectiveChecked}
          disabled={!autoCookieAllowed || save.isPending}
          onChange={(next) => save.mutate({ requireBrowserToken: next })}
        />
      </div>
      {save.error && (
        <p role="alert" className="text-xs text-danger">
          {save.error.message}
        </p>
      )}
      {tokenPath ? (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2 text-xs">
          <dt className="text-ink-secondary">Key file</dt>
          <dd className="break-all font-mono text-ink-primary">{tokenPath}</dd>
        </dl>
      ) : tokenFromEnv ? (
        <p className="text-xs text-ink-secondary">
          Your key is set by <code>B4WORK_TOKEN</code>.
        </p>
      ) : null}
    </SettingsCard>
  );
}

function CalendarAppButton() {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setIsOpen(true)} className={SECONDARY_BUTTON}>
        Get the link
      </button>
      {isOpen && <CalendarAppDialog onClose={() => setIsOpen(false)} />}
    </>
  );
}

function TurnOn(props: { module: string }) {
  return (
    <p className="text-xs text-ink-secondary">
      To use this, turn on {props.module} under{" "}
      <Link to="/settings/$section" params={{ section: "modules" }} className="underline">
        Modules
      </Link>
      .
    </p>
  );
}

function GithubCard(props: { spaces: SpaceWithMeta[]; prReviewQueueEnabled: boolean }) {
  const queryClient = useQueryClient();
  const { routine, update } = useRoutine("github_sync");
  const sync = useRunRoutine();
  const { data, refetch, isFetching } = useQuery({
    queryKey: queryKeys.connectorsStatus(),
    queryFn: () => api.getConnectorsStatus(),
  });
  const prQueue = useQuery({
    queryKey: queryKeys.prQueue("settings"),
    queryFn: () => api.getPrQueue(),
    enabled: props.prReviewQueueEnabled,
  });
  const savePrQueue = useMutation({
    mutationFn: (input: UpdatePrQueueSettingsInput) => api.updatePrQueueSettings(input),
    onSuccess: ({ settings }) => {
      queryClient.setQueryData(queryKeys.prQueue("settings"), (prev: unknown) => {
        const current =
          prev && typeof prev === "object" ? (prev as { queue?: unknown }) : { queue: null };
        return { settings, queue: settings.enabled ? (current.queue ?? null) : null };
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.prQueuePrefix });
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    },
    meta: { showsOwnError: true },
  });
  const github = data?.github;
  if (!routine || !github) return null;

  const prQueueSettings = prQueue.data?.settings;
  const prQueueEnabled = prQueueSettings?.enabled ?? props.prReviewQueueEnabled;
  const spaceId = typeof routine.config.spaceId === "string" ? routine.config.spaceId : "";
  const showSwitch = github.authenticated || github.available || routine.enabled;
  const showPrQueueSwitch = github.authenticated || github.available || prQueueEnabled;
  return (
    <SettingsCard
      title="GitHub"
      description="Read-only connection through the GitHub command line tool. Nothing is changed on GitHub."
      action={
        showSwitch && (
          <Switch
            checked={routine.enabled}
            disabled={!github.authenticated && !routine.enabled}
            label="Sync with GitHub every hour"
            onChange={(enabled) => update.mutate({ id: routine.id, enabled })}
          />
        )
      }
    >
      {github.authenticated ? (
        <>
          <div className="space-y-2">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 basis-56 space-y-0.5 text-xs">
                <p className="font-medium text-ink-primary">Live PR review queue</p>
                <p className="text-ink-secondary">
                  Shows a prioritized list of open pull requests in Views without copying them into
                  your items. Stack blockers and urgent PRs come first; drafts and failing checks
                  stay tucked away.
                </p>
              </div>
              {showPrQueueSwitch && (
                <Switch
                  checked={prQueueEnabled}
                  disabled={savePrQueue.isPending}
                  label="Live PR review queue"
                  onChange={(enabled) => savePrQueue.mutate({ enabled })}
                />
              )}
            </div>
            {savePrQueue.error && (
              <p role="alert" className="text-xs text-danger">
                {savePrQueue.error.message}
              </p>
            )}
            {prQueueEnabled && (
              <div className="flex flex-wrap items-end justify-between gap-3">
                <LabeledSelect
                  label="Include"
                  value={prQueueSettings?.scope ?? "both"}
                  onChange={(value) => savePrQueue.mutate({ scope: value as PrQueueScope })}
                >
                  <option value="both">Review requests & my PRs</option>
                  <option value="review_requested">Review requests only</option>
                  <option value="authored">My open PRs only</option>
                </LabeledSelect>
                <Link to="/views" search={{ view: "pr_review" }} className={SECONDARY_BUTTON}>
                  Open PR review queue
                </Link>
              </div>
            )}
          </div>

          <div className="space-y-2 border-t border-border-subtle pt-3">
            <p className="text-xs font-medium text-ink-primary">Copy into items every hour</p>
            <p className="text-xs text-ink-secondary">
              Brings in pull requests waiting for your review and issues assigned to you as B4Work
              items. Leave off if you prefer the live PR review queue above.
            </p>
            <SpaceSelect
              label="Add to"
              spaces={props.spaces}
              value={spaceId}
              onChange={(next) =>
                update.mutate({ id: routine.id, config: { spaceId: next || null } })
              }
            />
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
              <p className={routine.lastStatus === "error" ? "text-danger" : "text-ink-secondary"}>
                {routine.lastRunAt
                  ? `${formatMoment(routine.lastRunAt)}: ${routine.lastSummary}`
                  : "Not synced yet."}
              </p>
              <button
                type="button"
                disabled={sync.isPending}
                onClick={() => sync.mutate(routine)}
                className={SECONDARY_BUTTON}
              >
                {sync.isPending ? "Syncing…" : "Sync now"}
              </button>
            </div>
          </div>
        </>
      ) : (
        <div className="space-y-2 text-xs text-ink-secondary">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="min-w-0 flex-1 basis-64">
              {github.available ? (
                <>
                  The GitHub command line tool isn't signed in. Run <code>gh auth login</code> in a
                  terminal.
                </>
              ) : (
                <>
                  This uses the GitHub command line tool. Get it from{" "}
                  <a
                    href="https://cli.github.com"
                    target="_blank"
                    rel="noreferrer"
                    className="underline"
                  >
                    cli.github.com
                  </a>
                  , then run <code>gh auth login</code> in a terminal.
                </>
              )}
            </p>
            <button
              type="button"
              disabled={isFetching}
              onClick={() => void refetch()}
              className={SECONDARY_BUTTON}
            >
              {isFetching ? "Checking…" : "Check again"}
            </button>
          </div>
          {prQueueEnabled && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle pt-2">
              <span className="text-ink-primary">Live PR review queue is switched on.</span>
              <Switch
                checked={prQueueEnabled}
                disabled={savePrQueue.isPending}
                label="Live PR review queue"
                onChange={(enabled) => savePrQueue.mutate({ enabled })}
              />
            </div>
          )}
          {routine.lastRunAt && (
            <p className={routine.lastStatus === "error" ? "text-danger" : "text-ink-muted"}>
              {`${formatMoment(routine.lastRunAt)}: ${routine.lastSummary}`}
            </p>
          )}
        </div>
      )}
    </SettingsCard>
  );
}
