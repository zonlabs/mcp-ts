import { createHash } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { auth, InMemoryTransport } from '@modelcontextprotocol/client';
import {
  McpClient,
  toStoredMcpSdkClientOptions,
} from '../src/server/mcp/client';
import { McpManager } from '../src/server/mcp/manager';
import { StorageOAuthClientProvider } from '../src/server/mcp/storage-oauth-provider';
import { SSEConnectionManager } from '../src/server/handlers/sse-handler';
import { createNextMcpHandler } from '../src/server/handlers/nextjs-handler';
import { SSEClient } from '../src/client/core/sse-client';
import { McpServersResource } from '../src/server/resources/mcp-servers-resource';
import { toSession, toSessionPatch, deriveAuth, deriveStatus } from '../src/server/resources/transformers';
import {
  DpopSession,
  generateDpopKeyPair,
  SkillsClient,
  SkillVerificationError,
  SKILLS_EXTENSION_ID,
  AuthorizationServerMismatchError,
  InsufficientScopeError,
  IssuerMismatchError,
  createObservabilityLogger,
} from '../src/server/index';
import type { ClientExtension, SdkLogger, McpObservabilityEvent } from '../src/server/index';
import type { Skill, SkillFile } from '../src/shared/types';
import { _setStorageInstanceForTesting, sessions } from '../src/server/storage';
import { MemoryStorageBackend } from '../src/server/storage/memory-backend';

