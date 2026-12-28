# Working with agents

B4Work lets AI coding agents — such as Claude Code, Codex, Cursor, Gemini CLI, and any other MCP-compatible agent — work alongside you in the same workspace.

> [!IMPORTANT]
> **What a connected agent reads goes to the company behind that agent.** B4Work itself runs on your computer and sends nothing out, but once you connect an AI agent, anything that agent reads from B4Work is sent to the model provider behind it.

## Connecting an agent

1. Open *Settings → Connections* (or the **Agents** page).
2. Click **Connect** next to any agent installed on your computer. B4Work adds itself to that agent's MCP server list without changing anything else in its settings.
3. Restart the agent, then ask it something like: *"What needs me in B4Work?"*

From a terminal, `b4work connect` lists installed agents and connects them (`b4work connect claude-code`). To connect any other MCP agent, expand **Connect another agent** under *Settings → Connections* and copy the server snippet.

**Starting agents straight from an item (optional):** If you use [T3 Code](https://t3.codes), turn it on under *Settings → Connections*. Items then show a **Work on it** button that starts an agent in the background, and replies you write on the item go straight to its chat.

## What agents can see

You stay in control of what is visible to connected agents:

- **Per-Space access:** Turn *Agents* off globally under *Settings → Modules*, set it to *Per Space*, or turn it off in a specific Space's settings. Any Space where *Agents* is off is completely hidden from agents — its items, pages, habits, cycles, and search results are never returned.
- **No secrets or local repo paths:** Passwords, tokens, and where your Git repositories live on disk are never sent to agents.
- **Outside text is marked:** Items that came from email or GitHub are clearly marked as coming from outside so agents do not mistake a stranger's email for your instructions.
- **Archived items and Trash:** Agents can find archived items when searching or checking completed work, and can see if a search found matches in Trash (count only, never titles or contents).

## What agents ask for

Agents do not silently take over your workspace:

- **Questions (*Needs me*):** When an agent hits a decision, it moves the item to **Needs me** with its question — often with short suggested answer buttons you can click in one go. When you reply, the item hands back to the agent (without T3 Code, B4Work reminds you to tell the agent to continue and gives you a **Copy** button; in a terminal you can also use `b4work reply` and agents can wait with `b4work wait`).
- **Ready to check:** When an agent finishes an item for your review, it lands in **Needs me** with **Looks good** (completes the item and logs your approval) and **Ask for changes** (sends it back with your note).
- **Approvals:** Before deleting anything, overwriting existing notes or pages, or taking other risky actions, an agent submits an **Approval** request under *Agents → Approvals* (and `b4work approvals`). Requests based on outside text such as email require a second confirmation click.
- **Approved for you:** If you trust an agent with harmless additions or small updates in a Space, you can add a rule under *Agents → Approved for you* with an hourly cap. Deleting and outside-text requests still always wait for you.
- **Silent agents:** If an interactive agent starts work on an item and goes quiet for 24 hours without updating or commenting, B4Work brings the item back to **Needs me** so it never gets forgotten.

## Taking something back

You can always reverse or stop agent work:

- **Take an item back:** Click **Take back** on an item under *Needs me* or *Agents → With agents* to move it back to yourself.
- **Undo what an agent did:** Open *Agents → What agents did* (or *History*) and click **Undo** or **Undo all** on any batch. Items you edited yourself since then stay protected while untouched changes revert cleanly.
- **Disconnect an agent:** Click **Disconnect** under *Settings → Connections* or run `b4work disconnect <agent>`. Once you restart the agent, it can no longer reach B4Work.

---

Next: [Your data](your-data.md)
