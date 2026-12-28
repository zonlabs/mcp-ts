import { nanoid } from 'nanoid';
import type { Session } from '../storage/types.js';
import type {
  McpServer,
  McpServerAuth,
  McpServerConnectionStatus,
  McpServersCreateParameters,
  McpServersUpdateParameters,
} from '../../shared/types.js';

function isOAuthSession(session: Session): boolean {
  return Boolean(
    session.tokens ||
    session.discoveryState ||
    session.authUrl ||
    (session.status === 'auth_required' && !session.error) ||
    session.serverOptions?.clientMetadataUrl ||
    session.serverOptions?.skipOfflineAccessConsentPrompt !== undefined ||
    (session.serverOptions?.scopes && session.serverOptions.scopes.length > 0)
  );
}

/**
 * Derives the connection status of an MCP server.
 * Returns a discriminated union following Smithery convention.
 */
export function deriveStatus(session: Session): McpServerConnectionStatus {
  if (session.enabled === false) {
    return { state: 'disconnected' };
  }

  if (session.status === 'error' || session.error) {
    return {
      state: 'error',
      message: session.error || 'Connection failed',
    };
  }

  if (isOAuthSession(session)) {
    const isConnected = session.status === 'active' && Boolean(session.tokens);
    if (!isConnected) {
      let validAuthUrl: string | undefined;
      if (session.authUrl) {
        const isExpired = session.expiresAt ? session.expiresAt <= Date.now() : false;
        if (!isExpired) {
          validAuthUrl = session.authUrl;
        }
      }
      return {
        state: 'auth_required',
        ...(validAuthUrl ? { authorizationUrl: validAuthUrl } : {}),
      };
    }
    return { state: 'connected' };
  }

  return { state: 'connected' };
}

/**
 * Derives authentication configuration from a stored session.
 * Secrets (tokens and header values) are redacted from public responses.
 */
export function deriveAuth(session: Session): McpServerAuth {
  const headers = session.headers || {};
  const authHeader = Object.entries(headers).find(([k]) => k.toLowerCase() === 'authorization')?.[1];

  // 1. Bearer authorization header
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    return {
      type: 'bearer',
      // Secret token redacted for security
    };
  }

  // 2. OAuth artifacts
  if (isOAuthSession(session)) {
    const clientMetadataUrl = session.serverOptions?.clientMetadataUrl;
    const skipOfflineAccessConsentPrompt = session.serverOptions?.skipOfflineAccessConsentPrompt;
    const scopes =
      session.serverOptions?.scopes ??
      (session.tokens as any)?.scope?.split(' ').filter(Boolean);

    const config: NonNullable<Extract<McpServerAuth, { type: 'oauth' }>['config']> = {
      ...(clientMetadataUrl ? { clientMetadataUrl } : {}),
      ...(scopes && scopes.length > 0 ? { scopes } : {}),
      ...(skipOfflineAccessConsentPrompt !== undefined ? { skipOfflineAccessConsentPrompt } : {}),
    };

    return {
      type: 'oauth',
      ...(Object.keys(config).length > 0 ? { config } : {}),
    };
  }

  // 3. Custom headers (non-empty, non-bearer)
  if (Object.keys(headers).length > 0) {
    const redactedHeaders: Record<string, string> = {};
    for (const key of Object.keys(headers)) {
      redactedHeaders[key] = '';
    }
    return {
      type: 'custom-headers',
      headers: redactedHeaders,
    };
  }

  return { type: 'none' };
}

/**
 * Transforms an internal storage Session into a public McpServer entity.
 */
export function toMcpServer(session: Session): McpServer {
  const id = session.serverId || session.sessionId;

  let publicMetadata: Record<string, unknown> | undefined;
  if (session.metadata) {
    const cleaned: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(session.metadata)) {
      if (
        key !== 'description' &&
        key !== 'authType' &&
        key !== 'oauthConfig' &&
        key !== 'lastError'
      ) {
        try {
          cleaned[key] = typeof val === 'string' && (val.startsWith('{') || val.startsWith('['))
            ? JSON.parse(val)
            : val;
        } catch {
          cleaned[key] = val;
        }
      }
    }
    if (Object.keys(cleaned).length > 0) {
      publicMetadata = cleaned;
    }
  }

  const createdAt = session.createdAt ? new Date(session.createdAt).toISOString() : new Date().toISOString();
  const updatedAt = session.updatedAt ? new Date(session.updatedAt).toISOString() : undefined;

  return {
    id,
    object: 'mcp_server',
    name: session.serverName || session.serverId || 'MCP Server',
    url: session.serverUrl,
    description: session.metadata?.description,
    enabled: session.enabled !== false,
    status: deriveStatus(session),
    auth: deriveAuth(session),
    metadata: publicMetadata,
    createdAt,
    updatedAt,
  };
}

/**
 * Transforms create parameters into an internal Session record.
 */