function sha256(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

test.describe('MCP SDK v2.5.0 protocol & client upgrades', () => {
  test.beforeEach(() => {
    _setStorageInstanceForTesting(new MemoryStorageBackend());
  });

  test.afterEach(() => {
    _setStorageInstanceForTesting(null);
  });

  test('re-exports v2.1–v2.5 SDK helpers and error classes from package root', () => {
    expect(typeof DpopSession).toBe('function');
    expect(typeof generateDpopKeyPair).toBe('function');
    expect(typeof SkillsClient).toBe('function');
    expect(typeof SkillVerificationError).toBe('function');
    expect(typeof SKILLS_EXTENSION_ID).toBe('string');
    expect(typeof AuthorizationServerMismatchError).toBe('function');
    expect(typeof InsufficientScopeError).toBe('function');
    expect(typeof IssuerMismatchError).toBe('function');
  });

  test('forwards openTelemetry, logger, and extensions to SDK Client while only persisting serializable options', () => {
    const warnings: unknown[][] = [];
    const logger: SdkLogger = {
      warn: (...args) => warnings.push(args),
    };
    const setupCalls: string[] = [];
    const customExt: ClientExtension = {
      id: 'com.example/test-ext',
      setup(ctx) {
        setupCalls.push('setup');
        ctx.capability({ enabled: true });
      },
    };

    const clientOptions = {
      openTelemetry: true,
      logger,
      extensions: [customExt],
      listMaxPages: 12,
    };

    const stored = toStoredMcpSdkClientOptions(clientOptions);
    expect(stored).toEqual({
      openTelemetry: true,
      listMaxPages: 12,
    });
    expect('logger' in (stored ?? {})).toBe(false);
    expect('extensions' in (stored ?? {})).toBe(false);
    // Runtime-only options serialize to undefined, not {}
    expect(toStoredMcpSdkClientOptions({ logger, extensions: [customExt] })).toBeUndefined();

    const mcpClient = new McpClient({
      userId: 'user-1',
      sessionId: 'sess-v25-opts',
      serverId: 'srv-v25',
      serverUrl: 'https://example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      client: clientOptions,
    });

    expect(setupCalls).toEqual(['setup']);
    const sdkClient = mcpClient.getSdkClient();
    expect(sdkClient).toBeTruthy();
    expect((sdkClient as any)._capabilities?.extensions?.['com.example/test-ext']).toEqual({ enabled: true });
  });

  test('ensureSession rebuilds SDK Client with persisted options even when runtime-only client options were passed', async () => {
    await sessions.create({
      sessionId: 'sess-rebuild-runtime',
      userId: 'user-1',
      serverId: 'srv-rebuild',
      serverName: 'Rebuild Server',
      serverUrl: 'https://example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'active',
      serverOptions: {
        client: {
          listMaxPages: 7,
          openTelemetry: true,
          capabilities: {
            extensions: {
              'com.example/ext-a': { persisted: true },
              'com.example/manual': { keep: true },
            },
          },
        },
      },
    });

    const logger: SdkLogger = { warn: () => {} };
    const extA: ClientExtension = {
      id: 'com.example/ext-a',
      setup(ctx) {
        ctx.capability({ live: true });
      },
    };

    const mcpClient = new McpClient({
      userId: 'user-1',
      sessionId: 'sess-rebuild-runtime',
      client: {
        logger,
        extensions: [extA],
      },
    });

    await (mcpClient as any).ensureSession();
    const sdkClient = mcpClient.getSdkClient();
    expect((sdkClient as any)._listMaxPages).toBe(7);
    expect((sdkClient as any)._capabilities?.extensions).toEqual({
      'com.example/manual': { keep: true },
      'com.example/ext-a': { live: true },
    });
  });

  test('McpManager deep-merges persisted client options with manager extensions without crashing on capability collisions', async () => {
    await sessions.create({
      sessionId: 'sess-mgr-merge',
      userId: 'user-1',
      serverId: 'srv-mgr',
      serverName: 'Manager Server',
      serverUrl: 'https://example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'active',
      enabled: true,
      serverOptions: {
        transport: { type: 'streamable-http', redirectPolicy: 'same-origin' },
        client: {
          listMaxPages: 9,
          versionNegotiation: { mode: { pin: '2026-07-28' } },
          capabilities: {
            roots: { listChanged: true },
            extensions: {
              'com.example/mgr-ext': { stale: true },
              'com.example/persisted-cap': { ok: true },
            },
          },
        },
      },
    });

    const mgrExt: ClientExtension = {
      id: 'com.example/mgr-ext',
      setup(ctx) {
        ctx.capability({ active: true });
      },
    };

    const originalConnect = McpClient.prototype.connect;
    let capturedClient: McpClient | undefined;
    McpClient.prototype.connect = async function (this: McpClient) {
      capturedClient = this;
    };

    try {
      const manager = new McpManager('user-1', {
        client: {
          openTelemetry: true,
          extensions: [mgrExt],
        },
      });
      await manager.connect();

      expect(capturedClient).toBeTruthy();
      const sdkClient = capturedClient!.getSdkClient();
      expect((sdkClient as any)._listMaxPages).toBe(9);
      expect((sdkClient as any)._versionNegotiation).toEqual({ mode: { pin: '2026-07-28' } });
      expect((sdkClient as any)._capabilities).toEqual({
        roots: { listChanged: true },
        extensions: {
          'com.example/persisted-cap': { ok: true },
          'com.example/mgr-ext': { active: true },
        },
      });
    } finally {
      McpClient.prototype.connect = originalConnect;
    }
  });

  test('SSEConnectionManager merges extensions, enforces redirectPolicy guard, and preserves metadata & serverOptions across getSession/connect/finishAuth', async () => {
    const extA: ClientExtension = {
      id: 'com.example/shared',
      setup(ctx) {
        ctx.capability({ v: 1 });
      },
    };
    const extB: ClientExtension = {
      id: 'com.example/shared',
      setup(ctx) {
        ctx.capability({ v: 2 });
      },
    };

    const dpopSession = await DpopSession.create();
    const logger: SdkLogger = { warn: () => {} };

    const manager = new SSEConnectionManager(
      {
        userId: 'user-1',
        clientDefaults: {
          dpop: dpopSession,
          logger,
          skipOfflineAccessConsentPrompt: false,
          client: {
            openTelemetry: true,
            capabilities: {
              extensions: {
                'com.example/shared': { stale: true },
                'com.example/manual': { keep: true },
              },
            },
            extensions: [extA],
          },
        },
        getClientMetadata: async () => ({
          client: {
            extensions: [extB],
          },
        }),
      },
      () => {},
    );

    const metadata = await (manager as any).getResolvedClientMetadata();
    expect(metadata.client.extensions).toEqual([extB]);
    expect(metadata.client.capabilities.extensions).toEqual({
      'com.example/manual': { keep: true },
    });

    // Security: untrusted RPC connect cannot opt into cross-origin redirects by default
    const rejectedResp = await manager.handleRequest({
      id: 'req-redirect-block',
      method: 'connect',
      params: {
        serverName: 'Blocked Redirect',
        serverUrl: 'https://example.com/mcp',
        callbackUrl: 'https://app.example.com/callback',
        transport: { type: 'streamable-http', redirectPolicy: 'follow' },
      },
    });
    expect(rejectedResp.error?.message).toContain('Cross-origin redirects');

    // Persisted session with per-session overrides must win over handler defaults and still receive handler dpop/logger
    await sessions.create({
      sessionId: 'sess-sse-restore',
      userId: 'user-1',
      serverId: 'srv-restore',
      serverName: 'Restored Server',
      serverUrl: 'https://example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'auth_required',
      serverOptions: {
        transport: { type: 'sse', redirectPolicy: 'follow' },
        clientMetadataUrl: 'https://app.example.com/cimd.json',
        skipOfflineAccessConsentPrompt: true,
        priorDiscovery: { kind: 'legacy' },
        client: { listMaxPages: 5 },
      },
    });

    const restored = (manager as any).restoreClient(
      (await sessions.get('user-1', 'sess-sse-restore', { includeCredentials: true }))!,
      metadata,
    ) as McpClient;

    // Per-session overrides win over handler clientDefaults (skipOfflineAccessConsentPrompt: true beats false)
    expect((restored as any).config.skipOfflineAccessConsentPrompt).toBe(true);
    expect((restored as any).config.clientMetadataUrl).toBe('https://app.example.com/cimd.json');
    expect((restored as any).config.transport).toEqual({ type: 'sse', redirectPolicy: 'follow' });
    expect((restored as any).config.priorDiscovery).toEqual({ kind: 'legacy' });
    // Runtime metadata (dpop, logger, extensions) from handler is preserved
    expect((restored as any).config.dpop).toBe(dpopSession);
    expect((restored as any).config.logger).toBe(logger);
    expect((restored as any).config.session?.status).toBe('auth_required');

    // Verify getSession resolves metadata and finishAuth preserves serverOptions
    const originalConnect = McpClient.prototype.connect;
    const originalFinishAuth = McpClient.prototype.finishAuth;
    const originalDiscover = McpClient.prototype.discoverCapabilities;
    const seenConfigs: any[] = [];

    McpClient.prototype.connect = async function (this: McpClient) {
      seenConfigs.push({ op: 'connect', config: { ...(this as any).config } });
    };
    McpClient.prototype.finishAuth = async function (this: McpClient) {
      seenConfigs.push({ op: 'finishAuth', config: { ...(this as any).config } });
    };
    McpClient.prototype.discoverCapabilities = async () => ({
      tools: [],
      prompts: [],
      resources: [],
      resourceTemplates: [],
    });

    try {
      await manager.handleRequest({
        id: 'req-get-sess',
        method: 'getSession',
        params: { sessionId: 'sess-sse-restore' },
      });
      await manager.handleRequest({
        id: 'req-finish-auth',
        method: 'finishAuth',
        params: { state: `nonce123.sess-sse-restore`, code: 'auth-code' },
      });

      const getSessEntry = seenConfigs.find((c) => c.op === 'connect');
      const finishAuthEntry = seenConfigs.find((c) => c.op === 'finishAuth');
      expect(getSessEntry?.config.dpop).toBe(dpopSession);
      expect(getSessEntry?.config.logger).toBe(logger);
      expect(finishAuthEntry?.config.dpop).toBe(dpopSession);
      expect(finishAuthEntry?.config.transport).toEqual({ type: 'sse', redirectPolicy: 'follow' });
      expect(finishAuthEntry?.config.skipOfflineAccessConsentPrompt).toBe(true);
      expect(finishAuthEntry?.config.clientMetadataUrl).toBe('https://app.example.com/cimd.json');
    } finally {
      McpClient.prototype.connect = originalConnect;
      McpClient.prototype.finishAuth = originalFinishAuth;
      McpClient.prototype.discoverCapabilities = originalDiscover;
    }

    await manager.dispose();
  });

  test('forwards transport redirectPolicy, gives explicit discoverResult precedence over persisted priorDiscovery, and promotes pending sessions on saveSession', async () => {
    await sessions.create({
      sessionId: 'sess-redirect-prior',
      userId: 'user-1',
      serverId: 'srv-redirect',
      serverName: 'Redirect Server',
      serverUrl: 'https://example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'auth_required',
      serverOptions: {
        transport: { type: 'streamable-http', redirectPolicy: 'follow' },
        priorDiscovery: { kind: 'legacy' },
      },
    });

    const client = new McpClient({
      userId: 'user-1',
      sessionId: 'sess-redirect-prior',
      serverId: 'srv-redirect',
      serverName: 'Redirect Server',
      serverUrl: 'https://example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      transport: { type: 'streamable-http', redirectPolicy: 'follow' },
      serverOptions: {
        transport: { type: 'streamable-http', redirectPolicy: 'follow' },
        priorDiscovery: { kind: 'legacy' },
      },
      session: {
        sessionId: 'sess_redirect_test',
        userId: 'user_redirect',
        serverId: 'srv_redirect',
        serverUrl: 'https://example.com/mcp',
        callbackUrl: 'https://app.example.com/callback',
        createdAt: Date.now(),
        status: 'auth_required',
      },
    });

    const transport = (client as any).getTransport('streamable-http');
    expect((transport as any)._redirectPolicy).toBe('follow');

    let receivedConnectOptions: unknown;
    (client as any).client = {
      transport: undefined,
      connect: async (_t: unknown, opts: unknown) => {
        receivedConnectOptions = opts;
      },
      getServerVersion: () => ({ name: 'legacy-srv', version: '1.0.0' }),
      getNegotiatedProtocolVersion: () => '2025-11-25',
      getProtocolEra: () => 'legacy',
      getDiscoverResult: () => undefined,
      getServerCapabilities: () => ({}),
    };

    await client.connect();
    expect(receivedConnectOptions).toEqual({ prior: { kind: 'legacy' } });

    // Pending session must be promoted to active even though serverOptions did not change
    const persisted = await sessions.get('user-1', 'sess-redirect-prior');
    expect(persisted?.status).toBe('active');
    expect(persisted?.serverOptions?.transport?.redirectPolicy).toBe('follow');
    expect(persisted?.serverOptions?.priorDiscovery).toEqual({ kind: 'legacy' });

    // Explicit caller discoverResult takes precedence over persisted serverOptions.priorDiscovery
    const explicitModern = {
      supportedVersions: ['2026-07-28'],
      capabilities: {},
    } as any;
    const overrideClient = new McpClient({
      userId: 'user-1',
      sessionId: 'sess-override-prior',
      serverId: 'srv-override',
      serverUrl: 'https://example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      discoverResult: explicitModern,
      serverOptions: { priorDiscovery: { kind: 'legacy' } },
    });
    expect((overrideClient as any).getConnectOptions()).toEqual({
      prior: { kind: 'modern', discover: explicitModern },
    });
  });

  test('delegates catalog listing to real SDK v2.5.0 multi-page auto-pagination and enforces listMaxPages', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serverTransport.onmessage = async (msg: any) => {
      if (msg.method === 'initialize') {
        await serverTransport.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'paged-srv', version: '1.0.0' },
          },
        });
      } else if (msg.method === 'tools/list') {
        const cursor = msg.params?.cursor;
        if (!cursor) {
          await serverTransport.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [{ name: 'tool_page_1', inputSchema: { type: 'object' } }],
              nextCursor: 'page-2',
            },
          });
        } else if (cursor === 'page-2') {
          await serverTransport.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [{ name: 'tool_page_2', inputSchema: { type: 'object' } }],
            },
          });
        }
      }
    };

    const mcpClient = new McpClient({
      userId: 'user-1',
      sessionId: 'sess-real-autopag',
      serverId: 'srv-autopag',
      serverUrl: 'https://example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      client: {
        versionNegotiation: { mode: 'legacy' },
        listMaxPages: 5,
      },
    });

    await mcpClient.getSdkClient().connect(clientTransport);
    const tools = await mcpClient.fetchTools();
    expect(tools.map((t) => t.name)).toEqual(['tool_page_1', 'tool_page_2']);
    await mcpClient.getSdkClient().close();

    // Verify listMaxPages: 1 actually caps and rejects a 2-page server
    const [cappedClientTransport, cappedServerTransport] = InMemoryTransport.createLinkedPair();
    cappedServerTransport.onmessage = async (msg: any) => {
      if (msg.method === 'initialize') {
        await cappedServerTransport.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'paged-srv', version: '1.0.0' },
          },
        });
      } else if (msg.method === 'tools/list') {
        await cappedServerTransport.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [{ name: 'tool_page_1', inputSchema: { type: 'object' } }],
            nextCursor: 'page-2',
          },
        });
      }
    };

    const cappedClient = new McpClient({
      userId: 'user-1',
      sessionId: 'sess-capped-autopag',
      serverId: 'srv-capped',
      serverUrl: 'https://example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      client: {
        versionNegotiation: { mode: 'legacy' },
        listMaxPages: 1,
      },
    });
    await cappedClient.getSdkClient().connect(cappedClientTransport);
    await expect(cappedClient.fetchTools()).rejects.toThrow(/listMaxPages|page/i);
    await cappedClient.getSdkClient().close();
  });

  test('StorageOAuthClientProvider integrates with real SDK auth() for skipOfflineAccessConsentPrompt, scopeForRefresh, sdkLogger, dpop factory, and SEP-2352 issuer', async () => {
    await sessions.create({
      sessionId: 'sess-oauth-v25',
      userId: 'user-1',
      serverId: 'srv-oauth',
      serverName: 'Entra MCP',
      serverUrl: 'https://mcp.example.com',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'auth_required',
    });

    // 1. Default provider omits optional hooks
    const defaultProvider = new StorageOAuthClientProvider({
      userId: 'user-1',
      sessionId: 'sess-oauth-v25',
      serverId: 'srv-oauth',
      redirectUrl: 'https://app.example.com/callback',
    });
    expect(defaultProvider.sdkLogger).toBeUndefined();
    expect(defaultProvider.skipOfflineAccessConsentPrompt).toBeUndefined();
    expect(defaultProvider.scopeForRefresh).toBeUndefined();
    expect(defaultProvider.dpop).toBeUndefined();

    // 2. Real SDK auth(): skipOfflineAccessConsentPrompt omits prompt=consent when offline_access is requested
    const asMetadata = {
      issuer: 'https://auth.example.com',
      authorization_endpoint: 'https://auth.example.com/authorize',
      token_endpoint: 'https://auth.example.com/token',
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['mcp.read', 'offline_access'],
      dpop_signing_alg_values_supported: ['ES256'],
    };

    const mockDiscoveryFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('oauth-protected-resource')) {
        return new Response(
          JSON.stringify({
            resource: 'https://mcp.example.com',
            authorization_servers: ['https://auth.example.com'],
            scopes_supported: ['mcp.read', 'offline_access'],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('oauth-authorization-server')) {
        return new Response(JSON.stringify(asMetadata), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const capturedWarnings: unknown[][] = [];
    const customLogger: SdkLogger = {
      warn: (...args) => capturedWarnings.push(args),
    };
    const dpopSession = await DpopSession.create();

    const skipConsentProvider = new StorageOAuthClientProvider({
      userId: 'user-1',
      sessionId: 'sess-oauth-v25',
      serverId: 'srv-oauth',
      redirectUrl: 'https://app.example.com/callback',
      clientInformation: { client_id: 'pre-reg-cid' },
      sdkLogger: customLogger,
      skipOfflineAccessConsentPrompt: true,
      dpop: async () => dpopSession,
    });

    const redirectResult = await auth(skipConsentProvider, {
      serverUrl: 'https://mcp.example.com',
      scope: 'mcp.read offline_access',
      fetchFn: mockDiscoveryFetch,
    });
    expect(redirectResult).toBe('REDIRECT');
    expect(skipConsentProvider.authUrl).toBeTruthy();
    const authUrlObj = new URL(skipConsentProvider.authUrl!);
    expect(authUrlObj.searchParams.get('scope')).toContain('offline_access');
    expect(authUrlObj.searchParams.get('prompt')).toBeNull();
    // Pre-registered clientInformation had no issuer stamp -> SDK routed SEP-2352 warning to sdkLogger
    expect(capturedWarnings.length).toBeGreaterThan(0);

    // 3. Real SDK auth(): scopeForRefresh + DPoP proof sent on refresh-token request
    let refreshBody = '';
    let refreshDpopHeader: string | null = null;
    const refreshFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === 'https://auth.example.com/token') {
        refreshBody = String(init?.body ?? '');
        refreshDpopHeader = new Headers(init?.headers).get('dpop');
        return new Response(
          JSON.stringify({
            access_token: 'refreshed-tok',
            token_type: 'DPoP',
            refresh_token: 'new-refresh-tok',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return mockDiscoveryFetch(input, init);
    };

    const refreshProvider = new StorageOAuthClientProvider({
      userId: 'user-1',
      sessionId: 'sess-oauth-v25',
      serverId: 'srv-oauth',
      redirectUrl: 'https://app.example.com/callback',
      sdkLogger: customLogger,
      scopeForRefresh: (tokens) => tokens.scope ?? 'mcp.read offline_access',
      dpop: async () => dpopSession,
    });
    await refreshProvider.saveClientInformation({
      client_id: 'cid-stamped',
      issuer: 'https://auth.example.com',
    });
    await refreshProvider.saveTokens({
      access_token: 'old-tok',
      refresh_token: 'old-refresh-tok',
      token_type: 'DPoP',
      scope: 'api://my-app/.default offline_access',
      issuer: 'https://auth.example.com',
    });

    const refreshed = await auth(refreshProvider, {
      serverUrl: 'https://mcp.example.com',
      fetchFn: refreshFetch,
    });
    expect(refreshed).toBe('AUTHORIZED');
    const bodyParams = new URLSearchParams(refreshBody);
    expect(bodyParams.get('grant_type')).toBe('refresh_token');
    expect(bodyParams.get('scope')).toBe('api://my-app/.default offline_access');
    expect(refreshDpopHeader).toBeTruthy();

    // Verify SEP-2352 issuer stamp persisted after refresh
    const savedTokens = await refreshProvider.tokens();
    expect(savedTokens?.access_token).toBe('refreshed-tok');
    expect(savedTokens?.issuer).toBe('https://auth.example.com');
  });

  test('transformers classify OAuth when only skipOfflineAccessConsentPrompt is set and clear OAuth options when switching auth away from oauth', () => {
    const session = toSession({
      userId: 'user-1',
      name: 'Entra Only Consent Flag',
      url: 'https://entra.example.com/mcp',
      auth: {
        type: 'oauth',
        config: {
          skipOfflineAccessConsentPrompt: true,
        },
      },
    });

    expect(session.serverOptions?.skipOfflineAccessConsentPrompt).toBe(true);
    expect(deriveStatus(session)).toEqual({ state: 'auth_required' });
    expect(deriveAuth(session)).toEqual({
      type: 'oauth',
      config: {
        skipOfflineAccessConsentPrompt: true,
      },
    });

    // Switching auth to bearer clears OAuth-only serverOptions flags
    const switchedToBearer = toSessionPatch(
      {
        userId: 'user-1',
        serverId: session.serverId!,
        auth: { type: 'bearer', token: 'secret-token' },
      },
      session,
    );
    expect(switchedToBearer.serverOptions?.skipOfflineAccessConsentPrompt).toBeUndefined();
    expect(switchedToBearer.serverOptions?.clientMetadataUrl).toBeUndefined();
    expect(deriveAuth({ ...session, ...switchedToBearer })).toEqual({ type: 'bearer' });
  });

  test('McpServersResource.finishAuth preserves serverOptions and forwards resource runtime options', async () => {
    await sessions.create({
      sessionId: 'sess-res-finish',
      userId: 'user-1',
      serverId: 'srv-res-finish',
      serverName: 'Resource OAuth Server',
      serverUrl: 'https://example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'auth_required',
      serverOptions: {
        transport: { type: 'sse', redirectPolicy: 'follow' },
        clientMetadataUrl: 'https://app.example.com/cimd.json',
        skipOfflineAccessConsentPrompt: true,
      },
    });

    const logger: SdkLogger = { warn: () => {} };
    const resource = new McpServersResource({
      storage: sessions,
      logger,
      client: { openTelemetry: true },
    });

    const originalFinishAuth = McpClient.prototype.finishAuth;
    let capturedConfig: any;
    McpClient.prototype.finishAuth = async function (this: McpClient) {
      capturedConfig = (this as any).config;
    };

    try {
      await resource.finishAuth({
        userId: 'user-1',
        serverId: 'srv-res-finish',
        code: 'code-123',
        state: 'nonce.sess-res-finish',
      });

      expect(capturedConfig.transport).toEqual({ type: 'sse', redirectPolicy: 'follow' });
      expect(capturedConfig.clientMetadataUrl).toBe('https://app.example.com/cimd.json');
      expect(capturedConfig.skipOfflineAccessConsentPrompt).toBe(true);
      expect(capturedConfig.logger).toBe(logger);
      expect(capturedConfig.client?.openTelemetry).toBe(true);
    } finally {
      McpClient.prototype.finishAuth = originalFinishAuth;
    }
  });

  test('unified SdkLogger feeds SDK Client, OAuth provider, and bridges cleanly via createObservabilityLogger', async () => {
    const events: McpObservabilityEvent[] = [];
    const obsLogger = createObservabilityLogger((ev) => events.push(ev), {
      sessionId: 'sess-unified-log',
      serverId: 'srv-unified-log',
    });

    const mcpClient = new McpClient({
      userId: 'user-1',
      sessionId: 'sess-unified-log',
      serverId: 'srv-unified-log',
      serverUrl: 'https://example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      logger: obsLogger,
    });

    await (mcpClient as any).ensureSession();
    // Both SDK Client and StorageOAuthClientProvider receive the same unified SdkLogger
    expect((mcpClient.oauthProvider as StorageOAuthClientProvider).sdkLogger).toBe(obsLogger);

    // Passing logger only via `client: { logger }` also propagates to oauthProvider.sdkLogger
    const viaClientOpt = new McpClient({
      userId: 'user-1',
      sessionId: 'sess-via-client-opt',
      serverId: 'srv-via-client',
      serverUrl: 'https://example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      client: { logger: obsLogger },
    });
    await (viaClientOpt as any).ensureSession();
    expect((viaClientOpt.oauthProvider as StorageOAuthClientProvider).sdkLogger).toBe(obsLogger);

    // debug/warn calls via createObservabilityLogger emit JSON-safe McpObservabilityEvent items
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    obsLogger.debug('sdk debug', { step: 1 }, BigInt(99));
    obsLogger.warn('[mcp-sdk]', 'sample warning', new Error('boom'), circular);

    expect(() => JSON.stringify(events)).not.toThrow();
    expect(events).toEqual([
      expect.objectContaining({
        type: 'mcp:sdk:log',
        level: 'debug',
        sessionId: 'sess-unified-log',
        serverId: 'srv-unified-log',
        message: 'sdk debug {"step":1} 99',
      }),
      expect.objectContaining({
        type: 'mcp:sdk:log',
        level: 'warn',
        sessionId: 'sess-unified-log',
        serverId: 'srv-unified-log',
        message: '[mcp-sdk] sample warning boom [object Object]',
      }),
    ]);

    // When both top-level `logger` and `client.logger` are provided, both Client and OAuth provider pick `client.logger`
    const topLogger: SdkLogger = { warn: () => {} };
    const overrideLogger: SdkLogger = { warn: () => {} };
    const precedenceClient = new McpClient({
      userId: 'user-1',
      sessionId: 'sess-logger-prec',
      serverId: 'srv-logger-prec',
      serverUrl: 'https://example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      logger: topLogger,
      client: { logger: overrideLogger },
    });
    await (precedenceClient as any).ensureSession();
    expect((precedenceClient.oauthProvider as StorageOAuthClientProvider).sdkLogger).toBe(overrideLogger);
    expect((precedenceClient as any).getResolvedLogger()).toBe(overrideLogger);
  });

  test('McpClient respects serverOptions.client on full-metadata construction, clears stale legacy priorDiscovery on modern connect, and SSEConnectionManager.reconnect / NextMcpHandler preserve options', async () => {
    // 1. Full-metadata constructor respects serverOptions.client
    const fullMetaClient = new McpClient({
      userId: 'user-1',
      sessionId: 'sess-full-meta',
      serverId: 'srv-full-meta',
      serverName: 'Full Meta',
      serverUrl: 'https://example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      serverOptions: {
        client: { listMaxPages: 4, openTelemetry: true },
        priorDiscovery: { kind: 'legacy' },
      },
    });
    expect((fullMetaClient.getSdkClient() as any)._listMaxPages).toBe(4);

    // 2. Modern connect clears stale legacy priorDiscovery so future restores use modern discoverResult
    const modernDiscover = { supportedVersions: ['2026-07-28'], capabilities: {} } as any;
    (fullMetaClient as any).client = {
      transport: undefined,
      connect: async () => {},
      getServerVersion: () => ({ name: 'modern-srv', version: '2.0.0' }),
      getNegotiatedProtocolVersion: () => '2026-07-28',
      getProtocolEra: () => 'modern',
      getDiscoverResult: () => modernDiscover,
      getServerCapabilities: () => ({}),
    };
    await fullMetaClient.connect();
    const saved = await sessions.get('user-1', 'sess-full-meta');
    expect(saved?.serverOptions?.discoverResult).toEqual(modernDiscover);
    expect(saved?.serverOptions?.priorDiscovery).toBeUndefined();
    expect(saved?.serverOptions?.client).toEqual({ listMaxPages: 4, openTelemetry: true });

    // 3. SSEConnectionManager.reconnect preserves priorDiscovery, discoverResult, metadata, and allows redirectPolicy: 'follow' when allowCrossOriginRedirects is true
    await sessions.create({
      sessionId: 'sess-reconnect-keep',
      userId: 'user-1',
      serverId: 'srv-reconn',
      serverName: 'Reconnect Server',
      serverUrl: 'https://reconnect.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'active',
      metadata: { tenant: 'acme' },
      serverOptions: {
        transport: { type: 'streamable-http', redirectPolicy: 'same-origin' },
        priorDiscovery: { kind: 'legacy' },
        client: { listMaxPages: 6 },
      },
    });

    const topLogger: SdkLogger = { warn: () => {} };
    const allowManager = new SSEConnectionManager(
      { userId: 'user-1', allowCrossOriginRedirects: true, logger: topLogger },
      () => {},
    );

    const originalConnect = McpClient.prototype.connect;
    const originalDiscover = McpClient.prototype.discoverCapabilities;
    let reconnectedConfig: any;
    McpClient.prototype.connect = async function (this: McpClient) {
      reconnectedConfig = (this as any).config;
    };
    McpClient.prototype.discoverCapabilities = async () => ({
      tools: [],
      prompts: [],
      resources: [],
      resourceTemplates: [],
    });

    try {
      const resp = await allowManager.handleRequest({
        id: 'req-reconn',
        method: 'reconnect',
        params: {
          serverId: 'srv-reconn',
          serverName: 'Reconnect Server',
          serverUrl: 'https://reconnect.example.com/mcp',
          callbackUrl: 'https://app.example.com/callback',
          transport: { type: 'streamable-http', redirectPolicy: 'follow', injected: 'drop-me' } as any,
        },
      });
      expect(resp.error).toBeUndefined();
      expect(reconnectedConfig.session).toBeDefined();
      expect(reconnectedConfig.session?.status).toBe('active');
      expect(reconnectedConfig.priorDiscovery).toEqual({ kind: 'legacy' });
      expect(reconnectedConfig.metadata).toEqual({ tenant: 'acme' });
      expect(reconnectedConfig.logger).toBe(topLogger);
      expect(reconnectedConfig.transport).toEqual({ type: 'streamable-http', redirectPolicy: 'follow' });
      expect('injected' in reconnectedConfig.transport).toBe(false);
    } finally {
      McpClient.prototype.connect = originalConnect;
      McpClient.prototype.discoverCapabilities = originalDiscover;
      await allowManager.dispose();
    }

    // 4. createNextMcpHandler routes parse/RPC errors to custom SdkLogger and enforces allowCrossOriginRedirects
    const nextWarnings: unknown[][] = [];
    const { POST } = createNextMcpHandler({
      logger: { warn: (...args) => nextWarnings.push(args) },
      allowCrossOriginRedirects: false,
    });
    const badJsonRes = await POST(
      new Request('https://app.example.com/api/mcp', {
        method: 'POST',
        headers: { 'x-mcp-user-id': 'user-1', 'content-type': 'application/json' },
        body: '{invalid-json',
      }),
    );
    expect(badJsonRes.status).toBe(500);
    expect(nextWarnings.length).toBe(1);
    expect(nextWarnings[0]?.[0]).toBe('[MCP Next Handler] Failed to handle RPC');
  });

  test('Skills over MCP (SEP-2640) runs real SkillsClient SHA-256 verification, rejects tampered bytes, and round-trips binary bytes across SSE RPC', async () => {
    const skillMarkdown = '---\nname: demo\ndescription: Demo skill\n---\n\n# Demo body\n';
    const skillBytesLen = Buffer.byteLength(skillMarkdown, 'utf8');
    const skillDigest = sha256(skillMarkdown);
    const binaryAsset = new Uint8Array([0x00, 0x7f, 0x80, 0xfe, 0xff]);
    const binaryAssetBase64 = Buffer.from(binaryAsset).toString('base64');
    const binaryAssetDigest = `sha256:${createHash('sha256').update(binaryAsset).digest('hex')}`;

    const sampleSkill: Skill = {
      uri: 'skill://demo/SKILL.md',
      frontmatter: {
        name: 'demo',
        description: 'Demo skill',
      },
      resources: [
        {
          uri: 'skill://demo/SKILL.md',
          size: skillBytesLen,
          digest: skillDigest,
        },
        {
          uri: 'skill://demo/assets/bin.dat',
          size: binaryAsset.byteLength,
          digest: binaryAssetDigest,
        },
      ],
    };

    let tamperManifest = false;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serverTransport.onmessage = async (msg: any) => {
      if (msg.method === 'initialize') {
        await serverTransport.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: {
              resources: {},
              extensions: {
                [SKILLS_EXTENSION_ID]: { directoryRead: true },
              },
            },
            serverInfo: { name: 'skills-srv', version: '1.0.0' },
          },
        });
      } else if (msg.method === 'skills/list') {
        await serverTransport.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { skills: [sampleSkill] },
        });
      } else if (msg.method === 'skills/get') {
        await serverTransport.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { skill: sampleSkill },
        });
      } else if (msg.method === 'resources/read') {
        if (msg.params?.uri === 'skill://demo/SKILL.md') {
          await serverTransport.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              contents: [
                {
                  uri: 'skill://demo/SKILL.md',
                  mimeType: 'text/markdown',
                  text: tamperManifest ? `${skillMarkdown}TAMPERED` : skillMarkdown,
                },
              ],
            },
          });
        } else if (msg.params?.uri === 'skill://demo/assets/bin.dat') {
          await serverTransport.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              contents: [
                {
                  uri: 'skill://demo/assets/bin.dat',
                  mimeType: 'application/octet-stream',
                  blob: binaryAssetBase64,
                },
              ],
            },
          });
        }
      } else if (msg.method === 'resources/directory/read') {
        await serverTransport.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            resources: [
              { uri: 'skill://demo/SKILL.md', name: 'SKILL.md' },
              { uri: 'skill://demo/assets/bin.dat', name: 'bin.dat' },
            ],
          },
        });
      }
    };

    const sessionId = 'sess-skills-real';
    const serverId = 'srv-skills-real';
    await sessions.create({
      sessionId,
      userId: 'user-1',
      serverId,
      serverName: 'Skills Server',
      serverUrl: 'https://skills.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'active',
      enabled: true,
    });

    const mcpClient = new McpClient({
      userId: 'user-1',
      sessionId,
      serverId,
      serverUrl: 'https://skills.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      client: { versionNegotiation: { mode: 'legacy' } },
    });
    await mcpClient.getSdkClient().connect(clientTransport);

    // 1. Real SkillsClient via McpClient (including URI -> getSkill -> verified read)
    const listed = await mcpClient.listSkills();
    expect(listed.skills).toEqual([sampleSkill]);

    const manifest = await mcpClient.readSkill('skill://demo/SKILL.md');
    expect(manifest.verified).toBe(true);
    expect(manifest.frontmatter).toEqual({ name: 'demo', description: 'Demo skill' });
    expect(manifest.body).toContain('# Demo body');

    const dir = await mcpClient.readSkillDirectory('skill://demo/');
    expect(dir.resources).toHaveLength(2);

    // 2. Tampered file fails real SHA-256/size verification with SkillVerificationError
    tamperManifest = true;
    await expect(mcpClient.readSkill(sampleSkill)).rejects.toBeInstanceOf(SkillVerificationError);
    tamperManifest = false;

    // 3. McpServersResource + SSEConnectionManager <-> SSEClient binary round-trip
    const resource = new McpServersResource({ storage: sessions });
    (resource as any).clientPool.set(`user-1:${sessionId}`, mcpClient);
    const resBin = await resource.readSkill({
      userId: 'user-1',
      serverId,
      skill: sampleSkill,
      path: 'assets/bin.dat',
    });
    expect(Array.from(resBin.bytes)).toEqual([0x00, 0x7f, 0x80, 0xfe, 0xff]);

    const sseManager = new SSEConnectionManager({ userId: 'user-1' }, () => {});
    (sseManager as any).clients.set(sessionId, mcpClient);

    const sseClient = new SSEClient({ url: 'https://app.example.com/api/mcp', userId: 'user-1' });
    (sseClient as any).sendRequest = async (method: string, params: unknown) => {
      const resp = await sseManager.handleRequest({ id: 'req-1', method: method as any, params: params as any });
      if (resp.error) throw new Error(resp.error.message);
      return resp.result;
    };

    const rpcBinaryFile: SkillFile = await sseClient.readSkill(sessionId, sampleSkill, 'assets/bin.dat');
    expect(rpcBinaryFile.bytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(rpcBinaryFile.bytes)).toEqual([0x00, 0x7f, 0x80, 0xfe, 0xff]);
    expect(rpcBinaryFile.verified).toBe(true);

    const rpcDir = await sseClient.readSkillDirectory(sessionId, 'skill://demo/');
    expect(rpcDir.resources).toHaveLength(2);

    await sseManager.dispose();
  });
});
