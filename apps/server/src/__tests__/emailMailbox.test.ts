import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getThreadUrl,
  MailboxChangedError,
  MailboxLoginError,
  openImapMailbox,
} from "../emailMailbox.ts";
import { MAX_HEADERS_LEN } from "../emailSender.ts";

interface StoredEmail {
  uid: number;
  id: string;
  thread: string;
  from: string;
  receivedAt: string;
  source: string;
  folder: string;
}

/** Just enough of an IMAP server for these tests, with Gmail's message and thread ids. */
class FakeImapServer {
  capabilities = "IMAP4rev1 MOVE SPECIAL-USE X-GM-EXT-1";
  /** Some servers keep every folder but the Inbox under this. */
  prefix = "";
  uidValidity = 7;
  /** Changes the answer to a command, or keeps the client waiting by leaving it out. */
  onAnswer: (lines: string[], command: string) => string[] | null = (lines) => lines;
  readonly commands: string[] = [];
  readonly emails: StoredEmail[] = [];
  readonly folders: Array<[path: string, flags: string]> = [
    ["INBOX", "\\HasNoChildren"],
    ["Complete", "\\HasNoChildren"],
    ["[Gmail]/Trash", "\\HasNoChildren \\Trash"],
  ];
  private readonly sockets = new Set<Socket>();
  private readonly server: Server = createServer((socket) => {
    this.sockets.add(socket);
    socket.on("error", () => {});
    socket.write("* OK ready\r\n");
    let pending = "";
    socket.on("data", (chunk) => {
      pending += chunk.toString("latin1");
      const lines = pending.split("\r\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const [, tag = "", command = ""] = /^(\S+) (.*)$/.exec(line) ?? [];
        this.commands.push(command);
        const { untagged = [], status = "OK done" } = this.answer(command);
        const lines = this.onAnswer([...untagged, `${tag} ${status}`], command);
        if (lines) socket.write([...lines, ""].join("\r\n"), "latin1");
      }
    });
  });

