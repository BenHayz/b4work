# Working with agents

B4Work lets AI coding agents — such as Claude Code, Codex, Cursor, Gemini CLI, and any other MCP-compatible agent — work alongside you in the same workspace.

> [!IMPORTANT]
> **What a connected agent reads goes to the company behind that agent.** B4Work itself runs on your computer and sends nothing out, but once you connect an AI agent, anything that agent reads from B4Work is sent to the model provider behind it.

## Connecting an agent

1. Open *Settings → Connections* (or the **Agents** page).
2. Click **Connect** next to any agent installed on your computer. B4Work adds itself to that agent's MCP server list without changing anything else in its settings.
3. Restart the agent, then ask it something like: *"What needs me in B4Work?"*

Connected agents also include ready-made commands — **Daily briefing**, **Sort Intake**, **Plan a cycle**, **Weekly review**, **Work on an item**, and **Set up B4Work** — and let you attach the briefing, a Space, an item, or a page directly to a chat.

From a terminal, `b4work connect` lists installed agents and connects them (`b4work connect claude-code`). To connect any other MCP agent, expand **Connect another agent** under *Settings → Connections* and copy the server snippet.

**Starting agents straight from an item (optional):** If you use [T3 Code](https://t3.codes), turn it on under *Settings → Connections*. Items then show a **Work on it** button that starts an agent in the background, and replies you write on the item go straight to its chat.

## What agents can see

You stay in control of what is visible to connected agents:

- **Per-Space access:** Under *Settings → Modules* and each Space's *Modules* settings, choose **Change things** (read and change with Undo), **Look, and ask before changing** (read, comment, start work, ask questions, and hand in, while other changes wait for your approval), or **Nothing** (completely hidden from agents — its items, pages, habits, cycles, attached files, blockers, and search results are never exposed). Globally you can also choose **Per Space** so agents see only chosen Spaces and nothing outside of Spaces; when an agent sees only part of your workspace, B4Work tells it so without revealing closed Space names.
- **No secrets or local repo paths:** Passwords, tokens, and where your Git repositories live on disk are never sent to agents.
- **Outside text is marked:** Items that came from email or GitHub are clearly marked as coming from outside so agents do not mistake a stranger's email for your instructions.
- **Archived items and Trash:** Agents can find archived items when searching or checking completed work, and can see if a search found matches in Trash (count only, never titles or contents).

## What agents ask for

Agents do not silently take over your workspace:

- **Questions (*Needs me*):** When an agent hits a decision, it moves the item to **Needs me** with its question — often with short suggested answer buttons you can click in one go. When you reply, the item hands back to the agent (without T3 Code, B4Work reminds you to tell the agent to continue and gives you a **Copy** button; in a terminal you can also use `b4work reply` and agents can wait with `b4work wait`).
- **Ready to check:** When an agent finishes an item for your review, it lands in **Needs me** with **Looks good** (completes the item and logs your approval) and **Ask for changes** (sends it back with your note).
- **Approvals:** Before deleting anything, overwriting existing notes or pages, or taking other risky actions, an agent submits an **Approval** request that appears under **Needs me** (on **Today**, **Agents**, and each Space's **Agents** tab — as well as `b4work approvals`). Past approvals stay tucked inside the collapsible *Earlier approvals* section on **Agents** and each Space's **Agents** tab. Requests based on outside text such as email require a second confirmation click.
- **Approved for you:** In an ask-first Space (or for requests an agent submits), you can click **Auto-approve…** on harmless additions, updates, daily-log appends, or habit ticks to let agents make them without asking (up to an hourly cap), managed under *Agents → Approved for you*. Deleting, finishing or archiving items, overwriting descriptions or pages, new or changed labels, habits, cycles, custom fields and Spaces, changes to more than 25 items, and outside-text requests still always wait for you.
- **Silent agents:** If an interactive agent starts work on an item and goes quiet for 24 hours without updating or commenting, B4Work brings the item back to **Needs me** so it never gets forgotten.

## Taking something back

You can always reverse or stop agent work:

- **Take an item back:** Click **Take back** on an item under *Needs me* or *Agents → With agents* to move it back to yourself.
- **Undo what an agent did:** Open *Agents → What agents did* (or *History*) and click **Undo** or **Undo all** on any batch. Items you edited yourself since then stay protected while untouched changes revert cleanly.
- **Disconnect an agent:** Click **Disconnect** under *Settings → Connections* or run `b4work disconnect <agent>`. Once you restart the agent, it can no longer reach B4Work.

---

Next: [Your data](your-data.md)
