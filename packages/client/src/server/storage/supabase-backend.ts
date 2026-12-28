import type { SupabaseClient } from '@supabase/supabase-js';
import type { SessionStore, Session, SessionCredentials, GetOptions, SessionResult, SessionFilter } from './types.js';
import { generateSessionId } from '../../shared/utils.js';
import { encryptObject, decryptObject } from './crypto.js';
import { resolveSessionExpiresAt } from './session-lifecycle.js';
import { DORMANT_SESSION_EXPIRATION_MS } from '../../shared/constants.js';

export class SupabaseStorageBackend implements SessionStore {
    constructor(private supabase: SupabaseClient) {}

    async init(): Promise<void> {
        await this.assertTable('mcp_sessions', 'session_id');
    }

    private async assertTable(table: string, column: string): Promise<void> {
        const { error } = await this.supabase
            .from(table)
            .select(column)
            .limit(0);

        if (!error) return;

        if (error.code === '42P01') {
            throw new Error(
                `[SupabaseStorage] Table "${table}" not found in your database. ` +
                'Please run "npx mcp-ts supabase-init" to set up the required storage schema.'
            );
        }

        throw new Error(`[SupabaseStorage] Initialization check failed for "${table}": ${error.message}`);
    }

    generateSessionId(): string {
        return generateSessionId();
    }

    private mapRowToSessionData(row: any): Session {
        return {
            sessionId: row.session_id,
            serverId: row.server_id,
            serverName: row.server_name,
            serverUrl: row.server_url,
            serverOptions: row.server_options ?? undefined,
            callbackUrl: row.callback_url,
            createdAt: new Date(row.created_at).getTime(),
            updatedAt: new Date(row.updated_at ?? row.created_at).getTime(),
            expiresAt: row.expires_at ? new Date(row.expires_at).getTime() : null,
            userId: row.user_id,
            headers: decryptObject(row.headers),
            authUrl: row.auth_url,
            status: row.status ?? 'auth_required',
            error: row.error ?? null,
            runtimeState: row.runtime_state ?? undefined,
            clientInformation: decryptObject(row.client_information),
            tokens: decryptObject(row.tokens),
            discoveryState: decryptObject(row.discovery_state),
            codeVerifier: decryptObject(row.code_verifier),
            clientId: row.client_id,
            oauthState: row.oauth_state,
            dpop: decryptObject(row.dpop),
            enabled: row.enabled ?? true,
            metadata: row.metadata ?? undefined,
        };
    }

    private hasCredentialData(data: Partial<SessionCredentials>): boolean {
        return (
            'clientInformation' in data ||
            'tokens' in data ||
            'discoveryState' in data ||
            'codeVerifier' in data ||
            'clientId' in data ||
            'oauthState' in data ||
            'dpop' in data
        );
    }

    async create(session: Session): Promise<void> {
        const { sessionId, userId } = session;
        if (!sessionId || !userId) throw new Error('userId and sessionId required');

        const status = session.status ?? 'auth_required';
        const createdAt = new Date(session.createdAt || Date.now()).toISOString();
        const updatedAt = new Date(session.updatedAt ?? session.createdAt ?? Date.now()).toISOString();
        const expiresAt = resolveSessionExpiresAt(status, new Date(createdAt).getTime());

        const insertData: Record<string, unknown> = {
            session_id: sessionId,
            user_id: userId,
            server_id: session.serverId,
            server_name: session.serverName,
            server_url: session.serverUrl,
            server_options: session.serverOptions ?? null,
            callback_url: session.callbackUrl,
            created_at: createdAt,
            updated_at: updatedAt,
            headers: encryptObject(session.headers),
            auth_url: session.authUrl ?? null,
            status,
            expires_at: expiresAt === null ? null : new Date(expiresAt).toISOString(),
            error: session.error ?? null,
            runtime_state: session.runtimeState ?? null,
            metadata: session.metadata ?? null,
        };

        const { error } = await this.supabase
            .from('mcp_sessions')
            .insert(insertData);

        if (error) {
            if (error.code === '23505') {
                throw new Error(`Session ${sessionId} already exists`);
            }
            throw new Error(`Failed to create session in Supabase: ${error.message}`);
        }

    }

