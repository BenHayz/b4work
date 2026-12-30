import { B4WORK_VERSION, DEFAULT_DAEMON_PORT } from "@b4work/contracts";
import { formatQuickCaptureCliHelp } from "@b4work/contracts/quickParse";
import { IS_SOURCE_CHECKOUT } from "./paths.ts";

interface CommandHelp {
  /** What it does, on one line. */
  summary: string;
  /** What comes after its name. One line for each way to use it. */
  usage?: string[];
  options?: Record<string, string>;
  more?: string;
}

const ID = "<id>";
const SPACE = { "--space <name>": "Only this Space" };
const DATE = { "--date YYYY-MM-DD": "Another day than today" };
const JSON_OUTPUT = { "--json": "Answer as JSON, for scripts" };

const HELP: Record<string, Record<string, CommandHelp>> = {
  "The app": {
    install: {
      summary: "Install or update B4Work. It then starts whenever you log in",
      options: {
        "--port <number>": `Its port from now on, instead of ${DEFAULT_DAEMON_PORT}`,
        "--no-open": "Don't open it in the browser",
      },
      more: "It goes into the .b4work folder in your home folder, together with your data. When an\nupdate doesn't start, the version you had comes back.",
    },
    update: {
      summary: "Check for a newer version of B4Work and install it",
      options: {
        "--check": "Only check whether a newer version is available",
        ...JSON_OUTPUT,
      },
      more: "Asks GitHub Releases for the latest version, makes a backup of your data first, and\nputs the old version back if the new one doesn't start.",
    },
    uninstall: { summary: "Remove B4Work, and keep your data" },
    start: {
      summary: "Start it in the background",
      options: { "--no-wait": "Don't wait until it's ready" },
    },
    stop: { summary: "Stop it" },
    restart: { summary: "Stop it and start it again" },
    open: { summary: "Open it in your browser" },
    status: { summary: "Show whether it runs, and where your data is", options: JSON_OUTPUT },
    serve: {
      summary: "Run it in this window, until you press Ctrl-C",
      options: {
        "--port <number>": "The port to use this time",
        "--host <address>": "Let other computers in as well. This needs B4WORK_TOKEN",
      },
    },
  },
  "Your work": {
    today: {
      summary: "What needs you, what is due, and the plan for today",
      options: { ...DATE, ...JSON_OUTPUT },
    },
    add: {
      summary: 'Add an item, as in: b4work add "Call the bank tomorrow #home"',
      usage: ['"<text>"'],
      options: {
        "--space <name|none>": 'Put it in this Space, or "none" for no Space',
        "--project <name|id>": "Put it in this project",
        "--today": "Plan it for today",
        "--priority <level>": "urgent, high, medium or low",
        ...JSON_OUTPUT,
      },
      more: formatQuickCaptureCliHelp(),
    },
    list: {
      summary: "List items, filtered by Space, project, status, or priority",
      options: {
        "--space <name|none>": 'Only this Space, or "none" for items without a Space',
        "--project <name|id|none>": 'Only this project, or "none" for items without a project',
        "--status <name|kind>": "Only this status or kind (todo, in_progress, done, canceled)",
        "--priority <level>": "urgent, high, medium, low or none",
        "--waiting <who>": "me, agent, other, or date",
        "--done": "Only done items",
        "--all": "Include done and canceled items",
        "--limit <number>": "At most this many (default 50)",
        ...JSON_OUTPUT,
      },
    },
    edit: {
      summary: "Change an item's title, Space, project, status, priority, or dates",
      usage: [ID],
      options: {
        '--title "<text>"': "Rename the item",
        "--space <name|none>": 'Move to this Space, or "none" for no Space',
        "--project <name|id|none>": 'Assign to this project, or "none" to clear',
        "--clear-project": "Remove from its project",
        "--clear-parent": "Promote a subtask to a top-level item",
        "--promote-subtasks": "Promote all direct subtasks to top-level items",
        "--status <name|kind>": "Change its status",
        "--priority <level>": "urgent, high, medium, low or none",
        "--today": "Plan it for today",
        "--scheduled YYYY-MM-DD": "Plan it for this day",
        "--clear-scheduled": "Remove its planned day",
        "--due YYYY-MM-DD": "Set its deadline",
        "--clear-due": "Remove its deadline",
        ...JSON_OUTPUT,
      },
    },
    inbox: {
      summary: "What waits in Intake for a decision",
      options: { "--later": "What you put off until later", ...JSON_OUTPUT },
    },
    search: {
      summary: "Find items, comments, pages and habits",
      usage: ['["<text>"]'],
      options: {
        "--space <name|none>": 'Only this Space, or "none" for items in No Space',
        "--type item|page|habit": "Only items, pages or habits",
        "--open, --done": "Only what is open, or only what is done",
        "--priority <level>": "urgent, high, medium, low or none",
        "--waiting <who>": "me (Needs me), agent, other, date (Later), any or none",
        "--limit <number>": "At most this many",
        ...JSON_OUTPUT,
      },
    },
    show: {
      summary: "An item with its notes, subtasks, links and comments",
      usage: [ID],
      options: JSON_OUTPUT,
    },
    done: {
      summary: "Complete an item",
      usage: [ID],
      options: { "--reopen": "Open it again", ...JSON_OUTPUT },
    },
    log: {
      summary: "Read the daily log of today, or add to it",
      usage: ["", '"<text>"'],
      options: { ...DATE, "--space <name>": "The log of this Space", ...JSON_OUTPUT },
    },
    habits: {
      summary: "Your habits this week, and checking them off",
      usage: ["", "log <name or ID>"],
      options: {
        "--amount <number>": "Log a daily amount (for habits with a daily goal)",
        "--uncheck": "Take a check back",
        '--note "<text>"': "Say something about it",
        ...DATE,
        ...SPACE,
        "--archived": "Show the archived ones too",
        ...JSON_OUTPUT,
      },
    },
    focus: {
      summary: "The focus timer",
      usage: [
        "",
        "start [minutes | --open]",
        "pause",
        "resume",
        "extend [minutes]",
        "complete [--minutes <n>]",
        "cancel",
      ],
      options: {
        "--open": "Start without an end time (counts up until you stop)",
        "--item <id>": "What you work on",
        '--label "<text>"': "What you work on, in your own words",
        "--minutes <n>": "Save this many minutes when completing (1 to 240)",
        '--note "<text>"': "What you got done, when completing",
        ...JSON_OUTPUT,
      },
    },
    space: {
      summary: "How a Space is doing, and what is next in it",
      usage: ["<name>"],
      options: {
        "--target-date YYYY-MM-DD": "Set the day a project should be done",
        "--clear-target-date": "Remove the project's target date",
        "--archive": "Put this Space away (keeps its work in Metrics and search)",
        "--unarchive": "Bring an archived Space back to the sidebar",
        ...JSON_OUTPUT,
      },
    },
    projects: {
      summary: "All your projects, how far each one is, and when it last moved",
      options: {
        "--space <name>": "Only projects inside this Space",
        "--sort target|activity|name": "Order by target date (default), last change, or name",
        "--all":
          "Include life areas and other non-project Spaces (or archived projects with --space)",
        ...JSON_OUTPUT,
      },
    },
    project: {
      summary: "Add, edit, promote/demote, archive, or delete a list or project inside a Space",
      usage: [
        'add "<name>" --space <space>',
        "edit <list-or-project>",
        "archive <list-or-project>",
        "delete <list-or-project>",
      ],
      options: {
        "--space <name>": "The Space that owns the list or project",
        '--name "<name>"': "Rename the list or project (with edit)",
        "--list": "Create as a plain list instead of a tracked project (with add)",
        "--promote": "Turn a list into a tracked project (with edit)",
        "--demote": "Convert a tracked project back to a plain list (with edit)",
        "--kind list|project": "Set the kind explicitly (list or project)",
        "--status <status>": "planned, active, paused, done or canceled (for projects)",
        "--target-date YYYY-MM-DD": "Set the day a project should be done",
        "--clear-target-date": "Remove the target date (with edit)",
        '--description "<text>"': "Short note about the list or project",
        "--color <#hex>": "Color, such as #6366f1",
        "--unarchive": "Bring an archived list or project back (with archive)",
        ...JSON_OUTPUT,
      },
    },
    cycles: {
      summary: "Your cycles, and how far each one is",
      options: { ...SPACE, "--all": "The finished ones too", ...JSON_OUTPUT },
    },
    undo: {
      summary: "Undo what you did last",
      options: {
        "--redo": "Do it again",
        "--batch <id>": "A certain change, such as one an agent made",
        ...JSON_OUTPUT,
      },
    },
  },
  Agents: {
    connect: {
      summary: "Let an AI agent on this computer work in B4Work",
      usage: ["", "<agent>"],
      options: {
        "--replace": "Switch an agent that currently works with another B4Work",
        ...JSON_OUTPUT,
      },
      more: "Without a name it lists the agents it found, such as claude-code and codex. It adds\nB4Work to the agent's own settings, as one of its MCP servers.",
    },
    disconnect: {
      summary: "Take B4Work out of an agent's settings again",
      usage: ["<agent>"],
      options: {
        "--replace": "Remove an entry that belongs to another B4Work",
        ...JSON_OUTPUT,
      },
    },
    mcp: { summary: "The MCP server, which agents start by themselves" },
    prompt: {
      summary: "Everything about an item as text, to paste to an agent",
      usage: [ID],
      options: { "--raw": "Only the text, for scripts", ...JSON_OUTPUT },
    },
    handoff: {
      summary: "Give an item to an agent",
      usage: [`${ID} "<what to do>"`],
      options: {
        '--ref "<name>"': "Which agent, or a link to its work",
        "--in-progress": "Move the item to In Progress",
        "--prompt": "Print the text for the agent",
        ...JSON_OUTPUT,
      },
    },
    reply: {
      summary: "Answer what an agent asked you",
      usage: [`${ID} "<answer>"`],
      options: {
        "--keep": "Take the item back yourself instead of handing it back to the agent",
        "--done": "Complete the item",
        '--note "<text>"': "What the agent has to do now",
        ...JSON_OUTPUT,
      },
      more: "By default, your answer hands the item back to the agent that asked.",
    },
    wait: {
      summary: "Wait until an item is answered, approved, or no longer waiting",
      usage: [ID],
      options: {
        "--timeout <time>": "How long to wait, such as 3600, 30m or 2h (default: 3600s)",
        ...JSON_OUTPUT,
      },
      more: "Exit codes: 0 answered or approved, 2 timed out, 3 taken back, archived, canceled, deleted, or closed without approval.",
    },
    approvals: {
      summary: "Approve or reject what agents want to do",
      usage: ["", `approve ${ID}`, `reject ${ID}`, "approve-safe"],
      options: {
        "--status <status>":
          "executed, rejected, failed, expired or all, instead of those that wait for you",
        ...SPACE,
        '--reason "<text>"': "Why you reject it",
        "--confirm-tainted":
          "Approve something that is based on text from outside, such as an email",
        ...JSON_OUTPUT,
      },
      more: "approve-safe approves everything that only adds something or makes a small change.",
    },
    email: {
      summary: "Optional: a mailbox whose mail becomes items",
      usage: [
        "",
        "setup",
        "check",
        "on",
        "off",
        "remove",
        "agent",
        "agent off",
        "agent -- <program>",
      ],
      options: {
        "--address <email>": "The mailbox's email address (with setup)",
        "--password-file <file>": "A file with the mailbox's app password (with setup)",
        "--from <addresses>": "Approved senders, separated by commas (with setup)",
        "--folder <name>": "Where finished threads move (with setup)",
        "--space <name|intake>": "Where new items go (with setup)",
        "--since YYYY-MM-DD": "Only mail from this day on (with setup)",
        "--imap-host <host>": "Mail server, if not Gmail (with setup)",
        "--imap-port <number>": "Mail server port, default 993 (with setup)",
        "--auth-server <name>": "Server named in Authentication-Results, if not Gmail (with setup)",
        "--max-per-hour <number>": "At most this many agents started per hour (with agent)",
        ...JSON_OUTPUT,
      },
      more: "See docs/EMAIL.md for how to set it up.",
    },
  },
  "Your data": {
    backup: {
      summary: "Make, list, check and restore backups",
      usage: ["", "list", "verify <file>", "restore <file>"],
      options: {
        "--password-file <file>":
          "A file with the backup password, when checking or restoring an encrypted copy",
        "--password-stdin": "Read the backup password from standard input",
        "--force": "Restore although B4Work seems to be running",
        ...JSON_OUTPUT,
      },
    },
    export: {
      summary: "Save everything as JSON or Markdown",
      options: {
        "--format json|markdown": "JSON can be imported again",
        "--out <file>": "Where to save it",
      },
    },
    import: {
      summary: "Bring in items from Linear, Todoist, Plane, Trello or a CSV file",
      usage: ["<file>"],
      options: {
        "--dry-run": "Only show what it would do",
        "--space <name>": "Put them in this Space",
        "--create-space <name>": "Put them in a new Space",
        "--format <format>":
          "If it isn't recognized: linear_csv, todoist_csv, plane_csv, generic_csv, trello_json or b4work_json",
        ...JSON_OUTPUT,
      },
    },
    mirror: {
      summary: "Keep a Markdown folder of your items and pages, for example for Obsidian",
      usage: ["export <folder>", "import <folder>"],
      options: {
        "--dry-run": "Only show what it would do",
        "--import-new-pages": "Make pages of new files",
        "--force": "Import files that changed on both sides too",
        ...JSON_OUTPUT,
      },
    },
    calendar: {
      summary: "Save your dates as a calendar file",
      usage: ["export"],
      options: {
        "--out <file>": "Where to save it",
        ...SPACE,
        "--include-completed": "With what is done",
        "--full": "With notes",
        "--no-cycles": "Without cycles",
        "--reminders": "With morning reminders on deadlines",
      },
    },
    trash: {
      summary: "What you deleted, and getting it back",
      usage: ["", `restore <type> ${ID}`],
      options: {
        "--type <type>": "item, page, space, project, habit or cycle",
        '--q "<text>"': "Search for this",
        "--limit <number>": "At most this many",
        ...JSON_OUTPUT,
      },
    },
    doctor: {
      summary: "Check the data file, keys, files and backups",
      options: JSON_OUTPUT,
    },
  },
};

