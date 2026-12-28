import { AsyncLocalStorage } from 'node:async_hooks';
import {
    validateClientMetadataUrl,
} from "@modelcontextprotocol/client";
import type {
    OAuthClientProvider,
    OAuthClientMetadata,
    OAuthClientInformationMixed,
    OAuthTokens,
    OAuthClientInformationContext,
    OAuthDiscoveryState,
    StoredOAuthClientInformation,
    StoredOAuthTokens,
    SdkLogger,
    DpopSession,
} from "@modelcontextprotocol/client";
import { nanoid } from "nanoid";
import { sessions, type SessionCredentials, type SessionStore } from "../storage/index.js";
import {
    DEFAULT_CLIENT_NAME,
    DEFAULT_CLIENT_URI,
    DEFAULT_LOGO_URI,
    DEFAULT_POLICY_URI,
    SOFTWARE_ID,
    SOFTWARE_VERSION,
    STATE_EXPIRATION_MS,
} from '../../shared/constants.js';
import { formatOAuthState, parseOAuthState } from '../../shared/utils.js';
import { stateOfAuthUrl } from './authorization-rounds.js';

/**
 * Context stored in AsyncLocalStorage for callback-time code verifier resolution.
 * Stores the raw verifier and method directly.
 * This avoids a DB read in codeVerifier() — the verifier is loaded once by the caller
 * (from session.credentials after get({includeCredentials: true})) and propagated through ALS.
 */
interface CodeVerifierContext {
    verifier: string;
    method: 'S256';
}

const codeVerifierContext = new AsyncLocalStorage<CodeVerifierContext>();

/**
 * Run a function inside a code verifier context, providing the raw verifier and method
 * so that codeVerifier() can return them without a DB read.
 */
export function runWithCodeVerifierState<T>(
    verifier: string,
    method: 'S256',
    fn: () => Promise<T>
): Promise<T> {
    return codeVerifierContext.run({ verifier, method }, fn);
}

function base64UrlEncode(bytes: Uint8Array): string {
    let binary = "";
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary)
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
}

async function createCodeChallenge(verifier: string): Promise<string> {
    const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(verifier)
    );
    return base64UrlEncode(new Uint8Array(digest));
}

/**
 * Extension of OAuthClientProvider interface with additional methods
 * Enables server-specific tracking and state management
 */
export interface AgentsOAuthProvider extends OAuthClientProvider {
    authUrl: string | undefined;
    clientId: string | undefined;
    serverId: string | undefined;
    checkState(
        state: string
    ): Promise<{ valid: boolean; serverId?: string; error?: string }>;
    consumeState(state: string): Promise<void>;
    deleteCodeVerifier(): Promise<void>;
    retire?(): void;
    revive?(): void;
    isAuthUrlSpent?(authUrl?: string): boolean;
    readonly clientMetadataDocument?: (OAuthClientMetadata & { client_id: string }) | undefined;
}

import { createOrLoadDpopSession } from './dpop-storage.js';

export type DpopProviderOption =
    | boolean
    | DpopSession
    | (() => DpopSession | undefined | Promise<DpopSession | undefined>);

export interface StorageOAuthClientProviderOptions {
    userId: string;
    serverId: string;
    sessionId: string;
    redirectUrl: string;
    clientName?: string;
    clientUri?: string;
    logoUri?: string;
    policyUri?: string;
    clientMetadataUrl?: string;
    clientInformation?: StoredOAuthClientInformation | OAuthClientInformationMixed;
    cachedTokens?: OAuthTokens;
    sessionStore?: SessionStore;
    onRedirect?: (url: string) => void;
    /** Optional logger for internal OAuth SDK diagnostics (defaults to console). */
    sdkLogger?: SdkLogger;
    /** Omit `prompt=consent` for `offline_access` (e.g., Microsoft Entra ID AADSTS90095). */
    skipOfflineAccessConsentPrompt?: boolean;
    /** Opt-in scope hook for refresh-token requests (e.g., Microsoft Entra ID AADSTS90009). */
    scopeForRefresh?: (tokens: StoredOAuthTokens) => string | undefined | Promise<string | undefined>;
    /** Opt-in DPoP (RFC 9449 / SEP-1932) session or factory for sender-constrained tokens. */
    dpop?: DpopProviderOption;
}

