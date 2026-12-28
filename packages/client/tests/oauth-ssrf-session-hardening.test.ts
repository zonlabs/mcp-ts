import http from 'node:http';
import { test, expect } from '@playwright/test';
import {
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError as SdkUnauthorizedError,
} from '@modelcontextprotocol/client';
import type { OAuthClientProvider, SdkLogger } from '@modelcontextprotocol/client';
import { McpClient } from '../src/server/mcp/client';
import { StorageOAuthClientProvider } from '../src/server/mcp/storage-oauth-provider';
import { AuthorizationTurns } from '../src/server/mcp/authorization-turns';
import {
  AUTHORIZATION_ROUNDS_WINDOW_MS,
  MAX_AUTHORIZATION_ROUNDS,
  authorizationExhaustedMessage,
  completeAuthorizationRound,
  parseAuthorizationRounds,
  requestedScope,
  startAuthorizationRound,
} from '../src/server/mcp/authorization-rounds';
import {
  DEFAULT_MCP_URL_POLICY,
  assertAllowedUrl,
  fetchWithinUrlPolicy,
  isPrivateOrLocalHost,
  validateRedirect,
  validateUrl,
  validateUrlPolicy,
} from '../src/server/mcp/url-policy';
import { McpServersResource } from '../src/server/resources/mcp-servers-resource';
import { SSEConnectionManager } from '../src/server/handlers/sse-handler';
import { SSEClient } from '../src/client/core/sse-client';
import {
  isInputRequiredResult,
  withInputRequired,
  getSupportedElicitationModes,
  UrlElicitationRequiredError,
} from '../src/server/index';
import type { InputRequiredResult } from '../src/shared/types';
import { AIAdapter } from '../src/adapters/ai-adapter';
import { ToolRouter } from '../src/shared/tool-router';
import { _setStorageInstanceForTesting, sessions } from '../src/server/storage';
import { MemoryStorageBackend } from '../src/server/storage/memory-backend';

