
import type { McpClient } from '../mcp/client.js';
import type { AuthorizationRounds } from '../mcp/authorization-rounds.js';
import type {
    OAuthTokens,
    OAuthClientInformationMixed,
    StoredOAuthTokens,
    StoredOAuthClientInformation,
    OAuthDiscoveryState,
    ClientOptions,
    DiscoverResult,
    PriorDiscovery,
} from "@modelcontextprotocol/client";

export interface OAuthState {
    nonce: string;
    sessionId: string;
    serverId: string;
    createdAt: number;
    /** Optional client_id bound to this authorization request to reject callbacks from replaced registrations. */
    clientId?: string;
}

export type SessionStatus = 'pending' | 'active';

export type ToolPolicyMode = 'all' | 'allowlist' | 'denylist';
export type StoredMcpTransportType = 'sse' | 'streamable-http';

export interface StoredMcpTransportOptions {
    type?: StoredMcpTransportType;
    /** Persisted Streamable HTTP transport session ID (`mcp-session-id`) for cold-start session resume. */
    sessionId?: string;
    protocolVersion?: string;
    redirectPolicy?: 'same-origin' | 'follow';
    onInsufficientScope?: 'reauthorize' | 'throw';
    maxStepUpRetries?: number;
}

export type StoredMcpSdkClientOptions = Pick<
    ClientOptions,
    | 'capabilities'
    | 'versionNegotiation'
    | 'inputRequired'
    | 'supportedProtocolVersions'
    | 'enforceStrictCapabilities'
    | 'listMaxPages'
    | 'cachePartition'
    | 'defaultCacheTtlMs'
    | 'openTelemetry'
>;

export interface StoredMcpServerOptions {
    clientMetadataUrl?: string;
    skipOfflineAccessConsentPrompt?: boolean;
    client?: StoredMcpSdkClientOptions;
    transport?: StoredMcpTransportOptions;
    discoverResult?: DiscoverResult;
    priorDiscovery?: PriorDiscovery;
    /** Per-scope authorization / step-up round counter to prevent infinite OAuth loops. */
    authorizationRounds?: AuthorizationRounds;
}
export interface ToolPolicy {
    mode: ToolPolicyMode;
    toolIds: string[];
    updatedAt?: number;
}

export interface Session {
    sessionId: string;
    serverId?: string; // Database server ID for mapping
    serverName?: string;
    serverUrl: string;
    serverOptions?: StoredMcpServerOptions | null;
    callbackUrl: string;
    createdAt: number;
    updatedAt?: number;
    /**
     * Storage-owned expiration timestamp for pending/inactive sessions.
     * Active sessions use updatedAt-based dormancy cleanup instead.
     */
    expiresAt?: number | null;
    userId: string;
    headers?: Record<string, string>;
    authUrl?: string | null;
    /**
     * Session status marker used for lifecycle cleanup:
     * - pending: short-lived intermediate/auth-pending session state
     * - active: restorable session after successful connection/auth completion
     */
    status?: SessionStatus;
    toolPolicy?: ToolPolicy;
    /** When false, the session is excluded from agent tool discovery and RPC access. Defaults to true. */
    enabled?: boolean;
    clientInformation?: StoredOAuthClientInformation | OAuthClientInformationMixed | null;
    tokens?: StoredOAuthTokens | OAuthTokens | null;
    discoveryState?: OAuthDiscoveryState | null;
    codeVerifier?: string | null;
    codeVerifierChallenge?: string | null;
    codeVerifierNonce?: string | null;
    clientId?: string | null;
    oauthState?: OAuthState | null;
    /**
     * Arbitrary caller-supplied key-value pairs stored alongside the session.
     * The library stores this opaquely and never reads or interprets it.
     * Use it to attach your own reference IDs (e.g. a catalog server ID, tenant ID, etc.).
     */
    metadata?: Record<string, string>;
}