/**
 * Storage-backed OAuth provider implementation for MCP
 * Stores OAuth tokens, client information, and PKCE verifiers using the configured SessionStore
 */
export class StorageOAuthClientProvider implements AgentsOAuthProvider {
    public readonly userId: string;
    public readonly serverId: string;
    public readonly sessionId: string;
    public readonly redirectUrl: string;

    private readonly clientName?: string;
    private readonly clientUri?: string;
    private readonly logoUri?: string;
    private readonly policyUri?: string;
    private readonly _clientMetadataUrl?: string;
    private readonly _sdkLogger?: SdkLogger;
    private readonly _skipOfflineAccessConsentPrompt?: boolean;
    private readonly staticClientInformation?: StoredOAuthClientInformation;

    public readonly scopeForRefresh?: (tokens: StoredOAuthTokens) => string | undefined | Promise<string | undefined>;
    public readonly dpop?: () => DpopSession | undefined | Promise<DpopSession | undefined>;

    private _cachedClientInformation?: StoredOAuthClientInformation;
    private _store: SessionStore;
    private _authUrl: string | undefined;
    private _clientId: string | undefined;
    private _cachedCodeVerifier: string | undefined;
    private _hasCodeVerifier = false;
    private _cachedTokens: OAuthTokens | null | undefined;
    private _dpopSession: DpopSession | undefined;
    private _dpopSessionPromise: Promise<DpopSession> | undefined;
    private _retired = false;
    private _hasPendingState = false;
    private _spentState: string | undefined;
    private onRedirectCallback?: (url: string) => void;

    /**
     * Creates a new session-backed OAuth provider
     * @param options - Provider configuration
     */
    constructor(options: StorageOAuthClientProviderOptions) {
        this.userId = options.userId;
        this.serverId = options.serverId;
        this.sessionId = options.sessionId;
        this.redirectUrl = options.redirectUrl;
        this.clientName = options.clientName;
        this.clientUri = options.clientUri;
        this.logoUri = options.logoUri;
        this.policyUri = options.policyUri;
        validateClientMetadataUrl(options.clientMetadataUrl);
        this._clientMetadataUrl = options.clientMetadataUrl;
        this._sdkLogger = options.sdkLogger;
        this._skipOfflineAccessConsentPrompt = options.skipOfflineAccessConsentPrompt;
        if (options.scopeForRefresh) {
            this.scopeForRefresh = options.scopeForRefresh;
        }
        if (options.dpop === true) {
            this.dpop = () => {
                if (this._dpopSession) return this._dpopSession;
                if (!this._dpopSessionPromise) {
                    this._dpopSessionPromise = (async () => {
                        const creds = await this.getCredentials();
                        const { session, created } = await createOrLoadDpopSession(creds.dpop);
                        if (created && !this._retired) {
                            await this.patchCredentials({ dpop: created });
                        }
                        if (!this._retired) {
                            this._dpopSession = session;
                        }
                        return session;
                    })().catch((err) => {
                        this._dpopSessionPromise = undefined;
                        throw err;
                    });
                }
                return this._dpopSessionPromise;
            };
        } else if (options.dpop) {
            const dpopOpt = options.dpop;
            this.dpop = typeof dpopOpt === 'function' ? dpopOpt : () => dpopOpt;
        }
        this.staticClientInformation = options.clientInformation as StoredOAuthClientInformation | undefined;
        this._cachedClientInformation = options.clientInformation as StoredOAuthClientInformation | undefined;
        if (options.clientInformation?.client_id) {
            this._clientId = options.clientInformation.client_id;
        }
        this._cachedTokens = options.cachedTokens;
        this._store = options.sessionStore ?? sessions;
        this.onRedirectCallback = options.onRedirect;
    }

