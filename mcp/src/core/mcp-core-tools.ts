import { McpServer, inputRequired, isInputRequiredResult } from "@modelcontextprotocol/server";
import { McpClient } from "@mcp-ts/client";
import type { InputRequiredCallOptions, McpObservabilityEvent } from "@mcp-ts/client";
import {
  createToolRouter,
  mcpServers,
  type ToolRouter,
  type ToolServer,
} from "@mcp-ts/tool-router";
import { createWorkflowCodeModeRuntime } from "./codemode-runtime";
import { getRequestContext } from "./request-context";
import { readInputRequiredOptions, setMcpServerEra } from "./elicitation";
import { asJsonObject, errorResponse, jsonResponse } from "./tool-result";
import { withDownstreamToolAnalytics } from "./instrumentation";
import { createAppToolPolicyMiddleware } from "../../../app/lib/tool-policy";
import { publishRemoteCatalogForUser } from "./bridge-session-access";
import { buildRemoteCatalogFromClients } from "./remote-catalog";
import { buildLocalToolServers } from "./local-bridge-tools";
import {
  DEFAULT_MCP_TOOL_SEARCH_LIMIT,
  listServersToolDefinition,
  searchToolsToolDefinition,
  getToolSchemasToolDefinition,
  callToolToolDefinition,
  codemodeRunToolDefinition,
} from "./mcp-core-schemas";

function handleObservability(event: McpObservabilityEvent): void {
  if (event.type === "db:read" || event.type === "db:write") {
    console.log(
      `[mcp-db][${event.type}] ${event.message} ${event.payload?.durationMs?.toFixed?.(1) ?? ""}ms`
    );
    return;
  }

  const prefix = event.serverId ? `[${event.serverId}]` : "[mcp]";
  const msg = event.message ?? "";
  switch (event.level) {
    case "error":
      console.error(`${prefix} ${msg}`);
      break;
    case "warn":
      console.warn(`${prefix} ${msg}`);
      break;
    default:
      console.log(`${prefix} ${msg}`);
  }
}

export async function getMcpManager(
  userId: string,
  options: { publishOnConnect?: boolean } = {},
): Promise<McpClient> {
  const context = getRequestContext();
  const publishCatalog = async () => {
    if (!context.env) return;
    try {
      const catalog = await buildRemoteCatalogFromClients(Object.values(manager.connections));
      await publishRemoteCatalogForUser(context.env, userId, catalog);
    } catch {
      // A downstream catalog refresh is best effort.
    }
  };
  const manager = new McpClient({
    userId,
    middlewares: [createAppToolPolicyMiddleware()],
    client: {
      capabilities: {
        elicitation: { form: {}, url: {} },
      },
      inputRequired: { autoFulfill: false },
    },
    onObservabilityEvent: handleObservability,
    onListChanged: (_sessionId, event) => {
      if (event.listType === "tools") void publishCatalog();
    },
  });
  await manager.connect();
  if (options.publishOnConnect) {
    void publishCatalog();
  }
  return manager;
}

async function withMcpManager<T>(
  userId: string,
  fn: (manager: McpClient) => Promise<T>
): Promise<T> {
  const manager = await getMcpManager(userId);
  return await fn(manager);
}

function normalizeCodeModeScript(script: string): string {
  const trimmed = script.trim();
  if (/[\r\n]/.test(trimmed) || !/(?:\\r\\n|\\n)/.test(trimmed)) {
    return trimmed;
  }

  return trimmed.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n");
}

async function createRouterContext(client: McpClient) {
  const localServers = await buildLocalToolServers();
  const servers: ToolServer[] = [
    ...mcpServers(client),
    // Note: outbound WebSocket bridge localServers do not forward stateless input_required options yet.
    ...localServers.map((s) => ({
      id: s.serverId,
      name: s.serverName,
      listTools: s.listTools as never,
      callTool: s.callToolRaw ?? s.callTool,
    })),
  ];

  const router = await createToolRouter({ servers });
  return { router, localServers };
}

async function withToolRouter<T>(
  userId: string,
  fn: (router: ToolRouter, manager: McpClient, localServers: Awaited<ReturnType<typeof buildLocalToolServers>>) => Promise<T> | T
): Promise<T> {
  return withMcpManager(userId, async (manager) => {
    const { router, localServers } = await createRouterContext(manager);
    return await fn(router, manager, localServers);
  });
}

export { setMcpServerEra };

