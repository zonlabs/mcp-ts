import { test, expect } from '@playwright/test';
import { _setStorageInstanceForTesting } from '../src/server/storage';
import { MemoryStorageBackend } from '../src/server/storage/memory-backend';
import { McpClient } from '../src/server/mcp/client';
import {
  composeMiddleware,
  composeToolCallMiddleware,
  getHookMiddlewares,
  type McpMiddleware,
  type ToolCallMiddleware,
} from '../src/server/mcp/tool-call-middleware';
import { McpManager } from '../src/server/mcp/manager';
import { isInputRequiredResult } from '../src/shared/types';

function activeSession(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 'mw-session',
    userId: 'mw-user',
    serverId: 'github',
    serverName: 'GitHub',
    serverUrl: 'https://example.com/mcp',
    callbackUrl: 'https://app.local/oauth/callback',
    transport: { type: 'streamable-http' } as const,
    createdAt: Date.now(),
    status: 'active' as const,
    ...overrides,
  };
}

function createWiredMcpClient(
  storage: MemoryStorageBackend,
  options: {
    middlewares?: readonly McpMiddleware[];
    onCallTool?: (params: { name: string; arguments?: Record<string, unknown> }, callOpts?: unknown) => Promise<unknown>;
  } = {},
) {
  const client = new McpClient({
    userId: 'mw-user',
    sessionId: 'mw-session',
    serverId: 'github',
    serverName: 'GitHub',
    serverUrl: 'https://example.com/mcp',
    callbackUrl: 'https://app.local/oauth/callback',
    sessionStore: storage,
    middlewares: options.middlewares,
  });

  (client as any).cachedTools = [
    { name: 'get_issue', description: 'Read issue' },
    { name: 'create_issue', description: 'Write issue' },
    { name: 'run_query', description: 'Run SQL query' },
  ];

  (client as any).client.callTool = async (
    params: { name: string; arguments?: Record<string, unknown> },
    callOpts?: unknown,
  ) => {
    if (options.onCallTool) {
      return await options.onCallTool(params, callOpts);
    }
    return { content: [{ type: 'text', text: JSON.stringify(params.arguments ?? {}) }] };
  };

  return client;
}

