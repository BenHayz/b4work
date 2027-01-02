# B4Work

B4Work keeps your tasks, projects, notes, and daily plan in one calm workspace on your own computer. AI agents can work alongside you in your Spaces, bring their questions to one **Needs me** queue, and wait for your approval before making risky changes.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/today-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/today-light.png">
  <img alt="B4Work Today view showing Needs me, Due soon, and the day's plan" src="docs/screenshots/today-light.png">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/board-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/board-light.png">
  <img alt="B4Work Space board view with columns, priorities, labels, and subtasks" src="docs/screenshots/board-light.png">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/agent-question-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/agent-question-light.png">
  <img alt="B4Work open item panel showing an AI agent's question and quick-answer buttons" src="docs/screenshots/agent-question-light.png">
</picture>

## What sets B4Work apart

- **On your computer:** runs locally on your own machine with no cloud service to depend on.
- **No account:** open it and start working; nothing is tracked.
- **Agents that ask:** connected agents work in the Spaces you allow, ask questions in *Needs me*, and wait for your approval before deleting or overwriting things.
- **Undo for everything:** `⌘Z` (`Ctrl+Z`) and *History* take back your edits, bulk changes, imports, and what agents did.
- **Your data as files:** one SQLite database, daily backups, JSON and Markdown exports, and an optional two-way Markdown folder for tools like Obsidian.

## What leaves your computer

**Nothing leaves your computer until you switch it on.** There is no account, no telemetry, and B4Work does not check for updates automatically unless you turn update checks on under *Settings → About*.

When you choose to switch optional features on, here is what talks to the outside:

- **Connected AI agents:** **What a connected agent reads goes to the company behind that agent.** You decide which Spaces agents can see under *Settings → Modules* and each Space's settings.
- **GitHub:** reads issues assigned to you and pull requests waiting for your review through the `gh` command (nothing is changed on GitHub).
- **Email:** checks an optional mailbox of its own over IMAP for tasks from approved senders (B4Work cannot send or delete mail).
- **Remote pictures in pages:** pictures hosted on other websites stay hidden behind a button until you allow that site; in notes and comments they always stay as links.
- **Update checks (optional):** checks GitHub Releases only when you click *Check for updates*, enable automatic checks on first start or under *Settings → About*, or run `b4work update`.

## Bringing tasks along

Open *Settings → Import & export* (or run `b4work import <file>` for CSV, Trello JSON, and B4Work JSON, with `--dry-run` to preview) to bring in existing work from **Todoist** (CSV), **Trello** (JSON), **Linear** (CSV), **Plane** (CSV), any **CSV** file, or a **B4Work JSON export** — always previewing what will be added first, with one-click Undo. To import **`.ics` calendar files**, use *Settings → Import & export* in the app (not `b4work import <file>`).

## Install

