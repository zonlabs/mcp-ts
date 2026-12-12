/**
 * Authorization / step-up round cap per MCP authorization spec
 * (2026-07-28, "Step-Up Authorization Flow").
 *
 * Tracks completed OAuth authorization rounds per normalized requested scope
 * set within a sliding window so a misbehaving server that continuously
 * answers 401 or 403 `insufficient_scope` cannot trap a client in an infinite
 * authorization loop.
 *
 * - Rounds are counted independently per requested scope set (`""` when no
 *   scope parameter is present).
 * - Multiple links minted for the same pending round (e.g. retries before the
 *   user completes the callback) share one round and do not burn extra budget.
 * - Once `MAX_AUTHORIZATION_ROUNDS` completed authorizations still result in
 *   another challenge for the same scope set within the window, `startRound`
 *   returns `{ _tag: 'exhausted' }`.
 */

/** Maximum completed authorization rounds allowed for one scope set within the window. */
export const MAX_AUTHORIZATION_ROUNDS = 3;

/** Duration (ms) after which a scope set's round counter expires (1 hour). */
export const AUTHORIZATION_ROUNDS_WINDOW_MS = 60 * 60 * 1000;

/** Maximum unredeemed OAuth state -> scope mappings remembered per session. */
const MAX_REMEMBERED_LINKS = 64;

/** Recorded rounds for a single normalized scope set. */
export interface ScopeAuthorizationRounds {
  readonly rounds: number;
  readonly completed: boolean;
  readonly at: number;
}

/** Serializable per-session authorization round tracker. */
export interface AuthorizationRounds {
  readonly latest: string;
  readonly byScope: Readonly<Record<string, ScopeAuthorizationRounds>>;
  readonly byState?: Readonly<Record<string, string>>;
}

export type AuthorizationRoundDecision =
  | { readonly _tag: 'start'; readonly rounds: AuthorizationRounds }
  | { readonly _tag: 'exhausted'; readonly rounds: number; readonly scope: string };

/**
 * Extracts and normalizes the `scope` parameter from an authorization URL
 * (deduplicated, space-separated, sorted), or `""` when absent.
 */
export function requestedScope(authUrl: string): string {
  let scope: string | null;
  try {
    scope = new URL(authUrl).searchParams.get('scope');
  } catch {
    return '';
  }
  if (!scope) return '';
  return [...new Set(scope.split(/\s+/).filter(Boolean))].sort().join(' ');
}

/** Extracts the `state` query parameter from an authorization URL, if present. */
export function stateOfAuthUrl(authUrl: string): string | undefined {
  try {
    return new URL(authUrl).searchParams.get('state') ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Evaluates whether a new authorization link may be issued for `scope`.
 */
export function startAuthorizationRound(
  previous: AuthorizationRounds | undefined,
  scope: string,
  now: number = Date.now(),
  state?: string | null,
  maxRounds: number = MAX_AUTHORIZATION_ROUNDS,
): AuthorizationRoundDecision {
  if (maxRounds <= 0) {
    return { _tag: 'exhausted', rounds: 0, scope };
  }

  const byScope = liveScopes(previous?.byScope ?? {}, now);
  const current = entryFor(byScope, scope);

  let next: ScopeAuthorizationRounds;
  if (!current) {
    next = { rounds: 1, completed: false, at: now };
  } else if (!current.completed) {
    // Still waiting on the user for this round — refresh timestamp without burning budget.
    next = { ...current, at: now };
  } else if (current.rounds + 1 > maxRounds) {
    return { _tag: 'exhausted', rounds: current.rounds, scope };
  } else {
    next = { rounds: current.rounds + 1, completed: false, at: now };
  }

  const scopes = { ...byScope, [scope]: next };
  return {
    _tag: 'start',
    rounds: {
      latest: scope,
      byScope: scopes,
      byState: rememberLink(previous?.byState ?? {}, scopes, state, scope),
    },
  };
}

/**
 * Marks the round associated with `state` (or `latest` if no state map exists)
 * as completed after a callback successfully exchanges an authorization code.
 */
export function completeAuthorizationRound(
  previous: AuthorizationRounds | undefined,
  state?: string | null,
): AuthorizationRounds | undefined {
  if (!previous) return undefined;
  const links = previous.byState;
  const scope = !links || !state
    ? previous.latest
    : Object.hasOwn(links, state)
      ? links[state]
      : undefined;

  const byState = Object.fromEntries(
    Object.entries(links ?? {}).filter(([link]) => link !== state),
  );
  const current = scope === undefined ? undefined : entryFor(previous.byScope, scope);
  if (scope === undefined || !current) {
    return { ...previous, byState };
  }
  return {
    latest: previous.latest,
    byScope: {
      ...previous.byScope,
      [scope]: { ...current, completed: true },
    },
    byState,
  };
}

/** Safely parses persisted `AuthorizationRounds` from JSON storage. */
export function parseAuthorizationRounds(value: unknown): AuthorizationRounds | undefined {
  if (!isRecord(value) || typeof value.latest !== 'string' || !isRecord(value.byScope)) {
    return undefined;
  }

  const byScope = Object.fromEntries(
    Object.entries(value.byScope).flatMap(([scope, entry]) =>
      isRecord(entry) &&
      typeof entry.rounds === 'number' &&
      typeof entry.completed === 'boolean' &&
      typeof entry.at === 'number'
        ? [[scope, { rounds: entry.rounds, completed: entry.completed, at: entry.at }] as const]
        : [],
    ),
  );

  const byState = isRecord(value.byState)
    ? Object.fromEntries(
        Object.entries(value.byState).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
    : undefined;

  return {
    latest: value.latest,
    byScope,
    ...(byState ? { byState } : {}),
  };
}

/** Human-readable error message when a server exhausts its authorization round cap. */
export function authorizationExhaustedMessage(rounds: number, scope: string): string {
  const scopeClause = scope ? ` for scope "${scope}"` : '';
  return `The server still requires authorization${scopeClause} after ${rounds} completed authorizations. Stopped to avoid an authorization loop; reconnect the server to try again.`;
}

function rememberLink(
  links: Readonly<Record<string, string>>,
  byScope: Readonly<Record<string, ScopeAuthorizationRounds>>,
  state: string | null | undefined,
  scope: string,
): Record<string, string> {
  const kept = Object.entries(links).filter(
    ([link, linkScope]) => link !== state && Object.hasOwn(byScope, linkScope),
  );
  if (state) {
    kept.push([state, scope]);
  }
  return Object.fromEntries(kept.slice(-MAX_REMEMBERED_LINKS));
}

function entryFor(
  byScope: Readonly<Record<string, ScopeAuthorizationRounds>>,
  scope: string,
): ScopeAuthorizationRounds | undefined {
  return Object.hasOwn(byScope, scope) ? byScope[scope] : undefined;
}

function liveScopes(
  byScope: Readonly<Record<string, ScopeAuthorizationRounds>>,
  now: number,
): Record<string, ScopeAuthorizationRounds> {
  return Object.fromEntries(
    Object.entries(byScope).filter(
      ([, entry]) => now - entry.at <= AUTHORIZATION_ROUNDS_WINDOW_MS,
    ),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