test.describe('McpMiddleware pipeline on McpClient', () => {
  test.afterEach(() => {
    _setStorageInstanceForTesting(null);
  });

  test('executes onCallTool middlewares in onion order (first in, last out)', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession() as any);

    const trace: string[] = [];

    const mwA: McpMiddleware = {
      async onCallTool(ctx, next) {
        trace.push('A:before');
        const res = await next(ctx);
        trace.push('A:after');
        return res;
      },
    };

    const mwB: McpMiddleware = {
      async onCallTool(ctx, next) {
        trace.push('B:before');
        const res = await next(ctx);
        trace.push('B:after');
        return res;
      },
    };

    const client = createWiredMcpClient(storage, {
      middlewares: [mwA, mwB],
      onCallTool: async () => {
        trace.push('terminal');
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    await client.callTool('get_issue', { id: 1 });

    expect(trace).toEqual(['A:before', 'B:before', 'terminal', 'B:after', 'A:after']);
  });

  test('supports app-defined allowlist middleware for both onListTools and onCallTool', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession({
      metadata: {
        allowlist: JSON.stringify(['get_issue']),
      },
    }) as any);

    let downstreamCalls = 0;

    const appPolicyMw: McpMiddleware = {
      async onListTools(ctx, next) {
        const res = await next(ctx);
        const allowlist = JSON.parse(ctx.session?.metadata?.allowlist ?? '[]') as string[];
        return {
          ...res,
          tools: res.tools.filter((t) => allowlist.includes(t.name)),
        };
      },
      async onCallTool(ctx, next) {
        const allowlist = JSON.parse(ctx.session?.metadata?.allowlist ?? '[]') as string[];
        if (!allowlist.includes(ctx.toolName)) {
          throw new Error(`Blocked tool: ${ctx.toolName}`);
        }
        return await next(ctx);
      },
    };

    const client = createWiredMcpClient(storage, {
      middlewares: [appPolicyMw],
      onCallTool: async () => {
        downstreamCalls += 1;
        return { content: [{ type: 'text', text: 'called' }] };
      },
    });

    const list = await client.listTools();
    expect(list.tools.map((t) => t.name)).toEqual(['get_issue']);

    await expect(client.callTool('create_issue', {})).rejects.toThrow('Blocked tool: create_issue');
    expect(downstreamCalls).toBe(0);

    await client.callTool('get_issue', {});
    expect(downstreamCalls).toBe(1);
  });

  test('supports argument rewriting before upstream execution', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession() as any);

    let receivedArgs: Record<string, unknown> | undefined;

    const normalizeQueryMw: McpMiddleware = {
      async onCallTool(ctx, next) {
        const query = typeof ctx.args.query === 'string' ? ctx.args.query.trim().toLowerCase() : ctx.args.query;
        return await next({
          ...ctx,
          args: { ...ctx.args, query, injected: true },
        });
      },
    };

    const client = createWiredMcpClient(storage, {
      middlewares: [normalizeQueryMw],
      onCallTool: async (params) => {
        receivedArgs = params.arguments;
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    await client.callTool('get_issue', { query: '  Open BUGS  ' });

    expect(receivedArgs).toEqual({ query: 'open bugs', injected: true });
  });

  test('supports short-circuit blocking before upstream execution', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession() as any);

    let downstreamCalls = 0;

    const sqlGuardMw: McpMiddleware = {
      async onCallTool(ctx, next) {
        if (ctx.toolName === 'run_query' && /DROP TABLE/i.test(String(ctx.args.sql ?? ''))) {
          throw new Error('Destructive SQL blocked');
        }
        return await next(ctx);
      },
    };

    const client = createWiredMcpClient(storage, {
      middlewares: [sqlGuardMw],
      onCallTool: async () => {
        downstreamCalls += 1;
        return { content: [{ type: 'text', text: 'executed' }] };
      },
    });

    await expect(client.callTool('run_query', { sql: 'DROP TABLE users;' })).rejects.toThrow(
      'Destructive SQL blocked',
    );
    expect(downstreamCalls).toBe(0);
  });

  test('supports response transformation and redaction after upstream execution', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession() as any);

    const redactSecretsMw: McpMiddleware = {
      async onCallTool(ctx, next) {
        const result = await next(ctx);
        if ('content' in result && Array.isArray(result.content)) {
          return {
            ...result,
            content: result.content.map((block) =>
              block.type === 'text'
                ? { ...block, text: block.text.replace(/sk-[a-zA-Z0-9]+/g, '[REDACTED]') }
                : block,
            ),
          };
        }
        return result;
      },
    };

    const client = createWiredMcpClient(storage, {
      middlewares: [redactSecretsMw],
      onCallTool: async () => ({
        content: [{ type: 'text', text: 'token=sk-secret123456' }],
      }),
    });

    const result = await client.callTool('get_issue', {});
    expect(result.content).toEqual([{ type: 'text', text: 'token=[REDACTED]' }]);
  });

  test('passes input_required results through as normal return values without triggering error/retry logic', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession() as any);

    let attempts = 0;
    let errorCaught = false;

    const retryMw: McpMiddleware = {
      async onCallTool(ctx, next) {
        attempts += 1;
        try {
          return await next(ctx);
        } catch (err) {
          errorCaught = true;
          throw err;
        }
      },
    };

    const inputRequiredPayload = {
      resultType: 'input_required',
      inputRequests: {
        confirm: {
          mode: 'form',
          message: 'Confirm action?',
          requestedSchema: { type: 'object', properties: {} },
        },
      },
      requestState: 'opaque-state-token',
    };

    const client = createWiredMcpClient(storage, {
      middlewares: [retryMw],
      onCallTool: async () => inputRequiredPayload,
    });

    const result = await client.callTool('create_issue', {}, { allowInputRequired: true });

    expect(isInputRequiredResult(result)).toBe(true);
    expect(result).toEqual(inputRequiredPayload);
    expect(attempts).toBe(1);
    expect(errorCaught).toBe(false);
  });

  test('McpManager returns managed McpClients directly and runs configured middlewares', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession() as any);

    const seen: string[] = [];
    const client = createWiredMcpClient(storage, {
      middlewares: [
        {
          onCallTool: async (ctx, next) => {
            seen.push(`${ctx.serverId}::${ctx.toolName}`);
            return await next(ctx);
          },
        },
      ],
    });

    const manager = new McpManager('mw-user', { sessionStore: storage });
    (manager as any).clients = [client];

    expect(manager.getClients()[0]).toBe(client);

    await manager.callTool('get_issue', { id: 42 });
    expect(seen).toEqual(['github::get_issue']);
  });

  test('composeMiddleware, getHookMiddlewares, and composeToolCallMiddleware work directly', async () => {
    const session = activeSession() as any;

    const callOnly: ToolCallMiddleware = async (ctx, next) => {
      if (ctx.toolName === 'blocked') {
        throw new Error('denied');
      }
      return await next(ctx);
    };

    const hookMw: McpMiddleware = { onCallTool: callOnly };
    const hooks = getHookMiddlewares([hookMw, {}], 'onCallTool');
    expect(hooks).toHaveLength(1);

    const execute = composeMiddleware(
      hooks,
      async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }),
    );

    await expect(
      execute({
        userId: 'mw-user',
        sessionId: 'mw-session',
        serverId: 'github',
        session,
        toolName: 'blocked',
        args: {},
      }),
    ).rejects.toThrow('denied');

    const executeAlias = composeToolCallMiddleware(
      [callOnly],
      async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    );

    const allowed = await executeAlias({
      userId: 'mw-user',
      sessionId: 'mw-session',
      serverId: 'github',
      session,
      toolName: 'get_issue',
      args: {},
    });
    expect((allowed as any).content).toEqual([{ type: 'text', text: 'ok' }]);
  });
});
