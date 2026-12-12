import { DurableObject } from "cloudflare:workers";

export interface OAuthCodeStoreEnv {
  OAUTH_CODES: DurableObjectNamespace<OAuthCodeStore>;
}

export const OAUTH_CODE_TTL_SECONDS = 60;

export interface OAuthCliSession {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number;
}

interface OAuthCodeRecord extends OAuthCliSession {
  expiresAt: number;
}

export interface OAuthSignInRecord {
  verifier: string;
  next: string;
}

export interface OAuthMcpPendingRecord {
  userId: string;
  serverId: string;
}

/** How long a sign-in (PKCE) session stays valid before it must complete. */
export const OAUTH_SIGN_IN_TTL_SECONDS = 600;

/**
 * One-time authorization-code store.
 *
 * Codes are issued for a short TTL and consumed at most once. Backed by the
 * Durable Object storage so that issue + exchange are serialized on a
 * single instance.
 */
export class OAuthCodeStore extends DurableObject<OAuthCodeStoreEnv> {
  async issue(session: OAuthCliSession, ttlSeconds: number = OAUTH_CODE_TTL_SECONDS): Promise<string> {
    const code = crypto.randomUUID().replace(/-/g, "");
    const record: OAuthCodeRecord = {
      ...session,
      expiresAt: Date.now() + ttlSeconds * 1000,
    };
    await this.ctx.storage.put<OAuthCodeRecord>(code, record, {
      expirationTtl: ttlSeconds,
    } as DurableObjectPutOptions);
    return code;
  }

  async consume(code: string): Promise<OAuthCodeRecord | null> {
    const record = await this.ctx.storage.get<OAuthCodeRecord>(code);
    if (!record) return null;
    await this.ctx.storage.delete(code);
    return record;
  }

  /**
   * Create a sign-in session holding the PKCE verifier. Returns a session id
   * that is appended to the Supabase OAuth redirect so the callback can
   * correlate the returned auth code with the verifier.
   */
  async createSignIn(
    verifier: string,
    next: string,
    ttlSeconds: number = OAUTH_SIGN_IN_TTL_SECONDS,
  ): Promise<string> {
    const sessionId = crypto.randomUUID().replace(/-/g, "");
    const record: OAuthSignInRecord = { verifier, next };
    await this.ctx.storage.put<OAuthSignInRecord>(`signin:${sessionId}`, record, {
      expirationTtl: ttlSeconds,
    } as DurableObjectPutOptions);
    return sessionId;
  }

  /** Single-use retrieval of a sign-in session's PKCE verifier + return URL. */
  async takeSignIn(sessionId: string): Promise<OAuthSignInRecord | null> {
    const key = `signin:${sessionId}`;
    const record = await this.ctx.storage.get<OAuthSignInRecord>(key);
    if (!record) return null;
    await this.ctx.storage.delete(key);
    return record;
  }

  /**
   * Bind a downstream MCP OAuth `state` parameter to its owning user and server
   * so `/oauth/mcp-callback` can finish authorization without a bearer header.
   */
  async bindMcpOAuth(
    state: string,
    record: OAuthMcpPendingRecord,
    ttlSeconds: number = OAUTH_SIGN_IN_TTL_SECONDS,
  ): Promise<void> {
    await this.ctx.storage.put<OAuthMcpPendingRecord>(`mcp_oauth:${state}`, record, {
      expirationTtl: ttlSeconds,
    } as DurableObjectPutOptions);
  }

  /** Single-use retrieval of a pending downstream MCP OAuth state binding. */
  async takeMcpOAuth(state: string): Promise<OAuthMcpPendingRecord | null> {
    const key = `mcp_oauth:${state}`;
    const record = await this.ctx.storage.get<OAuthMcpPendingRecord>(key);
    if (!record) return null;
    await this.ctx.storage.delete(key);
    return record;
  }
}