test.describe('OAuth, SSRF & Session Resumption Hardening', () => {
  test.beforeEach(() => {
    _setStorageInstanceForTesting(new MemoryStorageBackend());
  });

  test.afterEach(() => {
    _setStorageInstanceForTesting(null);
  });

  // -------------------------------------------------------------------------
  // 1. Concurrent 401 serialization (AuthorizationTurns)
  // -------------------------------------------------------------------------

  test('AuthorizationTurns serializes concurrent 401s and skips redundant refresh when token already rotated', async () => {
    const turns = new AuthorizationTurns();
    let currentToken = 'expired-token-1';
    let onUnauthorizedCalls = 0;

    const provider = {
      tokens: async () => ({ access_token: currentToken, token_type: 'Bearer' }),
    } as unknown as OAuthClientProvider;

    const wrappedFetch = turns.wrapFetch(async () => new Response('Unauthorized', { status: 401 }));

    // Simulate 3 parallel requests all carrying the same expired token and receiving 401
    const [res1, res2, res3] = await Promise.all([
      wrappedFetch('https://mcp.example.com/mcp', {
        headers: { Authorization: 'Bearer expired-token-1' },
      }),
      wrappedFetch('https://mcp.example.com/mcp', {
        headers: { Authorization: 'Bearer expired-token-1' },
      }),
      wrappedFetch('https://mcp.example.com/mcp', {
        headers: { Authorization: 'DPoP expired-token-1' },
      }),
    ]);

    const fakeTransport = {
      _authProvider: {
        onUnauthorized: async (_context?: unknown) => {
          onUnauthorizedCalls += 1;
          await new Promise((r) => setTimeout(r, 25));
          currentToken = 'fresh-token-2';
        },
      },
    };

    turns.wrapTransport(fakeTransport, provider);

    // Fire all three 401 recoveries concurrently
    await Promise.all([
      fakeTransport._authProvider.onUnauthorized({ response: res1 }),
      fakeTransport._authProvider.onUnauthorized({ response: res2 }),
      fakeTransport._authProvider.onUnauthorized({ response: res3 }),
    ]);

    expect(onUnauthorizedCalls).toBe(1);
    expect(currentToken).toBe('fresh-token-2');
  });

  test('AuthorizationTurns.run serializes finishAuth with in-flight 401 refreshes and warns when _authProvider is absent', async () => {
    const turns = new AuthorizationTurns();
    const order: string[] = [];

    const first = turns.run(async () => {
      order.push('refresh:start');
      await new Promise((r) => setTimeout(r, 20));
      order.push('refresh:end');
    });

    const second = turns.run(async () => {
      order.push('finishAuth:start');
      order.push('finishAuth:end');
    });

    await Promise.all([first, second]);
    expect(order).toEqual(['refresh:start', 'refresh:end', 'finishAuth:start', 'finishAuth:end']);

    const warnings: unknown[][] = [];
    const logger: SdkLogger = { warn: (...args) => warnings.push(args) };
    const provider = { tokens: async () => undefined } as unknown as OAuthClientProvider;

    turns.wrapTransport({}, provider, logger);
    turns.wrapTransport({}, provider, logger);
    expect(warnings.length).toBe(1);
  });

  // -------------------------------------------------------------------------
  // 2. Defensive OAuth provider (retire, pending link, clientId binding, CIMD, spent states)
  // -------------------------------------------------------------------------

  test('StorageOAuthClientProvider retire() drops late storage writes and revive() restores them', async () => {
    const store = new MemoryStorageBackend();
    await store.create({
      sessionId: 'sess_retire',
      userId: 'user_1',
      serverId: 'srv_1',
      serverUrl: 'https://mcp.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'active',
    });

    const redirects: string[] = [];
    const provider = new StorageOAuthClientProvider({
      userId: 'user_1',
      serverId: 'srv_1',
      sessionId: 'sess_retire',
      redirectUrl: 'https://app.example.com/callback',
      clientMetadataUrl: 'https://app.example.com/oauth/client-metadata.json',
      sessionStore: store,
      onRedirect: (url) => redirects.push(url),
    });

    // CIMD helper exposes ready-to-serve document
    expect(provider.clientMetadataDocument).toEqual({
      client_id: 'https://app.example.com/oauth/client-metadata.json',
      ...provider.clientMetadata,
    });

    await provider.saveTokens({ access_token: 'v1', token_type: 'Bearer' });
    provider.retire();
    expect(provider.isRetired).toBe(true);

    // Late writes after retirement must be silently ignored
    await provider.saveTokens({ access_token: 'stale-v0', token_type: 'Bearer' });
    await provider.saveClientInformation({ client_id: 'stale-client' });
    await provider.saveDiscoveryState({ authorizationServerUrl: 'https://as.example.com' });
    await provider.redirectToAuthorization(new URL('https://as.example.com/authorize?state=abc'));
    await provider.invalidateCredentials('all');

    const credsAfterRetire = await store.getCredentials('user_1', 'sess_retire');
    expect(credsAfterRetire?.tokens?.access_token).toBe('v1');
    expect(credsAfterRetire?.clientId).toBeUndefined();
    expect(credsAfterRetire?.discoveryState).toBeNull();
    expect(redirects).toEqual([]);

    provider.revive();
    expect(provider.isRetired).toBe(false);
    await provider.saveTokens({ access_token: 'v2', token_type: 'Bearer' });
    const credsAfterRevive = await store.getCredentials('user_1', 'sess_retire');
    expect(credsAfterRevive?.tokens?.access_token).toBe('v2');
  });

  test('StorageOAuthClientProvider preserves discoveryState while state is pending, binds clientId, and tracks spent auth URLs', async () => {
    const store = new MemoryStorageBackend();
    await store.create({
      sessionId: 'sess_oauth',
      userId: 'user_1',
      serverId: 'srv_1',
      serverUrl: 'https://mcp.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'auth_required',
    });

    const provider = new StorageOAuthClientProvider({
      userId: 'user_1',
      serverId: 'srv_1',
      sessionId: 'sess_oauth',
      redirectUrl: 'https://app.example.com/callback',
      clientInformation: { client_id: 'client-A' },
      sessionStore: store,
    });

    // Start an interactive link (pending state) with discovery state saved
    await provider.saveDiscoveryState({ authorizationServerUrl: 'https://as.example.com' });
    const state = await provider.state();
    const authUrl = `https://as.example.com/authorize?state=${encodeURIComponent(state)}&scope=read`;
    await provider.redirectToAuthorization(new URL(authUrl));

    // A background refresh saving tokens while the link is still pending must NOT clear discoveryState
    await provider.saveTokens({ access_token: 'bg-refresh', token_type: 'Bearer' });
    expect((await store.getCredentials('user_1', 'sess_oauth'))?.discoveryState).toEqual({
      authorizationServerUrl: 'https://as.example.com',
    });

    // A provider with a different clientId must reject the callback state
    const replacedClientProvider = new StorageOAuthClientProvider({
      userId: 'user_1',
      serverId: 'srv_1',
      sessionId: 'sess_oauth',
      redirectUrl: 'https://app.example.com/callback',
      clientInformation: { client_id: 'client-B' },
      sessionStore: store,
    });
    const mismatch = await replacedClientProvider.checkState(state);
    expect(mismatch.valid).toBe(false);
    expect(mismatch.error).toContain('client mismatch');

    // Consuming state marks authUrl as spent and allows subsequent saveTokens() to clear discoveryState
    expect(provider.isAuthUrlSpent(authUrl)).toBe(false);
    await provider.consumeState(state);
    expect(provider.isAuthUrlSpent(authUrl)).toBe(true);

    await provider.saveTokens({ access_token: 'post-callback', token_type: 'Bearer' });
    expect((await store.getCredentials('user_1', 'sess_oauth'))?.discoveryState).toBeNull();
  });

  // -------------------------------------------------------------------------
  // 3. Authorization / step-up round cap (authorization-rounds.ts + McpClient)
  // -------------------------------------------------------------------------

  test('authorization-rounds enforces per-scope cap, deduplicates uncompleted links, and expires after window', () => {
    expect(requestedScope('https://as.example.com/authorize?scope=write+read+write')).toBe('read write');
    expect(requestedScope('https://as.example.com/authorize')).toBe('');

    const t0 = 1_000_000;
    // Round 1 starts; a second link before completion stays on round 1
    let r = startAuthorizationRound(undefined, 'read write', t0, 'st-1');
    expect(r._tag).toBe('start');
    if (r._tag !== 'start') throw new Error('expected start');
    expect(r.rounds.byScope['read write'].rounds).toBe(1);

    const dup = startAuthorizationRound(r.rounds, 'read write', t0 + 1000, 'st-1b');
    expect(dup._tag).toBe('start');
    if (dup._tag !== 'start') throw new Error('expected start');
    expect(dup.rounds.byScope['read write'].rounds).toBe(1);

    // Complete rounds 1..MAX_AUTHORIZATION_ROUNDS
    let rounds = completeAuthorizationRound(dup.rounds, 'st-1b');
    for (let i = 2; i <= MAX_AUTHORIZATION_ROUNDS; i++) {
      const next = startAuthorizationRound(rounds, 'read write', t0 + i * 1000, `st-${i}`);
      expect(next._tag).toBe('start');
      if (next._tag !== 'start') throw new Error('expected start');
      expect(next.rounds.byScope['read write'].rounds).toBe(i);
      rounds = completeAuthorizationRound(next.rounds, `st-${i}`);
    }

    // Next attempt for same scope is exhausted
    const exhausted = startAuthorizationRound(rounds, 'read write', t0 + 10_000, 'st-4');
    expect(exhausted).toEqual({
      _tag: 'exhausted',
      rounds: MAX_AUTHORIZATION_ROUNDS,
      scope: 'read write',
    });
    expect(authorizationExhaustedMessage(3, 'read write')).toContain('read write');

    // Different scope still has its own independent budget
    const otherScope = startAuthorizationRound(rounds, 'admin', t0 + 10_000, 'st-admin');
    expect(otherScope._tag).toBe('start');

    // After sliding window expires, round count resets
    const afterWindow = startAuthorizationRound(
      rounds,
      'read write',
      t0 + AUTHORIZATION_ROUNDS_WINDOW_MS + 60_000,
      'st-fresh',
    );
    expect(afterWindow._tag).toBe('start');
    if (afterWindow._tag === 'start') {
      expect(afterWindow.rounds.byScope['read write'].rounds).toBe(1);
    }

    // JSON round-trip parsing
    expect(parseAuthorizationRounds(JSON.parse(JSON.stringify(rounds)))).toEqual(rounds);
    expect(parseAuthorizationRounds(null)).toBeUndefined();
  });

  test('McpClient rejects spent authUrl and stops after exhausting authorization rounds', async () => {
    const store = new MemoryStorageBackend();
    const state = 'nonce123.sess_loop';
    const authUrl = `https://as.example.com/authorize?state=${state}&scope=tools`;

    await store.create({
      sessionId: 'sess_loop',
      userId: 'user_1',
      serverId: 'srv_1',
      serverUrl: 'https://mcp.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'auth_required',
      runtimeState: {
        authorizationRounds: {
          latest: 'tools',
          byScope: {
            tools: { rounds: 3, completed: true, at: Date.now() },
          },
        },
      },
    });

    const provider = new StorageOAuthClientProvider({
      userId: 'user_1',
      serverId: 'srv_1',
      sessionId: 'sess_loop',
      redirectUrl: 'https://app.example.com/callback',
      sessionStore: store,
    });
    await provider.redirectToAuthorization(new URL(authUrl));

    const storedLoopSession = await store.get('user_1', 'sess_loop');
    const client = new McpClient({
      userId: 'user_1',
      sessionId: 'sess_loop',
      serverId: 'srv_1',
      serverUrl: 'https://mcp.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      oauthProvider: provider,
      sessionStore: store,
      session: storedLoopSession ?? undefined,
      serverOptions: storedLoopSession?.serverOptions ?? undefined,
    });

    // Stub SDK connect to throw SDK UnauthorizedError (simulating 401)
    (client as any).client.connect = async () => {
      throw new SdkUnauthorizedError('Unauthorized');
    };

    await expect(client.connect()).rejects.toThrow(/Stopped to avoid an authorization loop/);

    // Explicit reconnect() resets the round cap so a fresh attempt can proceed to UnauthorizedError
    await expect(client.reconnect()).rejects.toThrow('OAuth authorization required');

    // Now simulate spent authUrl on the provider
    await store.patchCredentials('user_1', 'sess_loop', {
      oauthState: {
        nonce: 'nonce123',
        sessionId: 'sess_loop',
        serverId: 'srv_1',
        createdAt: Date.now(),
      },
    });
    await provider.consumeState(state);
    await expect(client.connect()).rejects.toThrow(
      'The server still answers 401 after a completed authorization',
    );
  });

  // -------------------------------------------------------------------------
  // 4. Hop-by-hop SSRF / URL Policy
  // -------------------------------------------------------------------------

  test('url-policy blocks private/metadata/internal hosts while allowing public and loopback hosts', () => {
    // Public HTTPS allowed
    expect(validateUrl('https://mcp.example.com/mcp', DEFAULT_MCP_URL_POLICY).ok).toBe(true);
    // Loopback allowed by DEFAULT_MCP_URL_POLICY for local dev
    expect(validateUrl('http://localhost:3000/mcp', DEFAULT_MCP_URL_POLICY).ok).toBe(true);
    expect(validateUrl('http://127.0.0.1:8080/mcp', DEFAULT_MCP_URL_POLICY).ok).toBe(true);
    expect(validateUrl('http://[::1]:8080/mcp', DEFAULT_MCP_URL_POLICY).ok).toBe(true);

    // Loopback blocked when allowLoopback is false
    expect(validateUrl('http://127.0.0.1:8080/mcp', { allowLoopback: false })).toMatchObject({
      ok: false,
      code: 'private_host',
    });

    // Cloud metadata & RFC 1918 & IPv6 ULA/link-local/mapped & .internal blocked
    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/mcp',
      'http://172.16.0.5/mcp',
      'http://192.168.1.10/mcp',
      'http://[fc00::1]/mcp',
      'http://[fe80::1]/mcp',
      'http://[::ffff:169.254.169.254]/mcp',
      'http://service.internal/mcp',
      'http://0x7f.1/mcp', // canonicalizes to 127.0.0.1 -> allowed under allowLoopback, tested without below
    ];

    for (const u of blockedUrls.slice(0, -1)) {
      expect(validateUrl(u, DEFAULT_MCP_URL_POLICY)).toMatchObject({
        ok: false,
        code: 'private_host',
      });
    }
    expect(validateUrl('http://0x7f.1/mcp', {})).toMatchObject({
      ok: false,
      code: 'private_host',
    });

    // Non-http(s) and userinfo credentials blocked
    expect(validateUrl('file:///etc/passwd', DEFAULT_MCP_URL_POLICY)).toMatchObject({
      ok: false,
      code: 'unsupported_protocol',
    });
    expect(validateUrl('https://user:pass@mcp.example.com/mcp', DEFAULT_MCP_URL_POLICY)).toMatchObject({
      ok: false,
      code: 'credentials',
    });

    // Host allowlist/blocklist and policy validation
    expect(validateUrl('https://sub.allowed.com/mcp', { allowedHosts: ['*.allowed.com'] }).ok).toBe(true);
    expect(validateUrl('https://other.com/mcp', { allowedHosts: ['*.allowed.com'] })).toMatchObject({
      ok: false,
      code: 'host_not_allowed',
    });
    expect(validateUrl('https://evil.allowed.com/mcp', {
      allowedHosts: ['*.allowed.com'],
      blockedHosts: ['evil.allowed.com'],
    })).toMatchObject({
      ok: false,
      code: 'blocked_host',
    });
    expect(isPrivateOrLocalHost('169.254.169.254')).toBe(true);
    expect(isPrivateOrLocalHost('mcp.example.com')).toBe(false);
    expect(validateRedirect('/next', new URL('https://mcp.example.com/start'), DEFAULT_MCP_URL_POLICY).ok).toBe(true);
    expect(() => validateUrlPolicy({ maxUrlLength: -1 })).toThrow(RangeError);
    expect(() => validateUrlPolicy({ allowedHosts: ['https://bad.com'] })).toThrow(RangeError);
  });

  test('fetchWithinUrlPolicy blocks SSRF redirects and strips sensitive headers across origins', async () => {
    // 1. Public URL redirecting to cloud metadata IP must be blocked
    const ssrfFetch = fetchWithinUrlPolicy(async (url) => {
      if (String(url).startsWith('https://public.example.com')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        });
      }
      return new Response('leaked-metadata', { status: 200 });
    });

    await expect(ssrfFetch('https://public.example.com/mcp')).rejects.toThrow(/Blocked URL/);

    // 2. Cross-origin public redirect strips Authorization, Cookie, Proxy-Authorization & converts POST+303 to GET
    const seenRequests: Array<{ url: string; method: string; headers: Headers }> = [];
    const crossOriginFetch = fetchWithinUrlPolicy(async (url, init) => {
      const headers = new Headers(init?.headers);
      seenRequests.push({
        url: String(url),
        method: (init?.method ?? 'GET').toUpperCase(),
        headers,
      });
      if (String(url).startsWith('https://origin-a.example.com')) {
        return new Response(null, {
          status: 303,
          headers: { location: 'https://origin-b.example.com/final' },
        });
      }
      return new Response('ok', { status: 200 });
    });

    const res = await crossOriginFetch('https://origin-a.example.com/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-token',
        Cookie: 'sid=123',
        'Proxy-Authorization': 'Basic abc',
        'X-Custom': 'keep-me',
      },
      body: JSON.stringify({ hello: 'world' }),
    });

    expect(res.status).toBe(200);
    expect(seenRequests.length).toBe(2);
    expect(seenRequests[1].url).toBe('https://origin-b.example.com/final');
    expect(seenRequests[1].method).toBe('GET');
    expect(seenRequests[1].headers.get('authorization')).toBeNull();
    expect(seenRequests[1].headers.get('cookie')).toBeNull();
    expect(seenRequests[1].headers.get('proxy-authorization')).toBeNull();
    expect(seenRequests[1].headers.get('x-custom')).toBe('keep-me');
  });

  test('McpClient and McpServersResource enforce urlPolicy by default and allow opt-out', async () => {
    const blockedClient = new McpClient({
      userId: 'user_1',
      sessionId: 'sess_ssrf',
      serverId: 'srv_ssrf',
      serverUrl: 'http://169.254.169.254/latest/meta-data/',
      callbackUrl: 'https://app.example.com/callback',
    });

    expect(() => (blockedClient as any).getTransport('streamable-http')).toThrow(/Blocked URL/);

    const vpcClient = new McpClient({
      userId: 'user_1',
      sessionId: 'sess_vpc',
      serverId: 'srv_vpc',
      serverUrl: 'http://10.0.0.42:8080/mcp',
      callbackUrl: 'https://app.example.com/callback',
      urlPolicy: { allowPrivateHosts: true },
    });
    expect((vpcClient as any).getTransport('streamable-http')).toBeInstanceOf(StreamableHTTPClientTransport);

    const resource = new McpServersResource();
    await expect(
      resource.discoverOAuth({ url: 'http://169.254.169.254/latest/meta-data/' }),
    ).rejects.toThrow(/Blocked URL/);

    expect(() => assertAllowedUrl('http://10.0.0.1/mcp')).toThrow(/Blocked URL/);
  });

  // -------------------------------------------------------------------------
  // 5. Streamable HTTP sessionId persistence, stale 404 fallback & stateless dispose
  // -------------------------------------------------------------------------

  test('persists modern 2026-07-28 Streamable HTTP sessionId, avoids silent empty listTools on legacy sessions, recovers on stale 404, and respects terminateSession: false', async () => {
    const store = new MemoryStorageBackend();
    const modernDiscover = {
      supportedVersions: ['2026-07-28'],
      serverInfo: { name: 'modern-server', version: '1.0.0' },
      capabilities: { tools: {} },
    };
    await store.create({
      sessionId: 'sess_resume',
      userId: 'user_1',
      serverId: 'srv_resume',
      serverUrl: 'https://mcp.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'active',
      serverOptions: {
        discoverResult: modernDiscover,
        transport: {
          type: 'streamable-http',
          sessionId: 'mcp-sid-old',
          protocolVersion: '2026-07-28',
          onInsufficientScope: 'throw',
          maxStepUpRetries: 2,
        },
      },
    });

    const storedSession = await store.get('user_1', 'sess_resume');
    const client = new McpClient({
      userId: 'user_1',
      sessionId: 'sess_resume',
      serverId: 'srv_resume',
      serverUrl: 'https://mcp.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      session: storedSession ?? undefined,
      sessionStore: store,
      serverOptions: storedSession?.serverOptions ?? undefined,
    });

    // Verify restored modern transport receives persisted sessionId, protocolVersion, onInsufficientScope, maxStepUpRetries
    const restoredTransport = (client as any).getTransport('streamable-http');
    expect(restoredTransport).toBeInstanceOf(StreamableHTTPClientTransport);
    expect(restoredTransport.sessionId).toBe('mcp-sid-old');
    expect((restoredTransport as any)._protocolVersion).toBe('2026-07-28');
    expect((restoredTransport as any)._onInsufficientScope).toBe('throw');
    expect((restoredTransport as any)._maxStepUpRetries).toBe(2);

    // Dangling 2026-07-28 sessionId without discoverResult must NOT be forwarded
    const statelessWithoutDiscover = new McpClient({
      userId: 'user_1',
      sessionId: 'sess_stateless',
      serverId: 'srv_stateless',
      serverUrl: 'https://mcp.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      transport: {
        type: 'streamable-http',
        sessionId: 'mcp-sid-dangling',
        protocolVersion: '2026-07-28',
      },
    });
    const freshStatelessTransport = (statelessWithoutDiscover as any).getTransport('streamable-http');
    expect(freshStatelessTransport.sessionId).toBeUndefined();

    // Simulate stale 404 during tryConnect() -> clears stale sessionId and retries fresh
    const seenSessionIds: Array<string | undefined> = [];
    let attempt = 0;
    const origCreateSdkClient = (client as any).createSdkClient.bind(client);
    const attachMockConnect = (sdkClient: any) => {
      sdkClient.connect = async (transport: StreamableHTTPClientTransport) => {
        attempt += 1;
        seenSessionIds.push(transport.sessionId);
        if (attempt === 1) {
          throw new SdkHttpError(SdkErrorCode.SendFailed, 'Session not found', { status: 404 });
        }
        // Server assigns a brand new transport sessionId on fresh handshake
        (transport as any)._sessionId = 'mcp-sid-new';
      };
      sdkClient.getServerVersion = () => ({ name: 'modern-server', version: '1.0.0' });
      sdkClient.getNegotiatedProtocolVersion = () => '2026-07-28';
      sdkClient.getProtocolEra = () => 'modern';
      sdkClient.getDiscoverResult = () => modernDiscover;
      sdkClient.getServerCapabilities = () => ({ tools: {} });
      return sdkClient;
    };
    attachMockConnect((client as any).client);
    (client as any).createSdkClient = () => attachMockConnect(origCreateSdkClient());

    await client.connect();

    expect(seenSessionIds).toEqual(['mcp-sid-old', undefined]);
    expect(client.getTransportSessionId()).toBe('mcp-sid-new');

    const persisted = await store.get('user_1', 'sess_resume');
    expect(persisted?.serverOptions?.transport?.sessionId).toBe('mcp-sid-new');
    expect(persisted?.serverOptions?.transport?.protocolVersion).toBe('2026-07-28');

    // Stateless disconnect({ terminateSession: false }) must NOT call transport.terminateSession()
    let terminateCalls = 0;
    const activeTransport = (client as any).transport as StreamableHTTPClientTransport;
    activeTransport.terminateSession = async () => {
      terminateCalls += 1;
    };
    const activeProvider = client.oauthProvider as StorageOAuthClientProvider;

    const manager = new SSEConnectionManager({ userId: 'user_1' }, () => {});
    (manager as any).clients.set('sess_resume', client);
    await manager.dispose({ terminateSession: false });

    expect(terminateCalls).toBe(0);
    expect(activeProvider.isRetired).toBe(true);

    // Explicit disconnect() (default terminateSession: true) DOES call transport.terminateSession()
    const explicitClient = new McpClient({
      userId: 'user_1',
      sessionId: 'sess_explicit',
      serverId: 'srv_explicit',
      serverUrl: 'https://mcp.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      sessionStore: store,
    });
    const fakeStreamable = new StreamableHTTPClientTransport(new URL('https://mcp.example.com/mcp'));
    fakeStreamable.terminateSession = async () => {
      terminateCalls += 1;
    };
    (explicitClient as any).transport = fakeStreamable;
    await explicitClient.disconnect();
    expect(terminateCalls).toBe(1);
  });

  test('real local HTTP server: legacy Streamable HTTP explicit sessionId probes tools/list instead of returning [] and McpServersResource blocks malicious PRM SSRF', async () => {
    const server = http.createServer((req, res) => {
      // Malicious PRM pointing authorization_servers to cloud metadata IP
      if (req.url === '/.well-known/oauth-protected-resource/mcp' || req.url === '/.well-known/oauth-protected-resource') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          resource: `http://127.0.0.1:${(server.address() as any).port}/mcp`,
          authorization_servers: ['http://169.254.169.254/latest/meta-data'],
        }));
        return;
      }

      if (req.url === '/mcp' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          const msg = JSON.parse(body);
          if (msg.method === 'tools/list') {
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'mcp-session-id': 'legacy-sid-1',
            });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                tools: [{ name: 'ping_tool', description: 'Ping', inputSchema: { type: 'object' } }],
              },
            }));
            return;
          }
          res.writeHead(404);
          res.end();
        });
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as { port: number };
    const serverUrl = `http://127.0.0.1:${port}/mcp`;

    try {
      // 1. Explicit legacy sessionId skips initialize() -> fetchTools() must probe tools/list directly (NOT return [])
      const store = new MemoryStorageBackend();
      const client = new McpClient({
        userId: 'user_1',
        sessionId: 'sess_legacy_real',
        serverId: 'srv_legacy',
        serverUrl,
        callbackUrl: 'http://localhost:3000/callback',
        sessionStore: store,
        transport: {
          type: 'streamable-http',
          sessionId: 'legacy-sid-1',
          protocolVersion: '2025-11-25',
        },
        client: {
          versionNegotiation: { mode: 'legacy' },
        },
      });

      await client.connect();
      const tools = await client.fetchTools();
      expect(tools.map((t) => t.name)).toEqual(['ping_tool']);

      // Legacy sessionId must NOT be auto-persisted without discoverResult
      const saved = await store.get('user_1', 'sess_legacy_real');
      expect(saved?.serverOptions?.transport?.sessionId).toBeUndefined();
      await client.disconnect({ terminateSession: false });

      // 2. Malicious PRM returning private metadata IP in authorization_servers must be blocked by discoverOAuth()
      const resource = new McpServersResource({ storage: store });
      await expect(resource.discoverOAuth({ url: serverUrl })).rejects.toThrow(/Blocked URL/);

      // 3. create() must reject blocked private URLs up front without persisting them
      await expect(
        resource.create({
          userId: 'user_1',
          name: 'Metadata Attack',
          url: 'http://169.254.169.254/latest/meta-data/',
        }),
      ).rejects.toThrow(/Blocked URL/);
      expect((await resource.find({ userId: 'user_1' })).data.find((s) => s.name === 'Metadata Attack')).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('code review fixes: exhausted round cap suppresses onRedirect/auth_required, finishAuth preserves session on post-exchange 401, and malformed RPC inputResponses are rejected', async () => {
    const store = new MemoryStorageBackend();
    _setStorageInstanceForTesting(store);

    // 1. Exhausted round cap must NOT fire onRedirect or auth_required
    const redirects: string[] = [];
    const authEvents: unknown[] = [];
    await store.create({
      sessionId: 'sess_cap_gate',
      userId: 'user_1',
      serverId: 'srv_cap',
      serverUrl: 'https://mcp.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'auth_required',
      runtimeState: {
        authorizationRounds: {
          latest: 'write',
          byScope: { write: { rounds: 3, completed: true, at: Date.now() } },
        },
      },
    });

    const capClient = new McpClient({
      userId: 'user_1',
      sessionId: 'sess_cap_gate',
      serverId: 'srv_cap',
      serverUrl: 'https://mcp.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      sessionStore: store,
      serverOptions: (await store.get('user_1', 'sess_cap_gate'))?.serverOptions ?? undefined,
      onRedirect: (u) => redirects.push(u),
    });
    capClient.onConnectionEvent((e) => {
      if (e.type === 'auth_required') authEvents.push(e);
    });
    (capClient as any).client.connect = async () => {
      // Simulate SDK calling provider.redirectToAuthorization inside tryConnect() before throwing UnauthorizedError
      await capClient.oauthProvider!.redirectToAuthorization(
        new URL('https://as.example.com/authorize?state=s4.sess_cap_gate&scope=write'),
      );
      throw new SdkUnauthorizedError('Unauthorized');
    };

    await expect(capClient.connect()).rejects.toThrow(/Stopped to avoid an authorization loop/);
    expect(redirects).toEqual([]);
    expect(authEvents).toEqual([]);

    // 2. finishAuth() persists completed round and does NOT delete session if post-exchange tryConnect() fails
    await store.create({
      sessionId: 'sess_finish_fail',
      userId: 'user_1',
      serverId: 'srv_finish',
      serverUrl: 'https://mcp.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'auth_required',
      runtimeState: {
        authorizationRounds: {
          latest: 'read',
          byScope: { read: { rounds: 1, completed: false, at: Date.now() } },
          byState: { 'n1.sess_finish_fail': 'read' },
        },
      },
    });
    await store.patchCredentials('user_1', 'sess_finish_fail', {
      oauthState: {
        nonce: 'n1',
        sessionId: 'sess_finish_fail',
        serverId: 'srv_finish',
        createdAt: Date.now(),
      },
    });
    const finishClient = new McpClient({
      userId: 'user_1',
      sessionId: 'sess_finish_fail',
      serverId: 'srv_finish',
      serverUrl: 'https://mcp.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      sessionStore: store,
      serverOptions: (await store.get('user_1', 'sess_finish_fail'))?.serverOptions ?? undefined,
    });
    (finishClient as any).transport = {
      finishAuth: async () => {},
    };
    (finishClient as any).tryConnect = async () => {
      throw new SdkUnauthorizedError('Still 401 after exchange');
    };
    await expect(finishClient.finishAuth('code-1', 'n1.sess_finish_fail')).rejects.toThrow(/Still 401/);

    const surviving = await store.get('user_1', 'sess_finish_fail');
    expect(surviving).not.toBeNull();
    expect(surviving?.runtimeState?.authorizationRounds?.byScope.read.completed).toBe(true);

    // 3. Malformed untrusted RPC inputResponses / requestState / allowInputRequired are rejected cleanly
    const manager = new SSEConnectionManager({ userId: 'user_1' }, () => {});
    const dummyClient = new McpClient({
      userId: 'user_1',
      sessionId: 'sess_finish_fail',
      serverId: 'srv_finish',
      serverUrl: 'https://mcp.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      sessionStore: store,
    });
    (manager as any).clients.set('sess_finish_fail', dummyClient);

    const badNull = await manager.handleRequest({
      id: 'bad-1',
      method: 'callTool',
      params: {
        sessionId: 'sess_finish_fail',
        toolName: 'deploy',
        toolArgs: {},
        inputResponses: null as any,
      },
    });
    expect(badNull.error?.message).toContain('Invalid inputResponses');

    const badState = await manager.handleRequest({
      id: 'bad-2',
      method: 'callTool',
      params: {
        sessionId: 'sess_finish_fail',
        toolName: 'deploy',
        toolArgs: {},
        requestState: 123 as any,
      },
    });
    expect(badState.error?.message).toContain('Invalid requestState');

    const badAllow = await manager.handleRequest({
      id: 'bad-3',
      method: 'callTool',
      params: {
        sessionId: 'sess_finish_fail',
        toolName: 'deploy',
        toolArgs: {},
        allowInputRequired: 'yes' as any,
      },
    });
    expect(badAllow.error?.message).toContain('Invalid allowInputRequired');
    await manager.dispose({ terminateSession: false });
  });

  // -------------------------------------------------------------------------
  // 6. Stateless MCP 2026-07-28 input_required / elicitation round-trips
  // -------------------------------------------------------------------------

  test('stateless 2026-07-28 input_required works end-to-end across McpClient, ToolCallMiddleware, SSEConnectionManager, McpServersResource, and SSEClient', async () => {
    // Re-exports & browser-safe type guard
    expect(typeof withInputRequired).toBe('function');
    expect(typeof getSupportedElicitationModes).toBe('function');
    expect(typeof UrlElicitationRequiredError).toBe('function');
    expect(isInputRequiredResult({ resultType: 'input_required', requestState: 's1' })).toBe(true);
    expect(isInputRequiredResult({ content: [{ type: 'text', text: 'done' }] })).toBe(false);
    expect(isInputRequiredResult(null)).toBe(false);
    expect(isInputRequiredResult(['input_required'])).toBe(false);

    const store = new MemoryStorageBackend();
    _setStorageInstanceForTesting(store);
    await store.create({
      sessionId: 'sess_elicit',
      userId: 'user_1',
      serverId: 'srv_elicit',
      serverUrl: 'https://mcp.example.com/mcp',
      callbackUrl: 'https://app.example.com/callback',
      createdAt: Date.now(),
      status: 'active',
    });

    const recordedRequests: Array<{ request: any; options: any }> = [];
    const elicitationPrompt: InputRequiredResult = {
      resultType: 'input_required',
      requestState: 'opaque-state-round-1',
      inputRequests: {
        confirm_deploy: {
          method: 'elicitation/create',
          params: {
            mode: 'form',
            message: 'Confirm deployment to production?',
            requestedSchema: {
              type: 'object',
              properties: { confirmed: { type: 'boolean' } },
              required: ['confirmed'],
            },
          },
        },
      },
    };

    const createWiredClient = () => {
      const client = new McpClient({
        userId: 'user_1',
        sessionId: 'sess_elicit',
        serverId: 'srv_elicit',
        serverUrl: 'https://mcp.example.com/mcp',
        callbackUrl: 'https://app.example.com/callback',
        sessionStore: store,
        client: {
          capabilities: { elicitation: { form: {}, url: {} } },
          inputRequired: { autoFulfill: false },
        },
      });
      (client as any).client.request = async (req: any, opts?: any) => {
        recordedRequests.push({ request: req, options: opts });
        if (req.method === 'tools/call') {
          if (!req.params.inputResponses) {
            return elicitationPrompt;
          }
          return {
            content: [{ type: 'text', text: `deployed:${req.params.requestState}` }],
            isError: false,
          };
        }
        if (req.method === 'prompts/get') {
          return req.params.inputResponses
            ? { messages: [{ role: 'user', content: { type: 'text', text: 'prompt-ok' } }] }
            : elicitationPrompt;
        }
        if (req.method === 'resources/read') {
          return req.params.inputResponses
            ? { contents: [{ uri: req.params.uri, text: 'resource-ok' }] }
            : elicitationPrompt;
        }
        throw new Error(`Unexpected method ${req.method}`);
      };
      return client;
    };

    // Simulate Round 1 on serverless instance A via SSEConnectionManager
    const managerA = new SSEConnectionManager({ userId: 'user_1' }, () => {});
    (managerA as any).clients.set('sess_elicit', createWiredClient());

    const round1Rpc = await managerA.handleRequest({
      id: 'req-1',
      method: 'callTool',
      params: {
        sessionId: 'sess_elicit',
        toolName: 'deploy',
        toolArgs: { env: 'prod' },
        allowInputRequired: true,
      },
    });
    expect(round1Rpc.error).toBeUndefined();
    expect(isInputRequiredResult(round1Rpc.result)).toBe(true);
    if (!isInputRequiredResult(round1Rpc.result)) throw new Error('expected input_required');
    expect(round1Rpc.result.requestState).toBe('opaque-state-round-1');
    expect(round1Rpc.result.inputRequests?.confirm_deploy?.method).toBe('elicitation/create');
    expect(recordedRequests[0].options).toEqual({ allowInputRequired: true });
    await managerA.dispose({ terminateSession: false });

    // Simulate Round 2 on a brand-new serverless instance B with the user's answer
    const managerB = new SSEConnectionManager({ userId: 'user_1' }, () => {});
    (managerB as any).clients.set('sess_elicit', createWiredClient());

    const round2Rpc = await managerB.handleRequest({
      id: 'req-2',
      method: 'callTool',
      params: {
        sessionId: 'sess_elicit',
        toolName: 'deploy',
        toolArgs: { env: 'prod' },
        allowInputRequired: true,
        requestState: round1Rpc.result.requestState,
        inputResponses: {
          confirm_deploy: { action: 'accept', content: { confirmed: true } },
        },
      },
    });
    expect(round2Rpc.error).toBeUndefined();
    expect(isInputRequiredResult(round2Rpc.result)).toBe(false);
    expect((round2Rpc.result as any).content[0].text).toBe('deployed:opaque-state-round-1');
    expect(recordedRequests[1].request.params).toEqual({
      name: 'deploy',
      arguments: { env: 'prod' },
      requestState: 'opaque-state-round-1',
      inputResponses: {
        confirm_deploy: { action: 'accept', content: { confirmed: true } },
      },
    });

    // Verify prompts/get and resources/read also forward input_required options
    const promptRound1 = await managerB.handleRequest({
      id: 'req-3',
      method: 'getPrompt',
      params: { sessionId: 'sess_elicit', name: 'release_notes', allowInputRequired: true },
    });
    expect(isInputRequiredResult(promptRound1.result)).toBe(true);

    const resourceRound2 = await managerB.handleRequest({
      id: 'req-4',
      method: 'readResource',
      params: {
        sessionId: 'sess_elicit',
        uri: 'mcp://secret/config',
        allowInputRequired: true,
        requestState: 'opaque-state-round-1',
        inputResponses: { confirm_deploy: { action: 'accept', content: { confirmed: true } } },
      },
    });
    expect((resourceRound2.result as any).contents[0].text).toBe('resource-ok');
    await managerB.dispose({ terminateSession: false });

    // Verify SSEClient forwards allowInputRequired, requestState, and inputResponses in RPC payloads
    const sentRpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
    const sseClient = new SSEClient({ url: 'https://app.example.com/api/mcp' });
    (sseClient as any).sendRequest = async (method: string, params: Record<string, unknown>) => {
      sentRpcs.push({ method, params });
      return { ok: true };
    };

    await sseClient.callTool('sess_elicit', 'deploy', { env: 'prod' }, {
      allowInputRequired: true,
      requestState: 'st-1',
      inputResponses: { confirm_deploy: { action: 'accept', content: { confirmed: true } } },
    });
    await sseClient.getPrompt('sess_elicit', 'release_notes', { tag: 'v1' }, {
      allowInputRequired: true,
      requestState: 'st-2',
    });
    await sseClient.readResource('sess_elicit', 'mcp://doc/1', {
      allowInputRequired: true,
      requestState: 'st-3',
    });

    expect(sentRpcs).toEqual([
      {
        method: 'callTool',
        params: {
          sessionId: 'sess_elicit',
          toolName: 'deploy',
          toolArgs: { env: 'prod' },
          allowInputRequired: true,
          requestState: 'st-1',
          inputResponses: { confirm_deploy: { action: 'accept', content: { confirmed: true } } },
        },
      },
      {
        method: 'getPrompt',
        params: {
          sessionId: 'sess_elicit',
          name: 'release_notes',
          args: { tag: 'v1' },
          allowInputRequired: true,
          requestState: 'st-2',
        },
      },
      {
        method: 'readResource',
        params: {
          sessionId: 'sess_elicit',
          uri: 'mcp://doc/1',
          allowInputRequired: true,
          requestState: 'st-3',
        },
      },
    ]);

    // Verify McpServersResource forwards input_required options cleanly
    const resource = new McpServersResource({ storage: store });
    (resource as any).clientPool.set('user_1:sess_elicit', createWiredClient());
    const resRound1 = await resource.callTool({
      userId: 'user_1',
      serverId: 'srv_elicit',
      toolName: 'deploy',
      args: { env: 'prod' },
      allowInputRequired: true,
    });
    expect(isInputRequiredResult(resRound1)).toBe(true);
  });

  test('AIAdapter forwards allowInputRequired option and annotates _meta routing context', async () => {
    const calls: Array<{ name: string; args: unknown; options?: unknown }> = [];
    const inputRequiredPayload: InputRequiredResult = {
      resultType: 'input_required',
      inputRequests: {
        token: {
          method: 'elicitation/create',
          params: {
            mode: 'form',
            message: 'Enter token',
            requestedSchema: { type: 'object', properties: { value: { type: 'string' } } },
          },
        },
      },
      requestState: 'state-ai-1',
    };

    const fakeClient: any = {
      session: { sessionId: 'sess_ai_1', serverId: 'srv_ai', serverName: 'AI Server' },
      isConnected: () => true,
      listTools: async () => ({
        tools: [
          {
            name: 'deploy',
            description: 'Deploy release',
            inputSchema: { type: 'object', properties: { env: { type: 'string' } } },
          },
        ],
      }),
      callTool: async (name: string, args: unknown, options?: unknown) => {
        calls.push({ name, args, options });
        return options && (options as any).allowInputRequired ? inputRequiredPayload : { ok: true };
      },
    };

    // Default behavior omits options argument
    const defaultTools = await AIAdapter.getTools(fakeClient, { deferLoading: true });
    const defaultOutput = await (defaultTools.deploy as any).execute({ env: 'staging' });
    expect(calls[0]).toEqual({ name: 'deploy', args: { env: 'staging' }, options: undefined });
    expect(defaultOutput).toEqual({ ok: true });

    // Opt-in forwards { allowInputRequired: true } and tags _meta with session/tool routing context
    const elicitTools = await AIAdapter.getTools(fakeClient, {
      deferLoading: true,
      allowInputRequired: true,
    });
    const elicitOutput = await (elicitTools.deploy as any).execute({ env: 'prod' });
    expect(calls[1]).toEqual({
      name: 'deploy',
      args: { env: 'prod' },
      options: { allowInputRequired: true },
    });
    expect(isInputRequiredResult(elicitOutput)).toBe(true);
    expect(elicitOutput._meta).toEqual({
      sessionId: 'sess_ai_1',
      serverId: 'srv_ai',
      toolName: 'deploy',
    });

    // Also verify ToolRouter direct calls and mcp_execute_tool preserve InputRequiredResult + _meta
    const router = new ToolRouter(fakeClient, { maxTools: 0 });
    const routedTools = await AIAdapter.getTools(fakeClient, {
      toolRouter: router,
      allowInputRequired: true,
    });
    const proxyOutput = await (routedTools.mcp_execute_tool as any).execute({
      toolName: 'deploy',
      args: { env: 'canary' },
    });
    expect(calls[2]).toEqual({
      name: 'deploy',
      args: { env: 'canary' },
      options: { allowInputRequired: true },
    });
    expect(isInputRequiredResult(proxyOutput)).toBe(true);
    expect(proxyOutput._meta).toEqual({
      sessionId: 'sess_ai_1',
      serverId: 'srv_ai',
      toolName: 'deploy',
    });
  });

  test('McpServersResource.create returns auth_required with authorizationUrl when auth is omitted (auto OAuth)', async () => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/.well-known/oauth-protected-resource/mcp' || url.pathname === '/.well-known/oauth-protected-resource') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            resource: `http://127.0.0.1:${port}/mcp`,
            authorization_servers: [`http://127.0.0.1:${port}`],
            scopes_supported: ['openid', 'offline_access'],
            bearer_methods_supported: ['header'],
          }),
        );
        return;
      }
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            issuer: `http://127.0.0.1:${port}`,
            authorization_endpoint: `http://127.0.0.1:${port}/authorize`,
            token_endpoint: `http://127.0.0.1:${port}/token`,
            registration_endpoint: `http://127.0.0.1:${port}/register`,
            response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'],
          }),
        );
        return;
      }
      if (url.pathname === '/register' && req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            client_id: 'dyn-client-1',
            redirect_uris: ['https://mcp.linkos.in/oauth/mcp-callback'],
          }),
        );
        return;
      }
      if (url.pathname === '/mcp') {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': `Bearer resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource"`,
        });
        res.end(JSON.stringify({ error: 'invalid_token' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const storage = new MemoryStorageBackend();
      const resource = new McpServersResource({ storage });
      const created = await resource.create({
        userId: 'user-auto-oauth',
        name: 'Auto OAuth Server',
        url: `http://127.0.0.1:${port}/mcp`,
        callbackUrl: 'https://mcp.linkos.in/oauth/mcp-callback',
      });

      expect(created.status.state).toBe('auth_required');
      if (created.status.state !== 'auth_required') {
        throw new Error('Expected auth_required status');
      }
      expect(created.status.authorizationUrl).toContain(`http://127.0.0.1:${port}/authorize`);
      expect(created.status.authorizationUrl).toContain('state=');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
