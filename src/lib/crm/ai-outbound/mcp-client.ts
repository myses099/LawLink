import "server-only";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ActionError } from "@/lib/action-error";
import { safeFetch as defaultSafeFetch } from "@/lib/net/safe-url";

const REQUEST_TIMEOUT_MS = 30_000;

type ToolResult = {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
};

export type AiOutboundMcpClientLike = {
  connect: (
    transport: unknown,
    options?: { timeout?: number },
  ) => Promise<unknown>;
  listTools: (
    params?: unknown,
    options?: { timeout?: number },
  ) => Promise<unknown>;
  callTool: (
    params: { name: string; arguments: Record<string, unknown> },
    resultSchema?: unknown,
    options?: { timeout?: number },
  ) => Promise<ToolResult>;
  close: () => Promise<void>;
};

export type AiOutboundMcpSession = {
  listTools: () => Promise<{
    tools: Array<{
      name: string;
      description?: string;
      inputSchema?: unknown;
    }>;
  }>;
  callTool: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<ToolResult>;
};

type SafeFetchLike = (
  input: string,
  init?: Record<string, unknown>,
) => Promise<Response>;

type McpDeps = {
  createClient?: () => AiOutboundMcpClientLike;
  createTransport?: (input: {
    url: URL;
    apiKey: string;
    safeFetch: SafeFetchLike;
  }) => unknown;
  safeFetch?: SafeFetchLike;
};

function createDefaultClient(): AiOutboundMcpClientLike {
  return new Client(
    { name: "lawlink-ai-outbound", version: "1.0.0" },
    { capabilities: {} },
  ) as unknown as AiOutboundMcpClientLike;
}

function createDefaultTransport(input: {
  url: URL;
  apiKey: string;
  safeFetch: SafeFetchLike;
}) {
  return new StreamableHTTPClientTransport(input.url, {
    requestInit: {
      headers: {
        Authorization: `Bearer ${input.apiKey}`,
      },
    },
    redirectPolicy: "same-origin",
    fetch: (request, init) =>
      input.safeFetch(
        request instanceof Request ? request.url : String(request),
        init as RequestInit as Record<string, unknown>,
      ),
  });
}

export async function withAiOutboundMcpSession<T>(
  settings: {
    mcpUrl: string;
    apiKey: string;
    configured: boolean;
  },
  run: (session: AiOutboundMcpSession) => Promise<T>,
  deps: McpDeps = {},
): Promise<T> {
  if (!settings.configured || !settings.apiKey) {
    throw new ActionError("AI 外呼 MCP 凭据未配置");
  }

  const createClient = deps.createClient ?? createDefaultClient;
  const createTransport =
    deps.createTransport ?? createDefaultTransport;
  const transport = createTransport({
    url: new URL(settings.mcpUrl),
    apiKey: settings.apiKey,
    safeFetch: deps.safeFetch ?? defaultSafeFetch,
  });
  const client = createClient();

  try {
    await client.connect(transport, { timeout: REQUEST_TIMEOUT_MS });
    return await run({
      listTools: () =>
        client.listTools(undefined, {
          timeout: REQUEST_TIMEOUT_MS,
        }) as Promise<{
          tools: Array<{
            name: string;
            description?: string;
            inputSchema?: unknown;
          }>;
        }>,
      callTool: (name, args) =>
        client.callTool(
          { name, arguments: args },
          undefined,
          { timeout: REQUEST_TIMEOUT_MS },
        ),
    });
  } finally {
    await client.close().catch(() => undefined);
  }
}

export function parseAiOutboundToolResult(
  result: ToolResult,
): unknown {
  if (result.isError) {
    const text =
      result.content
        ?.map((item) => item.text ?? "")
        .filter(Boolean)
        .join("；") || "未知错误";
    throw new ActionError(`AI 外呼平台返回错误：${text.slice(0, 500)}`);
  }
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  const text =
    result.content
      ?.map((item) => item.text ?? "")
      .filter(Boolean)
      .join("\n") ?? "";
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
