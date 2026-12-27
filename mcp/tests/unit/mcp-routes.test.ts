import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockResolveCredentialAndScopes,
  mockCreateMcpHandler,
  mockMcpHandlerFetch,
} = vi.hoisted(() => {
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SECRET_KEY = "dummy-key-with-long-enough-length-123456789";
  process.env.MCP_OAUTH_CODE_SECRET = "dummy-code-secret-dummy-code-secret-dummy-code-secret";
  process.env.MCP_OAUTH_ACCESS_TOKEN_SECRET =
    "dummy-access-secret-dummy-access-secret-dummy-access-secret";

  const fetchMock = vi.fn(async () => new Response("mcp-ok", { status: 200 }));
  return {
    mockResolveCredentialAndScopes: vi.fn(),
    mockCreateMcpHandler: vi.fn(() => ({
      fetch: fetchMock,
      close: vi.fn(),
      notify: {},
      bus: {},
    })),
    mockMcpHandlerFetch: fetchMock,
  };
});

vi.mock("../../src/core/auth", () => ({
  resolveUserAndScopesFromRequest: mockResolveCredentialAndScopes,
}));

vi.mock("@modelcontextprotocol/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/server")>();
  return {
    ...actual,
    createMcpHandler: mockCreateMcpHandler,
  };
});

import { getRequestContext } from "../../src/core/request-context";
import worker from "../../src/index";

describe("MCP Hono Routes", () => {

  beforeEach(() => {
    mockMcpHandlerFetch.mockClear();
    mockResolveCredentialAndScopes.mockReset();
    mockResolveCredentialAndScopes.mockResolvedValue({
      userId: "user-1",
      scopes: ["openid", "mcp:tools:read"],
    });
  });

  it("delegates authenticated MCP requests to the official MCP v2.5 createMcpHandler with request context", async () => {
    let capturedContext: ReturnType<typeof getRequestContext> | undefined;
    mockMcpHandlerFetch.mockImplementationOnce(async () => {
      capturedContext = getRequestContext();
      return new Response("mcp-ok", { status: 200 });
    });

    const response = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer valid-token",
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
      }),
      { LOADER: {} },
      { waitUntil: vi.fn() } as never
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("mcp-ok");
    expect(mockCreateMcpHandler).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ responseMode: "auto" })
    );
    expect(mockMcpHandlerFetch).toHaveBeenCalledWith(expect.any(Request));
    expect(capturedContext).toEqual(
      expect.objectContaining({
        userId: "user-1",
        scopes: ["openid", "mcp:tools:read"],
        requestId: expect.any(String),
      })
    );
  });

  it("also handles authenticated MCP requests at the root path (/)", async () => {
    let capturedContext: ReturnType<typeof getRequestContext> | undefined;
    mockMcpHandlerFetch.mockImplementationOnce(async () => {
      capturedContext = getRequestContext();
      return new Response("mcp-root-ok", { status: 200 });
    });

    const response = await worker.fetch(
      new Request("http://localhost/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer valid-token",
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
      }),
      { LOADER: {} },
      { waitUntil: vi.fn() } as never
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("mcp-root-ok");
    expect(mockMcpHandlerFetch).toHaveBeenCalledWith(expect.any(Request));
    expect(capturedContext).toEqual(
      expect.objectContaining({
        userId: "user-1",
        scopes: ["openid", "mcp:tools:read"],
        requestId: expect.any(String),
      })
    );
  });
});
