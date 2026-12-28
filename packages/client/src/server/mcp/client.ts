import { Client, StreamableHTTPClientTransport, SSEClientTransport, UnauthorizedError as SDKUnauthorizedError, ProtocolError, SdkHttpError, ListToolsResult, CallToolRequest, CallToolResult, ListPromptsResult, GetPromptRequest, GetPromptResult, ListResourcesResult, ListResourceTemplatesResult, ReadResourceRequest, ReadResourceResult } from "@modelcontextprotocol/client";
import type { Tool, Prompt, Resource, ResourceTemplateType, Implementation, OAuthTokens, StoredOAuthTokens, OAuthClientProvider, StoredOAuthClientInformation, OAuthClientInformationMixed, ClientOptions, ClientExtension, DiscoverResult, PriorDiscovery, ListChangedHandlers, McpSubscription, ProtocolEra, SdkLogger, RequestOptions, CacheableRequestOptions, InputRequiredResult, EmptyResult } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import type { Skill, SkillListing, SkillFile, SkillCacheScope, DirectoryResource, SkillsClientOptions } from "@modelcontextprotocol/client/ext/skills";
import { nanoid } from 'nanoid';
import { StorageOAuthClientProvider, type AgentsOAuthProvider, type DpopProviderOption } from './storage-oauth-provider.js';
import { AuthorizationTurns, type TransportFetch } from './authorization-turns.js';
import {
  type AuthorizationRounds,
  authorizationExhaustedMessage,
  completeAuthorizationRound,
  parseAuthorizationRounds,
  requestedScope,
  startAuthorizationRound,
  stateOfAuthUrl,
} from './authorization-rounds.js';
import {
  DEFAULT_MCP_URL_POLICY,
  type UrlPolicy,
  assertAllowedUrl,
  fetchWithinUrlPolicy,
  validateUrlPolicy,
} from './url-policy.js';
import {
  composeMiddleware,
  getHookMiddlewares,
  type ListToolsContext,
  type McpMiddleware,
  type ToolCallContext,
} from './middleware.js';
import { isTransportNotImplemented } from './errors.js';
import { Emitter, type McpConnectionEvent, type McpObservabilityEvent, type McpConnectionState } from '../../shared/events.js';
import { UnauthorizedError } from '../../shared/errors.js';
import { sessions } from '../storage/index.js';
import {
  isInputRequiredResult,
  validateInputRequiredOptions,
  type BaseClient,
  type BaseClientProvider,
  type InputRequiredCallOptions,
  type SessionInfo,
} from '../../shared/types.js';
import { McpManager } from './manager.js';
import type { Session, SessionStatus, SessionStore, StoredMcpSdkClientOptions, StoredMcpTransportOptions, StoredMcpServerOptions } from '../storage/types.js';
import {
  MCP_CLIENT_NAME,
  MCP_CLIENT_VERSION,
} from '../../shared/constants.js';
/**
 * Supported MCP transport types
 */
export type TransportType = 'sse' | 'streamable-http';

export type McpSdkClientOptions = Pick<
  ClientOptions,
  | 'capabilities'
  | 'versionNegotiation'
  | 'inputRequired'
  | 'supportedProtocolVersions'
  | 'enforceStrictCapabilities'
  | 'listChanged'
  | 'listMaxPages'
  | 'responseCacheStore'
  | 'cachePartition'
  | 'defaultCacheTtlMs'
  | 'openTelemetry'
  | 'logger'
  | 'extensions'
>;

export function normalizeMcpSdkClientOptions(options?: McpSdkClientOptions): McpSdkClientOptions {
  return {
    ...options,
    versionNegotiation: {
      mode: 'auto',
      ...options?.versionNegotiation,
    },
  };
}
export function toStoredMcpSdkClientOptions(options?: McpSdkClientOptions): StoredMcpSdkClientOptions | undefined {
  if (!options) return undefined;
  const stored: StoredMcpSdkClientOptions = {
    capabilities: options.capabilities,
    versionNegotiation: options.versionNegotiation,
    inputRequired: options.inputRequired,
    supportedProtocolVersions: options.supportedProtocolVersions,
    enforceStrictCapabilities: options.enforceStrictCapabilities,
    listMaxPages: options.listMaxPages,
    cachePartition: options.cachePartition,
    defaultCacheTtlMs: options.defaultCacheTtlMs,
    openTelemetry: options.openTelemetry,
  };

  const entries = Object.entries(stored).filter(([, value]) => value !== undefined);
  return entries.length > 0 ? (Object.fromEntries(entries) as StoredMcpSdkClientOptions) : undefined;
}

function mergeClientExtensions(
  persisted?: readonly ClientExtension[],
  override?: readonly ClientExtension[],
): readonly ClientExtension[] | undefined {
  if (!persisted?.length && !override?.length) return undefined;
  const byId = new Map<string, ClientExtension>();
  for (const ext of persisted ?? []) {
    byId.set(ext.id, ext);
  }
  for (const ext of override ?? []) {
    byId.set(ext.id, ext);
  }
  return Array.from(byId.values());
}

export function mergeMcpSdkClientOptions(
  persisted?: McpSdkClientOptions | StoredMcpSdkClientOptions | null,
  override?: McpSdkClientOptions,
): McpSdkClientOptions | undefined {
  if (!persisted && !override) return undefined;

  const persistedExtensions = 'extensions' in (persisted ?? {})
    ? (persisted as McpSdkClientOptions).extensions
    : undefined;
  const mergedExtensions = mergeClientExtensions(persistedExtensions, override?.extensions);
  const installedIds = new Set((mergedExtensions ?? []).map((ext) => ext.id));

  const rawCapabilityExtensions = {
    ...persisted?.capabilities?.extensions,
    ...override?.capabilities?.extensions,
  };
  // SDK v2.5 throws if an installed ClientExtension id also appears in capabilities.extensions.
  const filteredCapabilityExtensions = Object.fromEntries(
    Object.entries(rawCapabilityExtensions).filter(([id]) => !installedIds.has(id))
  );

  const capabilities = persisted?.capabilities || override?.capabilities
    ? {
      ...persisted?.capabilities,
      ...override?.capabilities,
    }
    : undefined;

  if (capabilities) {
    if (Object.keys(filteredCapabilityExtensions).length > 0) {
      capabilities.extensions = filteredCapabilityExtensions;
    } else if ('extensions' in capabilities) {
      delete capabilities.extensions;
    }
  }

  return {
    ...persisted,
    ...override,
    ...(mergedExtensions ? { extensions: mergedExtensions } : {}),
    versionNegotiation: persisted?.versionNegotiation || override?.versionNegotiation
      ? {
        ...persisted?.versionNegotiation,
        ...override?.versionNegotiation,
      }
      : undefined,
    capabilities,
  };
}

/**
 * Single server entry for `new McpClient({ userId, mcpServers: { ... } })`.
 */
export interface McpServerConfig {
  url: string;
  serverId?: string;
  serverName?: string;
  callbackUrl?: string;
  headers?: Record<string, string>;
  transport?: StoredMcpTransportOptions;
  metadata?: Record<string, string>;
}

/**
 * Configuration options for creating an `McpClient` instance.
 */
export interface MCPOAuthClientOptions {
  serverUrl?: string;
  serverName?: string;
  callbackUrl?: string;
  onRedirect?: (url: string) => void;
  userId: string;
  serverId?: string; /** Optional - loaded from session if not provided */
  sessionId?: string; /** Required for single-server mode; omit for multi-server mode */
  transport?: StoredMcpTransportOptions | null;
  headers?: Record<string, string>;
  /** OAuth Client Metadata (optional - user application info) */
  clientName?: string;
  clientUri?: string;
  logoUri?: string;
  policyUri?: string;
  clientMetadataUrl?: string;
  /**
   * Unified MCP SDK logger forwarded to both the SDK `Client` and OAuth provider
   * (`sdkLogger`). Defaults to SDK `console` output when omitted.
   */
  logger?: SdkLogger;
  /** Omit `prompt=consent` for `offline_access` (e.g., Microsoft Entra ID AADSTS90095). */
  skipOfflineAccessConsentPrompt?: boolean;
  /** Opt-in scope hook for refresh-token requests (e.g., Microsoft Entra ID AADSTS90009). */
  scopeForRefresh?: (tokens: StoredOAuthTokens) => string | undefined | Promise<string | undefined>;
  /** Opt-in DPoP (RFC 9449 / SEP-1932) session or factory for sender-constrained tokens. */
  dpop?: DpopProviderOption;
  clientInformation?: StoredOAuthClientInformation | OAuthClientInformationMixed;
  /**
   * Credentials already loaded by the caller (e.g. via get({includeCredentials: true})).
   * When provided, the StorageOAuthClientProvider uses these cached values to
   * skip redundant DB reads for tokens() calls during reconnection.
   */
  cachedCredentials?: { tokens?: OAuthTokens };
  /**
   * Existing persisted session snapshot, when the caller has already loaded
   * it from storage (e.g. `SSEConnectionManager`, `McpManager`, `McpServersResource`).
   *
   * When provided, skips the redundant session-existence lookup in `ensureSession()`
   * and seeds `_persistedStatus` from `session.status`. Fresh storage reads are still
   * used on operations that require up-to-date state (e.g. middleware contexts on
   * `callTool()` / `listTools()`).
   */
  session?: Session;
  /**
   * Custom session store override. When provided, all storage operations
   * (get/create/update/delete) use this store instead of the default global.
   * Used for wrapping with DB observability or other decorators.
   */
  sessionStore?: SessionStore;
  /**
   * Custom OAuthClientProvider override.
   */
  oauthProvider?: OAuthClientProvider;
  /** MCP SDK v2 client options forwarded to @modelcontextprotocol/client. */
  client?: McpSdkClientOptions;
  /** Persisted server options (client, transport, and discovery metadata) loaded from session storage. */
  serverOptions?: StoredMcpServerOptions | null;
  /** Persisted server/discover result used for v2 restore optimization. */
  discoverResult?: DiscoverResult | null;
  /**
   * Optional cached era verdict (`modern` or `legacy`) forwarded to `Client.connect({ prior })`.
   * Note: per the MCP SDK contract, hosts are responsible for expiring persisted `{ kind: 'legacy' }`
   * verdicts because a stale legacy verdict will not re-probe if the server later upgrades to 2026-07-28.
   */
  priorDiscovery?: PriorDiscovery | null;
  /**
   * Outbound URL / SSRF policy enforced on the server URL and every redirect hop.
   * Defaults to {@link DEFAULT_MCP_URL_POLICY} (blocks private/internal/metadata hosts, allows loopback).
   * Pass a custom {@link UrlPolicy} (e.g. `{ allowPrivateHosts: true }`) or `false` to disable.
   */
  urlPolicy?: UrlPolicy | false;
  /**
   * Composable hook-based middlewares applied to `McpClient` operations
   * (`onCallTool`, `onListTools`).
   */
  middlewares?: readonly McpMiddleware[];
  /**
   * Maximum completed OAuth / step-up authorization rounds allowed per scope set within
   * the sliding window before failing to break infinite auth loops.
   * @default 3
   */
  maxAuthorizationRounds?: number;
  /**
   * When `true`, clears any persisted `authorizationRounds` budget for this client
   * (used on explicit user reconnect while preserving `serverOptions` as the diff baseline).
   */
  resetAuthorizationRounds?: boolean;
  /**
   * Arbitrary caller-supplied key-value pairs stored alongside the session.
   * The library stores this opaquely and never reads or interprets it.
   * Use it to attach your own reference IDs (e.g. a catalog server ID, tenant ID, etc.).
   */
  metadata?: Record<string, string>;