You need [Node.js](https://nodejs.org) 22.18 or newer, on macOS, Linux, or Windows.

- **From a GitHub Release (recommended — no repository clone or `pnpm` needed):** open the latest release under **Releases** and run the one-line `npx` command under *Install or update*. To update later, run `b4work update`, use *Settings → About*, or run the command for the newer release — your data stays as it is, a backup is made first, and if the new version doesn't start, the one you had comes back.
- **From this repository (also builds the unsigned Mac app in your Applications folder):** needs [pnpm](https://pnpm.io) too:

```bash
pnpm install
pnpm install:app
```

B4Work then runs at `http://127.0.0.1:4310` and starts whenever you log in. To update a source install, run `git pull` and the same two commands.

- **The Mac app:** press ⌃⌘B in any other app to add an item. The icon in the menu bar shows waiting items by name, today's next items, and the live focus timer (with **+5 minutes** and **Stop**), the top **Go** menu lists your enabled pages and Spaces with their shortcuts, and notifications keep coming while the window is closed. After you quit the app, B4Work goes on in the background, so that agents can use it
- **A window of its own on Linux and Windows:** in Chrome or Edge choose *Install B4Work*
- **The `b4work` command:** `npm install -g ~/.b4work/app` makes it available in your terminal. `b4work help` lists what it can do
- **Add from anywhere:** drag the browser bookmark from *Settings → Connections* into your bookmarks bar to send any open page (its title, address, and selected text) via `/?capture=…&url=…&notes=…` or `b4work://add?text=…` in the Mac app (nothing is saved until Enter), or drop a web link straight onto Today, Intake, or a Space list. Apple Shortcuts and launchers (Raycast, Alfred, and others) can add items directly with `b4work add "Buy milk tomorrow #home"` — without a browser and without a key
- **Your data:** `~/.b4work/state.sqlite`, and the files you add in `~/.b4work/files`. Daily backups are in `~/.b4work/backups`. *Settings → Backups* goes back to any of them, and saves what you have now first
- **Deleting vs. deleting for good:** Deleting an item, page, habit, cycle, or Space moves it to *History → Trash* so you can restore it, and edited text stays in *History* (and page *Versions*) for Undo. To permanently erase sensitive data (like an accidentally pasted password or uploaded file), use **Delete for good** in *History → Trash* or **Remove details from history** in *History* / *Show history* (and **Remove from history** on older page versions). That removes the data, history, search index entries, and any files nothing else uses, and offers to delete earlier local backups on this computer — copies in another backup folder stay there until you delete them yourself
- **A copy elsewhere:** choose a folder under *Settings → Backups → Copies in another folder*. Copies there go into a subfolder named after this computer and are kept until you delete them. Never sync `~/.b4work` itself: it holds passwords and the live database
- **Shared computers:** anyone who uses this computer can open B4Work, from other accounts too. If you share a computer with other accounts, turn on *Ask for the key in a new browser* under *Settings → Connections* — new browsers will ask for your key once, while the Mac app and `b4work open` still sign you in
- **From another computer:** run `B4WORK_TOKEN=<16+ chars> b4work serve --host <lan-address>` to reach B4Work from another computer on your network. Binding any non-loopback `--host` requires an explicit `B4WORK_TOKEN` of at least 16 characters, and a browser on the other computer enters that `B4WORK_TOKEN` (not `~/.b4work/daemon.token`) once on the **Open B4Work** page. If you bind `0.0.0.0` (or `::`), also set `B4WORK_ALLOWED_HOSTS` to the LAN address or hostname browsers will connect to. Terminal commands from another computer use `--host <lan-address>` (or `B4WORK_URL`) with that same `B4WORK_TOKEN`
- **Another port:** `b4work install --port 4400`
- **Trouble starting:** `b4work status` says whether it runs, `b4work doctor` checks the database and backups, and `~/.b4work/daemon.log` says what went wrong
- **Remove it:** `b4work uninstall`, and on a Mac also move the app to the Trash. Your data stays until you delete `~/.b4work`

On a Linux without systemd, B4Work can't start by itself: run `b4work start` after you log in. On a server, `loginctl enable-linger` keeps it running while you are logged out.

## Moving to a new computer

B4Work is for one computer at a time: sharing a backup folder does not sync two live computers.

1. On the old computer, make a fresh backup under *Settings → Backups* and copy it to a cloud drive or a USB stick (*Copies in another folder*). Each computer writes into its own subfolder there.
2. On the new computer, install and open B4Work, then choose **Find backups in a folder…** in the welcome dialog (or under *Settings → Backups*) and restore the backup from your old computer. That reads the folder without copying the new, empty workspace into it.
3. Set up again whatever the restore notice lists for this computer (such as Email, T3 Code, the Markdown folder, or a folder for copies), and connect your agents under *Settings → Connections*.
4. Stop B4Work on the old computer (`b4work uninstall`, or stop its background service) so the two don't drift apart.

## AI agents

Claude Code, Codex, Cursor, and other MCP agents can work in B4Work: they read your lists, take items, ask what they need to know, and report back. *Settings → Connections* shows the agents on your computer, each with a **Connect** button. In a terminal, `b4work connect` does the same:

```bash
b4work connect              # Shows the agents on this computer, and how to connect any other
b4work connect claude-code
b4work disconnect claude-code
```

B4Work adds itself to the agent's own settings and changes nothing else in them. Before anything risky the agent has to ask you, and the **Agents** page shows and undoes what it did. Remember that what a connected agent reads goes to the company behind that agent.

Once connected, agents offer ready-made commands — **Daily briefing**, **Sort Intake**, **Plan a cycle**, **Weekly review**, **Work on an item**, and **Set up B4Work** — and let you attach the briefing, a Space, an item, or a page directly to a chat.

**Starting them from B4Work:** if you use [T3 Code](https://t3.codes), switch it on under *Settings → Connections*. Items then have a button **Work on it**, which starts an agent in the background. What you reply on the item goes to its chat. See [how that works](docs/ARCHITECTURE.md#agents-in-t3-code-optional).

## The command line

```bash
b4work today                                  # What needs you, and the plan for today
b4work add "Ship the release #work ~45m due:tomorrow"
b4work help                                   # Everything else
```

## GitHub, calendars, and email (optional)

- **GitHub:** *Settings → Connections* brings in GitHub issues and pull requests through the `gh` command.
- **Calendars:** *Settings → Connections* gives your calendar app a read-only feed of your plan and deadlines, and *Settings → Import & export* reads `.ics` calendar files.
- **Email:** give B4Work a dedicated mailbox so mail from approved senders becomes items. See [Email setup](docs/EMAIL.md).

## Documentation

- [Guide](docs/guide/README.md) — Plain-language guide to spaces, dates, quick typing, agents, your data, and troubleshooting (also built into B4Work under **Help**).
- [Email setup](docs/EMAIL.md) — Connecting an optional mailbox and starting an agent on new mail.
- [Contributing](CONTRIBUTING.md) — Running from source, tests, screenshots, and pull requests.
- [Security policy](SECURITY.md) — Reporting a security issue privately, threat model, and supported versions.
- [Architecture](docs/ARCHITECTURE.md) — Core primitives, module system, storage, security model, and MCP control plane.
- [Roadmap](docs/ROADMAP.md) — What comes next.
- [Changelog](CHANGELOG.md) — What each version brings.

## License

MIT — see [LICENSE](LICENSE).