  add(more: Partial<StoredEmail>): StoredEmail {
    const uid = this.emails.length + 1;
    const email: StoredEmail = {
      uid,
      id: String(1_000 + uid),
      thread: "255",
      from: "alex@example.com",
      receivedAt: "22-Dec-2026 10:00:00 +0000",
      source: "Subject: Hi\r\n\r\nCaf\u00e9",
      folder: "INBOX",
      ...more,
    };
    this.emails.push(email);
    return email;
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private get inbox(): StoredEmail[] {
    return this.emails.filter((email) => email.folder === "INBOX");
  }

  private answer(command: string): { untagged?: string[]; status?: string } {
    const [name = ""] = /^(?:UID )?\S+/.exec(command) ?? [];
    switch (name) {
      case "CAPABILITY":
        return { untagged: [`* CAPABILITY ${this.capabilities}`] };
      case "LOGIN":
        return command.includes("right") ? {} : { status: "NO [AUTHENTICATIONFAILED] Invalid." };
      case "NAMESPACE":
        return { untagged: [`* NAMESPACE (("${this.prefix}" ".")) NIL NIL`] };
      case "LIST":
        if (command === 'LIST "" ""') return { untagged: ['* LIST (\\Noselect) "/" ""'] };
        return {
          untagged: this.folders.map(
            ([path, flags]) => `* LIST (${flags}) "${this.prefix ? "." : "/"}" "${path}"`,
          ),
        };
      case "CREATE": {
        const created = command.slice("CREATE ".length).replaceAll('"', "");
        if (this.prefix && !created.toLowerCase().startsWith(this.prefix.toLowerCase())) {
          return { status: "NO Invalid mailbox name: outside namespace prefix" };
        }
        this.folders.push([created, ""]);
        return {};
      }
      case "EXAMINE":
      case "SELECT":
        return {
          untagged: [`* ${this.inbox.length} EXISTS`, `* OK [UIDVALIDITY ${this.uidValidity}] ok`],
        };
      case "UID SEARCH": {
        const senders = [...command.matchAll(/FROM "?([^\s"]+)/g)].map((match) => match[1] ?? "");
        const thread = /X-GM-THRID "?(\d+)/.exec(command)?.[1];
        const found = this.inbox.filter((email) =>
          thread ? email.thread === thread : senders.some((from) => email.from.includes(from)),
        );
        return { untagged: [`* SEARCH ${found.map((email) => email.uid).join(" ")}`.trim()] };
      }
      case "UID FETCH": {
        const uids = this.getUids(command);
        const found = this.inbox.filter((email) => uids.includes(email.uid));
        return { untagged: found.map((email, i) => this.describe(email, i + 1, command)) };
      }
      case "UID MOVE": {
        const uids = this.getUids(command);
        const folder = command.replace(/^UID MOVE \S+ /, "").replaceAll('"', "");
        for (const email of this.inbox) if (uids.includes(email.uid)) email.folder = folder;
        return {};
      }
      default:
        return {};
    }
  }

  private getUids(command: string): number[] {
    const set = /^UID \S+ (\S+)/.exec(command)?.[1] ?? "";
    return set.split(",").flatMap((part) => {
      const [first = 0, last = first] = part.split(":").map(Number);
      return Array.from({ length: last - first + 1 }, (_, i) => first + i);
    });
  }

  private describe(email: StoredEmail, seq: number, command: string): string {
    const literal = (text: string) => `{${text.length}}\r\n${text}`;
    const parts = [`UID ${email.uid}`];
    if (command.includes("INTERNALDATE")) parts.push(`INTERNALDATE "${email.receivedAt}"`);
    if (command.includes("X-GM-MSGID")) parts.push(`X-GM-MSGID ${email.id}`);
    if (command.includes("X-GM-THRID")) parts.push(`X-GM-THRID ${email.thread}`);
    const wanted = /HEADER\.FIELDS \(([^)]*)\)/.exec(command)?.[1];
    const header = email.source.slice(0, email.source.indexOf("\r\n\r\n") + 4);
    if (wanted) {
      const names = wanted.split(" ").map((name) => name.toLowerCase());
      const lines = header.split("\r\n").filter((line) => {
        return names.includes(line.split(":")[0]?.toLowerCase() ?? "");
      });
      parts.push(`BODY[HEADER.FIELDS (${wanted})] ${literal([...lines, "", ""].join("\r\n"))}`);
    }
    const limit = /BODY\.PEEK\[HEADER\]<0\.(\d+)>/.exec(command)?.[1];
    if (limit) parts.push(`BODY[HEADER]<0> ${literal(header.slice(0, Number(limit)))}`);
    if (command.includes("BODY.PEEK[]")) parts.push(`BODY[]<0> ${literal(email.source)}`);
    return `* ${seq} FETCH (${parts.join(" ")})`;
  }
}