  // -------------------------------------------------------------------------
  // Multi-server mode options
  // -------------------------------------------------------------------------

  /**
   * Optional multi-server config map (same shape as Claude Desktop / Cursor).
   * When provided, `McpClient` connects to each configured server and aggregates
   * tools/calls across them.
   */
  mcpServers?: Record<string, McpServerConfig>;
  /** Connection timeout in ms for multi-server mode. */
  timeout?: number;
  /** Maximum retry attempts for multi-server mode. */
  maxRetries?: number;
  /** Delay between retries in ms for multi-server mode. */
  retryDelay?: number;
  /** Called when a managed session connects in multi-server mode. */
  onSessionConnected?: (sessionId: string, client: McpClient) => void;
  /** Called when a managed session is evicted in multi-server mode. */
  onSessionEvicted?: (sessionId: string) => void;
  /** Called when a managed session fails in multi-server mode. */
  onSessionFailed?: (sessionId: string, error: unknown) => void;
  /** Called when a managed session emits a list_changed event in multi-server mode. */
  onListChanged?: (sessionId: string, event: McpListChangedEvent) => void;
  /** Called for observability events (DB reads/writes, lifecycle, errors) in multi-server mode. */
  onObservabilityEvent?: (event: McpObservabilityEvent) => void;
}

export type McpClientOptions = MCPOAuthClientOptions;

export type McpListType = 'tools' | 'prompts' | 'resources';

export interface McpListChangedEvent {
  listType: McpListType;
  error: Error | null;
}

/**
 * MCP client with OAuth 2.1 (PKCE & DCR) lifecycle support.
 * Handles SSE and Streamable HTTP transports, session durability,
 * automatic token refresh, and real-time observability.
 *
 * @example
 * ```ts
 * const client = new McpClient({
 *   serverUrl: "https://mcp.tavily.com/mcp",
 *   userId: "user_123",
 *   sessionId: "sess_tavily",
 * });
 * await client.connect();
 * const { tools } = await client.listTools();
 * ```
 */
export class McpClient implements BaseClient, BaseClientProvider {
  private client: Client;
  public oauthProvider: OAuthClientProvider | null = null;
  private transport: StreamableHTTPClientTransport | SSEClientTransport | null = null;
  private config!: MCPOAuthClientOptions & { sessionId: string };
  private createdAt?: number;
  private _serverInfo: Implementation | undefined;
  private _negotiatedProtocolVersion: string | undefined;
  private _protocolEra: ProtocolEra | undefined;
  private _discoverResult: DiscoverResult | undefined;
  private _transportSessionId: string | undefined;
  private _authorizationRounds: AuthorizationRounds | undefined;
  private readonly _authorizationTurns = new AuthorizationTurns();
  private _inConnect = false;
  private _recoveryPromise: Promise<void> | null = null;
  private _restoredListSubscription: McpSubscription | undefined;
  private _persistedStatus: SessionStatus | undefined;
  private _store!: SessionStore;
  private readonly middlewares: readonly McpMiddleware[];
  private readonly manager: McpManager | null = null;

  /** Event emitters for connection lifecycle */
  private readonly _onConnectionEvent = new Emitter<McpConnectionEvent>();
  public readonly onConnectionEvent = this._onConnectionEvent.event;

  private readonly _onListChanged = new Emitter<McpListChangedEvent>();
  public readonly onListChanged = this._onListChanged.event;

  private readonly _onObservabilityEvent = new Emitter<McpObservabilityEvent>();
  public readonly onObservabilityEvent = this._onObservabilityEvent.event;

  private currentState: McpConnectionState = 'DISCONNECTED';

  private _capabilityErrorHandler<T>(empty: T, _methodName?: string): (error: unknown) => T {
    return (error: unknown): T => {
      if (error instanceof ProtocolError && error.code === -32601) {
        return empty;
      }
      throw error;
    };
  }

  /**
   * Creates a new MCP client instance
   * Can be initialized with minimal options (userId + sessionId) for session restoration
   * @param options - Client configuration options
   */
  constructor(options: MCPOAuthClientOptions) {
    if (options.urlPolicy && typeof options.urlPolicy === 'object') {
      validateUrlPolicy(options.urlPolicy);
    }
    const hasSingleTarget = Boolean(options.sessionId || options.serverUrl || options.session);
    const shouldAggregate = Boolean(options.mcpServers) || !hasSingleTarget;
    this.config = {
      ...options,
      sessionId: options.sessionId ?? '',
      client: mergeMcpSdkClientOptions(options.serverOptions?.client, options.client),
    };
    this._persistedStatus = options.session?.status;
    this._transportSessionId = options.transport?.sessionId ?? options.serverOptions?.transport?.sessionId;
    this._authorizationRounds = options.resetAuthorizationRounds
      ? undefined
      : parseAuthorizationRounds(options.serverOptions?.authorizationRounds);
    this._store = options.sessionStore ?? sessions;
    if (options.oauthProvider) {
      this.oauthProvider = options.oauthProvider;
    }

    this.middlewares = options.middlewares ?? [];
    if (shouldAggregate) {
      this.manager = this.createManager(options.mcpServers);
    }
    this.client = this.createSdkClient();
  }

  private createManager(mcpServers?: Record<string, McpServerConfig>): McpManager {
    const sessionProvider = mcpServers
      ? async (): Promise<Session[]> => {
          const now = Date.now();
          return Object.entries(mcpServers).map(([name, serverConfig]) => {
            const serverId = serverConfig.serverId ?? name;
            return {
              sessionId: `sess_${serverId}_${nanoid(8)}`,
              userId: this.config.userId,
              serverId,
              serverName: serverConfig.serverName ?? name,
              serverUrl: serverConfig.url,
              callbackUrl:
                serverConfig.callbackUrl ??
                this.config.callbackUrl ??
                'http://localhost/oauth/callback',
              headers: serverConfig.headers,
              serverOptions: serverConfig.transport
                ? { transport: serverConfig.transport }
                : undefined,
              metadata: serverConfig.metadata,
              status: 'active',
              enabled: true,
              createdAt: now,
              updatedAt: now,
            };
          });
        }
      : undefined;

    return new McpManager(this.config.userId, {
      ...(this.config.timeout !== undefined ? { timeout: this.config.timeout } : {}),
      ...(this.config.maxRetries !== undefined ? { maxRetries: this.config.maxRetries } : {}),
      ...(this.config.retryDelay !== undefined ? { retryDelay: this.config.retryDelay } : {}),
      ...(sessionProvider ? { sessionProvider } : {}),
      sessionStore: this._store,
      onSessionConnected: this.config.onSessionConnected,
      onSessionEvicted: this.config.onSessionEvicted,
      onSessionFailed: this.config.onSessionFailed,
      onListChanged: this.config.onListChanged,
      onObservabilityEvent: this.config.onObservabilityEvent,
      client: this.config.client,
      logger: this.config.logger,
      scopeForRefresh: this.config.scopeForRefresh,
      dpop: this.config.dpop,
      urlPolicy: this.config.urlPolicy,
      middlewares: this.middlewares,
    });
  }

  private createListChangedHandlers(
    configured?: ListChangedHandlers,
  ): ListChangedHandlers {
    return {
      tools: {
        ...configured?.tools,
        onChanged: (error, tools) => {
          if (!error && tools) this.cachedTools = tools;
          this._onListChanged.fire({ listType: 'tools', error });
          configured?.tools?.onChanged(error, tools);
        },
      },
      prompts: {
        ...configured?.prompts,
        onChanged: (error, prompts) => {
          if (!error && prompts) this.cachedPrompts = prompts;
          this._onListChanged.fire({ listType: 'prompts', error });
          configured?.prompts?.onChanged(error, prompts);
        },
      },
      resources: {
        ...configured?.resources,
        onChanged: (error, resources) => {
          if (!error && resources) this.cachedResources = resources;
          // MCP uses the resources list-change notification for both concrete
          // resources and resource templates.
          this.cachedResourceTemplates = null;
          this._onListChanged.fire({ listType: 'resources', error });
          configured?.resources?.onChanged(error, resources);
        },
      },
    };
  }

  private getResolvedLogger(): SdkLogger | undefined {
    return this.config.client?.logger ?? this.config.logger;
  }

  private createSdkClient(): Client {
    const options = normalizeMcpSdkClientOptions(this.config.client);
    const resolvedLogger = this.getResolvedLogger();

    return new Client(
      {
        name: MCP_CLIENT_NAME,
        version: MCP_CLIENT_VERSION,
      },
      {
        ...options,
        ...(resolvedLogger ? { logger: resolvedLogger } : {}),
        listChanged: this.createListChangedHandlers(options.listChanged),
      },
    );
  }

  private captureConnectionMetadata(): void {
    this._serverInfo = this.client.getServerVersion();
    this._negotiatedProtocolVersion =
      this.client.getNegotiatedProtocolVersion() ??
      (this.transport instanceof StreamableHTTPClientTransport ? this.transport.protocolVersion : undefined);
    this._protocolEra = this.client.getProtocolEra();
    this._discoverResult = this.client.getDiscoverResult();
    if (this.transport instanceof StreamableHTTPClientTransport && this.transport.sessionId) {
      this._transportSessionId = this.transport.sessionId;
    }
  }

