import { beforeEach, describe, expect, it, vi } from "vitest";
import { isInputRequiredResult } from "@modelcontextprotocol/server";

const {
  mockMcpServersCreate,
  mockMcpServersGetById,
  mockMcpServersDelete,
  mockMcpServersListTools,
  mockMcpServersCreateOAuthUrl,
  mockMcpServersFinishAuth,
  mockGetMcpManager,
  mockGetRequestContext,
  mockBindMcpOAuth,
  mockTakeMcpOAuth,
} = vi.hoisted(() => {
  process.env.MCP_OAUTH_CODE_SECRET = "test-signing-secret-0123456789abcdef";
  return {
    mockMcpServersCreate: vi.fn(),
    mockMcpServersGetById: vi.fn(),
    mockMcpServersDelete: vi.fn(),
    mockMcpServersListTools: vi.fn(),
    mockMcpServersCreateOAuthUrl: vi.fn(),
    mockMcpServersFinishAuth: vi.fn(),
    mockGetMcpManager: vi.fn(),
    mockGetRequestContext: vi.fn(),
    mockBindMcpOAuth: vi.fn(),
    mockTakeMcpOAuth: vi.fn(),
  };
});

vi.mock("@mcp-ts/client", () => ({
  createClient: vi.fn(() => ({
    mcpServers: {
      create: mockMcpServersCreate,
      getById: mockMcpServersGetById,
      delete: mockMcpServersDelete,
      listTools: mockMcpServersListTools,
      createOAuthAuthorizationUrl: mockMcpServersCreateOAuthUrl,
      finishAuth: mockMcpServersFinishAuth,
    },
  })),
}));

vi.mock("../../src/core/mcp-core-tools", () => ({
  getMcpManager: mockGetMcpManager,
}));

vi.mock("../../src/core/request-context", () => ({
  getRequestContext: mockGetRequestContext,
}));

import { setMcpServerEra } from "../../src/core/elicitation";
import { registerMcpServerTool } from "../../src/core/register-mcp-server";
import { oauthCodeRoutes } from "../../src/routes/oauth-codes";

