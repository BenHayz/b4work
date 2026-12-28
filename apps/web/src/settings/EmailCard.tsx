import type { EmailSetupInput, EmailStatus, SpaceWithMeta } from "@b4work/contracts";
import { getLocalDateKey } from "@b4work/contracts/date";
import { countOf } from "@b4work/contracts/words";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import { api } from "../lib/api.ts";
import { formatMoment } from "../lib/date.ts";
import { describeWholeNumberError, parseWholeNumber } from "../lib/numbers.ts";
import { queryKeys } from "../lib/queryKeys.ts";
import { useToast } from "../lib/toast.tsx";
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from "../ui/buttonStyles.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { Switch } from "../ui/Switch.tsx";
import { SettingsCard } from "./SettingsCard.tsx";
import { SpaceSelect } from "./selects.tsx";

const GMAIL_HOST = "imap.gmail.com";
const GOOGLE_APP_PASSWORDS_URL = "https://myaccount.google.com/apppasswords";
const PORT_RANGE = { min: 1, max: 65535 };
const INPUT_CLASS =
  "w-full rounded-md border border-border-subtle bg-surface-base px-2.5 py-1.5 text-xs text-ink-primary placeholder:text-ink-muted focus-visible:outline-hidden focus-visible:border-accent aria-invalid:border-danger";

/** Connects the optional mailbox whose mail becomes items, and shows how it's doing. */
export function EmailCard(props: { spaces: SpaceWithMeta[] }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [isEditing, setIsEditing] = useState(false);
  const [isRemoving, setIsRemoving] = useState(false);
  const [removedHost, setRemovedHost] = useState<string | null>(null);

  const emailQuery = useQuery({
    queryKey: queryKeys.email(),
    queryFn: () => api.getEmail(),
    refetchInterval: 60_000,
  });
  const email = emailQuery.data?.email;

  const check = useMutation({
    mutationFn: () => api.checkEmail(),
    onSuccess: ({ result }) => {
      toast.push({
        tone: "success",
        message: `Mailbox checked: ${result.created} new, ${result.updated} updated, ${result.filed} filed`,
      });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.email() }),
  });

  const save = useMutation({
    mutationFn: (input: EmailSetupInput) => api.updateEmail(input),
    onSuccess: ({ email: saved }) => {
      setRemovedHost(null);
      queryClient.setQueryData(queryKeys.email(), { email: saved });
      setIsEditing(false);
      // Shows right away whether the login works
      if (saved.settings.enabled) check.mutate();
    },
  });

  const remove = useMutation({
    mutationFn: (_host: string) => api.removeEmail(),
    onSuccess: ({ email: removed }, host) => {
      setRemovedHost(host);
      queryClient.setQueryData(queryKeys.email(), { email: removed });
      setIsRemoving(false);
      setIsEditing(false);
    },
  });

  if (!email) return null;
  const { settings } = email;
  const isConnected = settings.address !== "";

  return (
    <SettingsCard
      title="Email"
      description="Turns mail from people you approve into items. Once an item is done, its thread moves out of the Inbox. B4Work can't send or delete mail."
      action={
        isConnected &&
        !isEditing && (
          <Switch
            label="Check this mailbox"
            checked={settings.enabled}
            disabled={save.isPending || remove.isPending}
            onChange={(enabled) => save.mutate({ enabled })}
          />
        )
      }
    >
      {isConnected && !isEditing && <MailboxStatus email={email} />}
      {!isConnected && !isEditing && removedHost !== null && (
        <output className="block text-xs text-ink-secondary">
          {removedHost === GMAIL_HOST ? (
            <>
              Mailbox removed. Also delete the app password in your Google account under{" "}
              <a
                href={GOOGLE_APP_PASSWORDS_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-ink-primary underline"
              >
                App passwords
              </a>
              .
            </>
          ) : (
            <>
              Mailbox removed. Also revoke the app password with your mail provider ({removedHost}).
            </>
          )}
        </output>
      )}
      {isEditing ? (
        <EmailSetupForm
          email={email}
          spaces={props.spaces}
          isSaving={save.isPending}
          onSave={(input) => save.mutate(input)}
          onCancel={() => setIsEditing(false)}
        />
      ) : (
        <div className="flex flex-wrap gap-2">
          {settings.enabled && (
            <button
              type="button"
              disabled={check.isPending}
              onClick={() => check.mutate()}
              className={SECONDARY_BUTTON}
            >
              {check.isPending ? "Checking…" : "Check now"}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setRemovedHost(null);
              setIsEditing(true);
            }}
            className={SECONDARY_BUTTON}
          >
            {isConnected ? "Change mailbox settings" : "Connect a mailbox"}
          </button>
          {isConnected && (
            <button
              type="button"
              disabled={save.isPending || remove.isPending}
              onClick={() => {
                remove.reset();
                setIsRemoving(true);
              }}
              className={`${SECONDARY_BUTTON} text-danger`}
            >
              Remove mailbox…
            </button>
          )}
        </div>
      )}
      {isRemoving && (
        <Dialog
          title="Remove this mailbox?"
          about={settings.address}
          busy={remove.isPending}
          onClose={() => {
            setIsRemoving(false);
            remove.reset();
          }}
          actions={
            <button
              type="button"
              disabled={remove.isPending}
              onClick={() => remove.mutate(settings.host)}
              className={`${SECONDARY_BUTTON} text-danger`}
            >
              {remove.isPending ? "Removing…" : "Remove mailbox"}
            </button>
          }
        >
          <p>
            This deletes the mailbox settings, approved senders, saved app password, and email agent
            log from this computer.
            {email.agent && (
              <>
                {" "}
                New mail will also stop starting <code>{email.agent.program}</code>.
              </>
            )}
          </p>
          <p>
            Items that already came from email stay in B4Work as they are. Finished threads will no
            longer move out of the Inbox.
          </p>
          {remove.error && (
            <p role="alert" className="text-danger">
              {remove.error.message}
            </p>
          )}
        </Dialog>
      )}
    </SettingsCard>
  );
}

