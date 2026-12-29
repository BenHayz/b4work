import { B4WORK_VERSION } from "@b4work/contracts";
import type { FetchMessageObject, FetchQueryObject, ImapFlowOptions } from "imapflow";
import { MAX_HEADERS_LEN, parseHeaders } from "./emailSender.ts";
import { isLoopbackHost } from "./security.ts";

export interface InboxEmail {
  /** The email's number in the Inbox. */
  uid: number;
  /** Stays the same when the email moves to another folder. */
  messageKey: string;
  threadKey: string;
  receivedAt: string;
}

/** What B4Work does with a mailbox. It can't send, delete or change emails. */
export interface Mailbox {
  /** Emails in the Inbox whose From line mentions one of these addresses, oldest first. */
  list(senders: readonly string[], since: Date): Promise<InboxEmail[]>;
  /** The email's header lines, cut off at `MAX_HEADERS_LEN`. Null when it's gone. */
  readHeaders(uid: number): Promise<Uint8Array | null>;
  /** The email as it was sent, without marking it as read. Null when it's gone. */
  read(uid: number): Promise<Uint8Array | null>;
  /** Everything in the Inbox from a listed thread, whoever sent it, if the server groups threads. */
  listThread(threadKey: string): Promise<Array<{ uid: number; receivedAt: string }>>;
  /** Throws when finished threads can't be moved to this folder. */
  checkFolder(folder: string): Promise<void>;
  /** Moves emails from the Inbox to a folder, and creates the folder if needed. */
  file(uids: readonly number[], folder: string): Promise<void>;
  /** False when the connection has ended, after which nothing else works either. */
  isConnected(): boolean;
  close(): Promise<void>;
}

export interface MailboxLogin {
  host: string;
  port: number;
  address: string;
  password: string;
}

export type OpenMailbox = (login: MailboxLogin, signal?: AbortSignal) => Promise<Mailbox>;

export class MailboxLoginError extends Error {}

/** Thrown when the Inbox UIDVALIDITY changes mid-check so stale UIDs are never read or moved. */
export class MailboxChangedError extends Error {}

/** Email services allow about 25 MB of attachments, which take up a third more in transit. */
const MAX_EMAIL_BYTES = 40 * 1024 * 1024;

/** Folders whose contents are deleted sooner or later, or that mean something else. */
const UNSUITABLE_FOLDERS: Readonly<Record<string, string>> = {
  "\\Trash": "deleted emails",
  "\\Junk": "spam",
  "\\Drafts": "drafts",
  "\\Sent": "sent emails",
};

