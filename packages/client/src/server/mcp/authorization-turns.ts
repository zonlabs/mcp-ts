import type { OAuthClientProvider, SdkLogger } from '@modelcontextprotocol/client';

/** The `fetch` signature accepted by `@modelcontextprotocol/client` HTTP transports. */
export type TransportFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

/** Shape of the adapted auth provider stored internally on SDK HTTP transports. */
type AdaptedUnauthorizedHandler = {
  onUnauthorized?: (context: unknown) => Promise<void>;
};

/**
 * Serializes OAuth 401 re-authorization flows per connection.
 *
 * When several requests fail with `401` simultaneously (for example, parallel
 * `tools/list`, `prompts/list`, and `resources/list` during discovery, or
 * concurrent tool calls against an expired access token), running overlapping
 * `onUnauthorized` calls on the same `OAuthClientProvider` causes rotating
 * refresh tokens to race and dynamic client registrations to interleave.
 *
 * Requests still execute in parallel on the wire. Only their `401` recovery
 * takes turns: if an earlier turn already persisted a newer access token,
 * subsequent queued turns skip re-authorization so the SDK immediately
 * retries with the fresh token. Code exchange (`finishAuth`) also runs through
 * {@link run} so a late refresh cannot overwrite newly exchanged tokens.
 */
export class AuthorizationTurns {
  #tail: Promise<void> = Promise.resolve();
  #pendingCount = 0;
  #lastInteractiveFailure: { tokenSent: string | undefined; error: unknown } | undefined;
  readonly #sentTokens = new WeakMap<Response, string | undefined>();
  #warnedUnwrapped = false;

  /**
   * Wraps a transport `fetch` to remember which access token (Bearer or DPoP)
   * a request carried when it received a `401`.
   */
  wrapFetch(base: TransportFetch | undefined): TransportFetch {
    const baseFetch = base ?? fetch;
    return async (input, init) => {
      const response = await baseFetch(input, init);
      if (response.status === 401) {
        this.#sentTokens.set(response, extractAuthToken(init?.headers));
      }
      return response;
    };
  }

  /**
   * Serializes `onUnauthorized` on an SDK HTTP transport instance.
   *
   * Relies on the SDK's internal `_authProvider` slot; if a future SDK version
   * renames or hides it, logs a single warning and degrades gracefully without
   * throwing.
   */
  wrapTransport(
    transport: object,
    provider: OAuthClientProvider,
    logger?: SdkLogger,
  ): void {
    const adapted = (transport as { _authProvider?: AdaptedUnauthorizedHandler })._authProvider;
    const onUnauthorized = adapted?.onUnauthorized?.bind(adapted);

    if (!adapted || !onUnauthorized) {
      if (!this.#warnedUnwrapped) {
        this.#warnedUnwrapped = true;
        const message =
          '[McpClient] MCP SDK transport does not expose `_authProvider.onUnauthorized`; concurrent 401 flows will not be serialized.';
        if (logger?.warn) {
          logger.warn(message);
        } else {
          console.warn(message);
        }
      }
      return;
    }

    adapted.onUnauthorized = async (context: unknown) => {
      const response = responseOf(context);
      const tokenSent =
        response && this.#sentTokens.has(response)
          ? this.#sentTokens.get(response)
          : await currentAccessToken(provider);

      await this.run(async () => {
        const tokenNow = await currentAccessToken(provider);
        if (tokenNow && tokenNow !== tokenSent) {
          this.#lastInteractiveFailure = undefined;
          return;
        }
        // If an earlier queued turn in this burst already initiated interactive
        // authorization for the same expired token, rethrow its error instead of
        // minting a second state/verifier that would overwrite the first link.
        if (
          this.#lastInteractiveFailure &&
          this.#lastInteractiveFailure.tokenSent === tokenSent
        ) {
          throw this.#lastInteractiveFailure.error;
        }

        const authUrlBefore = readAuthUrl(provider);
        try {
          await onUnauthorized(context);
          this.#lastInteractiveFailure = undefined;
        } catch (error) {
          const authUrlAfter = readAuthUrl(provider);
          if (authUrlAfter && authUrlAfter !== authUrlBefore) {
            this.#lastInteractiveFailure = { tokenSent, error };
          }
          throw error;
        }
      });
    };
  }

  /**
   * Runs `flow` once every previously queued flow has settled, and holds
   * subsequent flows until `flow` settles.
   */
  run<T>(flow: () => Promise<T>): Promise<T> {
    this.#pendingCount += 1;
    const result = this.#tail.then(flow);
    const settle = () => {
      this.#pendingCount -= 1;
      if (this.#pendingCount === 0) {
        this.#lastInteractiveFailure = undefined;
      }
    };
    this.#tail = result.then(settle, settle);
    return result;
  }
}

function readAuthUrl(provider: OAuthClientProvider): string | undefined {
  const candidate = (provider as { authUrl?: unknown }).authUrl;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined;
}

async function currentAccessToken(
  provider: OAuthClientProvider,
): Promise<string | undefined> {
  try {
    return (await provider.tokens())?.access_token;
  } catch {
    return undefined;
  }
}

function extractAuthToken(headers: HeadersInit | undefined): string | undefined {
  if (!headers) return undefined;
  const value = new Headers(headers).get('authorization');
  if (!value) return undefined;
  const match = /^(?:Bearer|DPoP)\s+(.+)$/i.exec(value.trim());
  return match?.[1];
}

function responseOf(context: unknown): Response | undefined {
  if (typeof context !== 'object' || context === null) return undefined;
  const { response } = context as { response?: unknown };
  return response instanceof Response ? response : undefined;
}