    get clientMetadata(): OAuthClientMetadata {
        return {
            client_name: this.clientName || DEFAULT_CLIENT_NAME,
            client_uri: this.clientUri || DEFAULT_CLIENT_URI,
            logo_uri: this.logoUri || DEFAULT_LOGO_URI,
            policy_uri: this.policyUri || DEFAULT_POLICY_URI,
            grant_types: ["authorization_code", "refresh_token"],
            redirect_uris: [this.redirectUrl],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
            software_id: SOFTWARE_ID,
            software_version: SOFTWARE_VERSION,
        };
    }

    get clientMetadataUrl(): string | undefined {
        return this._clientMetadataUrl;
    }

    /**
     * Ready-to-serve Client ID Metadata Document (CIMD) payload combining
     * `client_id: clientMetadataUrl` with `clientMetadata`.
     * Returns `undefined` when `clientMetadataUrl` is not configured.
     */
    get clientMetadataDocument(): (OAuthClientMetadata & { client_id: string }) | undefined {
        if (!this._clientMetadataUrl) return undefined;
        return {
            client_id: this._clientMetadataUrl,
            ...this.clientMetadata,
        };
    }

    /** Whether this provider has been retired (its writes to storage are suppressed). */
    get isRetired(): boolean {
        return this._retired;
    }

    /**
     * Retires this provider so any late/in-flight background refresh or discovery
     * write from a replaced or disconnected client cannot clobber a newer connection's
     * persisted credentials.
     */
    retire(): void {
        this._retired = true;
    }

    /** Re-enables storage writes if a retired provider is intentionally reused. */
    revive(): void {
        this._retired = false;
    }

    /**
     * Returns `true` if `authUrl` carries an OAuth `state` parameter that was
     * already redeemed via {@link consumeState}. Prevents re-showing a dead link
     * if a server keeps returning 401 right after callback completion.
     */
    isAuthUrlSpent(authUrl: string | undefined = this._authUrl): boolean {
        if (!authUrl || !this._spentState) return false;
        return stateOfAuthUrl(authUrl) === this._spentState;
    }

    get sdkLogger(): SdkLogger | undefined {
        return this._sdkLogger;
    }

    get skipOfflineAccessConsentPrompt(): boolean | undefined {
        return this._skipOfflineAccessConsentPrompt;
    }

    get clientId() {
        return this._clientId;
    }

    set clientId(clientId_: string | undefined) {
        this._clientId = clientId_;
    }

    /**
     * Loads OAuth credentials from the session store
     * @private
     */
    private async getCredentials(): Promise<SessionCredentials> {
        const data = await this._store.getCredentials(this.userId, this.sessionId);
        if (!data) {
            return { userId: this.userId, sessionId: this.sessionId };
        }
        return data;
    }

    /**
     * Saves OAuth credentials to the session store
     * @param data - Partial OAuth credentials to save
     * @private
     * @throws Error if session doesn't exist (session must be created by controller layer)
     */
    private async patchCredentials(data: Partial<SessionCredentials>): Promise<void> {
        if (this._retired) return;
        await this._store.patchCredentials(this.userId, this.sessionId, data);
    }

    /**
     * Retrieves stored OAuth client information.
     */
    async clientInformation(
        _context?: OAuthClientInformationContext
    ): Promise<StoredOAuthClientInformation | undefined> {
        if (this.staticClientInformation) {
            return this.staticClientInformation as StoredOAuthClientInformation;
        }

        if (this._cachedClientInformation) {
            return this._cachedClientInformation;
        }

        const data = await this.getCredentials();

        // Pre-cache tokens (or absent sentinel) so subsequent tokens() call is 0 DB reads
        if (this._cachedTokens === undefined) {
            this._cachedTokens = data.tokens ?? null;
        }

        if (data.clientId) {
            this._clientId = data.clientId;
            if (data.clientInformation) {
                this._cachedClientInformation = data.clientInformation as StoredOAuthClientInformation;
                return this._cachedClientInformation;
            }
            this._cachedClientInformation = {
                client_id: data.clientId,
            };
            return this._cachedClientInformation;
        }

        return undefined;
    }

