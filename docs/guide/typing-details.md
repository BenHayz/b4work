# What you can type

When you add an item — using `C`, `⌘K` (`Ctrl+K`), the Mac quick-add window (`⌃⌘B`), an inline add box, or `b4work add` — you can put details right in the same line. B4Work previews what it understood before you press Enter.

<!-- quick-capture-syntax:start -->
| What you type | What it sets | Details |
| --- | --- | --- |
| `#home`, `#design` | The Space it belongs to, or a label | Matches a Space by name or slug, or any label in that Space or in all Spaces. You can add more than one label. |
| `today`, `@today`, `tomorrow`, `tmrw`, `@tomorrow`, `next mon..sun`, `+3d`, `+2w` | The day you plan to do it | `+1d` to `+365d` for days ahead, `+1w` to `+52w` for weeks ahead, or `next` followed by a weekday (such as `next fri`). |
| `14:30`, `9:00`, `3pm`, `3 pm`, `2:30pm`, `at 9`, `at 3pm` | The clock time for the item | Put at the end of the line or next to a day (such as `Dentist tomorrow 14:30`). Alone, it schedules for today (or the open day). The time of day follows from it. |
| `due:today`, `due:tomorrow`, `due:fri`, `due:+3d`, `due:+2w`, `due:2026-12-30` | The day it has to be done by | Accepts `today`, `tomorrow` (`tmrw`), a weekday, `+1d` to `+365d`, `+1w` to `+52w`, or `YYYY-MM-DD`. |
| `every day`, `every weekday`, `every week`, `every month`, `every year`, `every other week`, `every mon, thu`, `every monday and thursday`, `every tue`, `every first tue`, `every last day`, `daily`, `weekly`, `monthly`, `yearly`, `until jan 10`, `for 10 times`, `not from mar 8 to 14` | How often it repeats | Supports `every <N>` (1–365), `every other …`, weekdays (`every mon, thu`, `every 2 weeks on mon and thu`), monthly rules (`every first tue`, `every last fri`, `every last day`), `daily`/`weekly`/`monthly`/`yearly` at the end, ends (`until jan 10`, `for 10 times`), and breaks (`not from mar 8 to 14`). |
| `~30m`, `~1h`, `~1.5h`, `~2h30m`, `est:45m` | How long it takes | From 1 minute up to 8 hours (`~480m` or `~8h`). |
| `p1 / !urgent`, `p2 / !high`, `p3 / !med / !medium`, `p4 / !low` | How important it is | From `p1` / `!urgent` (highest) down to `p4` / `!low`. |
| `@morning`, `@afternoon`, `@evening` | The part of the day on Today | Places the item in Morning, Afternoon, or Evening when viewing Today by *Time of day*. |
| `waiting for Kim`, `waiting for Kim: sends the numbers` | Who you are waiting on | Put at the end of the line. Use `Name: detail` to group by person under *Views → Waiting on someone else*. |
| `@me`, `@other`, `@agent` | Who has to do the next step | `@me` puts it in *Needs me*, `@other` marks it waiting on someone else, and `@agent` marks it waiting on an agent (when Agents is on). |
| `https://example.com/plan`, `[Teak guide](https://example.com/teak)` | Attach a clickable web link | Leaves the title and becomes a link on the item (removing `utm_*`, `fbclid`, and `gclid`). Wrap in double quotes to keep it in the title. |
| `"tomorrow"`, `"P1"`, `"waiting for Godot"` | Keep a word as part of the title | Wrap words or phrases in double quotes so they stay in the title instead of being read as details. |
<!-- quick-capture-syntax:end -->

## Examples

```text
Dentist tomorrow 14:30
Call the bank today at 3pm #home
Write the text for the homepage #website #design today @morning ~45m !high
Take out the bins #home every mon and thu
Book club every first tue not from mar 8 to 14
Take medicine every day until jan 10
Ask about the new menus #website waiting for Kim: print quote
How to oil a teak table https://example.com/garden/teak-table #home
Read "Waiting for Godot" #personal +3d
```

If every word you type would be read as metadata (for example `tomorrow ~30m` with no title), B4Work keeps the whole line as a plain title instead of creating an empty item.

## Searching with `⌘K` (`Ctrl+K`)

When searching items and pages, you can also narrow results right in the search box:

- `in:<space>` — only items and pages in that Space (or `in:none` for items outside any Space)
- `#<label>` — items with that label across Spaces (or combined with `in:<space>`)
- `is:open` or `is:done` — only open or completed items
- `priority:urgent`, `priority:high`, `priority:medium`, or `priority:low` — match a priority level

---

Next: [Working with agents](working-with-agents.md)
