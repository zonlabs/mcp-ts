/**
 * MCP TS Server Package
 * Node.js server-side exports for MCP connection management
 */

/** Core MCP client and session management */
export {
  McpClient,
  normalizeMcpSdkClientOptions,
  type McpSdkClientOptions,
  type McpClientOptions,
  type McpListType,
  type McpListChangedEvent,
  type MCPOAuthClientOptions,
} from './mcp/client.js';
export { UnauthorizedError, ToolPolicyError } from '../shared/errors.js';
export {
  sessions,
  onSessionMutation,
  withDbObservability,
  FileStorageBackend,
  SqliteStorage,
  MemoryStorageBackend,
  RedisStorageBackend,
  SupabaseStorageBackend,
  NeonStorageBackend,
  type SessionStore,
} from './storage/index.js';
export {
  createToolId,
  normalizeToolPolicy,
  normalizeToolPolicyForUpdate,
  isToolAllowed,
  assertToolAllowed,
  filterToolsByPolicy,
  validateToolPolicyAgainstTools,
  type ToolPolicyInput,
} from './storage/tool-policy.js';
export {
  toolPolicyMiddleware,
  composeMiddleware,
  getHookMiddlewares,
  composeToolCallMiddleware,
  type McpMiddleware,
  type McpMiddlewareContextBase,
  type ToolCallContext,
  type ToolCallNext,
  type ToolCallMiddleware,
  type ToolCallResult,
  type ListToolsContext,
  type ListToolsNext,
  type ListToolsMiddleware,
} from './mcp/tool-call-middleware.js';
export {
  StorageOAuthClientProvider,
  type StorageOAuthClientProviderOptions,
  type DpopProviderOption,
} from './mcp/storage-oauth-provider.js';
export {
  AuthorizationTurns,
  type TransportFetch,
} from './mcp/authorization-turns.js';
export {
  MAX_AUTHORIZATION_ROUNDS,
  AUTHORIZATION_ROUNDS_WINDOW_MS,
  requestedScope,
  stateOfAuthUrl,
  startAuthorizationRound,
  completeAuthorizationRound,
  parseAuthorizationRounds,
  authorizationExhaustedMessage,
  type AuthorizationRounds,
  type ScopeAuthorizationRounds,
  type AuthorizationRoundDecision,
} from './mcp/authorization-rounds.js';
export {
  DEFAULT_MAX_URL_LENGTH,
  DEFAULT_MCP_URL_POLICY,
  validateUrl,
  validateRedirect,
  validateUrlPolicy,
  assertAllowedUrl,
  fetchWithinUrlPolicy,
  isPrivateOrLocalHost,
  type UrlPolicy,
  type UrlPolicyViolation,
  type UrlValidation,
} from './mcp/url-policy.js';
import type { SessionStore } from './storage/types.js';
import { sessions } from './storage/index.js';
import {
  McpServersResource,
  type McpServersResourceOptions,
} from './resources/mcp-servers-resource.js';

export {
  McpServersResource,
  type McpServersResourceOptions,
};

export interface ClientOptions {
  /**
   * Storage backend for MCP server configurations and sessions.
   * Defaults to global `sessions` store.
   */
  storage?: SessionStore;
  /** Default MCP SDK v2.5 client options (e.g., `openTelemetry`, `logger`, `extensions`). */
  client?: McpServersResourceOptions['client'];
  /** Unified MCP SDK logger for `Client` and OAuth diagnostics. */
  logger?: McpServersResourceOptions['logger'];
  /** Opt-in scope hook for refresh-token requests. */
  scopeForRefresh?: McpServersResourceOptions['scopeForRefresh'];
  /** Opt-in DPoP session or factory for sender-constrained tokens. */
  dpop?: McpServersResourceOptions['dpop'];
  /** Outbound URL / SSRF policy enforced on server URLs, OAuth discovery, and redirect hops. */
  urlPolicy?: McpServersResourceOptions['urlPolicy'];
  /** Composable hook-based middlewares applied to managed `McpClient` instances. */
  middlewares?: McpServersResourceOptions['middlewares'];
}

