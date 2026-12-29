import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type {
  EmailCheckResult,
  EmailSettings,
  EmailSetupInput,
  EmailStatus,
  SkippedEmail,
} from "@b4work/contracts";
import {
  addEmail,
  type B4WorkCore,
  B4WorkError,
  clearEmailProblem,
  EMAIL_CLOCK_DIFFERENCE_MS,
  getEmailSettings,
  getFinishedEmailThreads,
  isB4WorkError,
  isEmailAdded,
  isMessageIdAdded,
  type MutationOptions,
  markEmailThreadsFiled,
  removeEmailSettings,
  reportEmailProblem,
  returnEmailItem,
  returnSilentEmailItems,
  takeEmailAgentStarts,
  updateEmailSettings,
} from "@b4work/core";
import { type EmailAgent, readEmailAgent, runEmailAgent, writeEmailAgent } from "./emailAgent.ts";
import {
  getThreadUrl,
  type InboxEmail,
  type Mailbox,
  MailboxChangedError,
  MailboxLoginError,
  type OpenMailbox,
  openImapMailbox,
} from "./emailMailbox.ts";
import {
  dropQuotedHistory,
  type EmailContent,
  readEmail,
  splitForwardedEmail,
} from "./emailMessage.ts";
import { checkSender, MAX_HEADERS_LEN } from "./emailSender.ts";
import { programName } from "./programs.ts";
import { readPrivateFile, writePrivateFile } from "./security.ts";

export const EMAIL_PASSWORD_FILE = "email.password";

export interface EmailWatcher {
  /** Checks for mail now and every few minutes from here on, while email is switched on. */
  start(): void;
  getStatus(): EmailStatus;
  update(input: EmailSetupInput, options?: MutationOptions): EmailStatus;
  /** Removes the mailbox settings, saved app password, agent command and agent log. */
  remove(options?: MutationOptions): EmailStatus;
  /** Checks for mail now, or joins the check that is already running. */
  checkNow(): Promise<EmailCheckResult>;
  stop(): void;
  /** Stops checking and resolves once any in-flight check or tick has finished. */
  drain(): Promise<void>;
  /**
   * Pauses background email checks, aborts and waits for any in-flight check/tick to finish,
   * and clears in-memory mailbox caches before a backup restore. Call the returned callback
   * to resume once the restore completes.
   */
  resetForRestore(): Promise<() => void>;
}

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
/** Far longer than a check takes. A server that never finishes an answer must not end all checks. */
const MAX_CHECK_MS = 15 * 60 * 1000;
/** Mail services block a mailbox that keeps trying a wrong password. */
const LOGIN_RETRY_MS = 60 * 60 * 1000;
/** Three hours of failed checks. Shorter problems, such as a flight without Wi-Fi, solve themselves. */
const FAILED_CHECKS_BEFORE_REPORT = 36;
/** Keeps one check short. The rest follows with the next one. */
const MAX_ADDED_PER_CHECK = 50;
const MAX_READ_ATTEMPTS = 3;
/** The mail server may have had a bad hour, rather than the email a problem. */
const READ_RETRY_MS = 60 * 60 * 1000;

/** An email's headers alone, or all of it. */
type EmailPart = "headers" | "email";

/** What earlier checks found out about emails that are still in the Inbox, by `getInboxKey`. */
class InboxMemory {
  /** Those that weren't added, with what the user is told about them, or null if that's nothing. */
  readonly passedOver = new Map<string, SkippedEmail | null>();
  /** What couldn't be read, once per try. */
  readonly failedReads = new Map<string, EmailPart[]>();
  /** When to try those again whose headers couldn't be read. */
  readonly retryAt = new Map<string, number>();

  /** One more try each, so that a broken email takes up one check an hour at most. */
  retryUnread(now: number): void {
    for (const [key, at] of this.retryAt) {
      if (now < at) continue;
      this.retryAt.delete(key);
      this.passedOver.delete(key);
      this.failedReads.get(key)?.pop();
    }
  }

  keepOnly(keys: ReadonlySet<string>): void {
    for (const entries of [this.passedOver, this.failedReads, this.retryAt]) {
      for (const key of entries.keys()) if (!keys.has(key)) entries.delete(key);
    }
  }
}

