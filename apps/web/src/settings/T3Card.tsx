import type {
  T3DisabledNotice,
  T3Model,
  T3Settings,
  T3SyncResult,
  UpdateT3SettingsInput,
} from "@b4work/contracts";
import { countOf } from "@b4work/contracts/words";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../lib/api.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useToast } from "../lib/toast.tsx";
import { useSafeUndo } from "../lib/useItemMutations.ts";
import { LoadError } from "../ui/LoadError.tsx";
import { Switch } from "../ui/Switch.tsx";
import { QUIET_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { SettingsCard } from "./SettingsCard.tsx";
import { LabeledSelect } from "./selects.tsx";

const LIMITS = [1, 3, 5, 10, 20, 50, 100];

function describeDisabledNotice({ activeAgents, cancelledReplies }: T3DisabledNotice): string {
  const parts: string[] = [];
  if (activeAgents > 0) {
    parts.push(
      `${countOf(activeAgents, "agent")} still ${activeAgents === 1 ? "works" : "work"} in T3 Code`,
    );
  }
  if (cancelledReplies > 0) {
    parts.push(
      `${cancelledReplies} ${cancelledReplies === 1 ? "reply wasn't" : "replies weren't"} sent and came back under Needs me`,
    );
  }
  return `${parts.join(", and ")}.`;
}

export function connectionIdForT3Model(model: T3Model | null): string | null {
  if (!model) return null;
  const provider = model.provider.trim().toLowerCase();
  if (!provider) return null;
  if (provider.includes("antigravity")) return "antigravity";
  if (provider.includes("claude") || provider.includes("anthropic")) return "claude-code";
  if (provider.includes("codex") || provider.includes("openai")) return "codex";
  if (provider.includes("gemini")) return "gemini";
  if (provider.includes("copilot")) return "copilot";
  if (provider.includes("cursor")) return "cursor";
  return null;
}

/** Lets people start agents on their items in T3 Code. */
export function T3Card() {
  const queryClient = useQueryClient();
  const [disabledNotice, setDisabledNotice] = useState<T3DisabledNotice | null>(null);
  const { data, isError, refetch, isFetching } = useQuery({
    queryKey: queryKeys.t3(),
    queryFn: () => api.getT3(),
  });
  const save = useMutation({
    mutationFn: (input: UpdateT3SettingsInput) => api.updateT3(input),
    onSuccess: (saved) => {
      setDisabledNotice(saved.t3.disabledNotice ?? null);
      queryClient.setQueryData(queryKeys.t3(), saved);
      void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrapPrefix });
    },
    meta: { showsOwnError: true },
  });
  if (!data) {
    if (!isError) return null;
    return (
      <SettingsCard title="T3 Code">
        <LoadError message="Could not load these settings." onRetry={() => void refetch()} />
      </SettingsCard>
    );
  }
  const { settings, isInstalled } = data.t3;

  return (
    <SettingsCard
      title="T3 Code"
      description="Puts “Work on it” on your items. It starts an agent in T3 Code, which reads the item and works on it in the background. What you reply here goes into the same chat, the item comes back to you when the agent stops, and merging its pull request or settling the chat marks the item done."
      action={
        (isInstalled || settings.enabled) && (
          <Switch
            label="Start agents in T3 Code"
            checked={settings.enabled}
            disabled={save.isPending}
            onChange={(enabled) => save.mutate({ enabled })}
          />
        )
      }
    >
      {save.isPending && save.variables.enabled && (
        <p className="text-xs text-ink-secondary">Asking T3 Code which model you use…</p>
      )}
      {save.error && (
        <p role="alert" className="text-xs text-danger">
          {save.error.message}
        </p>
      )}
      {!settings.enabled && disabledNotice && (
        <p className="text-xs text-warning">{describeDisabledNotice(disabledNotice)}</p>
      )}
      {!isInstalled ? (
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-ink-secondary">
          <p className="min-w-0 flex-1 basis-64">
            T3 Code isn't on this computer. Get it from{" "}
            <a
              href="https://t3.codes/download"
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              t3.codes
            </a>
            , and start a chat there.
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
      ) : (
        settings.enabled && (
          <Choices
            settings={settings}
            isSaving={save.isPending}
            onSave={(input) => save.mutate(input)}
          />
        )
      )}
    </SettingsCard>
  );
}

function describeSyncResult(result: T3SyncResult): string {
  const parts: string[] = [];
  if (result.created > 0) parts.push(`added ${result.created}`);
  if (result.updated > 0) parts.push(`updated ${result.updated}`);
  if (result.completed > 0) parts.push(`completed ${result.completed}`);
  if (parts.length === 0) return "Everything is up to date.";
  const joined = parts.join(", ");
  return `${joined.slice(0, 1).toUpperCase()}${joined.slice(1)}.`;
}

