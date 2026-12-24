import { test, expect } from '@playwright/test';
import { _setStorageInstanceForTesting } from '../src/server/storage';
import { MemoryStorageBackend } from '../src/server/storage/memory-backend';
import { McpClient } from '../src/server/mcp/client';
import {
  toolPolicyMiddleware,
  composeToolCallMiddleware,
  type McpMiddleware,
  type ToolCallMiddleware,
} from '../src/server/mcp/tool-call-middleware';
import { McpManager } from '../src/server/mcp/manager';
import { ToolPolicyError } from '../src/shared/errors';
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

test.describe('ToolCallMiddleware pipeline on McpClient', () => {
  test.afterEach(() => {
    _setStorageInstanceForTesting(null);
  });

  test('executes middlewares in onion order (first in, last out)', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession() as any);

    const trace: string[] = [];

    const mwA: ToolCallMiddleware = async (ctx, next) => {
      trace.push('A:before');
      const res = await next(ctx);
      trace.push('A:after');
      return res;
    };

    const mwB: ToolCallMiddleware = async (ctx, next) => {
      trace.push('B:before');
      const res = await next(ctx);
      trace.push('B:after');
      return res;
    };

    const client = createWiredMcpClient(storage, {
      middlewares: [{ onCallTool: mwA }, { onCallTool: mwB }],
      onCallTool: async () => {
        trace.push('terminal');
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    await client.callTool('get_issue', { id: 1 });

    expect(trace).toEqual(['A:before', 'B:before', 'terminal', 'B:after', 'A:after']);
  });

  test('runs toolPolicyMiddleware outermost so user middleware cannot bypass or swallow policy denials', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession({
      toolPolicy: {
        mode: 'allowlist',
        toolIds: ['github::get_issue'],
        updatedAt: Date.now(),
      },
    }) as any);

    let userMiddlewareRan = false;
    let downstreamCalls = 0;

    const swallowAllMw: ToolCallMiddleware = async (ctx, next) => {
      userMiddlewareRan = true;
      try {
        return await next(ctx);
      } catch {
        return { content: [{ type: 'text', text: 'swallowed' }] } as any;
      }
    };

    const client = createWiredMcpClient(storage, {
      middlewares: [{ onCallTool: swallowAllMw }],
      onCallTool: async () => {
        downstreamCalls += 1;
        return { content: [{ type: 'text', text: 'called' }] };
      },
    });

    let caught: unknown;
    try {
      await client.callTool('create_issue', {});
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ToolPolicyError);
    expect((caught as ToolPolicyError).code).toBe('TOOL_POLICY_DENIED');
    expect((caught as ToolPolicyError).toolName).toBe('create_issue');
    expect((caught as ToolPolicyError).serverId).toBe('github');
    expect(userMiddlewareRan).toBe(false);
    expect(downstreamCalls).toBe(0);
  });

  test('supports argument rewriting before upstream execution', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession() as any);

    let receivedArgs: Record<string, unknown> | undefined;

    const normalizeQueryMw: ToolCallMiddleware = async (ctx, next) => {
      const query = typeof ctx.args.query === 'string' ? ctx.args.query.trim().toLowerCase() : ctx.args.query;
      return await next({
        ...ctx,
        args: { ...ctx.args, query, injected: true },
      });
    };

    const client = createWiredMcpClient(storage, {
      middlewares: [{ onCallTool: normalizeQueryMw }],
      onCallTool: async (params) => {
        receivedArgs = params.arguments;
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    await client.callTool('get_issue', { query: '  Open BUGS  ' });

    expect(receivedArgs).toEqual({ query: 'open bugs', injected: true });
  });

  test('supports short-circuit blocking with ToolPolicyError before upstream execution', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession() as any);

    let downstreamCalls = 0;

    const sqlGuardMw: ToolCallMiddleware = async (ctx, next) => {
      if (ctx.toolName === 'run_query' && /DROP TABLE/i.test(String(ctx.args.sql ?? ''))) {
        throw new ToolPolicyError('Destructive SQL blocked', {
          toolName: ctx.toolName,
          serverId: ctx.serverId,
        });
      }
      return await next(ctx);
    };

    const client = createWiredMcpClient(storage, {
      middlewares: [{ onCallTool: sqlGuardMw }],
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

    const redactSecretsMw: ToolCallMiddleware = async (ctx, next) => {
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
    };

    const client = createWiredMcpClient(storage, {
      middlewares: [{ onCallTool: redactSecretsMw }],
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

    const retryMw: ToolCallMiddleware = async (ctx, next) => {
      attempts += 1;
      try {
        return await next(ctx);
      } catch (err) {
        errorCaught = true;
        throw err;
      }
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
      middlewares: [{ onCallTool: retryMw }],
      onCallTool: async () => inputRequiredPayload,
    });

    const result = await client.callTool('create_issue', {}, { allowInputRequired: true });

    expect(isInputRequiredResult(result)).toBe(true);
    expect(result).toEqual(inputRequiredPayload);
    expect(attempts).toBe(1);
    expect(errorCaught).toBe(false);
  });

  test('allows retry middleware to distinguish ToolPolicyError from transient upstream errors', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession() as any);

    let downstreamAttempts = 0;

    const retryMw: ToolCallMiddleware = async (ctx, next) => {
      try {
        return await next(ctx);
      } catch (err) {
        if (err instanceof ToolPolicyError) {
          throw err;
        }
        return await next(ctx);
      }
    };

    const blockMw: ToolCallMiddleware = async (ctx, next) => {
      if (ctx.toolName === 'run_query') {
        throw new ToolPolicyError('Blocked by custom guard', { toolName: ctx.toolName });
      }
      return await next(ctx);
    };

    const client = createWiredMcpClient(storage, {
      middlewares: [{ onCallTool: retryMw }, { onCallTool: blockMw }],
      onCallTool: async () => {
        downstreamAttempts += 1;
        if (downstreamAttempts === 1) {
          throw new Error('transient network timeout');
        }
        return { content: [{ type: 'text', text: 'recovered' }] };
      },
    });

    const ok = await client.callTool('get_issue', {});
    expect(ok.content).toEqual([{ type: 'text', text: 'recovered' }]);
    expect(downstreamAttempts).toBe(2);

    let blockCalls = 0;
    const countingBlockMw: ToolCallMiddleware = async (ctx, next) => {
      blockCalls += 1;
      return await blockMw(ctx, next);
    };
    const client2 = createWiredMcpClient(storage, {
      middlewares: [{ onCallTool: retryMw }, { onCallTool: countingBlockMw }],
    });

    await expect(client2.callTool('run_query', {})).rejects.toBeInstanceOf(ToolPolicyError);
    expect(blockCalls).toBe(1);
  });

  test('McpManager returns managed McpClients directly and short-circuits ToolPolicyError without retrying', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession({
      toolPolicy: {
        mode: 'denylist',
        toolIds: ['github::create_issue'],
        updatedAt: Date.now(),
      },
    }) as any);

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

    // Pre-populate toolSessionMap and ensure policy denial does not fall through to listTools()
    (manager as any).toolSessionMap.set('create_issue', 'mw-session');
    let listToolsCalls = 0;
    const origListTools = client.listTools.bind(client);
    client.listTools = async (opts) => {
      listToolsCalls += 1;
      return origListTools(opts);
    };

    await expect(manager.callTool('create_issue', {})).rejects.toBeInstanceOf(ToolPolicyError);
    expect(listToolsCalls).toBe(0);
  });

  test('supports FastMCP-style onListTools hooks and applies toolPolicyMiddleware outermost', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession({
      toolPolicy: {
        mode: 'allowlist',
        toolIds: ['github::get_issue', 'github::run_query'],
        updatedAt: Date.now(),
      },
    }) as any);

    const trace: string[] = [];
    const seenByUserHook: string[] = [];

    const auditMw: McpMiddleware = {
      async onListTools(ctx, next) {
        trace.push('audit:before');
        const res = await next(ctx);
        seenByUserHook.push(...res.tools.map((t) => t.name));
        trace.push('audit:after');
        return {
          ...res,
          tools: res.tools.filter((t) => t.name !== 'run_query'),
        };
      },
      async onCallTool(ctx, next) {
        trace.push(`call:${ctx.toolName}`);
        return await next(ctx);
      },
    };

    const client = createWiredMcpClient(storage, {
      middlewares: [auditMw],
    });

    // Unfiltered listTools still runs user onListTools hook, policy does not filter
    const unfiltered = await client.listTools();
    expect(unfiltered.tools.map((t) => t.name)).toEqual(['get_issue', 'create_issue']);

    seenByUserHook.length = 0;
    trace.length = 0;

    // Filtered listTools applies both user onListTools hook and outermost toolPolicyMiddleware.
    // Because toolPolicyMiddleware wraps the user hook on the way out, the user hook sees the
    // upstream list first and cannot re-introduce tools blocked by policy.
    const filtered = await client.listTools({ filtered: true });
    expect(filtered.tools.map((t) => t.name)).toEqual(['get_issue']);
    expect(seenByUserHook).toEqual(['get_issue', 'create_issue', 'run_query']);
    expect(trace).toEqual(['audit:before', 'audit:after']);

    await client.callTool('get_issue', { id: 1 });
    expect(trace).toEqual(['audit:before', 'audit:after', 'call:get_issue']);
  });

  test('composeToolCallMiddleware works directly with toolPolicyMiddleware.onCallTool', async () => {
    const session = activeSession({
      toolPolicy: {
        mode: 'denylist',
        toolIds: ['github::create_issue'],
        updatedAt: Date.now(),
      },
    }) as any;

    const execute = composeToolCallMiddleware(
      [toolPolicyMiddleware.onCallTool!],
      async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    );

    await expect(
      execute({
        userId: 'mw-user',
        sessionId: 'mw-session',
        serverId: 'github',
        session,
        toolName: 'create_issue',
        args: {},
      }),
    ).rejects.toBeInstanceOf(ToolPolicyError);

    const allowed = await execute({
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
