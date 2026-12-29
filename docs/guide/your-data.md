# Your data

Everything you put in B4Work lives as ordinary files on your computer.

## Where it lives

By default, B4Work keeps everything inside `~/.b4work` in your home folder (for example `/Users/alex/.b4work`):

- `state.sqlite` — your Spaces, items, comments, pages, cycles, habits, focus sessions, and History
- `files/` — pictures and files attached to your items and pages
- `backups/` — automatic daily verified backups of your database
- `daemon.token` (plus `email.password` if you use Email, and `backup.key` if you encrypt off-site backup copies) — private `0600` files kept out of the database, backups, exports, and logs

> [!WARNING]
> **Never sync `~/.b4work` itself** with Dropbox, iCloud Drive, OneDrive, or Google Drive. It holds your live SQLite database and private token/password files. Use **Copies in another folder** instead.

## Backups

B4Work automatically saves a verified SQLite backup once a day in `~/.b4work/backups` (keeping the last 14 backup days).

- **Restore a backup:** Open *Settings → Backups* to inspect, verify, or restore any backup. B4Work saves a safety copy of your current workspace first and checks the backup before switching, so a failed restore changes nothing.
- **Copies in another folder:** Under *Settings → Backups → Copies in another folder*, pick a folder on a cloud drive or USB stick. B4Work copies verified backups and attached files into a subfolder named after this computer and leaves copies there until you delete them. You can also turn on **Encrypt the copies** to protect those cloud copies (including pictures, files, and their names) with a password while keeping local backups on this computer unencrypted.

## Moving to a new computer

B4Work is built for one computer at a time: sharing a backup folder does not live-sync two computers.

1. On the old computer, make a fresh backup under *Settings → Backups* and copy it to a cloud drive or USB stick using *Copies in another folder*.
2. On the new computer, install and open B4Work, then choose **Find backups in a folder…** in the welcome dialog (or under *Settings → Backups*) and restore the backup from your old computer. This reads the folder without overwriting it with the new empty workspace.
3. Set up again whatever the post-restore notice lists for this computer — such as Email, T3 Code, the Markdown folder, or a backup copies folder — and reconnect your agents under *Settings → Connections*.
4. Stop B4Work on the old computer (`b4work uninstall`, or stop its background service) so the two copies do not drift apart.

## Reaching B4Work from a second computer

- **From another computer on your network:** Run `B4WORK_TOKEN=<16+ chars> b4work serve --host <lan-address>` on the computer that holds your data. Binding any non-loopback `--host` requires an explicit `B4WORK_TOKEN` of at least 16 characters. A browser on the other computer shows the **Open B4Work** screen and asks once for that `B4WORK_TOKEN` (not `~/.b4work/daemon.token`). If you bind `0.0.0.0` (or `::`), also set `B4WORK_ALLOWED_HOSTS` to the LAN address or hostname browsers will connect to. Terminal commands from another computer use `--host <lan-address>` (or `B4WORK_URL`) together with that same `B4WORK_TOKEN`.
- **On a shared computer:** Anyone with an account on the same computer can reach local ports. Turn on **Ask for the key in a new browser** under *Settings → Connections* so every new browser must enter your token once (while the Mac app and `b4work open` still sign you in automatically).

## Exports and imports

Open *Settings → Import & export* (or use `b4work export`, `b4work import`, and `b4work mirror`):

| Format | What is in it | What is NOT in it |
| --- | --- | --- |
| **JSON export** | Current Spaces, statuses, labels, custom fields, cycles, items, subtasks, comments, pages, templates, habits, and focus sessions (can be re-imported cleanly). | History, older page versions, attached files (`files/`), passwords/tokens, and computer-specific settings (Email, T3 Code, folder paths). |
| **Markdown export** | One readable Markdown file of your workspace. | Cannot be re-imported; leaves out History, older page versions, attached files, and settings. |
| **Markdown folder** | Two-way folder of plain Markdown files for tools like Obsidian (pages, daily logs, and non-archived items), including a `Files/` folder for attachments. | Comments, habits, focus sessions, cycles, custom fields, templates, saved views, archived items, History, older page versions, passwords/tokens, and settings. Exported Markdown files are always unencrypted, even when off-site backup encryption (*Encrypt the copies*) is turned on. |
| **SQLite backup** | Everything in `state.sqlite`, including full History and older page versions. | Private token/password files; local backups rely on `files/` beside the database, while *Copies in another folder* copies `files/` too. |

You can also bring existing tasks in from **Todoist** (CSV), **Trello** (JSON), **Linear** (CSV), **Plane** (CSV), any **CSV** file, or a **B4Work JSON export** under *Settings → Import & export* or via `b4work import <file>` — always previewing what will be added first (use `--dry-run` in the terminal), with one-click Undo. To import **`.ics` calendar files**, use *Settings → Import & export* in the app (`b4work import <file>` supports CSV, Trello JSON, and B4Work JSON, not `.ics`).

## Deleting vs. deleting for good

- **Normal delete:** Deleting an item, page, habit, cycle, or Space moves it to *History → Trash* (`b4work trash`) so you can restore it later. Edited text also stays in *History* and page *Versions* so Undo keeps working.
- **Delete for good:** To permanently erase sensitive data (such as an accidentally pasted password or uploaded file), open *History → Trash* and choose **Delete for good**, or choose **Remove details from history** in *History* / *Show history* (and **Remove from history** on older page versions). That permanently wipes the text, history entries, search index, and any attached files nothing else uses.
- **Earlier backups:** When you permanently erase data, B4Work lists earlier local backups on this computer and offers to delete them (saving a fresh clean backup first). Copies in another backup folder stay there until you delete them yourself.

---

Next: [When something is wrong](when-something-is-wrong.md)