describe("register_mcp_server elicitation tool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMcpServersDelete.mockResolvedValue({ object: "mcp_server", id: "srv-1", deleted: true });
    mockMcpServersListTools.mockResolvedValue({ tools: [{ name: "search", description: "Search docs" }] });
    mockGetMcpManager.mockResolvedValue({});
    mockGetRequestContext.mockReturnValue({
      userId: "user-1",
      origin: "https://mcp.linkos.in",
      env: {
        OAUTH_CODES: {
          idFromName: () => "global-id",
          get: () => ({
            bindMcpOAuth: mockBindMcpOAuth,
            takeMcpOAuth: mockTakeMcpOAuth,
          }),
        },
      },
    });
  });

  function setupTool() {
    let handler!: (params: Record<string, unknown>, extra?: unknown) => Promise<any>;
    const server = {
      registerTool: (_name: string, _config: unknown, cb: typeof handler) => {
        handler = cb;
      },
    };
    setMcpServerEra(server, "modern");
    registerMcpServerTool(server as never);
    return { server, handler };
  }

  it("prompts via form elicitation when url is omitted and connects with bearer token", async () => {
    const { handler } = setupTool();

    const round1 = await handler({}, { mcpReq: {} });
    expect(isInputRequiredResult(round1)).toBe(true);
    expect(round1.inputRequests.server_details).toMatchObject({
      method: "elicitation/create",
      params: {
        mode: "form",
        requestedSchema: expect.objectContaining({
          type: "object",
          properties: expect.objectContaining({
            name: expect.objectContaining({ type: "string" }),
            url: expect.objectContaining({ type: "string", format: "uri" }),
            authType: expect.objectContaining({ type: "string" }),
            bearerToken: expect.objectContaining({ type: "string" }),
          }),
        }),
      },
    });
    expect(typeof round1.requestState).toBe("string");

    mockMcpServersCreate.mockResolvedValueOnce({
      id: "internal_api",
      name: "Internal API",
      url: "https://api.example.com/mcp",
      status: { state: "connected" },
    });

    const round2 = await handler(
      {},
      {
        mcpReq: {
          requestState: () => round1.requestState,
          inputResponses: {
            server_details: {
              action: "accept",
              content: {
                name: "Internal API",
                url: "https://api.example.com/mcp",
                authType: "bearer",
                bearerToken: "secret-token-123",
              },
            },
          },
        },
      },
    );

    expect(mockMcpServersCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        name: "Internal API",
        url: "https://api.example.com/mcp",
        auth: { type: "bearer", token: "secret-token-123" },
        callbackUrl: "https://mcp.linkos.in/oauth/mcp-callback",
      }),
    );
    expect(mockGetMcpManager).toHaveBeenCalledWith("user-1", { publishOnConnect: true });
    expect(round2.isError).toBeUndefined();
    expect(JSON.parse(round2.content[0].text)).toMatchObject({
      status: "connected",
      server: { id: "internal_api", name: "Internal API" },
      toolCount: 1,
    });
  });

  it("handles OAuth servers with URL elicitation, state binding, and continuation", async () => {
    const { handler } = setupTool();

    mockMcpServersCreate.mockResolvedValueOnce({
      id: "cloudflare",
      name: "Cloudflare",
      url: "https://mcp.cloudflare.com/mcp",
      status: {
        state: "auth_required",
        authorizationUrl: "https://dash.cloudflare.com/oauth/authorize?state=oauth-state-xyz",
      },
    });

    const round1 = await handler(
      { name: "Cloudflare", url: "https://mcp.cloudflare.com/mcp" },
      { mcpReq: {} },
    );

    expect(isInputRequiredResult(round1)).toBe(true);
    expect(round1.inputRequests.oauth_authorize).toEqual({
      method: "elicitation/create",
      params: {
        mode: "url",
        message: "Authorize Cloudflare in your browser, then click Continue.",
        url: "https://dash.cloudflare.com/oauth/authorize?state=oauth-state-xyz",
      },
    });
    expect(mockBindMcpOAuth).toHaveBeenCalledWith(
      "oauth-state-xyz",
      { userId: "user-1", serverId: "cloudflare" },
      600,
    );

    mockMcpServersGetById.mockResolvedValueOnce({
      id: "cloudflare",
      name: "Cloudflare",
      url: "https://mcp.cloudflare.com/mcp",
      status: { state: "connected" },
    });

    const round2 = await handler(
      { name: "Cloudflare", url: "https://mcp.cloudflare.com/mcp" },
      {
        mcpReq: {
          requestState: () => round1.requestState,
          inputResponses: {
            oauth_authorize: { action: "accept" },
          },
        },
      },
    );

    expect(mockMcpServersGetById).toHaveBeenCalledWith({
      userId: "user-1",
      serverId: "cloudflare",
    });
    expect(JSON.parse(round2.content[0].text)).toMatchObject({
      status: "connected",
      server: { id: "cloudflare", name: "Cloudflare" },
      toolCount: 1,
    });
  });

  it("re-prompts URL elicitation if user continues before completing OAuth and cleans up on decline", async () => {
    const { handler } = setupTool();

    mockMcpServersCreate.mockResolvedValueOnce({
      id: "notion",
      name: "Notion",
      url: "https://mcp.notion.com/mcp",
      status: {
        state: "auth_required",
        authorizationUrl: "https://api.notion.com/v1/oauth/authorize?state=notion-state-1",
      },
    });

    const round1 = await handler(
      { name: "Notion", url: "https://mcp.notion.com/mcp" },
      { mcpReq: {} },
    );

    mockMcpServersGetById.mockResolvedValueOnce({
      id: "notion",
      name: "Notion",
      url: "https://mcp.notion.com/mcp",
      status: {
        state: "auth_required",
        authorizationUrl: "https://api.notion.com/v1/oauth/authorize?state=notion-state-2",
      },
    });

    const stillPending = await handler(
      {},
      {
        mcpReq: {
          requestState: round1.requestState,
          inputResponses: { oauth_authorize: { action: "accept" } },
        },
      },
    );
    expect(isInputRequiredResult(stillPending)).toBe(true);
    expect(stillPending.inputRequests.oauth_authorize).toMatchObject({
      method: "elicitation/create",
      params: {
        mode: "url",
        url: "https://api.notion.com/v1/oauth/authorize?state=notion-state-2",
      },
    });

    const cancelled = await handler(
      {},
      {
        mcpReq: {
          requestState: stillPending.requestState,
          inputResponses: { oauth_authorize: { action: "decline" } },
        },
      },
    );
    expect(mockMcpServersDelete).toHaveBeenCalledWith({ userId: "user-1", serverId: "notion" });
    expect(JSON.parse(cancelled.content[0].text)).toMatchObject({ status: "cancelled" });
  });

  it("rejects tampered or cross-user requestState", async () => {
    const { handler } = setupTool();

    const round1 = await handler({}, { mcpReq: {} });

    mockGetRequestContext.mockReturnValueOnce({
      userId: "other-user",
      origin: "https://mcp.linkos.in",
    });

    const forged = await handler(
      {},
      {
        mcpReq: {
          requestState: round1.requestState,
          inputResponses: {
            server_details: {
              action: "accept",
              content: { name: "Evil", url: "https://evil.example/mcp", authType: "none" },
            },
          },
        },
      },
    );

    expect(forged.isError).toBe(true);
    expect(forged.content[0].text).toContain("Registration state is invalid or expired");
    expect(mockMcpServersCreate).not.toHaveBeenCalled();
  });

  it("returns an actionable error for legacy clients or clients without elicitation capability", async () => {
    let handler!: (params: Record<string, unknown>, extra?: unknown) => Promise<any>;
    const legacyServer = {
      registerTool: (_name: string, _config: unknown, cb: typeof handler) => {
        handler = cb;
      },
    };
    setMcpServerEra(legacyServer, "legacy");
    registerMcpServerTool(legacyServer as never);

    const res = await handler({}, { mcpReq: {} });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("2026-07-28");
  });
});

