import { z } from "zod";

/** Turns mail from approved senders into items. Off until someone connects a mailbox. */
export interface EmailSettings {
  enabled: boolean;
  /** The mailbox, and the name B4Work logs in with. */
  address: string;
  host: string;
  port: number;
  /** The mailbox's own mail server, as it signs its `Authentication-Results` header. */
  authServer: string;
  /** Only mail from these addresses becomes items. */
  approvedSenders: string[];
  /** Threads move here from the Inbox once their item is closed. */
  doneFolder: string;
  /** The Space new items go to. Null means Intake. */
  spaceId: string | null;
  /**
   * Mail received before this never becomes items. Set when a mailbox is first switched on, a few
   * minutes back in case the mail server's clock is behind.
   */
  since: string | null;
}

export const DEFAULT_EMAIL_SETTINGS: EmailSettings = {
  enabled: false,
  address: "",
  host: "imap.gmail.com",
  port: 993,
  authServer: "",
  approvedSenders: [],
  doneFolder: "Done",
  spaceId: null,
  since: null,
};

/** Mail servers whose `authServer` name is known, so nobody has to look it up. */
const KNOWN_AUTH_SERVERS: Readonly<Record<string, string>> = {
  "imap.gmail.com": "mx.google.com",
};

export function defaultAuthServer(host: string): string {
  return KNOWN_AUTH_SERVERS[host] ?? "";
}

/** Messages name the field, because the app and the CLI show them as they are. */
function emailAddress(message: string) {
  return z
    .string({ message })
    .trim()
    .toLowerCase()
    .max(254, message)
    .regex(/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/, message);
}

function serverName(message: string) {
  return z
    .string({ message })
    .trim()
    .toLowerCase()
    .max(253, message)
    .regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/, message);
}

const PORT_MESSAGE = "Enter the port as a number from 1 to 65535.";
const AUTH_SERVER_MESSAGE =
  "Enter the full name of the server that checks senders, such as mx.example.com.";
const FOLDER_MESSAGE = "Enter a folder name of up to 100 characters.";

const EmailSettingsPatchSchema = z
  .object({
    enabled: z.boolean(),
    address: emailAddress("Enter the mailbox's full address, such as tasks@example.com."),
    host: serverName("Enter the mail server's name, such as imap.example.com."),
    port: z
      .number({ message: PORT_MESSAGE })
      .int(PORT_MESSAGE)
      .min(1, PORT_MESSAGE)
      .max(65_535, PORT_MESSAGE),
    // At least two parts, because its subdomains count as the same server
    authServer: z
      .literal("")
      .or(
        serverName(AUTH_SERVER_MESSAGE).refine((name) => name.includes("."), AUTH_SERVER_MESSAGE),
      ),
    approvedSenders: z
      .array(emailAddress("Enter each approved sender's full address, such as alex@example.com."))
      .max(50, "You can approve up to 50 senders."),
    doneFolder: z
      .string({ message: FOLDER_MESSAGE })
      .trim()
      .min(1, FOLDER_MESSAGE)
      .max(100, FOLDER_MESSAGE)
      .regex(/^[^\p{Cc}]*$/u, FOLDER_MESSAGE)
      .refine(
        (name) => name.toLowerCase() !== "inbox",
        "Choose a folder other than the Inbox for finished threads.",
      ),
    spaceId: z.string().min(1).nullable(),
    since: z.iso.datetime({ offset: true, error: "Enter a start date and time." }),
  })
  .partial();
export type UpdateEmailSettingsInput = z.infer<typeof EmailSettingsPatchSchema>;

/** What the app and the CLI send. The password goes to its own private file, never the database. */
export const EmailSetupInputSchema = EmailSettingsPatchSchema.extend({
  password: z.string().trim().min(1, "Enter the app password.").max(500).optional(),
}).strict();
export type EmailSetupInput = z.infer<typeof EmailSetupInputSchema>;

/** Mail that names an approved sender, but that B4Work left in the Inbox without adding it. */
export interface SkippedEmail {
  from: string;
  subject: string;
  receivedAt: string;
  reason: string;
}

export interface EmailCheckResult {
  created: number;
  updated: number;
  filed: number;
  agentsStarted: number;
}

export interface EmailStatus {
  settings: EmailSettings;
  hasPassword: boolean;
  lastCheckedAt: string | null;
  lastError: string | null;
  /** The newest first. */
  skipped: SkippedEmail[];
  /** The command that starts an agent on new mail. Only the CLI can change it. */
  agent: { program: string; maxPerHour: number } | null;
}
