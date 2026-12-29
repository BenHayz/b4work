# Scheduled, due, and repeating

Keeping the day you **plan** to work separate from the day something is **due** stops your daily list from turning into a wall of red deadlines.

## Scheduled vs. due

- **Scheduled** is the day you plan to work on an item. It puts the item in that day's **Plan for today** and on the Calendar. Moving a scheduled item to tomorrow or to *Later* changes only your plan — not its deadline.
- **Due** is the real deadline — the day the item must be finished by. B4Work keeps due dates as calendar days (no time-of-day clutter). An item can have a due date without being scheduled yet, or be scheduled earlier than its due date so you start ahead of time.

When an item is waiting on someone else, **Scheduled** appears as **Ask again on**, and Today shows it as `Ask again: <title>` on that day so you remember to follow up.

## What Today shows when

Today is built to show only what matters right now without hiding real work:

| Section on Today | What appears there |
| --- | --- |
| **Needs me** | Every open item with *Waiting on* set to **Me** — agent questions, finished agent work ready to check, follow-up emails, or items you flagged with `@me`. |
| **Due soon** | Open items due today, tomorrow, within the next 2 days, or overdue — leaving out anything already shown in *Needs me* or today's plan. |
| **Left from earlier** | Open items scheduled for an earlier day that are not finished yet. Items waiting on an answer do not pile up here, and ongoing multi-day calendar events stay in today's plan instead of rolling over. |
| **Plan for today** | Items scheduled for today, plus ongoing multi-day calendar events covering today. |

### Putting off a deadline

If an item in **Due soon** is not something you can handle right now, move it to a later day or to *Later*:

- If you put it off **before** its due day, it leaves *Due soon* and the Today badge until its due day arrives, then comes back on the due day.
- If you put it off **on or after** its due day, it stays quiet until the later day you picked (or while it stays in *Later*).

## Repeating items

Any item can repeat daily, on weekdays, weekly (including specific days of the week such as Monday and Thursday, or every 2 weeks on Monday and Thursday), monthly (on a date, on a weekday of the month such as the first Tuesday or last Friday, or on the last day of the month), yearly, or every *N* days, weekdays, weeks, months, or years.

- **Counted from its day (scheduled):** the next occurrence is dated from the item's scheduled or due day — useful for bills, weekly reviews, or Monday stand-ups. Future occurrences also preview on the Calendar and in the `.ics` calendar feed.
- **Counted from the day it is done:** the next occurrence is dated from the day you actually complete it — useful for chores like watering plants or changing a filter (not offered when specific weekdays, monthly weekday positions, or **on the last day of the month** are picked).
- **Monthly and yearly dates:** moving a plain monthly item to a new day (such as from the 1st to the 15th) carries forward to later months, while month-end dates like the 31st — and yearly repeats on February 29 — return to their original day after shorter months or non-leap years.
- **Ending a repeat:** set **Ends** to **On a day** or **After a number of times** (counting the open item as the first; *Skip this time* doesn't use one up). When you finish the last one, B4Work stops the series and says *"That was the last time."*
- **Breaks:** add one or more breaks (such as `Mar 8–14` for holidays) so Calendar previews, the `.ics` feed, *Next:*, and completions all jump cleanly past the break without losing the schedule's rhythm or counting toward a limit.
- **Subtasks and checklists:** when a repeating item comes back, its subtasks come back open with their dates shifted by the same span, and checked boxes in its notes and subtasks reset to empty.
- **Keeping its place:** the next occurrence stays in the same position in its Space list and carries its spot on Today.
- **Skipping once:** use **Skip this time** inside an open item to move straight to the next round without marking this round done.
- **Stopping a repeat:** canceling or archiving an open repeating item ends its repeat without creating a next occurrence (undoing or restoring brings the repeat back).

---

Next: [What you can type](typing-details.md)