/**
 * Main client entry point for Model Context Protocol operations.
 */
export class Client {
  public readonly storage: SessionStore;
  public readonly mcpServers: McpServersResource;

  constructor(options: ClientOptions = {}) {
    this.storage = options.storage ?? sessions;
    this.mcpServers = new McpServersResource({
      storage: this.storage,
      client: options.client,
      logger: options.logger,
      scopeForRefresh: options.scopeForRefresh,
      dpop: options.dpop,
      urlPolicy: options.urlPolicy,
      middlewares: options.middlewares,
    });
  }
}

/**
 * Creates a new configured Client instance.
 */
export function createClient(options: ClientOptions = {}): Client {
  return new Client(options);
}

/**
 * Default global client instance.
 *
 * @example
 * ```ts
 * import { client } from "@mcp-ts/client";
 *
 * await client.mcpServers.create({ userId: 'user_123', name: 'Tavily', url: '...' });
 * const { data: servers } = await client.mcpServers.find({ userId: 'user_123' });
 * ```
 */
export const client = createClient();
export {
  McpManager,
  type McpManagerOptions,
} from './mcp/manager.js';

/** SSE handler for real-time connections */
export { createSSEHandler, SSEConnectionManager, type SSEHandlerOptions, type ClientMetadata } from './handlers/sse-handler.js';

/** Next.js App Router handler (recommended for Next.js 13+) */
export { createNextMcpHandler, type NextMcpHandlerOptions, type AuthenticatedUser } from './handlers/nextjs-handler.js';

/** Session provider abstraction */

/** Utilities */
export { sanitizeServerLabel } from '../shared/utils.js';
export { encryptObject, decryptObject } from './storage/crypto.js';

/** Re-export shared types & helpers */
export { createObservabilityLogger } from '../shared/events.js';
export { isInputRequiredResult } from '../shared/types.js';

export type {
  McpConnectionEvent,
  McpConnectionState,
  McpObservabilityEvent,
  Emitter,
  Disposable,
  Event,
} from '../shared/events.js';

export type {
  BaseClient,
  BaseClientProvider,
  ToolClient,
  ToolClientProvider,
  ToolInfo,
  McpRpcRequest,
  McpRpcResponse,
  ConnectRequest,
  ConnectResponse,
  ListToolsResponse,
  CallToolRequest,
  CallToolResponse,
  InputRequiredCallOptions,
} from '../shared/types.js';

export type {
  Session,
  SessionMutationEvent,
  SessionMutationListener,
  SessionMutationType,
} from './storage/types.js';

/** Re-export MCP SDK types & helpers for convenience */
export {
  DpopSession,
  generateDpopKeyPair,
  AuthorizationServerMismatchError,
  InsufficientScopeError,
  IssuerMismatchError,
  UrlElicitationRequiredError,
  withInputRequired,
  getSupportedElicitationModes,
} from '@modelcontextprotocol/client';

export {
  SkillsClient,
  SkillVerificationError,
  SKILLS_EXTENSION_ID,
} from '@modelcontextprotocol/client/ext/skills';

export type {
  OAuthClientMetadata,
  OAuthClientInformation,
  OAuthClientInformationFull,
  OAuthClientInformationMixed,
  OAuthClientProvider,
  OAuthClientInformationContext,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
  OAuthTokens,
  DiscoverResult,
  PriorDiscovery,
  ProtocolEra,
  SdkLogger,
  ClientExtension,
  ClientExtensionContext,
  DpopKeyPair,
  DpopAlg,
  InputRequiredResult,
  InputRequests,
  InputResponses,
  InputRequest,
  InputResponse,
  ElicitRequest,
  ElicitResult,
} from '@modelcontextprotocol/client';

export type {
  Skill,
  SkillListing,
  SkillFile,
  SkillCacheScope,
  DirectoryResource,
  InvalidSkillEntry,
  SkillsClientOptions,
} from '@modelcontextprotocol/client/ext/skills';

export type {
  ListToolsResult,
  CallToolResult,
  Tool,
} from '@modelcontextprotocol/client';
