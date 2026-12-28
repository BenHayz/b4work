# When something is wrong

Most problems with B4Work can be checked in a few seconds from a terminal or inside Settings.

## Check whether B4Work is running

Run these two commands in a terminal:

```bash
b4work status
b4work doctor
```

- `b4work status` tells you whether the background service is running, its address, where your database is, and how many valid backups exist.
- `b4work doctor` checks the database file, file permissions, private key files, and backups, and flags anything that needs attention in plain language.

If B4Work is stopped, start it again with `b4work start` (or restart it with `b4work restart`).

## Check the logs

- **Background service log:** `~/.b4work/daemon.log` records startup errors, port conflicts, backup problems, and sync failures.
- **Email agent log (if enabled):** `~/.b4work/email-agent.log` holds the output of commands started by incoming email.

## Disk full, permissions, or a damaged database

- **Full disk:** B4Work stops writes cleanly and tells you the disk is full. Unsaved text in an open page or item keeps retrying every 5 seconds until you free space, so nothing you typed is lost.
- **Read-only folder or wrong owner:** If `~/.b4work` or a backup/Markdown folder cannot be written to (for example after running a command with `sudo`), B4Work names the exact folder or file.
- **Damaged database:** If `state.sqlite` is ever damaged, B4Work keeps the damaged file aside and shows a **Go back to a backup** screen so you can restore your last good local backup or browse a backup folder. You can also check and restore backups while B4Work is stopped:

```bash
b4work backup list
b4work backup verify <file>
b4work stop
b4work backup restore <file>
b4work start
```

- **An update fails to start:** Updates back up your data first and roll back automatically to the previous working version if the new version does not answer.

## Reporting a problem

If you hit a bug, open an issue on the repository's **Issues** tab on GitHub. Including these details helps track it down quickly:

1. Your B4Work version (from *Settings → About* or `b4work version`) and operating system.
2. What you did, what you expected to happen, and what happened instead.
3. Any relevant lines from `~/.b4work/daemon.log` or `b4work doctor` — **remove any personal names, email addresses, or tokens first**.

## Reporting a security issue

Do **not** open a public issue for a security vulnerability. Report it privately using the **Security** tab of the repository on GitHub → **Report a vulnerability** (also described in `SECURITY.md` in the repository).