/** What one check works with, and what it has done so far. */
interface CheckRun {
  mailbox: Mailbox;
  settings: EmailSettings;
  memory: InboxMemory;
  signal: AbortSignal;
  result: EmailCheckResult;
  listInbox: () => Promise<InboxEmail[]>;
  /** The first problem with a single email, which is reported once everything else is done. */
  readFailure: Error | null;
}

/**
 * Checks a mailbox for mail from approved senders, turns it into items, and moves threads out of
 * the Inbox once their item is closed. Does nothing until the user connects a mailbox.
 */
export function createEmailWatcher(
  core: B4WorkCore,
  options: {
    /** The local data folder. The password gets its own private file there. */
    dataDir: string;
    shutdownSignal?: AbortSignal;
    openMailbox?: OpenMailbox;
    runAgent?: typeof runEmailAgent;
  },
): EmailWatcher {
  const { dataDir, shutdownSignal } = options;
  const openMailbox = options.openMailbox ?? openImapMailbox;
  const runAgent = options.runAgent ?? runEmailAgent;
  const passwordPath = join(dataDir, EMAIL_PASSWORD_FILE);

  let timer: NodeJS.Timeout | undefined;
  let running: { abort: AbortController; done: Promise<EmailCheckResult> } | null = null;
  let inFlightTick: Promise<void> | null = null;
  let stopped = false;
  let restoringCount = 0;
  let restoreGeneration = 0;
  let retryLoginAt = 0;
  let failedChecks = 0;
  let isProblemReported = false;
  let lastCheckedAt: string | null = null;
  let lastError: string | null = null;
  let memory = new InboxMemory();

  async function checkMailbox(signal: AbortSignal, result: EmailCheckResult): Promise<void> {
    const settings = getEmailSettings(core);
    const password = readPrivateFile(passwordPath)?.replace(/[\r\n]+$/, "");
    if (!settings.enabled || settings.since === null) {
      throw new B4WorkError("VALIDATION", "Email is off. Connect a mailbox first.");
    }
    if (!password) throw new B4WorkError("VALIDATION", "Add the mailbox's password first.");

    const since = new Date(settings.since);
    const mailbox = await openMailbox({ ...settings, password }, signal);
    const run: CheckRun = {
      mailbox,
      settings,
      memory,
      signal,
      result,
      listInbox: () => mailbox.list(settings.approvedSenders, since),
      readFailure: null,
    };
    try {
      signal.throwIfAborted();
      const inbox = await run.listInbox();
      signal.throwIfAborted();
      run.memory.keepOnly(new Set(inbox.map(getInboxKey)));
      run.memory.retryUnread(Date.parse(core.nowIso()));
      await addNewEmails(inbox, run);
      signal.throwIfAborted();
      // Checked every time, so that a wrong folder shows before the first thread is finished
      await mailbox.checkFolder(settings.doneFolder);
      signal.throwIfAborted();
      await fileFinishedThreads(inbox, run);
      if (run.readFailure) throw run.readFailure;
    } finally {
      await mailbox.close();
    }
  }

  const isNew = (email: InboxEmail, { passedOver }: InboxMemory) =>
    !isEmailAdded(core, email.messageKey) && !passedOver.has(getInboxKey(email));

  async function addNewEmails(inbox: readonly InboxEmail[], run: CheckRun): Promise<void> {
    const { memory, signal, result } = run;
    const countFailures = (email: InboxEmail) =>
      memory.failedReads.get(getInboxKey(email))?.length ?? 0;
    // Those that couldn't be read before go last, so that they don't hold up the others
    const waiting = inbox
      .filter((email) => isNew(email, memory))
      .sort((a, b) => countFailures(a) - countFailures(b));
    for (const email of waiting) {
      if (result.created + result.updated >= MAX_ADDED_PER_CHECK) return;
      signal.throwIfAborted();
      await addNewEmail(email, run);
    }
  }

  /** Reads the headers first, so that nobody can make B4Work download mail it won't add. */
  async function addNewEmail(email: InboxEmail, run: CheckRun): Promise<void> {
    const { settings, memory, signal, result } = run;
    const { receivedAt } = email;
    const headers = await readOrGiveUp("headers", email, run);
    signal.throwIfAborted();
    if (headers === "later") return;
    const summary = await readContent(headers, UNREADABLE);
    const passOver = (reason: string | null) => {
      const from = formatSender(summary.fromName, summary.fromAddress) || "an unknown sender";
      const subject = summary.subject.slice(0, 200);
      memory.passedOver.set(
        getInboxKey(email),
        reason === null ? null : { from: from.slice(0, 200), subject, receivedAt, reason },
      );
    };
    if (!headers) {
      memory.retryAt.set(getInboxKey(email), Date.parse(core.nowIso()) + READ_RETRY_MS);
      return passOver("B4Work couldn't read it.");
    }

    const sender = checkSender(Buffer.from(headers).toString("latin1"), {
      ...settings,
      receivedAt,
    });
    if (sender.result === "unconfirmed") return passOver(sender.reason);
    if (sender.result === "unapproved" || summary.autoReply === "yes") return passOver(null);
    if (summary.autoReply === "maybe") return passOver("It looks like an automatic reply.");
    if (isMessageIdAdded(core, sender.messageId)) {
      return passOver("It's a copy of an email that was added before.");
    }

    const source = await readOrGiveUp("email", email, run);
    signal.throwIfAborted();
    if (source === "later") return;
    if (source !== null) {
      // Re-verify the downloaded source's own headers so a UID swap or server mismatch can never
      // pair DMARC-approved headers with a different email's body.
      const sourceSender = checkSender(extractSourceHeaders(source), {
        ...settings,
        receivedAt,
      });
      if (
        sourceSender.result !== "confirmed" ||
        sourceSender.address !== sender.address ||
        sourceSender.messageId !== sender.messageId
      ) {
        throw new MailboxChangedError(
          "An email changed between reading its headers and reading its body. B4Work will retry on the next check.",
        );
      }
    }
    const content = await readContent(source, { ...summary, text: UNREADABLE.text });
    signal.throwIfAborted();
    const isUnreadable = content.text === UNREADABLE.text;
    const split = isUnreadable
      ? { wrote: "", forwarded: content.text }
      : splitForwardedEmail(content.text, {
          subject: content.subject,
          hasRfc822Attachment: content.hasRfc822Attachment,
        });
    try {
      const { action } = addEmail(
        core,
        {
          messageKey: email.messageKey,
          threadKey: email.threadKey,
          messageId: sender.messageId,
          from: formatSender(content.fromName, sender.address),
          fromAddress: sender.address,
          approvedSender: true,
          subject: content.subject,
          receivedAt,
          text: content.text,
          replyText: dropQuotedHistory(content.text),
          wrote: split.wrote,
          forwarded: split.forwarded,
          invitation: content.invitation ?? null,
          hasRfc822Attachment: content.hasRfc822Attachment,
          attachments: content.attachments,
          url: getThreadUrl(settings.host, settings.address, email.threadKey),
        },
        { spaceId: settings.spaceId, agentSince: readEmailAgentSince(dataDir) },
      );
      if (action === "created") result.created += 1;
      if (action === "updated") result.updated += 1;
    } catch (err) {
      // One email that can't be added must not hold up the ones after it
      if (!isB4WorkError(err)) throw err;
      passOver(`B4Work couldn't add it: ${err.message}`);
    }
  }

  async function fileFinishedThreads(inbox: readonly InboxEmail[], run: CheckRun): Promise<void> {
    const { mailbox, settings, memory, signal, result } = run;
    const finished = getFinishedEmailThreads(core, inbox);
    if (finished.size === 0) return;
    const threads = new Map<string, Array<{ uid: number; receivedAt: string }>>();
    for (const threadKey of finished.keys()) {
      threads.set(threadKey, await mailbox.listThread(threadKey));
    }
    // Listed again after that, so an email that came in meanwhile isn't taken for someone else's
    const listed = new Map((await run.listInbox()).map((email) => [email.uid, email]));

    const uids = new Set<number>();
    const filed: string[] = [];
    for (const [threadKey, closedAt] of finished) {
      const own = [...listed.values()].filter((email) => email.threadKey === threadKey);
      const thread = [...own, ...(threads.get(threadKey) ?? [])];
      const isWaiting = ({ uid }: { uid: number }) => {
        const email = listed.get(uid);
        return email !== undefined && isNew(email, memory);
      };
      // An approved sender wrote again. The next check adds that and reopens the item.
      if (thread.some(isWaiting)) continue;
      // Someone else's email that came in after that may be news to whoever closed the item
      const lastSeen = Date.parse(closedAt) - EMAIL_CLOCK_DIFFERENCE_MS;
      const ready = thread.filter(({ uid, receivedAt }) => {
        const email = listed.get(uid);
        if (email && isEmailAdded(core, email.messageKey)) return true;
        const isListed = email && memory.passedOver.get(getInboxKey(email));
        return !isListed && Date.parse(receivedAt) <= lastSeen;
      });
      if (ready.length === 0) continue;
      for (const { uid } of ready) uids.add(uid);
      filed.push(threadKey);
    }
    signal.throwIfAborted();
    if (uids.size === 0) return;
    await mailbox.file([...uids], settings.doneFolder);
    signal.throwIfAborted();
    markEmailThreadsFiled(core, filed);
    result.filed = filed.length;
  }

  /** Doesn't need the mailbox, so that a mail server that's down doesn't hold up agents. */
  function runAgents(): number {
    if (stopped || restoringCount > 0) return 0;
    const gen = restoreGeneration;
    returnSilentEmailItems(core);
    const settings = getEmailSettings(core);
    const agent = settings.enabled ? readEmailAgent(dataDir) : null;
    if (!agent) return 0;
    let started = 0;
    for (const start of takeEmailAgentStarts(core, agent)) {
      const onFailure = (reason: string) => {
        if (stopped || restoringCount > 0 || gen !== restoreGeneration) return;
        try {
          returnEmailItem(core, start, reason);
        } catch (err) {
          // Called from the agent's process events, where an error would stop the daemon
          console.warn("[b4work-email] couldn't hand an item back:", err);
        }
      };
      try {
        runAgent(agent, start, { dataDir, doneFolder: settings.doneFolder, onFailure });
        started += 1;
      } catch (err) {
        onFailure(err instanceof Error ? err.message : String(err));
      }
    }
    return started;
  }

  async function checkAndReport(signal: AbortSignal): Promise<EmailCheckResult> {
    const result: EmailCheckResult = { created: 0, updated: 0, filed: 0, agentsStarted: 0 };
    let problem: unknown = null;
    try {
      await checkMailbox(signal, result);
      signal.throwIfAborted();
    } catch (err) {
      problem = signal.aborted ? signal.reason : err;
    }
    if (problem === STOPPED) {
      throw new B4WorkError("CONFLICT", "The check was stopped. Try again.");
    }
    try {
      result.agentsStarted = runAgents();
    } catch (err) {
      problem ??= err;
    }

    const { created, updated, filed, agentsStarted } = result;
    if (created + updated + filed + agentsStarted > 0) {
      console.log(
        `[b4work-email] ${created} new, ${updated} updated, ${filed} filed, ${agentsStarted} agent(s) started`,
      );
    }
    if (problem === null) {
      lastCheckedAt = core.nowIso();
      clearProblem();
      clearEmailProblem(core);
      return result;
    }
    const message = problem instanceof Error ? problem.message : String(problem);
    if (message !== lastError) console.warn(`[b4work-email] ${message}`);
    lastError = message;
    failedChecks += 1;
    if (problem instanceof MailboxLoginError) retryLoginAt = Date.now() + LOGIN_RETRY_MS;
    throw problem instanceof B4WorkError ? problem : new B4WorkError("VALIDATION", message);
  }

  async function checkNow(): Promise<EmailCheckResult> {
    // Settings changed during the last check, so let it end and start over
    while (running?.abort.signal.aborted) await running.done.catch(() => {});
    if (stopped) throw new B4WorkError("CONFLICT", "B4Work is shutting down");
    if (restoringCount > 0) {
      throw new B4WorkError("CONFLICT", "A backup is being restored. Try again in a moment.");
    }
    if (!running) {
      const abort = new AbortController();
      const timeout = setTimeout(() => {
        abort.abort(new Error("The mail server didn't finish answering within 15 minutes."));
      }, MAX_CHECK_MS);
      timeout.unref();
      const done = checkAndReport(abort.signal).finally(() => {
        clearTimeout(timeout);
        running = null;
      });
      running = { abort, done };
    }
    return running.done;
  }

  function update(input: EmailSetupInput, mutationOptions?: MutationOptions): EmailStatus {
    const { password, ...patch } = input;
    const before = getEmailSettings(core);
    const isSameMailbox =
      (patch.address ?? before.address) === before.address &&
      (patch.host ?? before.host) === before.host &&
      (patch.port ?? before.port) === before.port;
    const keepsPassword = isSameMailbox && existsSync(passwordPath);
    if ((patch.enabled ?? before.enabled) && !password && !keepsPassword) {
      throw new B4WorkError("VALIDATION", "Add the mailbox's password first");
    }
    core.runInTransaction(() => {
      const { enabled } = updateEmailSettings(core, patch, mutationOptions);
      // No later check could show that the problem is gone
      if (!enabled) clearEmailProblem(core);
      if (!keepsPassword) rmSync(passwordPath, { force: true });
    });
    running?.abort.abort(STOPPED);
    memory = new InboxMemory();
    clearProblem();
    // The old password goes before the new settings apply, and the new one comes after. Whatever
    // fails in between, no password reaches another mail server than the one it's for.
    if (password) writePrivateFile(passwordPath, `${normalizePassword(password)}\n`);
    return getStatus();
  }

  function remove(mutationOptions?: MutationOptions): EmailStatus {
    core.runInTransaction(() => {
      removeEmailSettings(core, mutationOptions);
      clearEmailProblem(core);
      rmSync(passwordPath, { force: true });
      writeEmailAgent(dataDir, null);
    });
    running?.abort.abort(STOPPED);
    memory = new InboxMemory();
    lastCheckedAt = null;
    clearProblem();
    return getStatus();
  }

  function clearProblem(): void {
    lastError = null;
    retryLoginAt = 0;
    failedChecks = 0;
    isProblemReported = false;
  }

  function getStatus(): EmailStatus {
    let agent: EmailAgent | null = null;
    let problem: string | null = null;
    try {
      agent = readEmailAgent(dataDir);
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
    return {
      settings: getEmailSettings(core),
      hasPassword: existsSync(passwordPath),
      lastCheckedAt,
      lastError: lastError ?? problem,
      skipped: [...memory.passedOver.values()]
        .flatMap((listed) => listed ?? [])
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)),
      agent: agent && {
        program: programName(agent.command[0] ?? ""),
        maxPerHour: agent.maxPerHour,
      },
    };
  }

  const tick = async () => {
    if (stopped || restoringCount > 0) return;
    try {
      if (getEmailSettings(core).enabled && Date.now() >= retryLoginAt) await checkNow();
      else runAgents();
    } catch {
      if (!stopped && restoringCount === 0) reportLastingProblem();
    }
  };

  /** Nobody watches these checks, so a problem that won't pass by itself becomes an item. */
  const reportLastingProblem = () => {
    const isLasting = retryLoginAt > 0 || failedChecks >= FAILED_CHECKS_BEFORE_REPORT;
    if (stopped || restoringCount > 0 || !lastError || !isLasting || isProblemReported) return;
    reportEmailProblem(core, lastError);
    isProblemReported = true;
  };

  const start = () => {
    if (stopped || timer) return;
    const run = () => {
      if (stopped || restoringCount > 0) return;
      const p = tick().catch((err) =>
        console.warn("[b4work-email] couldn't report a problem:", err),
      );
      inFlightTick = p;
      void p.finally(() => {
        if (inFlightTick === p) inFlightTick = null;
      });
    };
    timer = setInterval(run, CHECK_INTERVAL_MS);
    timer.unref();
    run();
  };

  const stop = () => {
    stopped = true;
    clearInterval(timer);
    running?.abort.abort(STOPPED);
  };

  const drain = async (): Promise<void> => {
    stop();
    const pending: Array<Promise<unknown>> = [];
    if (running) pending.push(running.done.catch(() => {}));
    if (inFlightTick) pending.push(inFlightTick.catch(() => {}));
    if (pending.length > 0) await Promise.allSettled(pending);
  };

  const clearRestoreState = () => {
    memory = new InboxMemory();
    lastCheckedAt = null;
    clearProblem();
  };

  const resetForRestore = async (): Promise<() => void> => {
    restoringCount += 1;
    restoreGeneration += 1;
    clearRestoreState();
    while (running || inFlightTick) {
      running?.abort.abort(STOPPED);
      const pending: Array<Promise<unknown>> = [];
      if (running) pending.push(running.done.catch(() => {}));
      if (inFlightTick) pending.push(inFlightTick.catch(() => {}));
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
    clearRestoreState();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      restoringCount = Math.max(0, restoringCount - 1);
    };
  };
  shutdownSignal?.addEventListener("abort", stop, { once: true });

  return { start, getStatus, update, remove, checkNow, stop, drain, resetForRestore };
}

