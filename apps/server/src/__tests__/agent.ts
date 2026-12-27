import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { AgentApi } from "../mcp/api.ts";
import { createMcpServer } from "../mcp/server.ts";

// biome-ignore lint/suspicious/noExplicitAny: each tool answers something else
type Answer = any;

type Input = Record<string, unknown>;

export type Agent = Awaited<ReturnType<typeof connectAgent>>;

type Options = NonNullable<Parameters<typeof createMcpServer>[1]>;

/**
 * Connects an agent to B4Work. `name` is what its program calls itself, and `roots` are the folders
 * that it says it works in.
 */
export async function connectAgent(
  api: AgentApi,
  { name = "claude-code", roots, ...options }: Options & { name?: string; roots?: string[] } = {},
) {
  const server = await createMcpServer(api, options);
  const client = new Client(
    { name, version: "1.0.0" },
    { capabilities: roots ? { roots: {} } : {} },
  );
  if (roots) {
    client.setRequestHandler(ListRootsRequestSchema, () => ({
      roots: roots.map((folder) => ({ uri: pathToFileURL(folder).href })),
    }));
  }
  const [agentEnd, serverEnd] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverEnd), client.connect(agentEnd)]);

  const call = async (tool: string, input: Input) => {
    const { content, isError } = await client.callTool({
      name: `b4work_${tool}`,
      arguments: input,
    });
    const parts = content as Array<{ type: string; text: string; data: string; mimeType: string }>;
    return { text: parts[0]?.text ?? "", picture: parts[1], isError };
  };

  return {
    client,
    close: () => client.close(),

    /** Uses a tool, named without "b4work_", and reads its answer. */
    async use(tool: string, input: Input = {}): Promise<Answer> {
      const { text, isError } = await call(tool, input);
      if (isError) throw new Error(`${tool}: ${text}`);
      return JSON.parse(text);
    },

    /** Uses a tool that answers with a picture. */
    async see(tool: string, input: Input) {
      const { text, picture, isError } = await call(tool, input);
      if (isError || !picture) throw new Error(`${tool}: ${text}`);
      return { facts: JSON.parse(text) as unknown, type: picture.mimeType, data: picture.data };
    },

    /** Uses a tool in a way that can't work, and reads what it says about it. */
    async fail(tool: string, input: Input = {}): Promise<string> {
      const { text, isError } = await call(tool, input);
      if (!isError) throw new Error(`${tool} worked: ${text}`);
      return text;
    },
  };
}
