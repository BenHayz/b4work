# B4Work

A modular, local-first, agent-native **project manager, daily life tracker, and MCP control plane** — uniting work, daily life, external senses, and coding agents in one calm **"Needs Me"** attention queue.

## Documentation

- [Architecture & Design SSOT](docs/ARCHITECTURE.md) — Core primitives, 10-module slot system, SQLite + FTS5 storage, scoped-token security model, MCP control plane & Standing Orders, Vault Mirror, and daemon scheduler.
- [Changelog](CHANGELOG.md) — What each version brings.
- [Roadmap](docs/ROADMAP.md) — What comes next.

## Install

You need [Node.js](https://nodejs.org) 22.18 or newer, on macOS, Linux or Windows. B4Work isn't on npm yet, so for now it's installed from this repository, which needs [pnpm](https://pnpm.io) too:

```bash
pnpm install
pnpm install:app
```

B4Work then runs at `http://127.0.0.1:4310` and starts whenever you log in. On a Mac, there is also an app for it in your Applications folder. To update, run `git pull` and the same two commands. If the new version doesn't start, the one you had comes back with your data.

- **The Mac app:** press ⌃⌘B in any other app to add an item. The icon in the menu bar shows how much waits for you, and notifications also come while the window is closed. After you quit the app, B4Work goes on in the background, so that agents can use it
- **A window of its own on Linux and Windows:** in Chrome or Edge choose *Install B4Work*
- **The `b4work` command:** `npm install -g ~/.b4work/app` makes it available in your terminal. `b4work help` lists what it can do
- **Add from anywhere:** `http://127.0.0.1:4310/?capture=Buy%20milk` opens B4Work with that text for a new item, for launchers and bookmarks
- **Your data:** `~/.b4work/state.sqlite`, and the files you add in `~/.b4work/files`. Daily backups are in `~/.b4work/backups`. *Settings → Backups* goes back to any of them, and saves what you have now first
- **Deleting vs. deleting for good:** Deleting an item, page, habit, cycle, or Space moves it to *History → Trash* so you can restore it, and edited text stays in *History* (and page *Versions*) for Undo. To permanently erase sensitive data (like an accidentally pasted password or uploaded file), use **Delete for good** in *History → Trash* or **Remove details from history** in *History* / *Show history* (and **Remove from history** on older page versions). That removes the data, history, search index entries, and any files nothing else uses, and offers to delete earlier local backups on this computer — copies in another backup folder stay there until you delete them yourself
- **A copy elsewhere:** choose a folder under *Settings → Backups → Copies in another folder*. Copies there go into a subfolder named after this computer and are kept until you delete them. Never sync `~/.b4work` itself: it holds passwords and the live database
- **Shared computers:** anyone who uses this computer can open B4Work, from other accounts too. If you share a computer with other accounts, turn on *Ask for the key in a new browser* under *Settings → Connections* — new browsers will ask for your key once, while the Mac app and `b4work open` still sign you in
- **From another computer:** run `b4work serve --host <address>` to reach B4Work from another computer on your network. A browser there shows the **Open B4Work** page and asks for the token from `~/.b4work/daemon.token` (or `B4WORK_TOKEN`). Terminal commands from another computer use `--host <address>` (or `B4WORK_URL`) with `B4WORK_TOKEN`
- **Another port:** `b4work install --port 4400`
- **Trouble starting:** `b4work status` says whether it runs, and `~/.b4work/daemon.log` says what went wrong
- **Remove it:** `b4work uninstall`, and on a Mac also move the app to the Trash. Your data stays until you delete `~/.b4work`

On a Linux without systemd, B4Work can't start by itself: run `b4work start` after you log in. On a server, `loginctl enable-linger` keeps it running while you are logged out.

## Moving to a new computer

B4Work is for one computer at a time: sharing a backup folder does not sync two live computers.

1. On the old computer, make a fresh backup under *Settings → Backups* and copy it to a cloud drive or a USB stick (*Copies in another folder*). Each computer writes into its own subfolder there.
2. On the new computer, install and open B4Work, then choose **Find backups in a folder…** in the welcome dialog (or under *Settings → Backups*) and restore the backup from your old computer. That reads the folder without copying the new, empty workspace into it.
3. Set up again whatever the restore notice lists for this computer (such as Email, T3 Code, the Markdown folder, or a folder for copies), and connect your agents under *Settings → Connections*.
4. Stop B4Work on the old computer (`b4work uninstall`, or stop its background service) so the two don't drift apart.

## AI agents

Claude Code, Codex, Cursor and other agents can work in B4Work: they read your lists, take items, ask what they need to know, and report back. *Settings → Connections* shows the agents on your computer, each with a **Connect** button. In a terminal, `b4work connect` does the same:

```bash
b4work connect              # Shows the agents on this computer, and how to connect any other
b4work connect claude-code
b4work disconnect claude-code
```

B4Work adds itself to the agent's own settings and changes nothing else in them. Before anything risky the agent has to ask you, and the **Agents** page shows and undoes what it did.

**Starting them from B4Work:** if you use [T3 Code](https://t3.codes), switch it on under *Settings → Connections*. Items then have a button **Work on it**, which starts an agent in the background. What you reply on the item goes to its chat. [How that works](docs/ARCHITECTURE.md#agents-in-t3-code-optional).

## The command line

```bash
b4work today                                  # What needs you, and the plan for today
b4work add "Ship the release #work ~45m due:tomorrow"
b4work help                                   # Everything else
```

## GitHub and calendars (optional)

*Settings → Connections* brings in GitHub issues and pull requests through the `gh` command, and shows your plan in other calendar apps. *Settings → Import & export* reads `.ics` calendar files.

## Email (optional)

Give B4Work a mailbox of its own, and mail from people you approve becomes items. Once an item is done, its thread moves out of the Inbox. B4Work can't send or delete mail.

1. Make a mailbox for this, such as a new Gmail account. Switch on 2-Step Verification, then create an [app password](https://myaccount.google.com/apppasswords).
2. In B4Work, open *Settings → Connections* and enter the address, the app password and the senders you approve. Or use the CLI, with the password in a file that you delete afterwards:

   ```bash
   b4work email setup --address tasks@example.com --from alex@example.com --password-file ~/app-password.txt
   ```

   For another mail provider, add `--imap-host <host>` (and `--imap-port <port>` or `--auth-server <name>` if needed).

3. Send it a task, with its address in To or Cc. B4Work checks every 5 minutes. *Check now* looks right away.

New mail can also start an agent, such as Claude Code. The command gets its task as input and has to reach B4Work over MCP:

```bash
b4work email agent -- claude --print --allowedTools "mcp__b4work__*"
b4work email agent off
```

B4Work only trusts an address when the mailbox's own mail server confirms it. Mail that names an approved sender but isn't confirmed stays in the Inbox, and the settings say why. [How that works, and its limits](docs/ARCHITECTURE.md#email-optional).

## Development

```bash
pnpm install
pnpm dev           # Web app at http://localhost:5173, with data of its own in .b4work/dev.sqlite
pnpm b4work help   # The b4work command from source (uses .b4work/dev.sqlite, never ~/.b4work unless --installed)
pnpm verify        # Full local check: private-info, lint, build and tests (GitHub Actions runs this on PRs)
pnpm test:e2e      # Builds the release in dist/b4work and tests it in a browser
pnpm test:package  # Installs the release with npm and tries it out
pnpm test:desktop  # Builds the Mac app in dist/desktop and tests it, without showing it
```

Keep your real data in the installed app, not in `pnpm dev`. [AGENTS.md](AGENTS.md) has the rules for changes.

## License

MIT — see [LICENSE](LICENSE).