  private getEffectiveUrlPolicy(): UrlPolicy | undefined {
    if (this.config.urlPolicy === false) return undefined;
    return this.config.urlPolicy ?? DEFAULT_MCP_URL_POLICY;
  }

  private isResumedStreamableHttpSession(): boolean {
    return (
      this.transport instanceof StreamableHTTPClientTransport &&
      typeof this.transport.sessionId === 'string' &&
      this.transport.sessionId.length > 0
    );
  }

  private isStaleSessionError(error: unknown, requireActiveSession = false): boolean {
    if (error instanceof Error && error.message.includes('MCP_SESSION_EXPIRED')) {
      return true;
    }
    if (error instanceof SdkHttpError && error.status === 404) {
      return !requireActiveSession || this.isResumedStreamableHttpSession();
    }
    return false;
  }

  private clearPersistedTransportSession(): void {
    this._transportSessionId = undefined;
    this._discoverResult = undefined;
    this.config.discoverResult = undefined;
    if (this.config.transport && 'sessionId' in this.config.transport) {
      const { sessionId: _dropped, ...rest } = this.config.transport;
      this.config.transport = rest;
    }
    if (this.config.serverOptions) {
      const nextTransport = this.config.serverOptions.transport
        ? (() => {
            const { sessionId: _dropped, ...rest } = this.config.serverOptions!.transport!;
            return rest;
          })()
        : undefined;
      this.config.serverOptions = {
        ...this.config.serverOptions,
        ...(nextTransport ? { transport: nextTransport } : {}),
        discoverResult: undefined,
      };
    }
  }

  private getConfiguredTransportType(): TransportType {
    return (this.config.transport?.type ?? this.config.serverOptions?.transport?.type ?? 'streamable-http') as TransportType;
  }

  private getStoredServerOptions(): StoredMcpServerOptions {
    const redirectPolicy =
      this.config.transport?.redirectPolicy ?? this.config.serverOptions?.transport?.redirectPolicy;
    const onInsufficientScope =
      this.config.transport?.onInsufficientScope ?? this.config.serverOptions?.transport?.onInsufficientScope;
    const maxStepUpRetries =
      this.config.transport?.maxStepUpRetries ?? this.config.serverOptions?.transport?.maxStepUpRetries;
    const skipOfflineAccessConsentPrompt =
      this.config.skipOfflineAccessConsentPrompt ?? this.config.serverOptions?.skipOfflineAccessConsentPrompt;
    const discoverResult =
      this._discoverResult ?? this.config.discoverResult ?? this.config.serverOptions?.discoverResult ?? undefined;
    const protocolVersion =
      this._negotiatedProtocolVersion ??
      this.config.transport?.protocolVersion ??
      this.config.serverOptions?.transport?.protocolVersion;
    const rawSessionId =
      this._transportSessionId ??
      this.config.transport?.sessionId ??
      this.config.serverOptions?.transport?.sessionId;
    // Persist transport.sessionId only when discoverResult is present (modern 2026-07-28 era).
    // On legacy (pre-2026-07-28) Streamable HTTP servers, resuming a sessionId causes SDK v2.5
    // Client.connect() to skip initialize(), leaving serverCapabilities empty so listTools() returns [].
    const sessionId =
      rawSessionId && protocolVersion && discoverResult
        ? rawSessionId
        : undefined;
    const rawPriorDiscovery = this.config.priorDiscovery ?? this.config.serverOptions?.priorDiscovery ?? undefined;
    // Never retain a stale legacy priorDiscovery after a successful modern discoverResult is captured.
    const priorDiscovery = this._discoverResult
      ? undefined
      : rawPriorDiscovery;
    const baseTransport = { ...(this.config.transport ?? {}) };
    delete baseTransport.sessionId;
    return {
      client: toStoredMcpSdkClientOptions(this.config.client),
      transport: {
        ...baseTransport,
        type: this.getConfiguredTransportType(),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(protocolVersion !== undefined ? { protocolVersion } : {}),
        ...(redirectPolicy !== undefined ? { redirectPolicy } : {}),
        ...(onInsufficientScope !== undefined ? { onInsufficientScope } : {}),
        ...(maxStepUpRetries !== undefined ? { maxStepUpRetries } : {}),
      },
      discoverResult,
      ...(priorDiscovery !== undefined ? { priorDiscovery } : {}),
      clientMetadataUrl: this.config.clientMetadataUrl ?? this.config.serverOptions?.clientMetadataUrl ?? undefined,
      ...(skipOfflineAccessConsentPrompt !== undefined ? { skipOfflineAccessConsentPrompt } : {}),
      ...(this._authorizationRounds !== undefined ? { authorizationRounds: this._authorizationRounds } : {}),
    };
  }
  private getConnectOptions(): { prior: PriorDiscovery } | undefined {
    // Explicit caller-supplied options take precedence over persisted serverOptions.
    if (this.config.priorDiscovery) {
      return { prior: this.config.priorDiscovery };
    }
    if (this.config.discoverResult) {
      return { prior: { kind: 'modern', discover: this.config.discoverResult } };
    }
    if (this.config.serverOptions?.priorDiscovery) {
      return { prior: this.config.serverOptions.priorDiscovery };
    }
    if (this.config.serverOptions?.discoverResult) {
      return { prior: { kind: 'modern', discover: this.config.serverOptions.discoverResult } };
    }
    return undefined;
  }