function MailboxStatus(props: { email: EmailStatus }) {
  const { settings, hasPassword, lastCheckedAt, lastError, skipped, agent } = props.email;
  return (
    <div className="space-y-1.5 text-xs text-ink-secondary">
      <p>
        <strong className="font-medium text-ink-primary">{settings.address}</strong>
        {settings.enabled
          ? lastCheckedAt
            ? ` · last checked: ${formatMoment(lastCheckedAt)}`
            : " · not checked yet"
          : " · switched off"}
      </p>
      {!settings.enabled && hasPassword && (
        <p className="text-ink-muted">
          The app password is still saved on this computer. Remove the mailbox to delete it.
        </p>
      )}
      {agent && (
        <p>
          New mail starts <code>{agent.program}</code>, and so does handing one of its items to an
          agent. At most {agent.maxPerHour} an hour.
        </p>
      )}
      {settings.enabled && lastError && (
        <p role="alert" className="text-danger">
          {lastError}
        </p>
      )}
      {skipped.length > 0 && (
        <details>
          <summary className="cursor-pointer text-warning">
            {countOf(skipped.length, "email")} left in the Inbox without an item
          </summary>
          <ul className="mt-1 max-h-60 space-y-1 overflow-y-auto">
            {skipped.map((entry, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: two emails can look the same
              <li key={index} className="break-words">
                <span className="text-ink-primary">{entry.subject || "(no subject)"}</span>, from{" "}
                {entry.from}. {entry.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function EmailSetupForm(props: {
  email: EmailStatus;
  spaces: SpaceWithMeta[];
  isSaving: boolean;
  onSave: (input: EmailSetupInput) => void;
  onCancel: () => void;
}) {
  const { settings, hasPassword } = props.email;
  const [address, setAddress] = useState(settings.address);
  const [host, setHost] = useState(settings.host);
  const [port, setPort] = useState(String(settings.port));
  const [portError, setPortError] = useState<string | null>(null);
  const [spaceId, setSpaceId] = useState(settings.spaceId ?? "");
  const portErrorId = useId();
  const parsedPort = parseWholeNumber(port, PORT_RANGE);
  // The saved start date belongs to the saved mailbox, and the password to the server it was for
  const isSavedMailbox =
    address.trim().toLowerCase() === settings.address && host === settings.host;
  const keepsPassword =
    hasPassword && isSavedMailbox && parsedPort.ok && parsedPort.value === settings.port;
  const savedSince =
    isSavedMailbox && settings.since ? getLocalDateKey(new Date(settings.since)) : "";

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!parsedPort.ok) {
      setPortError(describeWholeNumberError(PORT_RANGE));
      return;
    }
    const form = new FormData(event.currentTarget);
    const read = (name: string) => String(form.get(name) ?? "").trim();
    const since = read("since");
    props.onSave({
      enabled: true,
      address: address.trim(),
      password: read("password") || undefined,
      approvedSenders: read("approvedSenders")
        .split(",")
        .map((address) => address.trim())
        .filter(Boolean),
      doneFolder: read("doneFolder"),
      spaceId: spaceId || null,
      host: host.trim(),
      port: parsedPort.value,
      authServer: read("authServer") || undefined,
      since:
        since && since !== savedSince ? new Date(`${since}T00:00:00`).toISOString() : undefined,
    });
  };

  return (
    <form aria-label="Mailbox settings" onSubmit={submit} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Mailbox">
          <input
            type="email"
            required
            autoComplete="off"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="tasks@example.com"
            className={INPUT_CLASS}
          />
        </Field>
        <Field
          label="App password"
          hint={
            host === GMAIL_HOST && (
              <>
                Not your normal password. Google makes one under{" "}
                <a
                  href={GOOGLE_APP_PASSWORDS_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline"
                >
                  App passwords
                </a>{" "}
                once 2-Step Verification is on.
              </>
            )
          }
        >
          <input
            name="password"
            type="password"
            autoComplete="new-password"
            placeholder={keepsPassword ? "Leave empty to keep the saved one" : ""}
            className={INPUT_CLASS}
          />
        </Field>
        <Field label="Approved senders" hint="Separate addresses with commas.">
          <input
            name="approvedSenders"
            type="email"
            multiple
            required
            autoComplete="off"
            defaultValue={settings.approvedSenders.join(", ")}
            placeholder="alex@example.com, sam@example.com"
            className={INPUT_CLASS}
          />
        </Field>
        <Field label="Move finished threads to" hint="A folder, or a label in Gmail.">
          <input
            name="doneFolder"
            required
            maxLength={100}
            defaultValue={settings.doneFolder}
            className={INPUT_CLASS}
          />
        </Field>
        <SpaceSelect
          label="Add new items to"
          spaces={props.spaces}
          value={spaceId}
          onChange={setSpaceId}
        />
        <Field
          label="Add mail received since"
          hint={!savedSince && "Leave empty to start with new mail."}
        >
          <input
            key={savedSince}
            name="since"
            type="date"
            defaultValue={savedSince}
            className={INPUT_CLASS}
          />
        </Field>
      </div>

      <details open={host !== GMAIL_HOST || Boolean(portError)}>
        <summary className="cursor-pointer text-xs text-ink-secondary">
          Mail server, if this isn&apos;t Gmail
        </summary>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          <Field label="IMAP server">
            <input
              required
              value={host}
              onChange={(e) => setHost(e.target.value)}
              className={INPUT_CLASS}
            />
          </Field>
          <Field
            label="Port"
            error={
              portError && (
                <p id={portErrorId} role="alert" className="text-danger">
                  {portError}
                </p>
              )
            }
          >
            <input
              type="text"
              inputMode="numeric"
              aria-invalid={Boolean(portError) || undefined}
              aria-describedby={portError ? portErrorId : undefined}
              value={port}
              onChange={(e) => {
                setPort(e.target.value);
                setPortError(null);
              }}
              className={`${INPUT_CLASS} tabular-nums`}
            />
          </Field>
          <Field
            label="Server that checks senders"
            hint="The first word of the Authentication-Results line in the full headers of any email you received."
          >
            <input
              // The saved name belongs to the saved server
              key={String(host === settings.host)}
              name="authServer"
              defaultValue={host === settings.host ? settings.authServer : ""}
              placeholder={host === GMAIL_HOST ? "mx.google.com" : "mx.example.com"}
              className={INPUT_CLASS}
            />
          </Field>
        </div>
      </details>

      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={props.isSaving} className={PRIMARY_BUTTON}>
          {props.isSaving ? "Saving…" : "Save and check now"}
        </button>
        <button type="button" onClick={props.onCancel} className={SECONDARY_BUTTON}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function Field(props: { label: string; hint?: ReactNode; error?: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-1 text-xs text-ink-secondary">
      {/* biome-ignore lint/a11y/noLabelWithoutControl: the control is passed in as a child */}
      <label className="grid gap-1">
        <span className="block">{props.label}</span>
        {props.children}
      </label>
      {props.error}
      {props.hint && <p className="text-ink-muted">{props.hint}</p>}
    </div>
  );
}
