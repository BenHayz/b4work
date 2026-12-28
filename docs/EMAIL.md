# Email (optional)

Give B4Work a mailbox of its own, and mail from people you approve becomes items. Once an item is done, its thread moves out of the Inbox. B4Work can't send or delete mail.

## Set up a mailbox

1. Make a dedicated mailbox for B4Work, such as a new Gmail account. Switch on 2-Step Verification, then create an [app password](https://myaccount.google.com/apppasswords).
2. In B4Work, open *Settings → Connections* and enter the address, the app password, and the senders you approve. Or use the CLI, putting the password in a file that you delete afterwards:

   ```bash
   b4work email setup --address tasks@example.com --from alex@example.com --password-file ~/app-password.txt
   ```

   For another mail provider, add `--imap-host <host>` (and `--imap-port <port>` or `--auth-server <name>` if needed).

3. Send the mailbox a task, with its address in **To** or **Cc**. B4Work checks every 5 minutes. Click **Check now** (or run `b4work email check`) to check right away.

## Start an agent on new mail

New mail can also start a local agent command, such as Claude Code. The command gets its task on standard input and talks to B4Work over MCP:

```bash
b4work email agent -- claude --print --allowedTools "mcp__b4work__*"
b4work email agent off
```

Use `--max-per-hour <number>` to limit how many agents can start in an hour. Output from the command is written to `~/.b4work/email-agent.log` (and deleted when you turn the email agent off or remove the mailbox).

## Pause or remove the mailbox

- **Pause checks** while keeping your settings: switch Email off under *Settings → Connections* or run `b4work email off` (and `b4work email on` to resume).
- **Remove the mailbox completely:** choose **Remove mailbox…** under *Settings → Connections* or run `b4work email remove`. That deletes the saved settings, approved senders, `~/.b4work/email.password`, and the email agent config and log, while leaving items already created from email intact. Remember to revoke the app password with your mail provider as well.

## How sender verification works

B4Work only trusts an approved sender when the mailbox's own mail server confirms the address (`dmarc=pass` in `Authentication-Results`). Mail that names an approved sender but isn't confirmed stays in the Inbox, and the Email card in *Settings → Connections* explains why.

See [Architecture: Email (optional)](ARCHITECTURE.md#email-optional) for the full design and limits.