  private async openRestoredListSubscription(): Promise<void> {
    const capabilities = this.client.getServerCapabilities();
    const filter = {
      ...(capabilities?.tools?.listChanged && { toolsListChanged: true }),
      ...(capabilities?.prompts?.listChanged && { promptsListChanged: true }),
      ...(capabilities?.resources?.listChanged && { resourcesListChanged: true }),
    };
    if (Object.keys(filter).length === 0) return;

    try {
      this._restoredListSubscription = await this.client.listen(filter);
    } catch (error) {
      this.client.onerror?.(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  private async closeRestoredListSubscription(): Promise<void> {
    const subscription = this._restoredListSubscription;
    this._restoredListSubscription = undefined;
    await subscription?.close().catch(() => { });
  }

  /** Shared session-shaped data for ensureSession and saveSession */
  private get storageSession() {
    return {
      sessionId: this.config.sessionId,
      userId: this.config.userId,
      serverId: this.config.serverId!,
      serverName: this.config.serverName,
      serverUrl: this.config.serverUrl!,
      callbackUrl: this.config.callbackUrl!,
      serverOptions: this.getStoredServerOptions(),
      headers: this.config.headers,
      createdAt: this.createdAt ?? Date.now(),
      updatedAt: Date.now(),
      metadata: this.config.metadata,
    };
  }

  /**
   * Emit a connection state change event
   * @private
   */
  private emitStateChange(newState: McpConnectionState): void {
    const previousState = this.currentState;
    this.currentState = newState;

    if (!this.config.serverId) return;

    this._onConnectionEvent.fire({
      type: 'state_changed',
      sessionId: this.config.sessionId,
      serverId: this.config.serverId,
      serverName: this.config.serverName || this.config.serverId,
      serverUrl: this.config.serverUrl || '',
      createdAt: this.createdAt,
      state: newState,
      previousState,
      timestamp: Date.now(),
    });

    this._onObservabilityEvent.fire({
      type: 'mcp:client:state_change',
      level: 'info',
      message: `Connection state: ${previousState} → ${newState}`,
      displayMessage: `State changed to ${newState}`,
      sessionId: this.config.sessionId,
      serverId: this.config.serverId,
      payload: { previousState, newState },
      timestamp: Date.now(),
      id: nanoid(),
    });
  }

  /**
   * Emit an error event
   * @private
   */
  private emitError(error: string, errorType: 'connection' | 'auth' | 'validation' | 'unknown' = 'unknown'): void {
    if (!this.config.serverId) return;

    this._onConnectionEvent.fire({
      type: 'error',
      sessionId: this.config.sessionId,
      serverId: this.config.serverId,
      error,
      errorType,
      timestamp: Date.now(),
    });

    this._onObservabilityEvent.fire({
      type: 'mcp:client:error',
      level: 'error',
      message: error,
      displayMessage: error,
      sessionId: this.config.sessionId,
      serverId: this.config.serverId,
      payload: { errorType, error },
      timestamp: Date.now(),
      id: nanoid(),
    });
  }

  /**
   * Emit a progress event
   * @private
   */
  private emitProgress(message: string): void {
    if (!this.config.serverId) return;

    this._onConnectionEvent.fire({
      type: 'progress',
      sessionId: this.config.sessionId,
      serverId: this.config.serverId,
      message,
      timestamp: Date.now(),
    });
  }

  /**
   * Get current connection state
   */
  getConnectionState(): McpConnectionState {
    return this.currentState;
  }

  /**
   * Helper to create a transport instance
   * @param type - The transport type to create
   * @returns Configured transport instance
   * @private
   */
  private getTransport(type: TransportType): StreamableHTTPClientTransport | SSEClientTransport {
    if (!this.config.serverUrl) {
      throw new Error('Server URL is required to create transport');
    }

    const urlPolicy = this.getEffectiveUrlPolicy();
    const baseUrl = urlPolicy
      ? assertAllowedUrl(this.config.serverUrl, urlPolicy)
      : new URL(this.config.serverUrl);

    const hasAuthorizationHeader = Object.keys(this.config.headers || {})
      .some((key) => key.toLowerCase() === 'authorization');
    const redirectPolicy =
      this.config.transport?.redirectPolicy ?? this.config.serverOptions?.transport?.redirectPolicy;
    const onInsufficientScope =
      this.config.transport?.onInsufficientScope ?? this.config.serverOptions?.transport?.onInsufficientScope;
    const maxStepUpRetries =
      this.config.transport?.maxStepUpRetries ?? this.config.serverOptions?.transport?.maxStepUpRetries;
    const protocolVersion =
      this._negotiatedProtocolVersion ??
      this.config.transport?.protocolVersion ??
      this.config.serverOptions?.transport?.protocolVersion;
    const discoverResult =
      this._discoverResult ??
      this.config.discoverResult ??
      this.config.serverOptions?.discoverResult;
    const rawSessionId =
      this._transportSessionId ??
      this.config.transport?.sessionId ??
      this.config.serverOptions?.transport?.sessionId;
    const explicitLegacySessionId = Boolean(this.config.transport?.sessionId);
    const resumedSessionId =
      type === 'streamable-http' &&
      rawSessionId &&
      protocolVersion &&
      (discoverResult !== undefined || (protocolVersion !== '2026-07-28' && explicitLegacySessionId))
        ? rawSessionId
        : undefined;

    /**
     * Custom fetch implementation to handle connection timeouts and stale session detection,
     * layered with hop-by-hop SSRF URL policy and concurrent 401 token tracking.
     */
    const timedFetch: TransportFetch = async (url: string | URL, init?: RequestInit) => {
      const timeout = 30000;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeout);
      const signal = init?.signal
        ? // @ts-ignore: AbortSignal.any is available in Node 20+
          (AbortSignal.any ? AbortSignal.any([init.signal, controller.signal]) : controller.signal)
        : controller.signal;

      try {
        const response = await fetch(url, { ...init, signal });

        const hasSessionHeader = init?.headers && new Headers(init.headers as HeadersInit).has('mcp-session-id');

        if (response.status === 404 && hasSessionHeader) {
          throw new Error("MCP_SESSION_EXPIRED: Downstream session was not found on the server.");
        }

        return response;
      } finally {
        clearTimeout(timeoutId);
      }
    };

    const policyFetch: TransportFetch = urlPolicy
      ? fetchWithinUrlPolicy(timedFetch, urlPolicy)
      : timedFetch;

    const useOAuthTurns = !hasAuthorizationHeader && Boolean(this.oauthProvider);
    const transportFetch: TransportFetch = useOAuthTurns
      ? this._authorizationTurns.wrapFetch(policyFetch)
      : policyFetch;

    const transportOptions: Record<string, any> = {
      ...(useOAuthTurns && { authProvider: this.oauthProvider }),
      ...(this.config.headers && { requestInit: { headers: this.config.headers } }),
      ...(redirectPolicy !== undefined && { redirectPolicy }),
      ...(type === 'streamable-http' && resumedSessionId !== undefined && { sessionId: resumedSessionId }),
      ...(type === 'streamable-http' && resumedSessionId !== undefined && protocolVersion !== undefined && { protocolVersion }),
      ...(type === 'streamable-http' && onInsufficientScope !== undefined && { onInsufficientScope }),
      ...(type === 'streamable-http' && maxStepUpRetries !== undefined && { maxStepUpRetries }),
      fetch: transportFetch,
    };

    const transport = type === 'sse'
      ? new SSEClientTransport(baseUrl, transportOptions)
      : new StreamableHTTPClientTransport(baseUrl, transportOptions);

    if (useOAuthTurns && this.oauthProvider) {
      this._authorizationTurns.wrapTransport(transport, this.oauthProvider, this.getResolvedLogger());
    }

    return transport;
  }

  /**
   * Ensures session metadata and OAuth provider are loaded.
   * Rebuilds the SDK Client when persisted serverOptions.client values are loaded during restoration.
   * @private
   */
  private async ensureSession(): Promise<void> {
    if (this.oauthProvider) return;

    this.emitStateChange('INITIALIZING');
    this.emitProgress('Loading session configuration...');

    if (!this.config.serverUrl || !this.config.callbackUrl || !this.config.serverId) {
      const existingSession = await this._store.get(this.config.userId, this.config.sessionId);
      if (!existingSession) {
        throw new Error(`Session not found: ${this.config.sessionId}`);
      }

      this.config.serverUrl = this.config.serverUrl || existingSession.serverUrl;
      this.config.callbackUrl = this.config.callbackUrl || existingSession.callbackUrl;
      this.config.serverName = this.config.serverName || existingSession.serverName;
      this.config.serverId = this.config.serverId || existingSession.serverId || 'unknown';
      this.config.headers = this.config.headers || existingSession.headers;
      const storedOptions = existingSession.serverOptions ?? this.config.serverOptions ?? undefined;
      this.config.transport = this.config.transport ?? storedOptions?.transport;
      this.config.discoverResult = this.config.discoverResult ?? storedOptions?.discoverResult ?? undefined;
      this.config.priorDiscovery = this.config.priorDiscovery ?? storedOptions?.priorDiscovery ?? undefined;
      this.config.clientMetadataUrl = this.config.clientMetadataUrl || storedOptions?.clientMetadataUrl;
      this.config.skipOfflineAccessConsentPrompt =
        this.config.skipOfflineAccessConsentPrompt ?? storedOptions?.skipOfflineAccessConsentPrompt;
      this._transportSessionId = this._transportSessionId ?? storedOptions?.transport?.sessionId;
      if (!this.config.resetAuthorizationRounds) {
        this._authorizationRounds = this._authorizationRounds ?? parseAuthorizationRounds(storedOptions?.authorizationRounds);
      }
      this.config.client = mergeMcpSdkClientOptions(storedOptions?.client, this.config.client);
      if (storedOptions?.client && !this.client.transport) {
        this.client = this.createSdkClient();
      }
      this.createdAt = existingSession.createdAt;
      this._persistedStatus = existingSession.status;
    }

    if (!this.config.serverUrl || !this.config.callbackUrl || !this.config.serverId) {
      throw new Error('Missing required connection metadata');
    }

    this.config.clientMetadataUrl = this.config.clientMetadataUrl || this.config.serverOptions?.clientMetadataUrl;
    this.config.skipOfflineAccessConsentPrompt =
      this.config.skipOfflineAccessConsentPrompt ?? this.config.serverOptions?.skipOfflineAccessConsentPrompt;

    this.oauthProvider = this.config.oauthProvider ?? new StorageOAuthClientProvider({
      userId: this.config.userId,
      serverId: this.config.serverId!,
      sessionId: this.config.sessionId,
      redirectUrl: this.config.callbackUrl!,
      clientName: this.config.clientName,
      clientUri: this.config.clientUri,
      logoUri: this.config.logoUri,
      policyUri: this.config.policyUri,
      clientMetadataUrl: this.config.clientMetadataUrl,
      sdkLogger: this.getResolvedLogger(),
      skipOfflineAccessConsentPrompt: this.config.skipOfflineAccessConsentPrompt,
      scopeForRefresh: this.config.scopeForRefresh,
      dpop: this.config.dpop,
      clientInformation: this.config.clientInformation,
      cachedTokens: this.config.cachedCredentials?.tokens,
      sessionStore: this._store,
      onRedirect: (redirectUrl: string) => {
        // During connect(), defer auth_required/onRedirect emission to connect()'s catch
        // block so isAuthUrlSpent() and startAuthorizationRound() run first and events fire once.
        if (this._inConnect) return;
        if (
          this.oauthProvider &&
          (this.oauthProvider as AgentsOAuthProvider).isAuthUrlSpent?.(redirectUrl)
        ) {
          return;
        }
        const decision = startAuthorizationRound(
          this._authorizationRounds,
          requestedScope(redirectUrl),
          Date.now(),
          stateOfAuthUrl(redirectUrl),
          this.config.maxAuthorizationRounds,
        );
        if (decision._tag === 'exhausted') {
          return;
        }
        this._authorizationRounds = decision.rounds;
        if (this.config.serverId) {
          this._onConnectionEvent.fire({
            type: 'auth_required',
            sessionId: this.config.sessionId,
            serverId: this.config.serverId,
            authUrl: redirectUrl,
            timestamp: Date.now(),
          });
        }
        if (this.config.onRedirect) {
          this.config.onRedirect(redirectUrl);
        }
      },
    });

    // Debug: emit which auth mode was selected for this session
    const _cimdUrl = this.config.clientMetadataUrl;
    const authMode = this.config.oauthProvider
      ? 'custom-provider'
      : _cimdUrl
        ? `cimd (${_cimdUrl})`
        : this.config.clientInformation?.client_id
          ? `pre-registered (client_id=${this.config.clientInformation.client_id})`
          : 'dcr (dynamic client registration)';
    this._onObservabilityEvent.fire({
      type: 'mcp:client:auth_mode',
      level: 'info',
      message: `Auth mode: ${authMode}`,
      displayMessage: `Auth: ${authMode}`,
      sessionId: this.config.sessionId,
      serverId: this.config.serverId,
      payload: {
        authMode,
        clientMetadataUrl: _cimdUrl,
        hasClientInformation: !!this.config.clientInformation?.client_id,
        hasCustomProvider: !!this.config.oauthProvider,
      },
      timestamp: Date.now(),
      id: nanoid(),
    });

    // Create session row BEFORE persisting credentials (FK constraint on mcp_credentials).
    // When `session` is provided by the caller, reuse it to skip the redundant lookup.
    const existingSession = this.config.session ?? await this._store.get(this.config.userId, this.config.sessionId);
    if (!existingSession) {
      this.createdAt = Date.now();
      const updatedAt = this.createdAt;
      this._onObservabilityEvent.fire({
        type: 'mcp:client:session_created',
        level: 'info',
        message: `Creating pending session ${this.config.sessionId} for connection setup`,
        sessionId: this.config.sessionId,
        serverId: this.config.serverId,
        timestamp: Date.now(),
        id: nanoid(),
      });
      await this._store.create({
        ...this.storageSession,
        updatedAt,
        status: 'auth_required',
      });
      this._persistedStatus = 'auth_required';
    } else if (!this._persistedStatus && existingSession.status) {
      this._persistedStatus = existingSession.status;
    }

    if (this.config.clientInformation?.client_id && this.oauthProvider?.saveClientInformation) {
      await this.oauthProvider.saveClientInformation(
        this.config.clientInformation as StoredOAuthClientInformation
      );
    }
  }

  /**
   * Saves current session state to the session store
   * Creates new session if it doesn't exist, updates if it does
   * @param status - Session lifecycle status used by storage cleanup
   * @private
   */
  private async saveSession(status: SessionStatus = 'active'): Promise<void> {
    if (!this.config.sessionId || !this.config.serverId || !this.config.serverUrl || !this.config.callbackUrl) {
      return;
    }

    const storedOptions = this.getStoredServerOptions();
    const shouldClearLastError =
      status === 'active' &&
      (this._persistedStatus === 'error' ||
        Boolean(this.config.metadata?.lastError) ||
        Boolean(this.config.session?.metadata?.lastError));
    const sessionMetadata = shouldClearLastError
      ? { ...(this.config.metadata ?? this.config.session?.metadata ?? {}), lastError: '' }
      : this.config.metadata;
    if (this.config.session) {
      if (status === 'active' && this._persistedStatus === 'active' && !shouldClearLastError) {
        const currentOptions = this.config.serverOptions;
        const unchanged =
          currentOptions &&
          storedOptions.transport?.type === currentOptions.transport?.type &&
          storedOptions.transport?.sessionId === currentOptions.transport?.sessionId &&
          storedOptions.transport?.protocolVersion === currentOptions.transport?.protocolVersion &&
          storedOptions.transport?.redirectPolicy === currentOptions.transport?.redirectPolicy &&
          storedOptions.transport?.onInsufficientScope === currentOptions.transport?.onInsufficientScope &&
          storedOptions.transport?.maxStepUpRetries === currentOptions.transport?.maxStepUpRetries &&
          storedOptions.clientMetadataUrl === currentOptions.clientMetadataUrl &&
          storedOptions.skipOfflineAccessConsentPrompt === currentOptions.skipOfflineAccessConsentPrompt &&
          JSON.stringify(storedOptions.client ?? null) === JSON.stringify(currentOptions.client ?? null) &&
          JSON.stringify(storedOptions.discoverResult ?? null) === JSON.stringify(currentOptions.discoverResult ?? null) &&
          JSON.stringify(storedOptions.priorDiscovery ?? null) === JSON.stringify(currentOptions.priorDiscovery ?? null) &&
          JSON.stringify(storedOptions.authorizationRounds ?? null) === JSON.stringify(currentOptions.authorizationRounds ?? null);
        if (unchanged) {
          return;
        }
      }
      await this._store.update(this.config.userId, this.config.sessionId, {
        ...this.storageSession,
        ...(sessionMetadata !== undefined ? { metadata: sessionMetadata } : {}),
        serverOptions: storedOptions,
        status,
      });
      this.config.serverOptions = storedOptions;
      if (shouldClearLastError) {
        this.config.metadata = sessionMetadata;
      }
      this._persistedStatus = status;
      return;
    }

    const existing = await this._store.get(this.config.userId, this.config.sessionId);
    if (!existing) {
      await this._store.create({
        ...this.storageSession,
        ...(sessionMetadata !== undefined ? { metadata: sessionMetadata } : {}),
        serverOptions: storedOptions,
        status,
      });
    } else {
      await this._store.update(this.config.userId, this.config.sessionId, {
        ...this.storageSession,
        ...(sessionMetadata !== undefined ? { metadata: sessionMetadata } : {}),
        serverOptions: storedOptions,
        status,
      });
    }
    this.config.serverOptions = storedOptions;
    if (shouldClearLastError) {
      this.config.metadata = sessionMetadata;
    }
    this._persistedStatus = status;
  }

  /**
   * Removes transient setup/auth sessions without masking the original error.
   * @private
   */
  private async deleteTransientSession(): Promise<void> {
    try {
      await this._store.delete(this.config.userId, this.config.sessionId);
    } catch {
      // Best effort only: preserve the original connection/auth error.
    }
  }

  /**
   * Persists a connection/auth/discovery failure on an existing active or errored session
   * so it stops showing as `active` while preserving credentials for reconnect.
   * Transient pending/new sessions are removed when `deleteTransient` is true.
   */
  async persistConnectionFailure(errorMessage: string, deleteTransient = false): Promise<void> {
    try {
      const existingSession = await this._store.get(this.config.userId, this.config.sessionId);
      if (existingSession && (existingSession.status === 'active' || existingSession.status === 'error')) {
        if (existingSession.status === 'error' && existingSession.metadata?.lastError === errorMessage) {
          this._persistedStatus = 'error';
          return;
        }
        const nextMetadata = {
          ...(existingSession.metadata ?? {}),
          lastError: errorMessage,
        };
        await this._store.update(this.config.userId, this.config.sessionId, {
          status: 'error',
          metadata: nextMetadata,
        });
        this.config.metadata = nextMetadata;
        this._persistedStatus = 'error';
      } else if (deleteTransient) {
        await this._store.delete(this.config.userId, this.config.sessionId);
      }
    } catch {
      // Best effort only: preserve the original connection error.
    }
  }


  /**
   * Connects using the configured transport with automatic fallback (Streamable HTTP -> SSE).
   * @returns The transport type that successfully connected.
   * @private
   */
  private async tryConnect(): Promise<{ transport: TransportType }> {
    const currentType = this.getConfiguredTransportType();
    const transport = this.getTransport(currentType);
    this.transport = transport;
    const wasResumedSession = Boolean(
      currentType === 'streamable-http' &&
      transport instanceof StreamableHTTPClientTransport &&
      transport.sessionId
    );

    try {
      const connectOptions = this.getConnectOptions();
      await this.client.connect(transport, connectOptions);
      this.captureConnectionMetadata();
      if (connectOptions?.prior.kind === 'modern') {
        await this.openRestoredListSubscription();
      }
      return { transport: currentType };
    } catch (connectError) {
      if (wasResumedSession && this.isStaleSessionError(connectError)) {
        this.clearPersistedTransportSession();
        if (this.client.transport) {
          try { await this.client.close(); } catch { }
        }
        this.client = this.createSdkClient();
        const freshTransport = this.getTransport('streamable-http');
        this.transport = freshTransport;
        const freshConnectOptions = this.getConnectOptions();
        await this.client.connect(freshTransport, freshConnectOptions);
        this.captureConnectionMetadata();
        if (freshConnectOptions?.prior.kind === 'modern') {
          await this.openRestoredListSubscription();
        }
        return { transport: 'streamable-http' };
      }

      if (currentType === 'streamable-http' && isTransportNotImplemented(connectError)) {
        if (this.client.transport) {
          try { await this.client.close(); } catch { }
        }
        const sseTransport = this.getTransport('sse');
        this.transport = sseTransport;
        const connectOptions = this.getConnectOptions();
        await this.client.connect(sseTransport, connectOptions);
        this.captureConnectionMetadata();
        if (connectOptions?.prior.kind === 'modern') {
          await this.openRestoredListSubscription();
        }
        return { transport: 'sse' };
      }
      throw connectError;
    }
  }

  /**
   * Connects to the MCP server.
   *
   * Automatically validates and refreshes OAuth tokens if needed.
   * Saves the session on first successful connection.
   *
   * The in-memory tools cache (`cachedTools`) is cleared at the start of every
   * call so that a reconnection always fetches a fresh tool list from the remote
   * server — even if the same `MCPClient` instance is reused.
   *
   * @throws {UnauthorizedError} When OAuth authorization is required.
   * @throws {Error} When connection fails for other reasons.
   */
  async connect(): Promise<void> {
    if (this.manager) {
      await this.manager.connect();
      return;
    }

    this.clearCatalogCaches();
    await this.closeRestoredListSubscription();
    // Close any existing transport so we can negotiate a fresh session.
    // The SDK Client throws if asked to connect() while a transport is
    // already attached; close() detaches it cleanly so the same Client
    // instance can be reused.
    if (this.client.transport) {
      this.transport = null;
      try { await this.client.close(); } catch {
        // Closing a transport that may have already failed is best-effort.
      }
    }

    if (this.config.serverUrl) {
      const policy = this.getEffectiveUrlPolicy();
      if (policy) {
        assertAllowedUrl(this.config.serverUrl, policy);
      }
    }

    await this.ensureSession();

    if (!this.oauthProvider) {
      const error = 'OAuth provider not initialized';
      this.emitError(error, 'connection');
      this.emitStateChange('FAILED');
      throw new Error(error);
    }

    try {
      this.emitStateChange('CONNECTING');

      /** Connect using the configured transport. */
      this._inConnect = true;
      let transport: TransportType;
      try {
        ({ transport } = await this.tryConnect());
      } finally {
        this._inConnect = false;
      }

      /** Update transport options to the one that actually worked. */
      this.config.transport = { ...(this.config.transport ?? {}), type: transport };

      this.emitStateChange('CONNECTED');
      this.emitProgress('Connected successfully');

      // Refresh session metadata on every successful connect so active sessions
      // record ongoing usage and don't look dormant to session cleanup jobs.
      this._onObservabilityEvent.fire({
        type: 'mcp:client:session_saved',
        level: 'info',
        message: `Saving active session ${this.config.sessionId} (connect success)`,
        sessionId: this.config.sessionId,
        serverId: this.config.serverId,
        timestamp: Date.now(),
        id: nanoid(),
      });
      await this.saveSession('active');
    } catch (error) {
      /** Handle 401 Unauthorized / OAuth Redirect */
      if (
        error instanceof UnauthorizedError ||
        error instanceof SDKUnauthorizedError ||
        (error instanceof Error && error.message.toLowerCase().includes('unauthorized'))
      ) {
        /** Set when the SDK calls redirectToAuthorization on the OAuth provider */
        let authUrl = '';
        if (this.oauthProvider) {
          authUrl = ((this.oauthProvider as any).authUrl || '').trim();
        }
        /**
         * 401 without a usable URL means metadata/DCR failed or the server never started
         * an interactive OAuth flow — not recoverable as "pending OAuth".
         */
        if (!authUrl) {
          const detail =
            error instanceof Error && error.message.trim().length > 0
              ? error.message.trim()
              : 'Unauthorized';
          const message =
            detail.toLowerCase() === 'unauthorized'
              ? 'OAuth authorization URL not available'
              : `OAuth authorization URL not available: ${detail}`;
          this.emitError(message, 'auth');
          this.emitStateChange('FAILED');

          // Remove terminal setup failures immediately. Active sessions are not
          // deleted here because this branch only runs before OAuth is available.
          await this.deleteTransientSession();

          throw new Error(message);
        }

        if (
          this.oauthProvider &&
          (this.oauthProvider as AgentsOAuthProvider).isAuthUrlSpent?.(authUrl)
        ) {
          const message = 'The server still answers 401 after a completed authorization';
          this.emitError(message, 'auth');
          this.emitStateChange('FAILED');
          await this.persistConnectionFailure(message, false);
          throw new Error(message);
        }

        const roundDecision = startAuthorizationRound(
          this._authorizationRounds,
          requestedScope(authUrl),
          Date.now(),
          stateOfAuthUrl(authUrl),
          this.config.maxAuthorizationRounds,
        );
        if (roundDecision._tag === 'exhausted') {
          const message = authorizationExhaustedMessage(roundDecision.rounds, roundDecision.scope);
          this.emitError(message, 'auth');
          this.emitStateChange('FAILED');
          await this.persistConnectionFailure(message, false);
          throw new Error(message);
        }
        this._authorizationRounds = roundDecision.rounds;

        this.emitStateChange('AUTHENTICATING');
        this._onObservabilityEvent.fire({
          type: 'mcp:client:session_saved',
          level: 'info',
          message: `Saving pending OAuth session ${this.config.sessionId}`,
          sessionId: this.config.sessionId,
          serverId: this.config.serverId,
          timestamp: Date.now(),
          id: nanoid(),
        });
        await this.saveSession('auth_required');

        if (this.config.serverId) {
          this._onConnectionEvent.fire({
            type: 'auth_required',
            sessionId: this.config.sessionId,
            serverId: this.config.serverId,
            authUrl,
            timestamp: Date.now(),
          });

          if (authUrl && this.config.onRedirect) {
            this.config.onRedirect(authUrl);
          }
        }

        throw new UnauthorizedError('OAuth authorization required');
      }

      /** Handle Generic Errors */
      const errorMessage = error instanceof Error ? error.message : 'Connection failed';
      this.emitError(errorMessage, 'connection');
      this.emitStateChange('FAILED');

      // Preserve existing active/errored sessions (marking them as `error` with lastError)
      // while removing transient pending sessions that failed before becoming restorable.
      await this.persistConnectionFailure(errorMessage, true);

      throw error;
    }
  }

  /**
   * Completes OAuth authorization flow by exchanging authorization code for tokens
   * Creates new authenticated client and transport, then establishes connection
   * Saves active session after successful authentication
   *
   * @param authCode - Authorization code received from OAuth callback
   * @param state - Optional OAuth state parameter for state consumption and validation
   * @param iss - Optional RFC 9207 issuer identifier received from OAuth callback
   */
  async finishAuth(authCode: string, state?: string, iss?: string): Promise<void> {
    this.emitStateChange('AUTHENTICATING');
    this.emitProgress('Exchanging authorization code for tokens...');

    await this.ensureSession();

    if (!this.oauthProvider) {
      const error = 'OAuth provider not initialized';
      this.emitError(error, 'auth');
      this.emitStateChange('FAILED');
      throw new Error(error);
    }

    if (state) {
      try {
        await (this.oauthProvider as AgentsOAuthProvider).consumeState(state);
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Invalid OAuth state';
        this.emitError(msg, 'auth');
        this.emitStateChange('FAILED');
        throw error;
      }
    }

    const currentType = this.getConfiguredTransportType();
    let tokenExchanged = false;

    try {
      const discovery = await this.oauthProvider.discoveryState?.();
      const expectedIssuer = discovery?.authorizationServerMetadata?.issuer ?? discovery?.authorizationServerUrl;
      const effectiveIss = iss ?? expectedIssuer;

      // Finish auth on the active transport (preserving WWW-Authenticate challenge metadata)
      // or instantiate a fresh transport if none was previously initialized.
      // Serialized through _authorizationTurns so a concurrent 401 refresh cannot race
      // with the callback's token exchange.
      const authTransport = this.transport ?? this.getTransport(currentType);
      await this._authorizationTurns.run(() =>
        (authTransport as any).finishAuth(authCode, effectiveIss)
      );
      tokenExchanged = true;
      this._authorizationRounds = completeAuthorizationRound(this._authorizationRounds, state);
      // Persist completed authorization round immediately before tryConnect() so a
      // post-exchange 401/failure cannot lose the round counter or wipe an active session.
      await this.saveSession(this._persistedStatus ?? 'auth_required');

      this.emitStateChange('AUTHENTICATED');
      this.emitStateChange('CONNECTING');

      // Detach any prior unauthenticated transport from the SDK Client
      if (this.client.transport) {
        try { await this.client.close(); } catch { }
      }

      const { transport } = await this.tryConnect();
      this.config.transport = { ...(this.config.transport ?? {}), type: transport };

      this.emitStateChange('CONNECTED');
      this._onObservabilityEvent.fire({
        type: 'mcp:client:session_saved',
        level: 'info',
        message: `Saving active session ${this.config.sessionId} (OAuth complete)`,
        sessionId: this.config.sessionId,
        serverId: this.config.serverId,
        timestamp: Date.now(),
        id: nanoid(),
      });
      await this.saveSession('active');
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Authentication failed';
      this.emitError(msg, 'auth');
      this.emitStateChange('FAILED');
      await this.persistConnectionFailure(msg, !tokenExchanged);
      throw error;
    }
  }

  /**
   * In-memory cache for the remote server's full tools list.
   *
   * Populated on the first `fetchTools()` call and reused for the lifetime of
   * the connection. Cleared to `null` at the start of `connect()` so that a
   * reconnect always retrieves a fresh list, and also in `dispose()` to release
   * the memory when the client is no longer needed.
   */
  private cachedTools: Tool[] | null = null;
  private cachedPrompts: Prompt[] | null = null;
  private cachedResources: Resource[] | null = null;
  private cachedResourceTemplates: ResourceTemplateType[] | null = null;

  private clearCatalogCaches(): void {
    this.cachedTools = null;
    this.cachedPrompts = null;
    this.cachedResources = null;
    this.cachedResourceTemplates = null;
  }

  /**
   * Lists all available tools from the connected MCP server without emitting
   * discovery events. The result is cached in memory for the lifetime of the
   * connection — subsequent callers (e.g. `listTools({ filtered: true })` running right
   * after `fetchTools()`) pay zero extra network cost.
   *
   * @returns The full list of tools from the remote server (cached after first call).
   * @throws {Error} When the client is not connected or the request times out.
   */
  private shouldProbeCapabilitiesDirectly(): boolean {
    return this.isResumedStreamableHttpSession() && !this.client.getServerCapabilities?.();
  }

  private async probePaginatedList<TItem, TResult extends { nextCursor?: string }>(
    method: 'tools/list' | 'prompts/list' | 'resources/list' | 'resources/templates/list',
    extract: (page: TResult) => TItem[],
    empty: TResult,
  ): Promise<TItem[]> {
    const maxPages = this.config.client?.listMaxPages ?? 64;
    const seenCursors = new Set<string>();
    const items: TItem[] = [];
    let cursor: string | undefined;
    let pages = 0;

    do {
      pages += 1;
      if (maxPages > 0 && pages > maxPages) break;
      const params = cursor !== undefined ? { cursor } : {};
      const page = await (
        this.client!.request({ method, params } as any) as Promise<TResult>
      ).catch(this._capabilityErrorHandler<TResult>(empty, method));
      items.push(...extract(page));
      if (!page.nextCursor || seenCursors.has(page.nextCursor)) break;
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    } while (cursor);

    return items;
  }

  async fetchTools(): Promise<Tool[]> {
    if (this.cachedTools) {
      return this.cachedTools;
    }

    // On a resumed legacy Streamable HTTP session, SDK v2.5 skipped initialize() so
    // _serverCapabilities is undefined and client.listTools() would short-circuit to [].
    // Probe via client.request() directly in that case.
    const tools = await this.withRetry(async () => {
      if (this.shouldProbeCapabilitiesDirectly()) {
        return this.probePaginatedList<Tool, ListToolsResult>('tools/list', (p) => p.tools ?? [], { tools: [] });
      }
      const res = await this.client!.listTools().catch(
        this._capabilityErrorHandler<ListToolsResult>({ tools: [] }, 'tools/list')
      );
      return res.tools;
    });

    this.cachedTools = tools;
    return tools;
  }

  async fetchPrompts(): Promise<Prompt[]> {
    if (this.cachedPrompts) {
      return this.cachedPrompts;
    }

    const prompts = await this.withRetry(async () => {
      if (this.shouldProbeCapabilitiesDirectly()) {
        return this.probePaginatedList<Prompt, ListPromptsResult>('prompts/list', (p) => p.prompts ?? [], { prompts: [] });
      }
      const res = await this.client!.listPrompts().catch(
        this._capabilityErrorHandler<ListPromptsResult>({ prompts: [] }, 'prompts/list')
      );
      return res.prompts;
    });
    this.cachedPrompts = prompts;
    return prompts;
  }

  async fetchResources(): Promise<Resource[]> {
    if (this.cachedResources) {
      return this.cachedResources;
    }

    const resources = await this.withRetry(async () => {
      if (this.shouldProbeCapabilitiesDirectly()) {
        return this.probePaginatedList<Resource, ListResourcesResult>('resources/list', (p) => p.resources ?? [], { resources: [] });
      }
      const res = await this.client!.listResources().catch(
        this._capabilityErrorHandler<ListResourcesResult>({ resources: [] }, 'resources/list')
      );
      return res.resources;
    });
    this.cachedResources = resources;
    return resources;
  }

  async fetchResourceTemplates(): Promise<ResourceTemplateType[]> {
    if (this.cachedResourceTemplates) {
      return this.cachedResourceTemplates;
    }

    const templates = await this.withRetry(async () => {
      if (this.shouldProbeCapabilitiesDirectly()) {
        return this.probePaginatedList<ResourceTemplateType, ListResourceTemplatesResult>(
          'resources/templates/list',
          (p) => p.resourceTemplates ?? [],
          { resourceTemplates: [] },
        );
      }
      const res = await this.client!.listResourceTemplates().catch(
        this._capabilityErrorHandler<ListResourceTemplatesResult>(
          { resourceTemplates: [] },
          'resources/templates/list'
        )
      );
      return res.resourceTemplates;
    });
    this.cachedResourceTemplates = templates;
    return templates;
  }

  /**
   * Lists all available tools from the connected MCP server
   * @returns List of tools with their schemas and descriptions
   * @throws {Error} When client is not connected
   */
  /**
   * Returns managed `BaseClient` instances keyed strictly by `serverId`.
   */
  get connections(): Record<string, BaseClient> {
    if (this.manager) {
      return this.manager.connections;
    }
    const serverId = this.config.serverId ?? this.session?.serverId;
    return serverId ? { [serverId]: this } : {};
  }

  async listTools(): Promise<ListToolsResult> {
    if (this.manager) {
      return await this.manager.listTools();
    }

    this.emitStateChange('DISCOVERING');

    try {
      const session = (await this._store.get(this.config.userId, this.config.sessionId)) ?? undefined;
      const ctx: ListToolsContext = {
        userId: this.config.userId,
        sessionId: this.config.sessionId,
        serverId: this.config.serverId ?? session?.serverId,
        session,
      };
      const execute = composeMiddleware(
        getHookMiddlewares(this.middlewares, 'onListTools'),
        async () => ({ tools: await this.fetchTools() }),
      );
      const result = await execute(ctx);

      this.emitStateChange('READY');
      this.emitProgress(`Discovered ${result.tools.length} tools`);

      return result;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Failed to list tools';
      this.emitError(errorMessage, 'validation');
      this.emitStateChange('FAILED');
      throw error;
    }
  }
  private applyInputRequiredParams<T extends Record<string, unknown>>(
    params: T,
    options?: InputRequiredCallOptions,
  ): T {
    const validated = validateInputRequiredOptions(options);
    if (!validated) return params;
    const hasResponses =
      validated.inputResponses !== undefined && Object.keys(validated.inputResponses).length > 0;
    if (!hasResponses && validated.requestState === undefined) {
      return params;
    }
    return {
      ...params,
      ...(hasResponses ? { inputResponses: validated.inputResponses } : {}),
      ...(validated.requestState !== undefined ? { requestState: validated.requestState } : {}),
    };
  }

  /**
   * Executes a tool on the connected MCP server.
   *
   * For stateless MCP 2026-07-28 `input_required` flows (e.g. serverless elicitation),
   * pass `{ allowInputRequired: true }` to receive an `InputRequiredResult` directly,
   * then re-invoke with `{ allowInputRequired: true, inputResponses, requestState }`.
   *
   * @param toolName - Name of the tool to execute
   * @param toolArgs - Arguments to pass to the tool
   * @param options - Optional stateless 2026-07-28 multi-round-trip options
   * @returns Tool execution result (or `InputRequiredResult` when `allowInputRequired: true`)
   * @throws {Error} When client is not connected
   */
  async callTool(toolName: string, toolArgs: Record<string, unknown>): Promise<CallToolResult>;
  async callTool(
    toolName: string,
    toolArgs: Record<string, unknown>,
    options: InputRequiredCallOptions & { allowInputRequired?: false },
  ): Promise<CallToolResult>;
  async callTool(
    toolName: string,
    toolArgs: Record<string, unknown>,
    options: InputRequiredCallOptions,
  ): Promise<CallToolResult | InputRequiredResult>;
  async callTool(
    toolName: string,
    toolArgs: Record<string, unknown>,
    options?: InputRequiredCallOptions,
  ): Promise<CallToolResult | InputRequiredResult> {
    if (this.manager) {
      return (await this.manager.callTool(toolName, toolArgs, options)) as
        | CallToolResult
        | InputRequiredResult;
    }

    const validatedOptions = validateInputRequiredOptions(options);
    const session = (await this._store.get(this.config.userId, this.config.sessionId)) ?? undefined;
    const ctx: ToolCallContext = {
      userId: this.config.userId,
      sessionId: this.config.sessionId,
      serverId: this.config.serverId ?? session?.serverId,
      session,
      toolName,
      args: toolArgs,
      options: validatedOptions,
    };

    const execute = composeMiddleware(
      getHookMiddlewares(this.middlewares, 'onCallTool'),
      (finalCtx) => this.executeToolCall(finalCtx),
    );

    return await execute(ctx);
  }

  private async executeToolCall(
    ctx: ToolCallContext,
  ): Promise<CallToolResult | InputRequiredResult> {
    const { toolName, args: toolArgs, options: validatedOptions } = ctx;
    const params = this.applyInputRequiredParams(
      {
        name: toolName,
        arguments: toolArgs,
      },
      validatedOptions,
    );
    const request: CallToolRequest = {
      method: 'tools/call',
      params,
    };
    const toolHasOutputSchema = Boolean(
      this.cachedTools?.find((t) => t.name === toolName)?.outputSchema,
    );

    try {
      const result = await this.withRetry(() => {
        if (validatedOptions?.allowInputRequired) {
          // Prefer SDK Client.callTool(..., { allowInputRequired: true }) so SEP-2243
          // Mcp-Param-* header mirroring still runs. Fall back to client.request() only
          // when the tool declares outputSchema (SDK v2.5.0 validates outputSchema on
          // InputRequiredResult in Client.callTool).
          return toolHasOutputSchema
            ? (this.client!.request(request, { allowInputRequired: true }) as Promise<CallToolResult | InputRequiredResult>)
            : (this.client!.callTool(request.params, { allowInputRequired: true }) as Promise<CallToolResult | InputRequiredResult>);
        }
        return this.client!.callTool(request.params);
      });

      this._onObservabilityEvent.fire({
        type: 'mcp:client:tool_call',
        level: 'info',
        message: isInputRequiredResult(result)
          ? `Tool ${toolName} requires additional input`
          : `Tool ${toolName} called successfully`,
        displayMessage: isInputRequiredResult(result)
          ? `Tool ${toolName} requires input`
          : `Called tool ${toolName}`,
        sessionId: this.config.sessionId,
        serverId: this.config.serverId,
        payload: {
          toolName,
          args: toolArgs,
          ...(isInputRequiredResult(result) ? { inputRequired: true } : {}),
        },
        timestamp: Date.now(),
        id: nanoid(),
      });

      return result;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : `Failed to call tool ${toolName}`;

      this._onObservabilityEvent.fire({
        type: 'mcp:client:error',
        level: 'error',
        message: errorMessage,
        displayMessage: `Failed to call tool ${toolName}`,
        sessionId: this.config.sessionId,
        serverId: this.config.serverId,
        payload: {
          errorType: 'tool_execution',
          error: errorMessage,
          toolName,
          args: toolArgs,
        },
        timestamp: Date.now(),
        id: nanoid(),
      });

      throw error;
    }
  }

  /**
   * Lists all available prompts from the connected MCP server
   * @returns List of available prompts
   * @throws Error when client is not connected
   */
  async listPrompts(): Promise<ListPromptsResult> {
    this.emitStateChange('DISCOVERING');

    try {
      const prompts = await this.fetchPrompts();

      this.emitStateChange('READY');
      this.emitProgress(`Discovered ${prompts.length} prompts`);

      return { prompts };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Failed to list prompts';
      this.emitError(errorMessage, 'validation');
      this.emitStateChange('FAILED');
      throw error;
    }
  }

  /**
   * Gets a specific prompt with arguments
   * @param name - Name of the prompt
   * @param args - Arguments for the prompt
   * @param options - Optional stateless 2026-07-28 multi-round-trip options
   * @returns Prompt content (or `InputRequiredResult` when `allowInputRequired: true`)
   * @throws {Error} When client is not connected
   */
  async getPrompt(name: string, args?: Record<string, string>): Promise<GetPromptResult>;
  async getPrompt(
    name: string,
    args: Record<string, string> | undefined,
    options: InputRequiredCallOptions & { allowInputRequired?: false },
  ): Promise<GetPromptResult>;
  async getPrompt(
    name: string,
    args: Record<string, string> | undefined,
    options: InputRequiredCallOptions,
  ): Promise<GetPromptResult | InputRequiredResult>;
  async getPrompt(
    name: string,
    args?: Record<string, string>,
    options?: InputRequiredCallOptions,
  ): Promise<GetPromptResult | InputRequiredResult> {
    const request: GetPromptRequest = {
      method: 'prompts/get',
      params: this.applyInputRequiredParams(
        {
          name,
          arguments: args,
        },
        options,
      ),
    };

    const requestOptions: RequestOptions | undefined = options?.allowInputRequired
      ? { allowInputRequired: true }
      : undefined;

    return await this.withRetry(() =>
      this.client!.request(request, requestOptions) as Promise<GetPromptResult | InputRequiredResult>
    );
  }

  /**
   * Lists all available resources from the connected MCP server
   * @returns List of available resources
   * @throws Error when client is not connected
   */
  async listResources(): Promise<ListResourcesResult> {
    this.emitStateChange('DISCOVERING');

    try {
      const resources = await this.fetchResources();

      this.emitStateChange('READY');
      this.emitProgress(`Discovered ${resources.length} resources`);

      return { resources };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Failed to list resources';
      this.emitError(errorMessage, 'validation');
      this.emitStateChange('FAILED');
      throw error;
    }
  }

  /**
   * Lists all available resource templates from the connected MCP server
   * @returns List of available resource templates
   * @throws Error when client is not connected
   */
  async listResourceTemplates(): Promise<ListResourceTemplatesResult> {
    this.emitStateChange('DISCOVERING');

    try {
      const templates = await this.fetchResourceTemplates();

      this.emitStateChange('READY');
      this.emitProgress(`Discovered ${templates.length} resource templates`);

      return { resourceTemplates: templates };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Failed to list resource templates';
      this.emitError(errorMessage, 'validation');
      this.emitStateChange('FAILED');
      throw error;
    }
  }

  /**
   * Discovers all server capabilities (tools, prompts, resources, resource templates)
   * in a single batch operation.
   *
   * Uses the server's `initialize` response to only fetch advertised capabilities.
   * For resumed sessions (no cached capabilities), probes all endpoints.
   * Handles `-32601` (Method not found) gracefully per-endpoint — missing
   * capabilities return empty arrays instead of throwing.
   *
   * Does NOT emit state transitions — the caller is responsible for managing
   * DISCOVERING → READY/FAILED state.
   *
   * @returns All discovered capabilities
   */
  async discoverCapabilities(): Promise<{
    tools: Tool[];
    prompts: Prompt[];
    resources: Resource[];
    resourceTemplates: ResourceTemplateType[];
  }> {
    const caps = this.client.getServerCapabilities();
    const shouldProbe = !caps;

    const [tools, prompts, resources, resourceTemplates] = await Promise.all([
      this.fetchTools(),
      (caps?.prompts || shouldProbe)
        ? this.fetchPrompts()
        : Promise.resolve([] as Prompt[]),
      (caps?.resources || shouldProbe)
        ? this.fetchResources()
        : Promise.resolve([] as Resource[]),
      (caps?.resources || shouldProbe)
        ? this.fetchResourceTemplates()
        : Promise.resolve([] as ResourceTemplateType[]),
    ]);

    return { tools, prompts, resources, resourceTemplates };
  }

  /**
   * Reads a specific resource from the connected MCP server
   * @param uri - The URI of the resource to read
   * @param options - Optional stateless 2026-07-28 multi-round-trip options
   * @returns The resource content (or `InputRequiredResult` when `allowInputRequired: true`)
   * @throws {Error} When client is not connected
   */
  async readResource(uri: string): Promise<ReadResourceResult>;
  async readResource(
    uri: string,
    options: InputRequiredCallOptions & { allowInputRequired?: false },
  ): Promise<ReadResourceResult>;
  async readResource(
    uri: string,
    options: InputRequiredCallOptions,
  ): Promise<ReadResourceResult | InputRequiredResult>;
  async readResource(
    uri: string,
    options?: InputRequiredCallOptions,
  ): Promise<ReadResourceResult | InputRequiredResult> {
    const request: ReadResourceRequest = {
      method: 'resources/read',
      params: this.applyInputRequiredParams(
        {
          uri,
        },
        options,
      ),
    };

    const requestOptions: RequestOptions | undefined = options?.allowInputRequired
      ? { allowInputRequired: true }
      : undefined;

    return await this.withRetry(() =>
      this.client!.request(request, requestOptions) as Promise<ReadResourceResult | InputRequiredResult>
    );
  }

  /**
   * Wraps an MCP request with automatic transport-session recovery.
   *
   * When the downstream MCP server rejects the request with a 404 indicating
   * the transport session has expired, this method tears down the stale SDK
   * client and transport, calls {@link reconnect} to negotiate a fresh session,
   * and retries the request once.
   *
   * Non-transient errors (network failures, auth errors, etc.) propagate as-is.
   */
  private async recoverStaleSession(): Promise<void> {
    if (this._recoveryPromise) {
      return this._recoveryPromise;
    }
    const recovery = (async () => {
      this.clearPersistedTransportSession();
      if (this.client.transport) {
        try { await this.client.close(); } catch { }
        this.transport = null;
      }
      // Preserve _authorizationRounds during automatic 404 session recovery
      // (only explicit user reconnect() resets authorization round budgets).
      await this.ensureSession();
      if (!this.oauthProvider) throw new Error('OAuth provider not initialized');
      await this.connect();
    })();
    this._recoveryPromise = recovery;
    try {
      await recovery;
    } finally {
      if (this._recoveryPromise === recovery) {
        this._recoveryPromise = null;
      }
    }
  }

  private async withRetry<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (!this.isStaleSessionError(error, true)) throw error;
      await this.recoverStaleSession();
      return await fn();
    }
  }

