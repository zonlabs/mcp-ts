import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  mockMultiConnect,
  mockMultiDisconnect,
  mockMultiGetClients,
  mockMultiSessionClientConstructor,
  mockClientListTools,
  mockClientGetServerId,
  mockClientGetServerName,
  mockClientGetSessionId,
  mockClientGetServerUrl,
  mockToolRouterSearchTools,
  mockToolRouterGetToolSchemas,
  mockToolRouterListServers,
  mockToolRouterCallTool,
  mockToolRouterConstructor,
  mockSupabaseFrom,
  mockRecordMcpToolCallEvent,
  mockGetRequestContext,
} = vi.hoisted(() => ({
  mockMultiConnect: vi.fn(),
  mockMultiDisconnect: vi.fn(),
  mockMultiGetClients: vi.fn(),
  mockMultiSessionClientConstructor: vi.fn(),
  mockClientListTools: vi.fn(),
  mockClientGetServerId: vi.fn(),
  mockClientGetServerName: vi.fn(),
  mockClientGetSessionId: vi.fn(),
  mockClientGetServerUrl: vi.fn(),
  mockToolRouterSearchTools: vi.fn(),
  mockToolRouterGetToolSchemas: vi.fn(),
  mockToolRouterListServers: vi.fn(),
  mockToolRouterCallTool: vi.fn(),
  mockToolRouterConstructor: vi.fn(),
  mockSupabaseFrom: vi.fn(),
  mockRecordMcpToolCallEvent: vi.fn(),
  mockGetRequestContext: vi.fn(),
}));

const { mockRuntimeRun, mockCreateCodeModeRuntime, mockBuildLocalToolServers } = vi.hoisted(() => ({
  mockRuntimeRun: vi.fn(),
  mockCreateCodeModeRuntime: vi.fn(),
  mockBuildLocalToolServers: vi.fn(),
}));

vi.mock("../../src/db/supabase", () => ({
  supabase: { from: mockSupabaseFrom },
}));

vi.mock("../../src/core/analytics", () => ({
  recordMcpToolCallEvent: mockRecordMcpToolCallEvent,
}));

vi.mock("../../src/core/request-context", () => ({
  getRequestContext: mockGetRequestContext,
}));

vi.mock("@mcp-ts/client", () => ({
  McpClient: vi.fn().mockImplementation(function (options: { userId: string }) {
    mockMultiSessionClientConstructor(options.userId);
    return {
      connect: mockMultiConnect,
      disconnect: mockMultiDisconnect,
      get connections() {
        return Object.fromEntries(
          mockMultiGetClients().map((client: any) => [client.session.serverId, client])
        );
      },
    };
  }),
}));

vi.mock("@mcp-ts/tool-router", async () => {
  return {
    mcpServer: (id: string, client: any, name?: string) => ({
      id,
      name,
      listTools: client.listTools,
      callTool: client.callTool,
    }),
    mcpServers: (provider: any) =>
      Object.entries(provider.connections).map(([serverId, client]: [string, any]) => ({
        id: serverId,
        name: client.session?.serverName ?? serverId,
        listTools: client.listTools,
        callTool: client.callTool,
      })),
    createToolRouter: vi.fn().mockImplementation(async function (options: unknown) {
      mockToolRouterConstructor(options);
      return {
        searchTools: mockToolRouterSearchTools,
        getToolSchemas: mockToolRouterGetToolSchemas,
        listServers: mockToolRouterListServers,
        callTool: mockToolRouterCallTool,
      };
    }),
  };
});

vi.mock("../../src/core/codemode-runtime", () => ({
  createWorkflowCodeModeRuntime: mockCreateCodeModeRuntime,
}));

vi.mock("../../src/core/local-bridge-tools", () => ({
  buildLocalToolServers: mockBuildLocalToolServers,
}));

import { registerMcpCoreTools, setMcpServerEra } from "../../src/core/mcp-core-tools";

function makeExtra(userId = "user-abc") {
  return { authInfo: { extra: { userId } } };
}

function getContent(result: any) {
  if (!result?.content?.[0]?.text) return {};
  try {
    return JSON.parse(result.content[0].text);
  } catch {
    return result.content[0].text;
  }
}

