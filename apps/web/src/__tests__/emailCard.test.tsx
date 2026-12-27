import type { EmailStatus } from "@b4work/contracts";
import { getLocalDateKey } from "@b4work/contracts/date";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { EmailCard } from "../settings/EmailCard.tsx";

const NOT_CONNECTED: EmailStatus = {
  settings: {
    enabled: false,
    address: "",
    host: "imap.gmail.com",
    port: 993,
    authServer: "",
    approvedSenders: [],
    doneFolder: "Done",
    spaceId: null,
    since: null,
  },
  hasPassword: false,
  lastCheckedAt: null,
  lastError: null,
  skipped: [],
  agent: null,
};
const CONNECTED: EmailStatus = {
  ...NOT_CONNECTED,
  settings: {
    ...NOT_CONNECTED.settings,
    enabled: true,
    address: "tasks@example.com",
    authServer: "mx.google.com",
    approvedSenders: ["alex@example.com"],
    since: "2026-12-20T09:30:00.000Z",
  },
  hasPassword: true,
  lastCheckedAt: "2026-12-22T10:00:00.000Z",
};

describe("email card", () => {
  let status: EmailStatus;

  beforeEach(() => {
    status = NOT_CONNECTED;
    vi.spyOn(api, "getEmail").mockImplementation(async () => ({ email: status }));
    vi.spyOn(api, "updateEmail").mockImplementation(async () => {
      status = CONNECTED;
      return { email: status };
    });
    vi.spyOn(api, "removeEmail").mockImplementation(async () => {
      status = NOT_CONNECTED;
      return { email: status };
    });
    vi.spyOn(api, "checkEmail").mockImplementation(async () => ({
      result: { created: 2, updated: 0, filed: 1, agentsStarted: 0 },
      email: status,
    }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  async function show(button: string) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <EmailCard spaces={[]} />
        </ToastProvider>
      </QueryClientProvider>,
    );
    return screen.findByRole("button", { name: button });
  }
  const type = (label: string | RegExp, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });

  it("connects a mailbox and checks it", async () => {
    fireEvent.click(await show("Connect a mailbox"));
    type("Mailbox", "tasks@example.com");
    type("App password", "abcd efgh ijkl mnop");
    type("Approved senders", "alex@example.com, sam@example.com");
    type("Move finished threads to", "Complete");
    type("Add mail received since", "2026-12-01");
    fireEvent.submit(screen.getByRole("form", { name: "Mailbox settings" }));

    await screen.findByText("Mailbox checked: 2 new, 0 updated, 1 filed");
    expect(api.updateEmail).toHaveBeenCalledWith({
      enabled: true,
      address: "tasks@example.com",
      password: "abcd efgh ijkl mnop",
      approvedSenders: ["alex@example.com", "sam@example.com"],
      doneFolder: "Complete",
      spaceId: null,
      host: "imap.gmail.com",
      port: 993,
      authServer: undefined,
      since: new Date("2026-12-01T00:00:00").toISOString(),
    });
    expect(screen.getByText("tasks@example.com")).toBeTruthy();
    expect(screen.queryByLabelText("App password")).toBeNull();
  });

  it("changes one setting and leaves the password and start date alone", async () => {
    status = CONNECTED;
    fireEvent.click(await show("Change mailbox settings"));
    const since = getLocalDateKey(new Date("2026-12-20T09:30:00.000Z"));
    expect(screen.getByLabelText("Add mail received since")).toHaveProperty("value", since);
    expect(screen.queryByText("Leave empty to start with new mail.")).toBeNull();
    type("Approved senders", "sam@example.com");
    fireEvent.submit(screen.getByRole("form", { name: "Mailbox settings" }));
    await waitFor(() => expect(api.updateEmail).toHaveBeenCalled());
    expect(vi.mocked(api.updateEmail).mock.calls[0]?.[0]).toMatchObject({
      approvedSenders: ["sam@example.com"],
      authServer: "mx.google.com",
      password: undefined,
      since: undefined,
    });
  });

  it("starts over with the password and the date for another mailbox", async () => {
    status = CONNECTED;
    fireEvent.click(await show("Change mailbox settings"));
    const since = getLocalDateKey(new Date("2026-12-20T09:30:00.000Z"));
    const password = screen.getByLabelText("App password");
    expect(password).toHaveProperty("placeholder", "Leave empty to keep the saved one");
    type("Port", "1993");
    expect(password).toHaveProperty("placeholder", "");
    expect(screen.getByLabelText("Add mail received since")).toHaveProperty("value", since);
    type("Port", "993");

    type("Mailbox", "other@example.com");
    expect(password).toHaveProperty("placeholder", "");
    expect(screen.getByLabelText("Add mail received since")).toHaveProperty("value", "");
    expect(screen.getByText("Leave empty to start with new mail.")).toBeTruthy();

    // The same date counts when it's chosen for the new mailbox
    type("Add mail received since", since);
    fireEvent.submit(screen.getByRole("form", { name: "Mailbox settings" }));
    await waitFor(() => expect(api.updateEmail).toHaveBeenCalled());
    expect(vi.mocked(api.updateEmail).mock.calls[0]?.[0]).toMatchObject({
      address: "other@example.com",
      since: new Date(`${since}T00:00:00`).toISOString(),
    });
  });

  it("validates the IMAP port explicitly without a number spinner", async () => {
    status = CONNECTED;
    fireEvent.click(await show("Change mailbox settings"));
    const port = screen.getByLabelText<HTMLInputElement>("Port");
    expect(port.type).toBe("text");
    expect(port.inputMode).toBe("numeric");

    for (const bad of ["0", "70000", "abc", "993.5"]) {
      type("Port", bad);
      fireEvent.submit(screen.getByRole("form", { name: "Mailbox settings" }));
      expect(screen.getByRole("alert").textContent).toBe("Enter a whole number from 1 to 65535.");
      expect(api.updateEmail).not.toHaveBeenCalled();
    }

    type("Port", "993");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.submit(screen.getByRole("form", { name: "Mailbox settings" }));
    await waitFor(() => expect(api.updateEmail).toHaveBeenCalled());
  });

  it("asks who checks senders on another mail server", async () => {
    status = CONNECTED;
    fireEvent.click(await show("Change mailbox settings"));
    expect(screen.getByRole("link", { name: "App passwords" })).toBeTruthy();
    type("IMAP server", "imap.example.com");
    expect(screen.getByLabelText("Server that checks senders")).toHaveProperty("value", "");
    expect(screen.queryByRole("link", { name: "App passwords" })).toBeNull();
  });

  it("shows what needs attention", async () => {
    const forged = {
      from: "Alex <alex@example.com>",
      subject: "Pay this",
      receivedAt: "2026-12-22T09:00:00.000Z",
      reason: "The mail server couldn't confirm that example.com sent this.",
    };
    status = {
      ...CONNECTED,
      lastError: "imap.gmail.com refused the login.",
      agent: { program: "helper", maxPerHour: 10 },
      // Forged mail often comes in several copies
      skipped: [forged, forged],
    };
    const logError = vi.spyOn(console, "error");
    await show("Check now");
    expect(screen.getByRole("alert").textContent).toBe("imap.gmail.com refused the login.");
    expect(screen.getByText("2 emails left in the Inbox without an item")).toBeTruthy();
    expect(screen.getAllByRole("listitem").map((entry) => entry.textContent)).toEqual([
      "Pay this, from Alex <alex@example.com>. The mail server couldn't confirm that example.com sent this.",
      "Pay this, from Alex <alex@example.com>. The mail server couldn't confirm that example.com sent this.",
    ]);
    expect(logError).not.toHaveBeenCalled();
    expect(screen.getByText("helper")).toBeTruthy();

    fireEvent.click(screen.getByRole("switch", { name: "Check this mailbox" }));
    await waitFor(() => expect(api.updateEmail).toHaveBeenCalledWith({ enabled: false }));
  });

  it("warns that the app password is still saved when switched off", async () => {
    status = {
      ...CONNECTED,
      settings: { ...CONNECTED.settings, enabled: false },
    };
    await show("Change mailbox settings");
    expect(screen.getByText(/switched off/)).toBeTruthy();
    expect(screen.getByText(/app password is still saved on this computer/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove mailbox…" })).toBeTruthy();
  });

  it("confirms and removes a Gmail mailbox, then shows the Google app password reminder", async () => {
    status = { ...CONNECTED, agent: { program: "helper", maxPerHour: 10 } };
    const removeButton = await show("Remove mailbox…");
    expect(screen.getByRole("button", { name: "Change mailbox settings" })).toBeTruthy();

    // Cancelling the dialog leaves the mailbox intact
    fireEvent.click(removeButton);
    const dialog = within(screen.getByRole("dialog", { name: "Remove this mailbox?" }));
    expect(dialog.getByText("tasks@example.com")).toBeTruthy();
    expect(dialog.getByText(/saved app password, and email agent log/i)).toBeTruthy();
    expect(dialog.getByText(/Items that already came from email stay/i)).toBeTruthy();
    expect(dialog.getByText("helper")).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(api.removeEmail).not.toHaveBeenCalled();

    // Confirming removes the mailbox and returns to Connect a mailbox
    fireEvent.click(screen.getByRole("button", { name: "Remove mailbox…" }));
    const confirmDialog = within(screen.getByRole("dialog", { name: "Remove this mailbox?" }));
    fireEvent.click(confirmDialog.getByRole("button", { name: "Remove mailbox" }));

    await screen.findByRole("button", { name: "Connect a mailbox" });
    expect(api.removeEmail).toHaveBeenCalledTimes(1);
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain(
      "Mailbox removed. Also delete the app password in your Google account",
    );
    const link = within(notice).getByRole("link", { name: "App passwords" });
    expect(link.getAttribute("href")).toBe("https://myaccount.google.com/apppasswords");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(screen.queryByRole("button", { name: "Remove mailbox…" })).toBeNull();
  });

  it("shows a mail provider notice when removing a non-Gmail mailbox", async () => {
    status = {
      ...CONNECTED,
      settings: {
        ...CONNECTED.settings,
        host: "imap.example.com",
        authServer: "mx.example.com",
      },
    };
    fireEvent.click(await show("Remove mailbox…"));
    const dialog = within(screen.getByRole("dialog", { name: "Remove this mailbox?" }));
    fireEvent.click(dialog.getByRole("button", { name: "Remove mailbox" }));

    await screen.findByRole("button", { name: "Connect a mailbox" });
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain(
      "Mailbox removed. Also revoke the app password with your mail provider (imap.example.com).",
    );
    expect(within(notice).queryByRole("link")).toBeNull();
  });
});