  /**
   * Reconnects to MCP server using existing OAuth provider from session store
   * Used for session restoration in serverless environments
   * Creates new client and transport without re-initializing OAuth provider
   * @throws {Error} When OAuth provider is not initialized
   */
  async reconnect(): Promise<void> {
    this._authorizationRounds = undefined;
    await this.ensureSession();
    if (!this.oauthProvider) throw new Error('OAuth provider not initialized');
    await this.connect();
  }

  /**
   * Completely removes the session including all OAuth data
   * Invalidates credentials and disconnects the client
   */
  async clearSession(): Promise<void> {
    this._authorizationRounds = undefined;
    this.clearPersistedTransportSession();
    try {
      await this.ensureSession();
    } catch (error) {
      this._onObservabilityEvent.fire({
        type: 'mcp:client:error',
        level: 'warn',
        message: 'Initialization failed during clearSession',
        sessionId: this.config.sessionId,
        serverId: this.config.serverId,
        payload: { error: String(error) },
        timestamp: Date.now(),
        id: nanoid(),
      });
    }

    if (this.oauthProvider) {
      await (this.oauthProvider as any).invalidateCredentials('all');
      (this.oauthProvider as AgentsOAuthProvider).retire?.();
    }

    await this._store.delete(this.config.userId, this.config.sessionId);
    await this.disconnect();
  }