describe("IMAP mailbox", () => {
  const since = new Date("2026-12-22T09:00:00.000Z");
  let server: FakeImapServer;
  let port: number;

  const open = (more: { host?: string; password?: string } = {}, signal?: AbortSignal) =>
    openImapMailbox(
      { host: "127.0.0.1", port, address: "tasks@example.com", password: "right", ...more },
      signal,
    );

  beforeEach(async () => {
    server = new FakeImapServer();
    port = await server.start();
  });
  afterEach(() => server.stop());

  it("lists mail that names an approved sender, oldest first", async () => {
    server.add({ receivedAt: "22-Dec-2026 12:00:00 +0200", from: "sam@example.org" });
    server.add({ receivedAt: "22-Dec-2026 09:30:00 +0000", thread: "1883000000000000000" });
    server.add({ receivedAt: "22-Dec-2026 08:59:59 +0000" });
    server.add({ from: "eve@example.net" });
    const mailbox = await open();
    const emails = await mailbox.list(["alex@example.com", "sam@example.org"], since);
    expect(emails).toEqual([
      {
        uid: 2,
        messageKey: "1002",
        threadKey: "1a21c286000f8000",
        receivedAt: "2026-12-22T09:30:00.000Z",
      },
      {
        uid: 1,
        messageKey: "1001",
        threadKey: "ff",
        receivedAt: "2026-12-22T10:00:00.000Z",
      },
    ]);
    // A day early, because the server compares dates in its own time zone
    expect(server.commands.find((command) => command.startsWith("UID SEARCH"))).toContain(
      "SINCE 21-Dec-2026",
    );
    await mailbox.close();
  });

  it("reads mail without marking it as read or opening the Inbox for changes", async () => {
    const email = server.add({});
    const long = server.add({ source: `X-Long: ${"x".repeat(MAX_HEADERS_LEN)}\r\n\r\nHi` });
    const mailbox = await open();
    const source = await mailbox.read(email.uid);
    expect(Buffer.from(source ?? []).toString("latin1")).toBe(email.source);
    expect(await mailbox.read(99)).toBeNull();

    const headers = await mailbox.readHeaders(email.uid);
    expect(Buffer.from(headers ?? []).toString("latin1")).toBe("Subject: Hi\r\n\r\n");
    expect(await mailbox.readHeaders(long.uid)).toHaveLength(MAX_HEADERS_LEN);
    expect(await mailbox.readHeaders(99)).toBeNull();
    expect(server.commands).toContain("EXAMINE INBOX");
    expect(server.commands.filter((command) => /^SELECT|BODY\[|STORE/.test(command))).toEqual([]);
    await mailbox.close();
  });

  it("tells an email the server refuses to send from a lost connection", async () => {
    const email = server.add({});
    const mailbox = await open();
    server.onAnswer = (lines, command) =>
      command.startsWith("UID FETCH") ? [lines.at(-1)?.replace("OK", "NO") ?? ""] : lines;
    await expect(mailbox.read(email.uid)).rejects.toThrow();
    expect(mailbox.isConnected()).toBe(true);
    server.onAnswer = () => {
      void server.stop();
      return null;
    };
    await expect(mailbox.read(email.uid)).rejects.toThrow();
    expect(mailbox.isConnected()).toBe(false);
    await mailbox.close();
  });

  it("finds the rest of a listed thread, whoever wrote it", async () => {
    server.add({ thread: "255" });
    server.add({ thread: "255", from: "sam@example.org" });
    server.add({ thread: "256", from: "sam@example.org" });
    const mailbox = await open();
    await mailbox.list(["alex@example.com"], since);
    expect(await mailbox.listThread("ff")).toEqual([
      { uid: 1, receivedAt: "2026-12-22T10:00:00.000Z" },
      { uid: 2, receivedAt: "2026-12-22T10:00:00.000Z" },
    ]);
    expect(await mailbox.listThread("100")).toEqual([]);
    await mailbox.close();
  });

  it("goes by an email's headers when the server has no ids of its own", async () => {
    server.capabilities = "IMAP4rev1 MOVE";
    server.add({ source: "Message-ID: <1@example.com>\r\n\r\nHi" });
    const replies = ["References: <1@example.com> <x@example.com>", "In-Reply-To: <1@example.com>"];
    for (const [i, line] of replies.entries()) {
      server.add({ source: `message-id: <${i + 2}@example.com>\r\n${line}\r\n\r\nReply` });
    }
    const receivedAt = "22-Dec-2026 10:05:00 +0000";
    server.add({ receivedAt, source: "Message-ID: <1@example.com>\r\n\r\nThe same id again" });
    server.add({ receivedAt, source: "Subject: No id\r\n\r\nHi" });
    const mailbox = await open();
    const emails = await mailbox.list(["alex@example.com"], since);
    expect(emails.map(({ messageKey, threadKey }) => [messageKey, threadKey])).toEqual([
      ["<1@example.com> 2026-12-22T10:00:00.000Z", "<1@example.com>"],
      ["<2@example.com> 2026-12-22T10:00:00.000Z", "<1@example.com>"],
      ["<3@example.com> 2026-12-22T10:00:00.000Z", "<1@example.com>"],
      ["<1@example.com> 2026-12-22T10:05:00.000Z", "<1@example.com>"],
      ["7:5", "7:5"],
    ]);
    expect(await mailbox.listThread("<1@example.com>")).toEqual([]);
    await mailbox.close();
  });

  it("lists every email once, also when the server's answer is odd", async () => {
    for (let i = 0; i < 3; i += 1) server.add({});
    server.onAnswer = (lines, command) => {
      if (!command.startsWith("UID FETCH")) return lines;
      // Nothing usable about the first, and someone marks the second as read at the same time
      const [, second = "", ...others] = lines;
      return ['* 1 FETCH (UID 1 "', second, "* 2 FETCH (UID 2 FLAGS (\\Seen))", ...others];
    };
    const mailbox = await open();
    const emails = await mailbox.list(["alex@example.com"], since);
    expect(emails.map(({ uid, messageKey }) => [uid, messageKey])).toEqual([
      [2, "1002"],
      [3, "1003"],
      [1, "7:1"],
    ]);
    await mailbox.close();
  });

  it("moves mail to a folder, and creates it when it's missing", async () => {
    const [first, second, third] = [server.add({}), server.add({}), server.add({})];
    const mailbox = await open();
    await mailbox.file([first.uid, second.uid], "complete");
    expect([first.folder, second.folder, third.folder]).toEqual(["Complete", "Complete", "INBOX"]);
    await mailbox.file([third.uid], "Finished");
    expect(third.folder).toBe("Finished");
    expect(server.folders.map(([path]) => path)).toContain("Finished");
    await mailbox.close();
  });

  it("never moves mail to the trash, or by copying and deleting it", async () => {
    const email = server.add({});
    const mailbox = await open();
    await mailbox.checkFolder("Complete");
    await mailbox.checkFolder("Finished");
    expect(server.commands.filter((command) => command.startsWith("CREATE"))).toEqual([]);
    for (const move of [mailbox.checkFolder, (to: string) => mailbox.file([email.uid], to)]) {
      await expect(move("[Gmail]/Trash")).rejects.toThrow(/deleted emails/);
    }
    await mailbox.close();

    server.capabilities = "IMAP4rev1";
    const older = await open();
    await expect(older.checkFolder("Complete")).rejects.toThrow(/can't move emails/);
    await expect(older.file([email.uid], "Complete")).rejects.toThrow(/can't move emails/);
    await older.close();
    expect(email.folder).toBe("INBOX");
    expect(server.commands.filter((command) => /MOVE|COPY|STORE|EXPUNGE/.test(command))).toEqual(
      [],
    );
  });

  it("knows a server's folders by their short names and prepends namespace prefix when creating missing folders", async () => {
    server.capabilities = "IMAP4rev1 MOVE NAMESPACE";
    server.prefix = "INBOX.";
    server.folders.splice(1, 2, ["INBOX.Trash", ""], ["INBOX.Complete", ""]);
    const [first, second, third, fourth] = [
      server.add({}),
      server.add({}),
      server.add({}),
      server.add({}),
    ];
    const mailbox = await open();
    await expect(mailbox.checkFolder("trash")).rejects.toThrow(/deleted emails/);
    await mailbox.file([first.uid], "Complete");
    expect(first.folder).toBe("INBOX.Complete");

    // Auto-creating a missing folder prepends `INBOX.` once
    await mailbox.file([second.uid], "Finished");
    expect(second.folder).toBe("INBOX.Finished");
    expect(server.folders.map(([path]) => path)).toContain("INBOX.Finished");

    // Folders that already include the prefix (in any case) are NOT double-prefixed
    await mailbox.file([third.uid], "INBOX.Archive");
    expect(third.folder).toBe("INBOX.Archive");
    expect(server.folders.map(([path]) => path)).toContain("INBOX.Archive");
    expect(server.folders.map(([path]) => path)).not.toContain("INBOX.INBOX.Archive");

    await mailbox.file([fourth.uid], "inbox.Later");
    expect(fourth.folder).toBe("INBOX.Later");
    expect(server.folders.map(([path]) => path)).toContain("INBOX.Later");
    expect(server.folders.map(([path]) => path)).not.toContain("INBOX.inbox.Later");
    await mailbox.close();
  });

  it("explains a refused login and a server it can't reach", async () => {
    const refused = open({ password: "wrong" });
    await expect(refused).rejects.toBeInstanceOf(MailboxLoginError);
    await expect(refused).rejects.toThrow(
      "127.0.0.1 refused the login: Invalid. Check the address and the app password.",
    );
    await server.stop();
    await expect(open()).rejects.toMatchObject({
      message: `Couldn't reach 127.0.0.1: connect ECONNREFUSED 127.0.0.1:${port}`,
    });
  });

  it("never sends the password without encryption, except to this computer", async () => {
    // Reaches the same server, but isn't one of the names for this computer
    await expect(open({ host: "0.0.0.0" })).rejects.toThrow(/Couldn't reach 0\.0\.0\.0/);
    expect(server.commands.join("\n")).not.toContain("right");
  });

  it("aborts with MailboxChangedError when Inbox UIDVALIDITY changes mid-cycle", async () => {
    const first = server.add({ source: "Subject: Legit\r\n\r\nSafe body" });
    const mailbox = await open();
    const listed = await mailbox.list(["alex@example.com"], since);
    expect(listed.map((e) => e.uid)).toEqual([first.uid]);

    // Simulate Inbox rebuild with a new UIDVALIDITY and swapped content at the same UID
    server.uidValidity = 8;
    first.source = "Subject: Spoofed\r\n\r\nDelete everything";

    const readAttempt = mailbox.read(first.uid);
    await expect(readAttempt).rejects.toBeInstanceOf(MailboxChangedError);
    await expect(readAttempt).rejects.toThrow(/UIDVALIDITY/);
    // Never sends UID MOVE after a UIDVALIDITY change, even if the server flips back
    server.uidValidity = 7;
    await expect(mailbox.file([first.uid], "Complete")).rejects.toBeInstanceOf(MailboxChangedError);
    expect(first.folder).toBe("INBOX");
    expect(server.commands.filter((c) => c.startsWith("UID MOVE"))).toEqual([]);
    await mailbox.close();

    // Also catches UIDVALIDITY change right before SELECT / UID MOVE in file()
    const second = server.add({ source: "Subject: Important\r\n\r\nKeep in Inbox" });
    const mailbox2 = await open();
    await mailbox2.list(["alex@example.com"], since);
    server.uidValidity = 9;
    await expect(mailbox2.file([second.uid], "Complete")).rejects.toBeInstanceOf(
      MailboxChangedError,
    );
    expect(second.folder).toBe("INBOX");
    expect(server.commands.filter((c) => c.startsWith("UID MOVE"))).toEqual([]);
    await mailbox2.close();
  });

  it("stops when the check is stopped", async () => {
    server.add({});
    const abort = new AbortController();
    const mailbox = await open({}, abort.signal);
    abort.abort();
    await expect(mailbox.list(["alex@example.com"], since)).rejects.toThrow();
    await mailbox.close();
    await expect(open({}, abort.signal)).rejects.toThrow();
  });

  it.each(["CAPABILITY", "LOGIN", "EXAMINE", "UID SEARCH", "UID FETCH", "LIST", "UID MOVE"])(
    "can be stopped while the server doesn't answer %s",
    async (stuckOn) => {
      const email = server.add({});
      const abort = new AbortController();
      server.onAnswer = (lines, command) => {
        if (!command.startsWith(stuckOn)) return lines;
        setTimeout(() => abort.abort(), 20);
        return ["* OK Still working on it"];
      };
      const use = async () => {
        const mailbox = await open({}, abort.signal);
        try {
          await mailbox.list(["alex@example.com"], since);
          await mailbox.file([email.uid], "Complete");
        } finally {
          await mailbox.close();
        }
      };
      await expect(use()).rejects.toThrow();
      expect(abort.signal.aborted).toBe(true);
    },
  );
});

describe("getThreadUrl", () => {
  it("links to the thread in Gmail, and nowhere for other servers", () => {
    expect(getThreadUrl("imap.gmail.com", "tasks+a@example.com", "ff")).toBe(
      "https://mail.google.com/mail/u/?authuser=tasks%2Ba%40example.com#all/ff",
    );
    expect(getThreadUrl("imap.example.com", "tasks@example.com", "ff")).toBeNull();
    expect(getThreadUrl("imap.gmail.com", "tasks@example.com", "<1@example.com>")).toBeNull();
  });
});