/** Ends a check because of new settings or a shutdown, which isn't a problem with the mailbox. */
const STOPPED = new Error("Stopped");

/** What is left of an email that can't be read. */
const UNREADABLE: EmailContent = {
  fromName: "",
  fromAddress: "",
  subject: "",
  text: "[B4Work couldn't read this email. Open it in your mail app.]",
  attachments: [],
  autoReply: "no",
};

/** One email that can't be read must not hold up the ones after it, or go unnoticed. */
async function readContent(
  source: Uint8Array | null,
  fallback: EmailContent,
): Promise<EmailContent> {
  try {
    return source ? await readEmail(source) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Reads an email or its headers. When that fails, it returns "later", to go on with other emails and
 * try again in the next check. After three failures it returns null without another try, because an
 * email that never arrives completely would use up the time of every check.
 */
async function readOrGiveUp(
  part: EmailPart,
  email: InboxEmail,
  run: CheckRun,
): Promise<Uint8Array | null | "later"> {
  const { mailbox, memory } = run;
  const failedReads = memory.failedReads.get(getInboxKey(email)) ?? [];
  if (failedReads.filter((failed) => failed === part).length >= MAX_READ_ATTEMPTS) return null;
  let failure = new Error("The mail server didn't send an email that's in the Inbox.");
  try {
    const answer = await (part === "headers"
      ? mailbox.readHeaders(email.uid)
      : mailbox.read(email.uid));
    if (answer) return answer;
  } catch (err) {
    if (err instanceof MailboxChangedError) throw err;
    if (err instanceof Error) failure = err;
  }
  memory.failedReads.set(getInboxKey(email), [...failedReads, part]);
  // Without a connection, all the others would fail too
  if (!mailbox.isConnected()) throw failure;
  run.readFailure ??= failure;
  return "later";
}

/** Pulls only the raw RFC 5322 header section from a downloaded email, bounded by `MAX_HEADERS_LEN`. */
function extractSourceHeaders(source: Uint8Array): string {
  const raw = Buffer.from(source.subarray(0, MAX_HEADERS_LEN + 4)).toString("latin1");
  const crlfSep = raw.indexOf("\r\n\r\n");
  const lfSep = raw.indexOf("\n\n");
  const sep = crlfSep === -1 ? lfSep : lfSep === -1 ? crlfSep : Math.min(crlfSep, lfSep);
  return sep === -1 ? raw : raw.slice(0, sep);
}

/** Names one email in the Inbox. The key alone won't do: some servers take it from the sender. */
function getInboxKey(email: InboxEmail): string {
  return `${email.uid} ${email.messageKey}`;
}

function readEmailAgentSince(dataDir: string): string | null {
  try {
    return readEmailAgent(dataDir)?.since ?? null;
  } catch {
    return null;
  }
}

function formatSender(name: string, address: string): string {
  return name && address ? `${name} <${address}>` : name || address;
}

/** Google shows app passwords in groups of four letters. The spaces aren't part of them. */
function normalizePassword(password: string): string {
  return /^[a-z]{4}(?:\s[a-z]{4}){3}$/.test(password) ? password.replace(/\s/g, "") : password;
}