export interface SessionCredentials {
    sessionId: string;
    userId: string;
    clientInformation?: StoredOAuthClientInformation | OAuthClientInformationMixed | null;
    tokens?: StoredOAuthTokens | OAuthTokens | null;
    discoveryState?: OAuthDiscoveryState | null;
    codeVerifier?: string | null;
    codeVerifierChallenge?: string | null;
    codeVerifierNonce?: string | null;
    clientId?: string | null;
    oauthState?: OAuthState | null;
}

export type SessionMutationType = 'create' | 'update' | 'delete';

export interface SessionMutationEvent {
    type: SessionMutationType;
    userId: string;
    sessionId: string;
    timestamp: number;
    session?: Session;
    patch?: Partial<Session>;
}

export type SessionMutationListener = (event: SessionMutationEvent) => void | Promise<void>;

export interface SetClientOptions {
    sessionId: string;
    serverId?: string; // Database server ID
    serverName?: string; // Human-readable server name
    client?: McpClient;
    serverUrl?: string;
    callbackUrl?: string;
    serverOptions?: StoredMcpServerOptions | null;
    userId?: string;
    headers?: Record<string, string>;
}

/**
 * Interface for MCP session stores.
 */
export type GetOptions = {
    includeCredentials?: boolean;
};

export interface SessionFilter {
    /** Filter by server identifier */
    serverId?: string;
    /** Filter by server endpoint URL */
    serverUrl?: string;
    /** Filter by session status */
    status?: SessionStatus;
    /** Filter by enabled/disabled state */
    enabled?: boolean;
    /** Maximum number of sessions to return */
    limit?: number;
    /** Number of sessions to skip */
    offset?: number;
}

export type SessionResult = Session;

export interface SessionStore {
    /**
     * Optional initialization (e.g., database connection)
     */
    init?(): Promise<void>;

    /**
     * Generates a unique session ID
     */
    generateSessionId(): string;

    /**
     * Creates a new session. Throws if session already exists.
     * @param session - Session data to create
     */
    create(session: Session): Promise<void>;

    /**
     * Updates an existing session with partial data. Throws if session does not exist.
     * @param userId - User identifier
     * @param sessionId - Session identifier
     * @param data - Partial session data to update
     */
    update(userId: string, sessionId: string, data: Partial<Session>): Promise<void>;

    /**
     * Patches runtime credentials for an existing session.
     * These values are separated from connection metadata in durable SQL stores.
     */
    patchCredentials(userId: string, sessionId: string, data: Partial<SessionCredentials>): Promise<void>;

    /**
     * Retrieves a session, optionally including its credential fields in one round-trip.
     * When includeCredentials is true, the returned session has credential fields
     * (clientInformation, tokens, codeVerifier, etc.) populated from storage.
     * When false or undefined, credential fields are left as undefined.
     */
    get(userId: string, sessionId: string, options?: GetOptions): Promise<SessionResult | null>;

    /**
     * Finds a single session matching the filter.
     */
    findOne?(userId: string, filter: SessionFilter, options?: GetOptions): Promise<SessionResult | null>;

    /**
     * Retrieves runtime credentials for a session.
     */
    getCredentials(userId: string, sessionId: string): Promise<SessionCredentials | null>;

    /**
     * Clears runtime credentials without removing connection metadata.
     */
    clearCredentials(userId: string, sessionId: string): Promise<void>;

    /**
     * Gets full session data for sessions owned by a user, with optional filtering.
     */
    list(userId: string, filter?: SessionFilter): Promise<Session[]>;

    /**
     * Removes a session
     */
    delete(userId: string, sessionId: string): Promise<void>;

    /**
     * Gets all session IDs owned by a user
     */
    listIds(userId: string): Promise<string[]>;

    /**
     * Gets all session IDs across all users (Admin)
     */
    listAllIds(): Promise<string[]>;

    /**
     * Clears all sessions (Admin)
     */
    clearAll(): Promise<void>;

    /**
     * Clean up expired sessions
     */
    cleanupExpired(): Promise<void>;

    /**
     * Disconnect from storage backend
     */
    disconnect(): Promise<void>;
}
