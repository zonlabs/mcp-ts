import { test, expect } from '@playwright/test';
import { _setStorageInstanceForTesting } from '../src/server/storage';
import { MemoryStorageBackend } from '../src/server/storage/memory-backend';
import { McpClient } from '../src/server/mcp/client';
import type { McpMiddleware } from '../src/server/mcp/middleware';

function activeSession(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 'unified-sess-1',
    userId: 'unified-user',
    serverId: 'github',
    serverName: 'GitHub',
    serverUrl: 'https://github.example.com/mcp',
    callbackUrl: 'https://app.local/oauth/callback',
    createdAt: Date.now(),
    status: 'active' as const,
    ...overrides,
  };
}

test.describe('Unified McpClient (single-server & multi-server)', () => {
  test.afterEach(() => {
    _setStorageInstanceForTesting(null);
  });

  test('single-server mode returns { [serverId]: this } from connections', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession() as any);

    const client = new McpClient({
      userId: 'unified-user',
      sessionId: 'unified-sess-1',
      serverId: 'github',
      serverUrl: 'https://github.example.com/mcp',
      callbackUrl: 'https://app.local/oauth/callback',
      sessionStore: storage,
    });

    expect(client.connections).toEqual({ github: client });
    expect(client.isConnected()).toBe(false);
  });

  test('multi-server mcpServers mode aggregates tools, routes callTool, and runs middlewares', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);

    const trace: string[] = [];
    const auditMw: McpMiddleware = {
      async onCallTool(ctx, next) {
        trace.push(`${ctx.serverId}:${ctx.toolName}`);
        return await next(ctx);
      },
    };

    const client = new McpClient({
      userId: 'unified-user',
      mcpServers: {
        github: { url: 'https://github.example.com/mcp' },
        weather: { url: 'https://weather.example.com/mcp' },
      },
      middlewares: [auditMw],
      sessionStore: storage,
    });

    const gh = new McpClient({
      userId: 'unified-user',
      sessionId: 'sess_gh',
      serverId: 'github',
      serverUrl: 'https://github.example.com/mcp',
      callbackUrl: 'https://app.local/oauth/callback',
      middlewares: [auditMw],
      sessionStore: storage,
    });
    (gh as any).cachedTools = [{ name: 'get_issue', description: 'Get GitHub issue' }];
    (gh as any).client.callTool = async () => ({ content: [{ type: 'text', text: 'issue-42' }] });

    const wx = new McpClient({
      userId: 'unified-user',
      sessionId: 'sess_wx',
      serverId: 'weather',
      serverUrl: 'https://weather.example.com/mcp',
      callbackUrl: 'https://app.local/oauth/callback',
      middlewares: [auditMw],
      sessionStore: storage,
    });
    (wx as any).cachedTools = [{ name: 'get_forecast', description: 'Get weather forecast' }];
    (wx as any).client.callTool = async () => ({ content: [{ type: 'text', text: 'sunny' }] });

    (client as any).manager.clients = [gh, wx];

    expect(client.connections).toEqual({ github: gh, weather: wx });

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['get_issue', 'get_forecast']);

    const issueRes = await client.callTool('get_issue', { id: 42 });
    const weatherRes = await client.callTool('get_forecast', { city: 'Tokyo' });

    expect(issueRes.content).toEqual([{ type: 'text', text: 'issue-42' }]);
    expect(weatherRes.content).toEqual([{ type: 'text', text: 'sunny' }]);
    expect(trace).toEqual(['github:get_issue', 'weather:get_forecast']);

    // Policy/execution errors must propagate instead of falling back across servers
    (gh as any).client.callTool = async () => {
      throw new Error('Blocked by tool access policy');
    };
    await expect(client.callTool('get_issue', { id: 42 })).rejects.toThrow(
      'Blocked by tool access policy',
    );

    await client.disconnect();
    expect(client.connections).toEqual({});
  });

  test('multi-server userId-only mode detects multi-server and disconnects cleanly', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);

    const client = new McpClient({
      userId: 'unified-user',
      sessionStore: storage,
    });

    expect(client.connections).toEqual({});
    expect(client.isConnected()).toBe(false);

    await client.connect();
    expect(client.connections).toEqual({});
    await client.disconnect();
  });
});