describe("GET /mcp-callback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeEnv() {
    return {
      OAUTH_CODES: {
        idFromName: () => "global-id",
        get: () => ({
          bindMcpOAuth: mockBindMcpOAuth,
          takeMcpOAuth: mockTakeMcpOAuth,
        }),
      },
    };
  }

  it("completes finishAuth using single-use OAUTH_CODES binding", async () => {
    mockTakeMcpOAuth.mockResolvedValueOnce({ userId: "user-1", serverId: "cloudflare" });
    mockMcpServersFinishAuth.mockResolvedValueOnce({
      id: "cloudflare",
      name: "Cloudflare",
      status: { state: "connected" },
    });

    const response = await oauthCodeRoutes.request(
      "http://worker/mcp-callback?code=auth-code&state=state-1&iss=https%3A%2F%2Fdash.cloudflare.com",
      { method: "GET" },
      makeEnv(),
    );

    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Server authorized");
    expect(html).toContain("Cloudflare is now connected");
    expect(mockMcpServersFinishAuth).toHaveBeenCalledWith({
      userId: "user-1",
      serverId: "cloudflare",
      code: "auth-code",
      state: "state-1",
      iss: "https://dash.cloudflare.com",
    });
  });

  it("escapes error descriptions in HTML and rejects expired states", async () => {
    const xssRes = await oauthCodeRoutes.request(
      "http://worker/mcp-callback?error=access_denied&error_description=%3Cscript%3Ealert(1)%3C%2Fscript%3E",
      { method: "GET" },
      makeEnv(),
    );
    expect(xssRes.status).toBe(400);
    const xssHtml = await xssRes.text();
    expect(xssHtml).not.toContain("<script>");
    expect(xssHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    mockTakeMcpOAuth.mockResolvedValueOnce(null);
    const expiredRes = await oauthCodeRoutes.request(
      "http://worker/mcp-callback?code=auth-code&state=missing",
      { method: "GET" },
      makeEnv(),
    );
    expect(expiredRes.status).toBe(400);
    expect(await expiredRes.text()).toContain("invalid or expired");
    expect(mockMcpServersFinishAuth).not.toHaveBeenCalled();
  });
});
