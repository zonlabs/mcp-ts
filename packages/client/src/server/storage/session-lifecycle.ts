import {
    DORMANT_SESSION_EXPIRATION_MS,
    DORMANT_SESSION_EXPIRATION_SECONDS,
    STATE_EXPIRATION_MS,
} from '../../shared/constants.js';
import type { Session, SessionStatus } from './types.js';

export function resolveSessionExpiresAt(status: SessionStatus = 'auth_required', referenceTime = Date.now()): number | null {
    return status === 'active' || status === 'error' ? null : referenceTime + STATE_EXPIRATION_MS;
}

export function resolveSessionRedisTtlSeconds(session: Pick<Session, 'status'>): number {
    return session.status === 'active' || session.status === 'error'
        ? DORMANT_SESSION_EXPIRATION_SECONDS
        : Math.floor(STATE_EXPIRATION_MS / 1000);
}

export function normalizeNewSession(session: Session, now = Date.now()): Session {
    const createdAt = session.createdAt || now;
    const updatedAt = session.updatedAt ?? createdAt;
    const status = session.status ?? 'auth_required';

    return {
        ...session,
        status,
        createdAt,
        updatedAt,
        expiresAt: resolveSessionExpiresAt(status, status === 'active' || status === 'error' ? updatedAt : createdAt),
    };
}

export function mergeSessionUpdate(
    current: Session,
    data: Partial<Session>,
    now = Date.now()
): Session {
    const updatedAt = data.updatedAt ?? now;
    const updated = {
        ...current,
        ...data,
        updatedAt,
    };
    const status = updated.status ?? 'auth_required';

    return {
        ...updated,
        status,
        expiresAt: resolveSessionExpiresAt(status, updatedAt),
    };
}

export function normalizeStoredSession(session: Session): Session {
    const createdAt = session.createdAt || Date.now();
    const updatedAt = session.updatedAt ?? createdAt;
    const status = session.status ?? 'auth_required';
    const expiresAt = status === 'active' || status === 'error'
        ? null
        : session.expiresAt ?? resolveSessionExpiresAt(status, createdAt);

    return {
        ...session,
        status,
        createdAt,
        updatedAt,
        expiresAt,
    };
}

export function isSessionExpired(session: Session, now = Date.now()): boolean {
    const hydrated = normalizeStoredSession(session);

    if (hydrated.status === 'active' || hydrated.status === 'error') {
        return hydrated.updatedAt !== undefined &&
            hydrated.updatedAt < now - DORMANT_SESSION_EXPIRATION_MS;
    }

    return typeof hydrated.expiresAt === 'number' && hydrated.expiresAt < now;
}