  /**
   * Checks if the client is currently connected to an MCP server
   * @returns True if connected, false otherwise
   */
  isConnected(): boolean {
    if (this.manager) {
      return Object.values(this.manager.connections).some((client) => client.isConnected());
    }
    return this.client.transport !== undefined;
  }

  /**
   * Sends an MCP `ping` request to verify the remote server is reachable
   * and the current session/auth is still valid.
   */
  async ping(options?: RequestOptions): Promise<EmptyResult> {
    return await this.withRetry(() => this.client.ping(options));
  }

  /**
   * Disconnects from the MCP server and cleans up resources.
   * Does not remove session — use clearSession() for that.
   *
   * For Streamable HTTP sessions, sends an HTTP DELETE to the MCP endpoint
   * before closing, as recommended by the MCP Streamable HTTP spec
   * (section "Session Management", rule 5). This is best-effort — errors
   * (e.g. server already restarted, 404/405 responses) are silently ignored.
   */
  async disconnect(options?: { terminateSession?: boolean }): Promise<void> {
    if (this.manager) {
      await this.manager.disconnect(options);
      return;
    }

    const shouldTerminate = options?.terminateSession ?? true;
    // Retire the OAuth provider synchronously before any async teardown so
    // concurrent background refreshes cannot write stale credentials to storage.
    if (this.oauthProvider) {
      (this.oauthProvider as AgentsOAuthProvider).retire?.();
    }
    await this.closeRestoredListSubscription();

    // Per the MCP Streamable HTTP spec (2025-11-25 / 2026-07-28), clients SHOULD send an
    // HTTP DELETE with the mcp-session-id header when they no longer need a
    // session. Stateless serverless handlers may pass `{ terminateSession: false }` so
    // the persisted transport session ID can be resumed on the next cold start.
    if (shouldTerminate && this.transport instanceof StreamableHTTPClientTransport) {
      try {
        await this.transport.terminateSession();
      } catch {
        // Best-effort: server may be unreachable or may have already expired
        // the session. Either way, we proceed with local cleanup.
      }
      this.clearPersistedTransportSession();
    }

    if (this.client.transport) {
      try { await this.client.close(); } catch { }
    }
    this.oauthProvider = null;
    this.transport = null;

    // Emit disconnected event
    if (this.config.serverId) {
      this._onConnectionEvent.fire({
        type: 'disconnected',
        sessionId: this.config.sessionId,
        serverId: this.config.serverId,
        timestamp: Date.now(),
      });

      this._onObservabilityEvent.fire({
        type: 'mcp:client:disconnect',
        level: 'info',
        message: `Disconnected from ${this.config.serverId}`,
        sessionId: this.config.sessionId,
        serverId: this.config.serverId,
        payload: {},
        timestamp: Date.now(),
        id: nanoid(),
      });
    }

    this.emitStateChange('DISCONNECTED');
  }