/** Lines up two columns. */
function table(rows: Array<[string, string]>): string {
  const width = Math.max(...rows.map(([left]) => left.length)) + 3;
  return rows.map(([left, right]) => `  ${left.padEnd(width)}${right}`).join("\n");
}

function overview(): string {
  const groups = Object.entries(HELP).map(([name, commands]) => {
    const rows = Object.entries(commands).map(([command, { summary }]): [string, string] => [
      command.padEnd(9),
      summary,
    ]);
    return `${name}\n${table(rows)}`;
  });
  const checkoutLine = IS_SOURCE_CHECKOUT ? "\nWith the installed data:    --installed" : "";
  return `B4Work ${B4WORK_VERSION}, a local-first project manager and daily tracker

${groups.join("\n\n")}

More about a command:       b4work help <command>
With another data file:     --db <file>${checkoutLine}
<id> is the start of an item's ID, such as 3f9a1c. The other commands show it.
`;
}

/** All top-level commands documented in `b4work help`. */
export const HELP_COMMANDS: ReadonlySet<string> = new Set(
  Object.values(HELP).flatMap((commands) => Object.keys(commands)),
);

/** Help about one command, or a list of all of them. */
export function helpText(name?: string): string {
  const command = Object.values(HELP)
    .flatMap((commands) => Object.entries(commands))
    .find(([key]) => key === name)?.[1];
  if (!command) return overview();

  const options = Object.entries(command.options ?? {});
  const usage = (command.usage ?? [""]).map((rest) => `  b4work ${name} ${rest}`.trimEnd());
  return [
    `${command.summary}\n`,
    usage.join("\n"),
    options.length > 0 && `\nOptions\n${table(options)}`,
    command.more && `\n${command.more}`,
    "",
  ]
    .filter((part) => part !== false && part !== undefined)
    .join("\n");
}