    /**
     * Stores OAuth client information
     */
    async saveClientInformation(
        clientInformation: StoredOAuthClientInformation,
        _context?: OAuthClientInformationContext
    ): Promise<void> {
        if (this._retired) return;
        await this.patchCredentials({
            clientInformation,
            clientId: clientInformation.client_id
        });
        this.clientId = clientInformation.client_id;
        this._cachedClientInformation = clientInformation;
    }

    /**
     * Stores OAuth tokens and clears transient discovery state when no interactive
     * authorization link is still awaiting its callback.
     * Discovery is needed across the browser redirect, but once token issuance succeeds
     * it must not pin later re-authorization to this AS so a subsequent 401 can re-read PRM.
     */
    async saveTokens(
        tokens: StoredOAuthTokens,
        _context?: OAuthClientInformationContext
    ): Promise<void> {
        if (this._retired) return;
        let hasPendingLink = this._hasPendingState;
        if (!hasPendingLink) {
            // Serverless / multi-instance check: do not wipe discoveryState if another
            // instance currently has an unexpired interactive OAuth flow in flight.
            const existing = await this.getCredentials();
            hasPendingLink = Boolean(
                existing.oauthState &&
                Date.now() - existing.oauthState.createdAt <= STATE_EXPIRATION_MS
            );
        }
        if (hasPendingLink) {
            await this.patchCredentials({ tokens });
        } else {
            // Clear transient discovery state once tokens are saved so subsequent 401s re-read PRM
            await this.patchCredentials({ tokens, discoveryState: null });
        }
        this._cachedTokens = tokens;
    }