function Choices(props: {
  settings: T3Settings;
  isSaving: boolean;
  onSave: (input: UpdateT3SettingsInput) => void;
}) {
  const { model, maxPerHour, syncThreads } = props.settings;
  const queryClient = useQueryClient();
  const toast = useToast();
  const safeUndo = useSafeUndo();
  const [isChoosing, setIsChoosing] = useState(false);
  const [lastSyncText, setLastSyncText] = useState<string | null>(null);
  const sync = useMutation({
    mutationFn: () => api.syncT3(),
    onSuccess: ({ result }) => {
      const summary = describeSyncResult(result);
      setLastSyncText(summary);
      void queryClient.invalidateQueries();
      toast.push({
        tone: "success",
        message: `T3 Code sync: ${summary}`,
        actionLabel: result.batchId ? "Undo" : undefined,
        onAction: result.batchId ? () => safeUndo.undoBatch(result.batchId as string) : undefined,
      });
    },
    meta: { showsOwnError: true },
  });
  const connections = useQuery({
    queryKey: queryKeys.agentConnections(),
    queryFn: () => api.getAgentConnections(),
  });
  const agents = connections.data?.agents;
  const isNoneConnected = Boolean(agents?.every(({ status }) => status !== "connected"));
  const neededId = connectionIdForT3Model(model);
  const missingAgent =
    !isNoneConnected && neededId
      ? agents?.find(({ id, status }) => id === neededId && status !== "connected")
      : undefined;

  return (
    <>
      {isNoneConnected && (
        <p className="text-xs text-warning">
          Connect an agent above too. Otherwise it can't read your items.
        </p>
      )}
      {missingAgent && (
        <p className="text-xs text-warning">
          Connect {missingAgent.name} above too. New chats run with {model?.model}, so it can't read
          your items until it's connected.
        </p>
      )}
      <div className="flex flex-wrap items-start gap-3">
        {isChoosing ? (
          <ModelSelect
            current={model}
            onChoose={(chosen) => {
              setIsChoosing(false);
              if (chosen) props.onSave({ model: chosen });
            }}
          />
        ) : (
          <div className="min-w-0 flex-1 basis-48 space-y-1 text-xs">
            <p className="text-ink-secondary">New chats run with</p>
            <p className="flex min-h-7.5 flex-wrap items-center gap-x-2 text-ink-primary">
              <span className="min-w-0 break-words">
                {model ? describeModel(model) : "What T3 Code chooses"}
              </span>
              <button
                type="button"
                aria-label="Change the model"
                disabled={props.isSaving}
                onClick={() => setIsChoosing(true)}
                className={QUIET_BUTTON}
              >
                Change
              </button>
            </p>
          </div>
        )}
        <LabeledSelect
          label="Start at most"
          value={String(maxPerHour)}
          onChange={(value) => props.onSave({ maxPerHour: Number(value) })}
        >
          {[...new Set([...LIMITS, maxPerHour])]
            .sort((a, b) => a - b)
            .map((limit) => (
              <option key={limit} value={limit}>
                {countOf(limit, "agent")} an hour
              </option>
            ))}
        </LabeledSelect>
      </div>
      <div className="space-y-2 border-t border-border-subtle pt-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-56 space-y-0.5 text-xs">
            <p className="font-medium text-ink-primary">
              Sync open pull requests and waiting chats
            </p>
            <p className="text-ink-secondary">
              Brings open pull requests and chats waiting for your input in T3 Code into Needs me,
              matched to each Space's folder, and marks them done when merged or settled.
            </p>
          </div>
          <Switch
            label="Sync open pull requests and waiting chats"
            checked={syncThreads}
            disabled={props.isSaving}
            onChange={(next) => props.onSave({ syncThreads: next })}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
          <p className={sync.error ? "text-danger" : "text-ink-secondary"}>
            {sync.error
              ? sync.error.message
              : (lastSyncText ??
                (syncThreads
                  ? "Checks T3 Code while it's open, slowing down when nothing changes."
                  : "Items are still marked done when their pull request is merged."))}
          </p>
          <button
            type="button"
            disabled={sync.isPending}
            onClick={() => sync.mutate()}
            className={SECONDARY_BUTTON}
          >
            {sync.isPending ? "Syncing…" : "Sync now"}
          </button>
        </div>
      </div>
    </>
  );
}

/** T3 Code doesn't say what there is, so these are the ones that someone has used there. */
function ModelSelect(props: {
  current: T3Model | null;
  onChoose: (model: T3Model | null) => void;
}) {
  const { data, error, refetch } = useQuery({
    queryKey: queryKeys.t3Models(),
    queryFn: () => api.listT3Models(),
  });
  if (error && !data) {
    return <LoadError message={error.message} onRetry={() => void refetch()} />;
  }
  if (!data) return <p className="flex-1 basis-48 text-xs text-ink-secondary">Asking T3 Code…</p>;
  const isCurrent = (model: T3Model) => JSON.stringify(model) === JSON.stringify(props.current);
  const models = [
    ...(props.current ? [props.current] : []),
    ...data.models.filter((model) => !isCurrent(model)),
  ];
  return (
    <div className="min-w-0 flex-1 basis-48 space-y-1">
      <LabeledSelect
        label="New chats run with"
        value={props.current ? "0" : ""}
        onChange={(index) => props.onChoose(models[Number(index)] ?? null)}
      >
        {!props.current && <option value="">Choose a model</option>}
        {models.map((model, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: that's what the choice goes by
          <option key={index} value={index}>
            {describeModel(model)}
          </option>
        ))}
      </LabeledSelect>
      <p className="text-xs text-ink-muted">
        These are from your last chats. For another one, start a chat with it in T3 Code first.
      </p>
    </div>
  );
}

/** "claude-opus-5-5, high" */
function describeModel({ model, options }: T3Model): string {
  const chosen = options.flatMap(({ id, value }) => (value === true ? id : value || []));
  return [model, ...chosen].join(", ");
}
