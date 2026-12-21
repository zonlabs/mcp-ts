import { test, expect } from '@playwright/test';
import { _setStorageInstanceForTesting } from '../src/server/storage';
import { MemoryStorageBackend } from '../src/server/storage/memory-backend';
import { createToolPolicyGateway } from '../src/server/mcp/tool-policy-gateway';
import {
  toolPolicyMiddleware,
  composeToolCallMiddleware,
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

function rawClient(overrides: Record<string, unknown> = {}) {
  return {
    isConnected: () => true,
    session: {
      sessionId: 'mw-session',
      serverId: 'github',
      serverName: 'GitHub',
    },
    fetchTools: async () => [
      { name: 'get_issue', description: 'Read issue' },
      { name: 'create_issue', description: 'Write issue' },
      { name: 'run_query', description: 'Run SQL query' },
    ],
    listTools: async () => ({
      tools: [
        { name: 'get_issue', description: 'Read issue' },
        { name: 'create_issue', description: 'Write issue' },
        { name: 'run_query', description: 'Run SQL query' },
      ],
    }),
    callTool: async (_name: string, args: Record<string, unknown>) => ({
      content: [{ type: 'text', text: JSON.stringify(args) }],
    }),
    disconnect: async () => {},
    ...overrides,
  };
}

test.describe('ToolCallMiddleware pipeline', () => {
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

    const gateway = createToolPolicyGateway(
      'mw-user',
      'mw-session',
      rawClient({
        callTool: async () => {
          trace.push('terminal');
          return { content: [{ type: 'text', text: 'ok' }] };
        },
      }) as any,
      { middlewares: [mwA, mwB] },
    );

    await gateway.callTool('get_issue', { id: 1 });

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

    const gateway = createToolPolicyGateway(
      'mw-user',
      'mw-session',
      rawClient({
        callTool: async () => {
          downstreamCalls += 1;
          return { content: [{ type: 'text', text: 'called' }] };
        },
      }) as any,
      { middlewares: [swallowAllMw] },
    );

    let caught: unknown;
    try {
      await gateway.callTool('create_issue', {});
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

    const gateway = createToolPolicyGateway(
      'mw-user',
      'mw-session',
      rawClient({
        callTool: async (_name: string, args: Record<string, unknown>) => {
          receivedArgs = args;
          return { content: [{ type: 'text', text: 'ok' }] };
        },
      }) as any,
      { middlewares: [normalizeQueryMw] },
    );

    await gateway.callTool('get_issue', { query: '  Open BUGS  ' });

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

    const gateway = createToolPolicyGateway(
      'mw-user',
      'mw-session',
      rawClient({
        callTool: async () => {
          downstreamCalls += 1;
          return { content: [{ type: 'text', text: 'executed' }] };
        },
      }) as any,
      { middlewares: [sqlGuardMw] },
    );

    await expect(gateway.callTool('run_query', { sql: 'DROP TABLE users;' })).rejects.toThrow(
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

    const gateway = createToolPolicyGateway(
      'mw-user',
      'mw-session',
      rawClient({
        callTool: async () => ({
          content: [{ type: 'text', text: 'token=sk-secret123456' }],
        }),
      }) as any,
      { middlewares: [redactSecretsMw] },
    );

    const result = await gateway.callTool('get_issue', {});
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

    const gateway = createToolPolicyGateway(
      'mw-user',
      'mw-session',
      rawClient({
        callTool: async () => inputRequiredPayload,
      }) as any,
      { middlewares: [retryMw] },
    );

    const result = await gateway.callTool('create_issue', {}, { allowInputRequired: true });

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

    const gateway = createToolPolicyGateway(
      'mw-user',
      'mw-session',
      rawClient({
        callTool: async () => {
          downstreamAttempts += 1;
          if (downstreamAttempts === 1) {
            throw new Error('transient network timeout');
          }
          return { content: [{ type: 'text', text: 'recovered' }] };
        },
      }) as any,
      { middlewares: [retryMw, blockMw] },
    );

    // Transient error is retried once and succeeds
    const ok = await gateway.callTool('get_issue', {});
    expect(ok.content).toEqual([{ type: 'text', text: 'recovered' }]);
    expect(downstreamAttempts).toBe(2);

    // ToolPolicyError is never retried
    let blockCalls = 0;
    const countingBlockMw: ToolCallMiddleware = async (ctx, next) => {
      blockCalls += 1;
      return await blockMw(ctx, next);
    };
    const gateway2 = createToolPolicyGateway('mw-user', 'mw-session', rawClient() as any, {
      middlewares: [retryMw, countingBlockMw],
    });

    await expect(gateway2.callTool('run_query', {})).rejects.toBeInstanceOf(ToolPolicyError);
    expect(blockCalls).toBe(1);
  });

  test('McpManager forwards middlewares to managed ToolPolicyGateway clients', async () => {
    const storage = new MemoryStorageBackend();
    _setStorageInstanceForTesting(storage);
    await storage.create(activeSession() as any);

    const seen: string[] = [];
    const manager = new McpManager('mw-user', {
      middlewares: [
        async (ctx, next) => {
          seen.push(`${ctx.serverId}::${ctx.toolName}`);
          return await next(ctx);
        },
      ],
    });
    (manager as any).clients = [rawClient()];

    await manager.callTool('get_issue', { id: 42 });
    expect(seen).toEqual(['github::get_issue']);
  });

  test('composeToolCallMiddleware works directly with toolPolicyMiddleware', async () => {
    const session = activeSession({
      toolPolicy: {
        mode: 'denylist',
        toolIds: ['github::create_issue'],
        updatedAt: Date.now(),
      },
    }) as any;

    const execute = composeToolCallMiddleware(
      [toolPolicyMiddleware],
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