  /**
   * Disposes all event emitters and releases cached state.
   *
   * Clears `cachedTools` to free memory, and disposes the connection and
   * observability event emitters so downstream listeners are unsubscribed.
   * Call this when the client is permanently shut down (not just disconnected).
   */
  dispose(): void {
    void this.closeRestoredListSubscription();
    this.clearCatalogCaches();
    this._onListChanged.dispose();
    this._onConnectionEvent.dispose();
    this._onObservabilityEvent.dispose();
  }

  /**
   * Gets the OAuth callback URL
   * @returns Callback URL or empty string if not set
   */
  getCallbackUrl(): string {
    return this.config.callbackUrl || '';
  }

  /**
   * Gets the transport type being used
   * @returns Transport type (defaults to 'streamable-http')
   */
  getTransportType(): TransportType {
    return this.getConfiguredTransportType();
  }

  /** Gets the MCP protocol version negotiated by the SDK connection. */
  getNegotiatedProtocolVersion(): string | undefined {
    return this._negotiatedProtocolVersion;
  }

  /** Gets whether the client connected via the legacy initialize era or discover era. */
  getProtocolEra(): ProtocolEra | undefined {
    return this._protocolEra;
  }

  /** Gets the in-memory server/discover result from the SDK connection, when available. */
  getDiscoverResult(): DiscoverResult | undefined {
    return this._discoverResult;
  }

