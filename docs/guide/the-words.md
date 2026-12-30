# The words

B4Work uses a few everyday words across the app and the command line. Everything else is optional and can be switched on or off under *Settings → Modules*.

## Space

A **Space** is a container for one area of your work or life — such as *Work*, *Home*, *Health*, or *Website*. Every Space starts with a renameable **General** list and can hold as many lists as you need, along with its own statuses (for example *Backlog*, *To do*, *In progress*, *Done*, *Canceled*), its own views (Overview, List, Board, Table, Calendar, Pages, Cycles, Habits, and Agents), and its own settings.

You can switch modules on or off per Space, and decide which Spaces AI agents are allowed to see.

## List and Project

A **List** organizes related items inside a Space — every item in a Space belongs to one of its lists (defaulting to the Space's first list, such as *General*). Lists stay lightweight and appear nested under their Space in the sidebar and on Space Overview.

When a list represents a finite goal with a finish line, click **Turn into a project** to promote it into a **Project** right in place (without moving any items). Promoted projects gain a status, progress bar, and optional target date, and appear in **Views → Projects**, Calendar milestones, Today's upcoming targets, and Weekly review. You can convert a project back to a plain list at any time, and deleting any list or project moves it and its items to Trash with full Undo.

## Item

An **item** is anything you track: a task, a quick thought in Intake, a project step, or a subtask. Every item can hold notes (in Markdown), checklists, subtasks, labels, links, attached files, comments, a planned day, a deadline, an estimate, a repeat rule, and who it is waiting on.

Items do not have to live in a Space — personal tasks planned for a day can sit outside any Space.

## Intake

**Intake** is where new items land before you decide what to do with them. Capture fast with `C`, `⌘K` (`Ctrl+K`), `⌃⌘B` in the Mac app, or `b4work add`, then sort through Intake when you have a moment: move an item to a Space, plan it for a day, put it off to *Later*, or delete it.

As soon as you give an Intake item a Space, a planned day, or put it in *Later*, it leaves Intake.

## Today

**Today** is your daily workspace. It brings together everything that needs your attention right now:

- **Needs me** — questions, finished agent work to check, and follow-ups waiting on you
- **Due soon** — deadlines coming up or already overdue
- **Left from earlier** — items planned for past days that are still open
- **Plan for today** — what you chose to work on today, in your own order or grouped into Morning, Afternoon, and Evening

When **Habits** and **Pages** are switched on, Today also shows your habits for the day and a quick link to today's daily log.

## Later

**Later** is the shelf for things you want to keep without picking a day yet. Moving an item to *Later* clears its planned day and places it under *Intake → Later* (and keeps it in its Space if it has one).

An item can be planned for a day **or** in *Later*, never both at once. Giving a *Later* item a planned day takes it out of *Later* automatically. In **Weekly review**, items that have sat in *Later* for four weeks or more gently resurface so nothing is forgotten forever.

## Needs me

**Needs me** is one calm queue for every open loop waiting on **you**: an AI agent's question, finished agent work ready for a look, a follow-up email on an item, or anything you marked as waiting on yourself (`@me`).

You see *Needs me* at the top of Today, on the Agents page, in each Space's Overview, and in Weekly review — most urgent first.

## Cycle

A **cycle** is a time box inside a Space (such as one or two weeks) for finishing a specific batch of items. A cycle becomes active automatically when its start date arrives and turns overdue if its end date passes while items are still open, letting you roll unfinished items forward in one undoable step.

## Daily log

A **daily log** is a dated Markdown page for jotting down notes, decisions, and a recap of the day. You can keep one workspace daily log per day (plus per-Space daily logs if you like), open today's log from Today or `⌘K`, add lines from the terminal with `b4work log "Finished the draft"`, and use **Draft a recap** to pull in everything you finished that day.

---

Next: [A day with B4Work](a-day-with-b4work.md)
