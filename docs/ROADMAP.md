# B4Work Roadmap

What comes next for B4Work. See [ARCHITECTURE.md](ARCHITECTURE.md) for how it works, [CHANGELOG.md](../CHANGELOG.md) for what has already shipped, and [RELEASING.md](RELEASING.md) for how releases are published.

---

## Next — public release

What B4Work needs before someone who has never seen it can pick it up smoothly. Open bug and polish issues are tracked on GitHub.

- [ ] **Signed Mac app download and auto-updates:** so nobody has to install Node or open a terminal to install or remove B4Work. Requires Apple signing and notarization; Windows and Linux desktop apps follow
- [x] **One plain language across the CLI and errors (`#12`):** match the app's plain wording across `b4work` commands, help text, and error messages
- [x] **Newcomer docs and security policy (`#13`):** a README with screenshots and plain explanations, an in-app guide, a security policy, and a contributor guide
- [x] **Accessibility and international layouts (`#83`, `#109`, `#112`):** larger browser text scaling, right-to-left text (Arabic/Hebrew), and non-US keyboard shortcuts
- [x] **Opt-in update checks, one-command `b4work update`, and release upkeep (`#15`):** off-by-default automatic update checks (toggle in *Settings → About* and opt-in choice on first start), in-app and CLI (`b4work update`) updates, strict Content-Security-Policy, current GitHub Actions, and dead-file cleanup
- [ ] **npm install (`#15`):** `v1.8.0` is published on GitHub Releases and `release.yml` is wired to publish `b4work.tgz` to npm on release; enable npm Trusted Publishing (or `NPM_TOKEN`), publish `b4work`, and switch the README install command to `npx b4work install`

---

## Near-term — daily driver & agent depth

- **Agent permissions and richer proposals (`#117`, `#138`, `#140`, `#147`):** per-Space and per-agent permission levels (*read-only* and *ask before changing*) with broader auto-approval rules; proposing a whole multi-step plan or Space setup (statuses, templates, views) in one editable approval card; and targeted page/note edits without full rewrites
- **Agents without T3 Code:** starting a local CLI agent (`claude`, `codex`, and others) directly from an item ([how it works with T3 Code](ARCHITECTURE.md#agents-in-t3-code-optional)). B4Work gets no chat of its own
- **Projects and planning (`#59`, `#137`, `#145`):** archiving finished Spaces without losing Metrics or search history, shifting a late plan forward together with its subtasks and deadlines, and taming old completed items in long-lived Spaces *(optional target dates on projects, the all-projects overview in Views, and quiet projects in Weekly review shipped in `#120`)*
- **Time, repeats, focus and habits (`#97`, `#100`, `#115`, `#122`, `#126`):** clock times on items (`Dentist tomorrow 14:30`); richer repeat rules (*every Monday and Thursday*, *first Tuesday of the month*, end dates); Focus pause, overtime capture and open-ended sessions; and habit breaks/holidays, custom ordering and numeric targets
- **Live calendar sync (opt-in):** automatic read-only `.ics` URL, CalDAV or Apple Calendar subscriptions so meetings stay current on Today and Calendar without manual file imports
- **First-class custom fields, filters and Metrics (`#46`, `#57`, `#98`, `#99`):** filter, sort, group and bulk-edit by custom fields; richer everyday filters (in progress, unscheduled, added this week, quick tasks); and custom date ranges and yearly views in Metrics
- **Encrypted off-site backups and file upkeep (`#110`, `#131`):** optional password-encrypted copies for cloud-drive backup folders (including encrypted files and names), plus storage usage and one-click cleanup for files nothing uses anymore
- **Mac menu bar, capture and Pages craft (`#108`, `#119`, `#149`):** a richer menu bar showing waiting items by name, today's next items and live focus timer controls; native `b4work://` links and quick browser capture; and find/replace, word counts and partial version restore in Pages
- **Mail page and email upgrades (`#11`):** an optional Mail module showing everything that arrives at the B4Work mailbox, what happened to it and expiring links, plus saving attachments, Google sign-in instead of an app password and testing non-Gmail mail services ([how email works now](ARCHITECTURE.md#email-optional))

---

## Later — longer-term bets

- **Visual day timeline and time-blocking:** dragging tasks into open time slots between calendar events on Today and Calendar
- **Scheduled and on-demand Agent Routines:** opt-in local agent routines (such as weekly-review prep or morning Intake triage) run via T3 Code or a local CLI, whose output lands only in **Needs me** or Approvals
- **Simple per-Space automations (no AI):** deterministic, undoable rules such as auto-archiving old finished items, setting *Waiting on* on a status change or applying defaults on capture
- **Local connector interface and more Git forges:** an opt-in local script/JSON intake contract (for ActivityWatch, finance, Linear, Jira and custom tools without bloating core) plus native GitLab, Forgejo and Gitea sync alongside GitHub
- **Windows and Linux desktop apps:** packaged desktop apps with tray icon, global capture shortcut and background notifications matching the Mac app
- **Encrypted solo multi-device sync:** syncing your own computers cleanly before tackling multi-user sync
- **Phone app:** comes after the desktop apps, and connects to the B4Work on your own computer. Until then, nothing new is built for phones
- **Shared Spaces and team sync:** optional multi-user shared Spaces while staying person-rooted