export const openImapMailbox: OpenMailbox = async (login, signal) => {
  signal?.throwIfAborted();
  // Loaded here so that B4Work only pays for it when email is on
  const { ImapFlow } = await import("imapflow");
  const client = new ImapFlow({
    host: login.host,
    port: login.port,
    ...getEncryption(login.host, login.port),
    auth: { user: login.address, pass: login.password },
    logger: false,
    disableAutoIdle: true,
    clientInfo: {
      name: "B4Work",
      version: B4WORK_VERSION,
      vendor: "",
      "support-url": "",
      os: "",
    },
    connectionTimeout: 30_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  });
  // Failures also reject the command in progress. Without a listener they would stop the daemon.
  client.on("error", () => {});
  const abort = () => client.close();
  signal?.addEventListener("abort", abort, { once: true });

  const close = async () => {
    await client.logout().catch(() => {});
    client.close();
    signal?.removeEventListener("abort", abort);
  };
  const describe = (err: unknown) => describeMailError(err, login.host);

  try {
    await client.connect();
  } catch (err) {
    await close();
    throw describe(err);
  }

  /** The server's own thread ids, by the key B4Work uses for the thread. */
  const serverThreadIds = new Map<string, string>();
  /** Tracks Inbox UIDVALIDITY across EXAMINE/SELECT calls within one check session. */
  let expectedUidValidity: bigint | null = null;
  let uidValidityChanged = false;

  /** Read-only, so looking at an email never changes it. */
  const openInbox = async (readOnly: boolean) => {
    if (uidValidityChanged) {
      throw new MailboxChangedError(
        "The Inbox UIDVALIDITY changed while B4Work was checking mail. B4Work will retry on the next check.",
      );
    }
    const inbox = await client.mailboxOpen("INBOX", { readOnly });
    if (typeof inbox.uidValidity !== "bigint") {
      uidValidityChanged = true;
      throw new MailboxChangedError(
        "The mail server didn't report a valid Inbox UIDVALIDITY. B4Work will retry on the next check.",
      );
    }
    if (expectedUidValidity === null) {
      expectedUidValidity = inbox.uidValidity;
    } else if (inbox.uidValidity !== expectedUidValidity) {
      uidValidityChanged = true;
      throw new MailboxChangedError(
        "The Inbox UIDVALIDITY changed while B4Work was checking mail. B4Work will retry on the next check.",
      );
    }
    return inbox;
  };

  const attempt = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (err) {
      throw describe(err);
    }
  };

  const fetchEmail = (uid: number, parts: FetchQueryObject) =>
    attempt(async () => {
      await openInbox(true);
      return (await client.fetchOne(String(uid), parts, { uid: true })) || null;
    });

  /** The folder's full path, or null when it doesn't exist yet. */
  const findFolder = async (name: string): Promise<string | null> => {
    // Without MOVE, moving means copying and then deleting. B4Work never deletes emails.
    if (!client.capabilities.has("MOVE")) {
      throw new Error(`${login.host} can't move emails between folders.`);
    }
    const folders = await client.list();
    // Some servers keep every folder under a prefix that people don't type
    const paths = [name, `${client.namespace?.prefix ?? ""}${name}`];
    const lowerPaths = paths.map((path) => path.toLowerCase());
    const found =
      folders.find(({ path }) => paths.includes(path)) ??
      folders.find(({ path }) => lowerPaths.includes(path.toLowerCase()));
    const contents = UNSUITABLE_FOLDERS[found?.specialUse ?? ""];
    if (contents) {
      throw new Error(`Choose another folder for finished emails. "${name}" is for ${contents}.`);
    }
    return found?.path ?? null;
  };

  /** Full path to pass to `CREATE`, respecting the server's IMAP `NAMESPACE` prefix. */
  const folderCreatePath = (folder: string): string => {
    const prefix = client.namespace?.prefix ?? "";
    if (!prefix) return folder;
    if (folder.toLowerCase().startsWith(prefix.toLowerCase())) {
      return `${prefix}${folder.slice(prefix.length)}`;
    }
    return `${prefix}${folder}`;
  };

  return {
    list: (senders, since) =>
      attempt(async () => {
        const inbox = await openInbox(true);
        const from = senders.map((address) => ({ from: address }));
        const uids = await client.search(
          {
            // Servers compare days, in their own time zone
            since: new Date(since.getTime() - 24 * 60 * 60 * 1000),
            ...(from.length === 1 ? from[0] : { or: from }),
          },
          { uid: true },
        );
        if (!uids) throw new Error("The mail server refused to search the Inbox.");
        if (uids.length === 0) return [];
        // Gmail has its own ids. Elsewhere an email's headers say which thread it belongs to.
        const headers = client.capabilities.has("X-GM-EXT-1")
          ? {}
          : { headers: ["message-id", "references", "in-reply-to"] };
        const found = await client.fetchAll(
          uids,
          { internalDate: true, threadId: true, ...headers },
          { uid: true },
        );
        const answers = new Map<number, FetchMessageObject>();
        for (const message of found) {
          // One email may have several answers, such as when someone marks it as read right now
          answers.set(message.uid, { ...answers.get(message.uid), ...message });
        }
        return uids
          .map((uid) => {
            const message = answers.get(uid);
            const email = describeEmail(uid, message, String(inbox.uidValidity));
            if (message?.threadId) serverThreadIds.set(email.threadKey, message.threadId);
            return email;
          })
          .filter((email) => email.receivedAt >= since.toISOString())
          .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.uid - b.uid);
      }),

    readHeaders: async (uid) => {
      const bodyParts = [{ key: "HEADER", start: 0, maxLength: MAX_HEADERS_LEN }];
      return (await fetchEmail(uid, { bodyParts }))?.headers ?? null;
    },

    read: async (uid) => {
      const source = { start: 0, maxLength: MAX_EMAIL_BYTES };
      return (await fetchEmail(uid, { source }))?.source ?? null;
    },

    listThread: (threadKey) =>
      attempt(async () => {
        const threadId = serverThreadIds.get(threadKey);
        if (!threadId) return [];
        await openInbox(true);
        const uids = await client.search({ threadId }, { uid: true });
        if (!uids || uids.length === 0) return [];
        const found = await client.fetchAll(uids, { internalDate: true }, { uid: true });
        return found.map(({ uid, internalDate }) => ({
          uid,
          receivedAt: toIso(internalDate) ?? new Date().toISOString(),
        }));
      }),

    checkFolder: (folder) =>
      attempt(async () => {
        await findFolder(folder);
      }),

    file: (uids, folder) =>
      attempt(async () => {
        const path =
          (await findFolder(folder)) ?? (await client.mailboxCreate(folderCreatePath(folder))).path;
        await openInbox(false);
        if (!(await client.messageMove([...uids], path, { uid: true }))) {
          throw new Error(`The mail server refused to move an email to "${folder}".`);
        }
      }),

    isConnected: () => client.usable,

    close,
  };
};

