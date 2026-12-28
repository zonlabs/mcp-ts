import {
  SSEClientTransport,
  StreamableHTTPClientTransport,
  SdkHttpError,
  type DiscoverResult,
  type OAuthClientProvider,
  type SdkLogger,
} from '@modelcontextprotocol/client';
import type { AuthorizationTurns, TransportFetch } from './authorization-turns.js';
import type { TransportType } from './client-options.js';
import type { StoredMcpServerOptions, StoredMcpTransportOptions } from '../storage/types.js';
import { assertAllowedUrl, fetchWithinUrlPolicy, type UrlPolicy } from './url-policy.js';

export interface CreateMcpTransportParams {
  type: TransportType;
  serverUrl?: string;
  headers?: Record<string, string>;
  urlPolicy?: UrlPolicy;
  transport?: StoredMcpTransportOptions | null;
  serverOptions?: StoredMcpServerOptions | null;
  negotiatedProtocolVersion?: string;
  discoverResult?: DiscoverResult | null;
  transportSessionId?: string;
  oauthProvider: OAuthClientProvider | null;
  authorizationTurns: AuthorizationTurns;
  logger?: SdkLogger;
}

export function isStaleSessionError(
  error: unknown,
  hasActiveSession: boolean,
): boolean {
  if (error instanceof Error && error.message.includes('MCP_SESSION_EXPIRED')) {
    return true;
  }
  if (error instanceof SdkHttpError && error.status === 404) {
    return hasActiveSession;
  }
  return false;
}

/**
 * Builds a Streamable HTTP or SSE transport layered with timeout handling,
 * stale-session 404 detection, SSRF URL policy enforcement, and concurrent
 * 401 token tracking.
 */
export function createMcpTransport(
  params: CreateMcpTransportParams,
): StreamableHTTPClientTransport | SSEClientTransport {
  if (!params.serverUrl) {
    throw new Error('Server URL is required to create transport');
  }

  const baseUrl = params.urlPolicy
    ? assertAllowedUrl(params.serverUrl, params.urlPolicy)
    : new URL(params.serverUrl);

  const hasAuthorizationHeader = Object.keys(params.headers || {})
    .some((key) => key.toLowerCase() === 'authorization');
  const redirectPolicy =
    params.transport?.redirectPolicy ?? params.serverOptions?.transport?.redirectPolicy;
  const onInsufficientScope =
    params.transport?.onInsufficientScope ?? params.serverOptions?.transport?.onInsufficientScope;
  const maxStepUpRetries =
    params.transport?.maxStepUpRetries ?? params.serverOptions?.transport?.maxStepUpRetries;
  const protocolVersion =
    params.negotiatedProtocolVersion ??
    params.transport?.protocolVersion ??
    params.serverOptions?.transport?.protocolVersion;
  const discoverResult =
    params.discoverResult ??
    params.serverOptions?.discoverResult;
  const rawSessionId =
    params.transportSessionId ??
    params.transport?.sessionId ??
    params.serverOptions?.transport?.sessionId;
  const explicitLegacySessionId = Boolean(params.transport?.sessionId);
  const resumedSessionId =
    params.type === 'streamable-http' &&
    rawSessionId &&
    protocolVersion &&
    (discoverResult !== undefined || (protocolVersion !== '2026-07-28' && explicitLegacySessionId))
      ? rawSessionId
      : undefined;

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
        throw new Error('MCP_SESSION_EXPIRED: Downstream session was not found on the server.');
      }

      return response;
    } finally {
      clearTimeout(timeoutId);
    }
  };

  const policyFetch: TransportFetch = params.urlPolicy
    ? fetchWithinUrlPolicy(timedFetch, params.urlPolicy)
    : timedFetch;

  const useOAuthTurns = !hasAuthorizationHeader && Boolean(params.oauthProvider);
  const transportFetch: TransportFetch = useOAuthTurns
    ? params.authorizationTurns.wrapFetch(policyFetch)
    : policyFetch;

  const transportOptions: Record<string, any> = {
    ...(useOAuthTurns && { authProvider: params.oauthProvider }),
    ...(params.headers && { requestInit: { headers: params.headers } }),
    ...(redirectPolicy !== undefined && { redirectPolicy }),
    ...(params.type === 'streamable-http' && resumedSessionId !== undefined && { sessionId: resumedSessionId }),
    ...(params.type === 'streamable-http' && resumedSessionId !== undefined && protocolVersion !== undefined && { protocolVersion }),
    ...(params.type === 'streamable-http' && onInsufficientScope !== undefined && { onInsufficientScope }),
    ...(params.type === 'streamable-http' && maxStepUpRetries !== undefined && { maxStepUpRetries }),
    fetch: transportFetch,
  };

  const transport = params.type === 'sse'
    ? new SSEClientTransport(baseUrl, transportOptions)
    : new StreamableHTTPClientTransport(baseUrl, transportOptions);

  if (useOAuthTurns && params.oauthProvider) {
    params.authorizationTurns.wrapTransport(transport, params.oauthProvider, params.logger);
  }

  return transport;
}