    /**
     * Retrieves stored OAuth discovery state
     */
    async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
        const data = await this.getCredentials();
        return data.discoveryState ?? undefined;
    }

    /**
     * Stores OAuth discovery state
     */
    async saveDiscoveryState(discoveryState: OAuthDiscoveryState): Promise<void> {
        if (this._retired) return;
        await this.patchCredentials({ discoveryState });
    }

    get authUrl() {
        return this._authUrl;
    }

    async state(): Promise<string> {
        this._cachedCodeVerifier = undefined;
        this._hasCodeVerifier = false;
        this._spentState = undefined;
        const nonce = nanoid(32);
        const formatted = formatOAuthState(nonce, this.sessionId);
        if (this._retired) {
            return formatted;
        }
        this._hasPendingState = true;
        await this.patchCredentials({
            oauthState: {
                nonce,
                sessionId: this.sessionId,
                serverId: this.serverId,
                createdAt: Date.now(),
                ...(this._clientId ? { clientId: this._clientId } : {}),
            },
            codeVerifier: null,
        });
        return formatted;
    }

    async checkState(state: string): Promise<{ valid: boolean; serverId?: string; error?: string }> {
        const parsed = parseOAuthState(state);
        if (!parsed) {
            return { valid: false, error: "Invalid OAuth state" };
        }

        if (parsed.sessionId !== this.sessionId) {
            return { valid: false, error: "OAuth state mismatch" };
        }

        const data = await this._store.getCredentials(this.userId, parsed.sessionId);

        if (!data) {
            return { valid: false, error: "Session not found" };
        }

        const oauthState = data.oauthState;
        if (!oauthState) {
            return { valid: false, error: "OAuth state not found" };
        }

        if (
            oauthState.nonce !== parsed.nonce ||
            oauthState.sessionId !== parsed.sessionId ||
            oauthState.serverId !== this.serverId
        ) {
            return { valid: false, error: "OAuth state mismatch" };
        }

        const currentClientId = this._clientId ?? data.clientId ?? data.clientInformation?.client_id;
        if (oauthState.clientId && currentClientId && oauthState.clientId !== currentClientId) {
            return { valid: false, error: "OAuth client mismatch" };
        }

        if (Date.now() - oauthState.createdAt > STATE_EXPIRATION_MS) {
            return { valid: false, error: "OAuth state expired" };
        }

        return { valid: true, serverId: oauthState.serverId };
    }

    async consumeState(state: string): Promise<void> {
        const result = await this.checkState(state);
        if (!result.valid) {
            throw new Error(result.error || "Invalid OAuth state");
        }

        this._hasPendingState = false;
        this._spentState = state;
        await this.patchCredentials({ oauthState: null });
    }

    async redirectToAuthorization(authUrl: URL): Promise<void> {
        if (this._retired) return;
        this._authUrl = authUrl.toString();

        // Extract PKCE parameters from auth URL and persist verifier
        // keyed by state nonce for callback-time retrieval.
        const codeChallenge = authUrl.searchParams.get("code_challenge");
        const state = authUrl.searchParams.get("state");

        if (this._cachedCodeVerifier && codeChallenge && state) {
            const expectedChallenge = await createCodeChallenge(this._cachedCodeVerifier);
            if (expectedChallenge === codeChallenge) {
                const parsed = parseOAuthState(state);
                if (parsed) {
                    await this.patchCredentials({
                        codeVerifier: this._cachedCodeVerifier,
                    });
                }
            }
        }

        if (this.onRedirectCallback) {
            this.onRedirectCallback(authUrl.toString());
        }
    }

    async invalidateCredentials(
        scope: "all" | "client" | "tokens" | "verifier" | "discovery"
    ): Promise<void> {
        if (this._retired) return;
        if (scope === "all") {
            this._cachedTokens = undefined;
            this._cachedClientInformation = undefined;
            this._clientId = undefined;
            this._dpopSession = undefined;
            this._dpopSessionPromise = undefined;
            this._hasPendingState = false;
            this._spentState = undefined;
            await this._store.delete(this.userId, this.sessionId);
        } else {
            const updates: Partial<SessionCredentials> = {};

            if (scope === "client") {
                this._cachedClientInformation = undefined;
                this._clientId = undefined;
                updates.clientInformation = null;
                updates.clientId = null;
            } else if (scope === "tokens") {
                this._cachedTokens = undefined;
                updates.tokens = null;
            } else if (scope === "verifier") {
                this._cachedCodeVerifier = undefined;
                this._hasCodeVerifier = false;
                updates.codeVerifier = null;
            } else if (scope === "discovery") {
                updates.discoveryState = null;
            }
            await this.patchCredentials(updates);
        }
    }

    async saveCodeVerifier(verifier: string): Promise<void> {
        if (this._hasCodeVerifier) {
            return;
        }

        this._cachedCodeVerifier = verifier;
        this._hasCodeVerifier = true;
    }

    async codeVerifier(): Promise<string> {
        if (this._cachedCodeVerifier) {
            return this._cachedCodeVerifier;
        }

        // ALS context carries the raw verifier directly (set by the caller via
        // runWithCodeVerifierState), avoiding a DB read at callback time.
        const ctx = codeVerifierContext.getStore();
        if (ctx?.verifier) {
            return ctx.verifier;
        }

        // Cross-instance fallback: read verifier from DB (no ALS context).
        const data = await this.getCredentials();
        if (data.codeVerifier) {
            return data.codeVerifier;
        }

        throw new Error("No code verifier found");
    }

    async deleteCodeVerifier(): Promise<void> {
        this._cachedCodeVerifier = undefined;
        this._hasCodeVerifier = false;
        if (this._retired) return;
        await this.patchCredentials({
            codeVerifier: null,
        });
    }

    async tokens(_context?: OAuthClientInformationContext): Promise<StoredOAuthTokens | undefined> {
        if (this._cachedTokens !== undefined) {
            return (this._cachedTokens ?? undefined) as StoredOAuthTokens | undefined;
        }

        const data = await this.getCredentials();

        this._cachedTokens = data.tokens ?? null;

        if (data.clientId && !this._clientId) {
            this._clientId = data.clientId;
        }

        return (data.tokens ?? undefined) as StoredOAuthTokens | undefined;
    }
}