/** Always encrypted, except to a mail server on this computer. */
function getEncryption(host: string, port: number): Partial<ImapFlowOptions> {
  if (isLoopbackHost(host)) {
    return { secure: port === 993, tls: { rejectUnauthorized: false } };
  }
  return port === 143 ? { secure: false, doSTARTTLS: true } : { secure: true };
}

/** Goes by the server's own ids, or else by the headers. Without an answer, only the uid is left. */
function describeEmail(
  uid: number,
  message: FetchMessageObject | undefined,
  uidValidity: string,
): InboxEmail {
  const headers = parseHeaders(message?.headers?.toString("latin1") ?? "") ?? [];
  const readId = (name: string) =>
    /<[^<>\s]+>/.exec(headers.find((header) => header.name === name)?.value ?? "")?.[0];
  const receivedAt = toIso(message?.internalDate);
  const messageId = readId("message-id");
  const messageKey =
    message?.emailId ??
    // With the date, because the sender chooses this id and may use it twice
    (messageId ? `${messageId} ${receivedAt ?? ""}`.trim() : `${uidValidity}:${uid}`);
  return {
    uid,
    messageKey,
    threadKey: message?.threadId
      ? toThreadKey(message.threadId)
      : (readId("references") ?? readId("in-reply-to") ?? messageId ?? messageKey),
    // An email without a date counts as new rather than getting lost
    receivedAt: receivedAt ?? new Date().toISOString(),
  };
}

/** Gmail's thread ids as its web app and API write them. */
function toThreadKey(threadId: string): string {
  return /^\d+$/.test(threadId) ? BigInt(threadId).toString(16) : threadId;
}

/** The thread's page in the mailbox's web app, where B4Work knows its address. */
export function getThreadUrl(host: string, address: string, threadKey: string): string | null {
  if (host !== "imap.gmail.com" || !/^[0-9a-f]+$/.test(threadKey)) return null;
  return `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(address)}#all/${threadKey}`;
}

function toIso(date: Date | string | undefined): string | null {
  const parsed = new Date(date ?? Number.NaN);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function describeMailError(err: unknown, host: string): Error {
  if (err instanceof MailboxChangedError) return err;
  const error = err as Error & {
    authenticationFailed?: boolean;
    code?: string;
    responseText?: string;
  };
  const answer = error.responseText?.replace(/[.\s]+$/, "");
  if (error.authenticationFailed) {
    return new MailboxLoginError(
      `${host} refused the login${answer ? `: ${answer}` : ""}. Check the address and the app password.`,
    );
  }
  const detail = answer || error.message;
  if (!error.code) return new Error(detail);
  const code = detail.includes(error.code) ? "" : ` (${error.code})`;
  return new Error(`Couldn't reach ${host}: ${detail}${code}`);
}