  /** Gets the active or persisted Streamable HTTP `mcp-session-id`, when available. */
  getTransportSessionId(): string | undefined {
    return this._transportSessionId;
  }

  /**
   * Returns the underlying `@modelcontextprotocol/client` `Client` instance.
   * Useful for advanced protocol features such as Tasks (SEP-2663), middleware
   * (`client.use(...)`), or custom extension result types (`client.acceptResultType(...)`).
   */
  getSdkClient(): Client {
    return this.client;
  }

  /**
   * Creates a SEP-2640 `SkillsClient` bound to this connection's underlying SDK client.
   */
  getSkillsClient(options?: SkillsClientOptions): SkillsClient {
    return new SkillsClient(this.client, options);
  }

  /**
   * Lists skills published by the connected MCP server (SEP-2640).
   * Returns an empty listing when the server does not advertise the skills extension.
   */
  async listSkills(
    params?: { cursor?: string; skipInvalid?: boolean },
    options?: RequestOptions,
  ): Promise<SkillListing> {
    const skillsClientOptions =
      params?.skipInvalid !== undefined ? { skipInvalid: params.skipInvalid } : undefined;
    return await this.withRetry(() =>
      this.getSkillsClient(skillsClientOptions).list(
        params?.cursor !== undefined ? { cursor: params.cursor } : {},
        options,
      )
    );
  }

  /**
   * Fetches a single skill entry by its `SKILL.md` URI (SEP-2640).
   */
  async getSkill(
    uri: string,
    options?: RequestOptions,
  ): Promise<{ skill: Skill; ttlMs?: number; cacheScope?: SkillCacheScope }> {
    return await this.withRetry(() => this.getSkillsClient().get(uri, options));
  }

  /**
   * Reads and verifies a file from a skill (defaults to `SKILL.md`) per SEP-2640.
   * Accepts either a `Skill` entry (from `listSkills`/`getSkill`) or a `SKILL.md` URI
   * (in which case `getSkill(uri)` is called first so size/digest/frontmatter verification runs).
   */
  async readSkill(
    skillOrUri: Skill | string,
    path?: string,
    options?: CacheableRequestOptions,
  ): Promise<SkillFile> {
    const skill = typeof skillOrUri === 'string'
      ? (await this.withRetry(() => this.getSkillsClient().get(skillOrUri, options))).skill
      : skillOrUri;
    return await this.withRetry(() => this.getSkillsClient().read(skill, path, options));
  }

  /**
   * Lists direct children of a skill directory via `resources/directory/read` (SEP-2640).
   */
  async readSkillDirectory(
    uri: string,
    options?: RequestOptions,
  ): Promise<{ resources: DirectoryResource[]; ttlMs?: number; cacheScope?: SkillCacheScope }> {
    return await this.withRetry(() => this.getSkillsClient().readDirectory(uri, options));
  }

  /** Returns the current session. */
  get session(): SessionInfo {
    return {
      sessionId: this.config.sessionId,
      serverId: this.config.serverId,
      serverName: this.config.serverName,
      serverUrl: this.config.serverUrl,
      metadata: this.config.metadata,
      serverInfo: this._serverInfo,
    };
  }
}
