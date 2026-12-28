import type {
  ClientExtension,
  ClientOptions,
  DiscoverResult,
  OAuthClientProvider,
  OAuthTokens,
  PriorDiscovery,
  SdkLogger,
  StoredOAuthClientInformation,
  OAuthClientInformationMixed,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import type { DpopProviderOption } from './storage-oauth-provider.js';
import type { UrlPolicy } from './url-policy.js';
import type { McpMiddleware } from './middleware.js';
import type { McpObservabilityEvent } from '../../shared/events.js';
import type {
  Session,
  SessionStore,
  StoredMcpSdkClientOptions,
  StoredMcpServerOptions,
  StoredMcpTransportOptions,
} from '../storage/types.js';
import type { McpClient } from './client.js';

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
   * When provided, skips the redundant session-existence lookup in `initSession()`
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