    async update(userId: string, sessionId: string, data: Partial<Session>): Promise<void> {
        const updateData: any = {
            updated_at: new Date().toISOString(),
        };

        if ('serverId' in data) updateData.server_id = data.serverId;
        if ('serverName' in data) updateData.server_name = data.serverName;
        if ('serverUrl' in data) updateData.server_url = data.serverUrl;
        if ('serverOptions' in data) updateData.server_options = data.serverOptions ?? null;
        if ('callbackUrl' in data) updateData.callback_url = data.callbackUrl;
        if ('status' in data) {
            const status = data.status ?? 'auth_required';
            const expiresAt = resolveSessionExpiresAt(status);
            updateData.status = status;
            updateData.expires_at = expiresAt === null ? null : new Date(expiresAt).toISOString();
        }
        if ('headers' in data) updateData.headers = encryptObject(data.headers);
        if ('authUrl' in data) updateData.auth_url = data.authUrl ?? null;
        if ('error' in data) updateData.error = data.error ?? null;
        if ('runtimeState' in data) updateData.runtime_state = data.runtimeState ?? null;
        if ('enabled' in data) updateData.enabled = data.enabled;
        const shouldMergeMetadata = data.metadata !== null && data.metadata !== undefined;
        if (data.metadata === null) {
            updateData.metadata = null;
        }

        const shouldUpdateSession = Object.keys(updateData).some((key) => key !== 'updated_at');

        let updatedRows: any[] | null = null;
        if (shouldUpdateSession) {
            const result = await this.supabase
                .from('mcp_sessions')
                .update(updateData)
                .eq('user_id', userId)
                .eq('session_id', sessionId)
                .select('id');

            if (result.error) {
                throw new Error(`Failed to update session: ${result.error.message}`);
            }
            updatedRows = result.data;
        }

        if (shouldMergeMetadata) {
            const rpcResult = await this.supabase.rpc('merge_mcp_session_metadata', {
                p_user_id: userId,
                p_session_id: sessionId,
                p_patch: data.metadata,
            });
            if (rpcResult.error) {
                throw new Error(`Failed to merge session metadata: ${rpcResult.error.message}`);
            }
            updatedRows = Array.isArray(rpcResult.data) ? rpcResult.data : updatedRows;
        }

        if (!shouldUpdateSession && !shouldMergeMetadata) {
            const result = await this.supabase
                .from('mcp_sessions')
                .select('id')
                .eq('user_id', userId)
                .eq('session_id', sessionId);

            if (result.error) {
                throw new Error(`Failed to update session: ${result.error.message}`);
            }
            updatedRows = result.data;
        }

        if (!updatedRows || updatedRows.length === 0) {
            throw new Error(`Session ${sessionId} not found for userId ${userId}`);
        }

    }

    async patchCredentials(userId: string, sessionId: string, data: Partial<SessionCredentials>): Promise<void> {
        if (!this.hasCredentialData(data)) return;

        const updateData: Record<string, unknown> = {
            updated_at: new Date().toISOString(),
        };

        if ('clientInformation' in data) updateData.client_information = data.clientInformation == null ? null : encryptObject(data.clientInformation);
        if ('tokens' in data) updateData.tokens = data.tokens == null ? null : encryptObject(data.tokens);
        if ('discoveryState' in data) updateData.discovery_state = data.discoveryState == null ? null : encryptObject(data.discoveryState);
        if ('codeVerifier' in data) updateData.code_verifier = data.codeVerifier == null ? null : encryptObject(data.codeVerifier);
        if ('clientId' in data) updateData.client_id = data.clientId ?? null;
        if ('oauthState' in data) updateData.oauth_state = data.oauthState ?? null;
        if ('dpop' in data) updateData.dpop = data.dpop == null ? null : encryptObject(data.dpop);

        const { error } = await this.supabase
            .from('mcp_sessions')
            .update(updateData)
            .eq('user_id', userId)
            .eq('session_id', sessionId);

        if (error) {
            throw new Error(`Failed to update credentials: ${error.message}`);
        }
    }

    async get(userId: string, sessionId: string, options?: GetOptions): Promise<SessionResult | null> {
        const selection = options?.includeCredentials
            ? '*'
            : 'session_id, user_id, server_id, server_name, server_url, server_options, callback_url, created_at, updated_at, expires_at, headers, auth_url, status, error, runtime_state, enabled, metadata';

        const { data, error } = await this.supabase
            .from('mcp_sessions')
            .select(selection)
            .eq('user_id', userId)
            .eq('session_id', sessionId)
            .maybeSingle();

        if (error) {
            console.error('[SupabaseStorage] Failed to get session:', error);
            return null;
        }

        if (!data) return null;

        return this.mapRowToSessionData(data);
    }

    async findOne(userId: string, filter: SessionFilter, options?: GetOptions): Promise<SessionResult | null> {
        const selection = options?.includeCredentials
            ? '*'
            : 'session_id, user_id, server_id, server_name, server_url, server_options, callback_url, created_at, updated_at, expires_at, headers, auth_url, status, error, runtime_state, enabled, metadata';

        let query = this.supabase
            .from('mcp_sessions')
            .select(selection)
            .eq('user_id', userId);

        if (filter.serverId) {
            query = query.eq('server_id', filter.serverId);
        }
        if (filter.serverUrl) {
            query = query.eq('server_url', filter.serverUrl);
        }
        if (filter.status) {
            query = query.eq('status', filter.status);
        }
        if (filter.enabled !== undefined) {
            query = query.eq('enabled', filter.enabled);
        }

        const { data, error } = await query.maybeSingle();
        if (error) {
            console.error('[SupabaseStorage] Failed to find session:', error);
            return null;
        }

        if (!data) return null;
        return this.mapRowToSessionData(data);
    }