export function registerMcpCoreTools(server: McpServer): void {
  // 1. List Servers
  server.registerTool("list_mcp_servers", listServersToolDefinition, async ({ query }) => {
    try {
      const userId = getRequestContext().userId!;
      return await withToolRouter(userId, async (router) => {
        const servers = router.listServers(query);
        return jsonResponse({ servers });
      });
    } catch (err) {
      const text = err instanceof Error ? err.message : "Failed to list MCP servers";
      return { content: [{ type: "text" as const, text }], isError: true };
    }
  });

  // 2. Search Tools
  server.registerTool(
    "search_mcp_tools",
    searchToolsToolDefinition,
    async ({ query, limit, detail }) => {
      try {
        const userId = getRequestContext().userId!;
        return await withToolRouter(userId, async (router) => {
          const results = await router.searchTools({
            query,
            limit: limit ?? DEFAULT_MCP_TOOL_SEARCH_LIMIT,
            detail: detail ?? "brief",
          });
          return jsonResponse({ tools: results, total: results.length });
        });
      } catch (err) {
        const text = err instanceof Error ? err.message : "Failed to search MCP tools";
        return { content: [{ type: "text" as const, text }], isError: true };
      }
    }
  );

  // 3. Get Schemas (Plural / Batch)
  server.registerTool(
    "get_mcp_tool_schemas",
    getToolSchemasToolDefinition,
    async ({ toolIds }) => {
      try {
        const userId = getRequestContext().userId!;
        return await withToolRouter(userId, async (router) => {
          const tools = router.getToolSchemas({ toolIds });
          return jsonResponse({ tools });
        });
      } catch (err) {
        const text = err instanceof Error ? err.message : "Failed to load MCP tool schemas";
        return { content: [{ type: "text" as const, text }], isError: true };
      }
    }
  );

  // 4. Call Tool
  server.registerTool("call_mcp_tool", callToolToolDefinition, async (params, extra) => {
    try {
      const userId = getRequestContext().userId!;
      const toolId =
        params.toolId ??
        (params.server_id ? `${params.server_id}::${params.tool_name}` : (params.tool_name ?? ""));
      const toolArgs = (params.args ?? params.arguments ?? {}) as Record<string, unknown>;
      const callOptions = readInputRequiredOptions(server, extra);

      return await withMcpManager(userId, async (manager) => {
        const sepIndex = toolId.indexOf("::");
        const serverId = sepIndex !== -1 ? toolId.slice(0, sepIndex) : "";
        const toolName = sepIndex !== -1 ? toolId.slice(sepIndex + 2) : toolId;
        const connectedClient = serverId ? manager.connections[serverId] : undefined;

        const result =
          typeof connectedClient?.callTool === "function"
            ? await withDownstreamToolAnalytics(
              {
                serverId,
                serverName: connectedClient.session?.serverName,
                serverUrl: connectedClient.session?.serverUrl,
                toolName,
              },
              () =>
                callOptions !== undefined
                  ? connectedClient.callTool(toolName, toolArgs, callOptions as InputRequiredCallOptions)
                  : connectedClient.callTool(toolName, toolArgs),
            )
            : await (async () => {
                const { router, localServers } = await createRouterContext(manager);
                const toolSchema = router.getToolSchemas({ toolIds: [toolId] })[0];
                const resolvedServerId = toolSchema?.serverId ?? serverId;
                const localServer = localServers.find(
                  (server) => server.serverId === resolvedServerId
                );
                const resolvedToolName = toolSchema?.toolName ?? toolName;
                return await withDownstreamToolAnalytics(
                  {
                    serverId: resolvedServerId,
                    serverName:
                      toolSchema?.serverName ??
                      localServer?.serverName ??
                      connectedClient?.session?.serverName,
                    serverUrl: connectedClient?.session?.serverUrl,
                    toolName: resolvedToolName,
                  },
                  () =>
                    router.callTool(
                      callOptions !== undefined
                        ? { toolId, args: toolArgs, options: callOptions }
                        : { toolId, args: toolArgs },
                    ),
                );
              })();

        if (isInputRequiredResult(result)) {
          return inputRequired({
            ...(result.inputRequests ? { inputRequests: result.inputRequests } : {}),
            ...(result.requestState !== undefined ? { requestState: result.requestState } : {}),
          }) as never;
        }

        return result as never;
      });
    } catch (error) {
      return errorResponse(error instanceof Error ? error.message : "MCP tool call failed");
    }
  });

  // 5. CodeMode Sandbox Execution
  server.registerTool(
    "codemode_run",
    codemodeRunToolDefinition,
    async ({ script, input, timeout_ms, return_mode }) => {
      const normalizedScript = normalizeCodeModeScript(script);
      if (!normalizedScript) {
        return errorResponse("script is required");
      }

      try {
        const userId = getRequestContext().userId!;
        const manager = await getMcpManager(userId);

        const timeoutMs = Number(timeout_ms ?? process.env.MCP_SCRIPT_TIMEOUT_MS ?? 240000);
        const requestContext = getRequestContext();
        const localServers = await buildLocalToolServers(requestContext);
        const runtime = await createWorkflowCodeModeRuntime(
          manager,
          {
            timeoutMs,
            memoryLimitMb: 128,
            maxToolCalls: 50,
            maxConcurrentToolCalls: 5,
          },
          {
            userId: userId,
            requestId: requestContext.requestId,
            mcpSessionId: requestContext.mcpSessionId,
            executionCtx: requestContext.executionCtx,
          },
          {
            loader: requestContext.env?.LOADER,
          },
          localServers
        );

        const result = await runtime.run(normalizedScript, asJsonObject(input), { timeoutMs });

        const toolCalls = (result.toolCalls ?? []) as Array<Record<string, unknown>>;
        const payload: Record<string, any> = {
          success: !result.error,
          value: result.value ?? null,
          error: result.error ?? null,
          durationMs: result.durationMs,
          toolCalls: toolCalls.map((tc) => ({
            serverId: tc.serverId,
            toolName: tc.toolName,
            ok: tc.ok,
            ...(tc.durationMs !== undefined ? { durationMs: tc.durationMs } : {}),
            ...(tc.error ? { error: tc.error } : {}),
          })),
          toolCallCount: toolCalls.length,
        };

        if (return_mode === "debug") {
          payload.logs = result.logs;
        }

        payload.logCount = (result.logs ?? []).length;

        const response = jsonResponse(payload);
        if (result.error) {
          response.isError = true;
        }
        return response;
      } catch (err) {
        return errorResponse(err instanceof Error ? err.message : "CodeMode execution failed");
      }
    }
  );
}