export function toSession(params: McpServersCreateParameters): Session {
  const serverId = params.serverId || nanoid(8);
  const sessionId = `sess_${serverId}_${nanoid(8)}`;

  const headers: Record<string, string> = {};
  if (params.auth?.type === 'bearer' && params.auth.token) {
    headers['Authorization'] = `Bearer ${params.auth.token.trim()}`;
  } else if (params.auth?.type === 'custom-headers' && params.auth.headers) {
    Object.assign(headers, params.auth.headers);
  }

  const metadata: Record<string, string> = {};
  if (params.description) {
    metadata.description = params.description;
  }
  if (params.metadata) {
    for (const [k, v] of Object.entries(params.metadata)) {
      metadata[k] = typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
    }
  }

  let clientId: string | undefined = undefined;
  let oauthConfig: NonNullable<Extract<McpServersCreateParameters['auth'], { type: 'oauth' }>['config']> | undefined;

  if (params.auth?.type === 'oauth') {
    oauthConfig = params.auth.config;
    if (oauthConfig?.clientId) clientId = oauthConfig.clientId;
  }

  const now = Date.now();

  const clientMetadataUrl = oauthConfig?.clientMetadataUrl;
  const skipOfflineAccessConsentPrompt = oauthConfig?.skipOfflineAccessConsentPrompt;
  const scopes = oauthConfig?.scopes;
  const serverOptions =
    clientMetadataUrl !== undefined || skipOfflineAccessConsentPrompt !== undefined || scopes !== undefined
      ? {
          ...(clientMetadataUrl ? { clientMetadataUrl } : {}),
          ...(skipOfflineAccessConsentPrompt !== undefined ? { skipOfflineAccessConsentPrompt } : {}),
          ...(scopes && scopes.length > 0 ? { scopes } : {}),
        }
      : undefined;

  const clientInformation =
    params.auth?.type === 'oauth' && params.auth.config?.clientId
      ? {
          client_id: params.auth.config.clientId,
          ...(params.auth.config.clientSecret ? { client_secret: params.auth.config.clientSecret } : {}),
        }
      : undefined;

    return {
      sessionId,
      serverId,
      serverName: params.name,
      serverUrl: params.url,
      callbackUrl: params.callbackUrl || 'http://localhost/oauth/callback',
      userId: params.userId,
      enabled: params.enabled !== false,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      status: params.auth?.type === 'oauth' ? 'auth_required' : 'active',
      metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
      clientId,
      createdAt: now,
      updatedAt: now,
      ...(clientInformation ? { clientInformation } : {}),
      ...(serverOptions ? { serverOptions } : {}),
    };
}

/**
 * Transforms update parameters into a partial Session patch.
 */
export function toSessionPatch(
  params: McpServersUpdateParameters,
  existingSession: Session
): Partial<Session> {
  const patch: Partial<Session> = {
    updatedAt: Date.now(),
  };

  if (params.name !== undefined) patch.serverName = params.name;
  if (params.url !== undefined) patch.serverUrl = params.url;
  if (params.enabled !== undefined) patch.enabled = params.enabled;

  const oauthConfig = params.auth?.type === 'oauth' ? params.auth.config : undefined;
  const clientMetadataUrl = oauthConfig?.clientMetadataUrl;
  const skipOfflineAccessConsentPrompt = oauthConfig?.skipOfflineAccessConsentPrompt;
  const scopes = oauthConfig?.scopes;

  if (clientMetadataUrl !== undefined || skipOfflineAccessConsentPrompt !== undefined || scopes !== undefined) {
    patch.serverOptions = {
      ...(existingSession.serverOptions || {}),
      ...(clientMetadataUrl !== undefined ? { clientMetadataUrl: clientMetadataUrl || undefined } : {}),
      ...(skipOfflineAccessConsentPrompt !== undefined ? { skipOfflineAccessConsentPrompt } : {}),
      ...(scopes !== undefined ? { scopes: scopes.length > 0 ? scopes : undefined } : {}),
    };
  }

  const clearOAuthServerOptions = () => {
    const existing = existingSession.serverOptions;
    if (
      existing?.clientMetadataUrl !== undefined ||
      existing?.skipOfflineAccessConsentPrompt !== undefined ||
      existing?.scopes !== undefined
    ) {
      patch.serverOptions = {
        ...(patch.serverOptions ?? existing ?? {}),
        clientMetadataUrl: undefined,
        skipOfflineAccessConsentPrompt: undefined,
        scopes: undefined,
      };
    }
  };

  const metadata = { ...(existingSession.metadata || {}) };

  if (params.auth !== undefined) {
    delete metadata.authType;
    if (params.auth.type === 'bearer' && params.auth.token) {
      patch.headers = { Authorization: `Bearer ${params.auth.token.trim()}` };
      patch.tokens = null;
      patch.discoveryState = null;
      patch.authUrl = null;
      patch.dpop = null;
      clearOAuthServerOptions();
    } else if (params.auth.type === 'custom-headers' && params.auth.headers) {
      patch.headers = { ...params.auth.headers };
      patch.tokens = null;
      patch.discoveryState = null;
      patch.authUrl = null;
      patch.dpop = null;
      clearOAuthServerOptions();
    } else if (params.auth.type === 'oauth') {
      if (oauthConfig?.clientId) {
        patch.clientId = oauthConfig.clientId;
        patch.clientInformation = {
          client_id: oauthConfig.clientId,
          ...(oauthConfig.clientSecret ? { client_secret: oauthConfig.clientSecret } : {}),
        };
      }
      patch.headers = undefined;
    } else if (params.auth.type === 'none') {
      patch.headers = undefined;
      patch.tokens = null;
      patch.discoveryState = null;
      patch.authUrl = null;
      patch.clientId = null;
      patch.clientInformation = null;
      patch.dpop = null;
      clearOAuthServerOptions();
    }
  }

  if (params.metadata !== undefined || params.description !== undefined || params.auth !== undefined) {
    if (params.description !== undefined) {
      metadata.description = params.description;
    }
    if (params.metadata) {
      for (const [k, v] of Object.entries(params.metadata)) {
        metadata[k] = typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
      }
    }
    patch.metadata = metadata;
  }

  return patch;
}