    async getCredentials(userId: string, sessionId: string): Promise<SessionCredentials | null> {
        const { data, error } = await this.supabase
            .from('mcp_sessions')
            .select('client_information, tokens, discovery_state, code_verifier, client_id, oauth_state, dpop')
            .eq('user_id', userId)
            .eq('session_id', sessionId)
            .maybeSingle();

        if (error) {
            console.error('[SupabaseStorage] Failed to get credentials:', error);
            return null;
        }

        if (!data) return null;

        return {
            sessionId,
            userId,
            clientInformation: decryptObject(data.client_information),
            tokens: decryptObject(data.tokens),
            discoveryState: decryptObject(data.discovery_state),
            codeVerifier: decryptObject(data.code_verifier),
            clientId: data.client_id,
            oauthState: data.oauth_state,
            dpop: decryptObject(data.dpop),
        };
    }

    async list(userId: string, filter?: SessionFilter): Promise<Session[]> {
        let query = this.supabase
            .from('mcp_sessions')
            .select('*')
            .eq('user_id', userId);

        if (filter?.serverId) {
            query = query.eq('server_id', filter.serverId);
        }
        if (filter?.serverUrl) {
            query = query.eq('server_url', filter.serverUrl);
        }
        if (filter?.status) {
            query = query.eq('status', filter.status);
        }
        if (filter?.enabled !== undefined) {
            query = query.eq('enabled', filter.enabled);
        }
        if (filter?.offset !== undefined && filter?.limit !== undefined) {
            query = query.range(filter.offset, filter.offset + filter.limit - 1);
        } else if (filter?.limit !== undefined) {
            query = query.limit(filter.limit);
        }

        const { data, error } = await query;
        if (error) {
            console.error(`[SupabaseStorage] Failed to get session data for ${userId}:`, error);
            return [];
        }

        return data.map(row => this.mapRowToSessionData(row));
    }

    async clearCredentials(userId: string, sessionId: string): Promise<void> {
        const { error } = await this.supabase
            .from('mcp_sessions')
            .update({
                client_information: null,
                tokens: null,
                discovery_state: null,
                code_verifier: null,
                client_id: null,
                oauth_state: null,
                dpop: null,
                updated_at: new Date().toISOString(),
            })
            .eq('user_id', userId)
            .eq('session_id', sessionId);

        if (error) {
            throw new Error(`Failed to clear credentials: ${error.message}`);
        }
    }

    async delete(userId: string, sessionId: string): Promise<void> {
        const { error } = await this.supabase
            .from('mcp_sessions')
            .delete()
            .eq('user_id', userId)
            .eq('session_id', sessionId);

        if (error) {
            console.error('[SupabaseStorage] Failed to remove session:', error);
        }
    }

    async listIds(userId: string): Promise<string[]> {
        const { data, error } = await this.supabase
            .from('mcp_sessions')
            .select('session_id')
            .eq('user_id', userId);

        if (error) {
            console.error(`[SupabaseStorage] Failed to get sessions for ${userId}:`, error);
            return [];
        }

        return data.map(row => row.session_id);
    }

    async listAllIds(): Promise<string[]> {
        const { data, error } = await this.supabase
            .from('mcp_sessions')
            .select('session_id');

        if (error) {
            console.error('[SupabaseStorage] Failed to get all sessions:', error);
            return [];
        }

        return data.map(row => row.session_id);
    }

    async clearAll(): Promise<void> {
        const { error } = await this.supabase
            .from('mcp_sessions')
            .delete()
            .neq('session_id', '');

        if (error) {
            console.error('[SupabaseStorage] Failed to clear sessions:', error);
        }
    }

    async cleanupExpired(): Promise<void> {
        const { error: transientError } = await this.supabase
            .from('mcp_sessions')
            .delete()
            .not('expires_at', 'is', null)
            .neq('status', 'active')
            .neq('status', 'error')
            .lt('expires_at', new Date().toISOString());

        if (transientError) {
            console.error('[SupabaseStorage] Failed to cleanup expired inactive sessions:', transientError);
        }

        const dormantCutoff = new Date(Date.now() - DORMANT_SESSION_EXPIRATION_MS).toISOString();
        const { error: dormantError } = await this.supabase
            .from('mcp_sessions')
            .delete()
            .in('status', ['active', 'error'])
            .lt('updated_at', dormantCutoff);

        if (dormantError) {
            console.error('[SupabaseStorage] Failed to cleanup dormant active sessions:', dormantError);
        }
    }

    async disconnect(): Promise<void> {
        // Supabase client handles its own connection pooling over HTTP.
    }
}
