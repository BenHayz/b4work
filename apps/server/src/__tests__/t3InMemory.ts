import type { T3Model } from "@b4work/contracts";
import {
  type T3Chat,
  type T3ChatSummary,
  type T3Code,
  T3Error,
  type T3ProjectDetails,
} from "../t3Code.ts";

export const MODEL: T3Model = {
  provider: "claudeAgent",
  model: "claude-opus-5-5",
  options: [{ id: "effort", value: "high" }],
};
export const AWAY = "T3 Code isn't open. Open it, and try again.";

export type FakeApp = ReturnType<typeof createFakeT3>["app"];

/** T3 Code as B4Work sees it, without any program behind it. */
export function createFakeT3() {
  const summaries: Array<T3ChatSummary & { projectId: string }> = [];
  const app = {
    isInstalled: true,
    isOpen: true,
    /** What it does before it answers. */
    meanwhile: async () => {},
    /** What it says instead of taking a message, or what goes wrong then. */
    refusal: null as string | Error | null,
    projects: [] as T3ProjectDetails[],
    summaries,
    chats: new Map<string, T3Chat>(),
    started: [] as Array<{ project: string; title: string; message: string }>,
    sent: [] as Array<{ chatId: string; message: string }>,
    opened: [] as string[],
    looks: 0,
    listProjectsCalls: 0,
    listChatsCalls: [] as string[],
    addProject(id: string, title: string, more: Partial<T3ProjectDetails> = {}) {
      const folder = `/Users/alex/code/${id}`;
      const usual = { isArchived: false, hasOwnModel: false, usesFolder: false };
      app.projects.push({ id, title, folder, ...usual, ...more });
    },
    /** Something that the user talked about before, which says what model they like. */
    addPastChat(id: string, model: string, more: Partial<(typeof summaries)[number]> = {}) {
      const projectId = more.projectId ?? "shop";
      summaries.push({
        id,
        projectId,
        title: `Chat ${id}`,
        link: `https://app.t3.codes/threads/here/${encodeURIComponent(id)}`,
        model,
        environmentId: "here",
        isByUser: true,
        status: "idle",
        createdAt: `2026-12-20T10:00:0${summaries.length}.000Z`,
        updatedAt: null,
        willGoOn: false,
        waitingForInput: false,
        settled: false,
        settledAt: null,
        snoozed: false,
        isSubagent: false,
        pullRequests: [],
        ...more,
      });
    },
    setChat(id: string, chat: Partial<T3Chat>) {
      const usual = { environmentId: "here", projectId: "shop", state: "working" as const };
      const known = app.chats.get(id) ?? { wasStopped: false, lastMessage: null, error: null };
      app.chats.set(id, { ...usual, ...known, ...chat });
    },
  };
  const answer = async () => {
    await app.meanwhile();
    if (!app.isOpen) throw new T3Error("away", AWAY);
  };
  const findChat = async (id: string) => {
    await answer();
    const chat = app.chats.get(id);
    if (chat) return chat;
    throw new T3Error("gone", "Its chat isn't in T3 Code anymore.");
  };
  const t3: T3Code = {
    isInstalled: () => app.isInstalled,
    listProjects: async () => {
      await answer();
      app.listProjectsCalls += 1;
      return app.projects;
    },
    listChats: async (projectId) => {
      await answer();
      app.listChatsCalls.push(projectId);
      return summaries.filter((chat) => chat.projectId === projectId);
    },
    getModel: async (id) => ({
      ...MODEL,
      model: summaries.find((chat) => chat.id === id)?.model ?? "",
    }),
    start: async ({ project, title, message }) => {
      await answer();
      app.started.push({ project: project.id, title, message: message(!project.usesFolder) });
      const id = `chat-${app.started.length}`;
      app.setChat(id, { projectId: project.id });
      return id;
    },
    send: async (chatId, message) => {
      await findChat(chatId);
      const { refusal } = app;
      if (refusal) throw refusal instanceof Error ? refusal : new T3Error("refused", refusal);
      app.sent.push({ chatId, message });
      app.setChat(chatId, { state: "working" });
    },
    look: async (chatId) => {
      app.looks += 1;
      return { ...(await findChat(chatId)) };
    },
    open: async (chatId, environmentId) => {
      app.opened.push(`${environmentId}/${chatId}`);
    },
  };
  return { app, t3 };
}