describe("mcp-core-tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMultiConnect.mockResolvedValue(undefined);
    mockMultiDisconnect.mockResolvedValue(undefined);
    mockClientGetServerId.mockReturnValue("docs-server");
    mockClientGetServerName.mockReturnValue("Docs");
    mockClientGetSessionId.mockReturnValue("sess-docs");
    mockClientGetServerUrl.mockReturnValue("https://docs.example.com");

    mockToolRouterSearchTools.mockResolvedValue([]);
    mockToolRouterGetToolSchemas.mockReturnValue([]);
    mockToolRouterListServers.mockReturnValue([]);
    mockToolRouterCallTool.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });

    mockRecordMcpToolCallEvent.mockResolvedValue(undefined);
    mockBuildLocalToolServers.mockResolvedValue([]);
    mockGetRequestContext.mockReturnValue({
      userId: "user-abc",
      requestId: "request-abc",
      mcpSessionId: "mcp-session-abc",
      scopes: ["openid", "email", "mcp:tools:read", "mcp:tools:execute"],
    });

    mockMultiGetClients.mockReturnValue([
      {
        isConnected: () => true,
        listTools: mockClientListTools,
        session: {
          serverId: "docs-server",
          serverName: "Docs",
          sessionId: "sess-docs",
          serverUrl: "https://docs.example.com",
        },
      },
    ]);
  });

  describe("list_mcp_servers", () => {
    it("lists connected MCP servers", async () => {
      mockToolRouterListServers.mockReturnValue([
        {
          serverId: "docs-server",
          serverName: "Docs",
          toolCount: 1,
        },
      ]);

      const handlers = new Map<string, Function>();
      const server = {
        registerTool: (name: string, _config: unknown, handler: Function) =>
          handlers.set(name, handler),
      };

      registerMcpCoreTools(server as never);
      const handler = handlers.get("list_mcp_servers");
      const result = await handler?.({ query: "docs" }, makeExtra());

      expect(mockToolRouterConstructor).toHaveBeenCalled();
      expect(mockToolRouterListServers).toHaveBeenCalledWith("docs");
      expect(getContent(result!)).toEqual({
        servers: [
          {
            serverId: "docs-server",
            serverName: "Docs",
            toolCount: 1,
          },
        ],
      });
    });

    it("returns error response on router failure", async () => {
      mockToolRouterListServers.mockImplementation(() => {
        throw new Error("Router list error");
      });

      const handlers = new Map<string, Function>();
      const server = {
        registerTool: (name: string, _config: unknown, handler: Function) =>
          handlers.set(name, handler),
      };

      registerMcpCoreTools(server as never);
      const handler = handlers.get("list_mcp_servers");
      const result = await handler?.({}, makeExtra());

      expect(result?.isError).toBe(true);
    });
  });

  describe("search_mcp_tools", () => {
    it("searches connected MCP tools", async () => {
      mockToolRouterSearchTools.mockResolvedValue([
        {
          toolId: "docs-server::search_docs",
          toolName: "search_docs",
          serverId: "docs-server",
          serverName: "Docs",
          description: "Search product documentation",
        },
      ]);

      const handlers = new Map<string, Function>();
      const server = {
        registerTool: (name: string, _config: unknown, handler: Function) =>
          handlers.set(name, handler),
      };

      registerMcpCoreTools(server as never);
      const handler = handlers.get("search_mcp_tools");
      const result = await handler?.({ query: "docs", limit: 5 }, makeExtra());

      expect(mockToolRouterSearchTools).toHaveBeenCalledWith({
        query: "docs",
        limit: 5,
        detail: "brief",
      });
      expect(getContent(result!)).toEqual({
        tools: [
          {
            toolId: "docs-server::search_docs",
            toolName: "search_docs",
            serverId: "docs-server",
            serverName: "Docs",
            description: "Search product documentation",
          },
        ],
        total: 1,
      });
    });

    it("returns error response on router failure", async () => {
      mockToolRouterSearchTools.mockRejectedValue(new Error("Search error"));

      const handlers = new Map<string, Function>();
      const server = {
        registerTool: (name: string, _config: unknown, handler: Function) =>
          handlers.set(name, handler),
      };

      registerMcpCoreTools(server as never);
      const handler = handlers.get("search_mcp_tools");
      const result = await handler?.({ query: "docs" }, makeExtra());

      expect(result?.isError).toBe(true);
    });
  });

  describe("get_mcp_tool_schemas", () => {
    it("loads schemas in batch for requested toolIds", async () => {
      mockToolRouterGetToolSchemas.mockReturnValue([
        {
          toolId: "docs-server::search_docs",
          toolName: "search_docs",
          serverId: "docs-server",
          serverName: "Docs",
          description: "Search product documentation",
          inputSchema: { type: "object", properties: { query: { type: "string" } } },
        },
      ]);

      const handlers = new Map<string, Function>();
      const server = {
        registerTool: (name: string, _config: unknown, handler: Function) =>
          handlers.set(name, handler),
      };

      registerMcpCoreTools(server as never);
      const handler = handlers.get("get_mcp_tool_schemas");
      const result = await handler?.({ toolIds: ["docs-server::search_docs"] }, makeExtra());

      expect(mockToolRouterGetToolSchemas).toHaveBeenCalledWith({
        toolIds: ["docs-server::search_docs"],
      });
      expect(getContent(result!)).toEqual({
        tools: [
          {
            toolId: "docs-server::search_docs",
            toolName: "search_docs",
            serverId: "docs-server",
            serverName: "Docs",
            description: "Search product documentation",
            inputSchema: { type: "object", properties: { query: { type: "string" } } },
          },
        ],
      });
    });
  });

  describe("call_mcp_tool", () => {
    it("calls tool via router with canonical toolId", async () => {
      mockToolRouterCallTool.mockResolvedValue({
        content: [{ type: "text", text: "done" }],
      });

      const handlers = new Map<string, Function>();
      const server = {
        registerTool: (name: string, _config: unknown, handler: Function) =>
          handlers.set(name, handler),
      };

      registerMcpCoreTools(server as never);
      const handler = handlers.get("call_mcp_tool");
      const result = await handler?.(
        { toolId: "docs-server::search_docs", args: { query: "guide" } },
        makeExtra()
      );

      expect(mockToolRouterCallTool).toHaveBeenCalledWith({
        toolId: "docs-server::search_docs",
        args: { query: "guide" },
      });
      expect(result).toEqual({
        content: [{ type: "text", text: "done" }],
      });
      expect(mockRecordMcpToolCallEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          serverId: "docs-server",
          serverName: "Docs",
          serverUrl: "https://docs.example.com",
          toolName: "search_docs",
          eventType: "downstream_tool",
          status: "success",
        })
      );
    });

    it("records returned MCP errors as failed downstream calls", async () => {
      mockToolRouterCallTool.mockResolvedValue({
        content: [{ type: "text", text: "permission denied" }],
        isError: true,
      });

      const handlers = new Map<string, Function>();
      const server = {
        registerTool: (name: string, _config: unknown, handler: Function) =>
          handlers.set(name, handler),
      };

      registerMcpCoreTools(server as never);
      await handlers.get("call_mcp_tool")?.(
        { toolId: "docs-server::search_docs", args: {} },
        makeExtra()
      );

      expect(mockRecordMcpToolCallEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: "search_docs",
          eventType: "downstream_tool",
          status: "error",
          error: "permission denied",
        })
      );
    });

    it("records thrown downstream errors and preserves the error response", async () => {
      const failure = new Error("downstream unavailable");
      mockToolRouterCallTool.mockRejectedValue(failure);

      const handlers = new Map<string, Function>();
      const server = {
        registerTool: (name: string, _config: unknown, handler: Function) =>
          handlers.set(name, handler),
      };

      registerMcpCoreTools(server as never);
      const result = await handlers.get("call_mcp_tool")?.(
        { toolId: "docs-server::search_docs", args: {} },
        makeExtra()
      );

      expect(result?.isError).toBe(true);
      expect(mockRecordMcpToolCallEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: "search_docs",
          eventType: "downstream_tool",
          status: "error",
          error: failure,
        })
      );
    });

    it("supports legacy server_id and tool_name arguments", async () => {
      mockToolRouterCallTool.mockResolvedValue({
        content: [{ type: "text", text: "done" }],
      });

      const handlers = new Map<string, Function>();
      const server = {
        registerTool: (name: string, _config: unknown, handler: Function) =>
          handlers.set(name, handler),
      };

      registerMcpCoreTools(server as never);
      const handler = handlers.get("call_mcp_tool");
      await handler?.(
        { server_id: "docs-server", tool_name: "search_docs", arguments: { query: "guide" } },
        makeExtra()
      );

      expect(mockToolRouterCallTool).toHaveBeenCalledWith({
        toolId: "docs-server::search_docs",
        args: { query: "guide" },
      });
    });

    it("forwards stateless 2026-07-28 input_required elicitation on modern era and continuation rounds", async () => {
      const elicitResult = {
        resultType: "input_required",
        requestState: "state-round-1",
        inputRequests: {
          confirm: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: "Confirm deploy?",
              requestedSchema: {
                type: "object",
                properties: { ok: { type: "boolean" } },
                required: ["ok"],
              },
            },
          },
        },
      };
      mockToolRouterCallTool
        .mockResolvedValueOnce(elicitResult)
        .mockResolvedValueOnce({ content: [{ type: "text", text: "deployed" }] });

      const handlers = new Map<string, Function>();
      const server = {
        registerTool: (name: string, _config: unknown, handler: Function) =>
          handlers.set(name, handler),
      };

      setMcpServerEra(server, "modern");
      registerMcpCoreTools(server as never);
      const handler = handlers.get("call_mcp_tool");

      const round1 = await handler?.(
        { toolId: "docs-server::deploy", args: { env: "prod" } },
        makeExtra()
      );
      expect(mockToolRouterCallTool).toHaveBeenNthCalledWith(1, {
        toolId: "docs-server::deploy",
        args: { env: "prod" },
        options: { allowInputRequired: true },
      });
      expect(round1).toEqual({
        resultType: "input_required",
        requestState: "state-round-1",
        inputRequests: elicitResult.inputRequests,
      });

      const round2 = await handler?.(
        { toolId: "docs-server::deploy", args: { env: "prod" } },
        {
          ...makeExtra(),
          mcpReq: {
            requestState: () => "state-round-1",
            inputResponses: {
              confirm: { action: "accept", content: { ok: true } },
            },
          },
        }
      );
      expect(mockToolRouterCallTool).toHaveBeenNthCalledWith(2, {
        toolId: "docs-server::deploy",
        args: { env: "prod" },
        options: {
          allowInputRequired: true,
          requestState: "state-round-1",
          inputResponses: {
            confirm: { action: "accept", content: { ok: true } },
          },
        },
      });
      expect(round2).toEqual({ content: [{ type: "text", text: "deployed" }] });
    });

    it("uses callToolRaw for local bridge servers in the router so raw CallToolResult is preserved", async () => {
      const normalizedCall = vi.fn().mockResolvedValue({ content: "size: 123" });
      const rawCall = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "size: 123" }],
        structuredContent: { content: "size: 123" },
      });
      mockBuildLocalToolServers.mockResolvedValue([
        {
          serverId: "filesystem",
          serverName: "filesystem",
          listTools: async () => ({ tools: [{ name: "get_file_info" }] }),
          callTool: normalizedCall,
          callToolRaw: rawCall,
        },
      ]);

      const handlers = new Map<string, Function>();
      const server = {
        registerTool: (name: string, _config: unknown, handler: Function) =>
          handlers.set(name, handler),
      };

      registerMcpCoreTools(server as never);
      await handlers.get("call_mcp_tool")?.(
        { toolId: "filesystem::get_file_info", args: { path: "." } },
        makeExtra()
      );

      const routerOptions = mockToolRouterConstructor.mock.calls[0]?.[0] as {
        servers: Array<{ id: string; callTool: Function }>;
      };
      const localEntry = routerOptions.servers.find((s) => s.id === "filesystem");
      expect(localEntry?.callTool).toBe(rawCall);
      expect(localEntry?.callTool).not.toBe(normalizedCall);
    });

    it("omits allowInputRequired on legacy era or when clientCapabilities omits elicitation", async () => {
      mockToolRouterCallTool.mockResolvedValue({
        content: [{ type: "text", text: "ok" }],
      });

      const legacyHandlers = new Map<string, Function>();
      const legacyServer = {
        registerTool: (name: string, _config: unknown, handler: Function) =>
          legacyHandlers.set(name, handler),
      };
      setMcpServerEra(legacyServer, "legacy");
      registerMcpCoreTools(legacyServer as never);

      await legacyHandlers.get("call_mcp_tool")?.(
        { toolId: "docs-server::ping", args: {} },
        makeExtra()
      );
      expect(mockToolRouterCallTool).toHaveBeenLastCalledWith({
        toolId: "docs-server::ping",
        args: {},
      });

      const modernHandlers = new Map<string, Function>();
      const modernServer = {
        registerTool: (name: string, _config: unknown, handler: Function) =>
          modernHandlers.set(name, handler),
      };
      setMcpServerEra(modernServer, "modern");
      registerMcpCoreTools(modernServer as never);

      await modernHandlers.get("call_mcp_tool")?.(
        { toolId: "docs-server::ping", args: {} },
        {
          ...makeExtra(),
          mcpReq: {
            envelope: {
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }
      );
      expect(mockToolRouterCallTool).toHaveBeenLastCalledWith({
        toolId: "docs-server::ping",
        args: {},
      });
    });
  });

  describe("codemode_run", () => {
    it("executes code mode script and returns normalized results", async () => {
      mockRuntimeRun.mockResolvedValueOnce({
        value: { ok: true },
        error: null,
        logs: [{ level: "info", args: ["created page"] }],
        toolCalls: [{ serverId: "notion", toolName: "create", ok: true }],
        durationMs: 25,
      });
      mockCreateCodeModeRuntime.mockResolvedValueOnce({ run: mockRuntimeRun });

      const tools = new Map<string, { config: Record<string, any>; handler: Function }>();
      const server = {
        registerTool: (name: string, config: Record<string, any>, handler: Function) => {
          tools.set(name, { config, handler });
        },
      };

      registerMcpCoreTools(server as never);
      const result = await tools
        .get("codemode_run")
        ?.handler(
          { script: "return { ok: true };" },
          { authInfo: { extra: { userId: "user-abc" } } }
        );

      expect(getContent(result!)).toEqual({
        success: true,
        value: { ok: true },
        error: null,
        durationMs: 25,
        toolCallCount: 1,
        logCount: 1,
        toolCalls: [{ serverId: "notion", toolName: "create", ok: true }],
      });
    });

    it("normalizes escaped newlines in codemode_run scripts before execution", async () => {
      mockRuntimeRun.mockResolvedValueOnce({
        value: { ok: true },
        error: null,
        logs: [],
        toolCalls: [],
        durationMs: 25,
      });
      mockCreateCodeModeRuntime.mockResolvedValueOnce({ run: mockRuntimeRun });

      const tools = new Map<string, { config: Record<string, any>; handler: Function }>();
      const server = {
        registerTool: (name: string, config: Record<string, any>, handler: Function) => {
          tools.set(name, { config, handler });
        },
      };

      registerMcpCoreTools(server as never);
      await tools.get("codemode_run")?.handler({
        script:
          "const result = await callTool('docs', 'search', {\\n  query: 'docs'\\n});\\n\\nreturn result;",
      });

      expect(mockRuntimeRun).toHaveBeenCalledWith(
        "const result = await callTool('docs', 'search', {\n  query: 'docs'\n});\n\nreturn result;",
        {},
        expect.anything()
      );
    });
  });

  describe("description and registration", () => {
    it("registers exactly the 5 canonical meta tools", async () => {
      const configs = new Map<string, Record<string, any>>();
      const server = {
        registerTool: (name: string, config: Record<string, any>, _handler: Function) => {
          configs.set(name, config);
        },
      };

      registerMcpCoreTools(server as never);

      expect(configs.has("list_mcp_servers")).toBe(true);
      expect(configs.has("search_mcp_tools")).toBe(true);
      expect(configs.has("get_mcp_tool_schemas")).toBe(true);
      expect(configs.has("call_mcp_tool")).toBe(true);
      expect(configs.has("codemode_run")).toBe(true);
      expect(configs.size).toBe(5);
    });
  });
});
