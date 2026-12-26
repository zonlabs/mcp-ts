'use client';

import React, { createContext, useContext, useMemo, useRef, useState, useCallback } from 'react';
import { useMcp, type McpConnection, type InputRequiredCallOptions } from '@mcp-ts/client/react';
import type { ToolAccessResult, ToolPolicy } from '@/types/mcp';
import {
  createToolId,
  filterToolsByPolicy,
  isToolAllowed,
  normalizeToolPolicyForUpdate,
  parseToolPolicyMetadata,
  withToolPolicyMetadata,
} from '@/lib/tool-policy';
import { useAuth } from '@/components/providers/AuthProvider';
import { openAuthPopup } from '@/lib/auth-popup-utils';

export type ConnectParams = Parameters<ReturnType<typeof useMcp>['connect']>[0];

export interface McpContextValue {
  connections: McpConnection[];
  connectionMap: Record<string, McpConnection>;
  activeConnections: McpConnection[];
  activeConnectionCount: number;
  status: 'connecting' | 'connected' | 'disconnected' | 'error';
  isInitializing: boolean;
  connect: (params: ConnectParams) => Promise<string>;
  disconnect: (sessionId: string) => Promise<void>;
  reconnect: (params: ConnectParams) => Promise<string>;
  callTool: (
    sessionId: string,
    toolName: string,
    args?: Record<string, unknown>,
    options?: InputRequiredCallOptions,
  ) => Promise<unknown>;
  finishAuth: (state: string, code: string, iss?: string) => Promise<unknown>;
  updateToolPolicy: (
    sessionId: string,
    policy: { mode: ToolPolicy['mode']; toolIds?: string[] }
  ) => Promise<unknown>;
  getToolAccess: (sessionId: string) => Promise<ToolAccessResult>;
  updateSession: (sessionId: string, enabled: boolean) => Promise<{ success: boolean }>;
  listPrompts: (sessionId: string) => Promise<unknown>;
  getPrompt: (sessionId: string, name: string, args?: Record<string, string>) => Promise<unknown>;
  listResources: (sessionId: string) => Promise<unknown>;
  listResourceTemplates: (sessionId: string) => Promise<unknown>;
  readResource: (sessionId: string, uri: string) => Promise<unknown>;
  sseClient: unknown;
  refresh: () => Promise<void>;
}

const McpContext = createContext<McpContextValue | null>(null);

const unauthenticatedMcpContext: McpContextValue = {
  connections: [],
  connectionMap: {},
  activeConnections: [],
  activeConnectionCount: 0,
  status: 'disconnected',
  isInitializing: false,
  connect: async () => '',
  disconnect: async () => undefined,
  reconnect: async () => '',
  callTool: async () => undefined,
  finishAuth: async () => undefined,
  updateToolPolicy: async () => undefined,
  getToolAccess: async () => ({
    toolPolicy: { mode: 'all', toolIds: [] },
    tools: [],
    toolCount: 0,
    allowedToolCount: 0,
  }),
  updateSession: async () => ({ success: false }),
  listPrompts: async () => [],
  getPrompt: async () => undefined,
  listResources: async () => [],
  listResourceTemplates: async () => [],
  readResource: async () => undefined,
  sseClient: null,
  refresh: async () => undefined,
};

export function useMcpContext(): McpContextValue {
  const context = useContext(McpContext);
  if (!context) {
    throw new Error('useMcpContext must be used within an McpProvider');
  }
  return context;
}

export function McpProvider({ children }: { children: React.ReactNode }) {
  const { userSession } = useAuth();
  const userId = userSession?.user?.id;

  if (!userId) {
    return (
      <McpContext.Provider value={unauthenticatedMcpContext}>
        {children}
      </McpContext.Provider>
    );
  }

  return <McpProviderInner userId={userId}>{children}</McpProviderInner>;
}

function McpProviderInner({
  children,
  userId,
}: {
  children: React.ReactNode;
  userId: string;
}) {
  const authInFlightStatesRef = useRef<Set<string>>(new Set());
  const [policyOverrides, setPolicyOverrides] = useState<
    Record<string, { policy: ToolPolicy; metadata: Record<string, string> }>
  >({});

  const mcp = useMcp({
    url: '/api/mcp/sse',
    userId,
    autoConnect: true,
    onRedirect: (url: string) => {
      void (async () => {
        let state: string | null = null;
        try {
          const parsed = new URL(url);
          state = parsed.searchParams.get('state');
          if (!state) return;

          if (authInFlightStatesRef.current.has(state)) return;
          authInFlightStatesRef.current.add(state);

          const authResult = await openAuthPopup({ url });

          if (authResult.code && (authResult.sessionId || authResult.state || state)) {
            const authState = authResult.sessionId || authResult.state || state;
            await mcp.finishAuth(authState, authResult.code);
          }
        } catch (error) {
          const targetSessionId = state ? (state.includes('.') ? state.split('.')[1] : state) : null;
          if (targetSessionId) {
            try {
              await mcp.disconnect(targetSessionId);
            } catch {
              // ignore
            }
          }
        } finally {
          if (state) {
            authInFlightStatesRef.current.delete(state);
          }
        }
      })();
    },
  });

  const connections = useMemo(() => {
    if (Object.keys(policyOverrides).length === 0) {
      return mcp.connections;
    }
    return mcp.connections.map((conn) => {
      const override = policyOverrides[conn.sessionId];
      if (!override) return conn;
      const rawTools = (conn as any).allTools || conn.tools || [];
      return {
        ...conn,
        metadata: override.metadata,
        allTools: rawTools,
        tools: filterToolsByPolicy(rawTools, override.policy, conn.serverId),
      };
    });
  }, [mcp.connections, policyOverrides]);

  const connectionMap = useMemo(() => {
    const map: Record<string, McpConnection> = {};
    for (const conn of connections) {
      map[conn.sessionId] = conn;
    }
    return map;
  }, [connections]);

  const activeConnections = useMemo(() => {
    return connections.filter((c) => c.state === 'READY');
  }, [connections]);

  const activeConnectionCount = activeConnections.length;

  const getToolAccess = useCallback(async (sessionId: string): Promise<ToolAccessResult> => {
    const conn = connectionMap[sessionId];
    const rawTools = (conn as any)?.allTools || conn?.tools || [];
    const policy = parseToolPolicyMetadata(conn?.metadata) || { mode: 'all' as const, toolIds: [] };
    const serverId = conn?.serverId || '';

    const tools = rawTools.map((t: any) => {
      const canonicalId = serverId && !t.name.includes('::') ? createToolId(serverId, t.name) : (t.id || t.name);
      return {
        ...t,
        toolId: canonicalId,
        allowed: isToolAllowed(policy, t.name, serverId),
      };
    });

    return {
      toolPolicy: policy,
      tools,
      toolCount: tools.length,
      allowedToolCount: tools.filter((t: any) => t.allowed).length,
    };
  }, [connectionMap]);

  const updateToolPolicy = useCallback(async (
    sessionId: string,
    policy: { mode: ToolPolicy['mode']; toolIds?: string[] }
  ) => {
    const conn = connectionMap[sessionId];
    const serverId = conn?.serverId || '';

    const canonicalToolIds = policy.toolIds?.map((id) => {
      if (serverId && !id.includes('::')) {
        return createToolId(serverId, id);
      }
      return id;
    });

    const optimisticPolicy = normalizeToolPolicyForUpdate({
      mode: policy.mode,
      toolIds: canonicalToolIds,
    });
    const optimisticMetadata = withToolPolicyMetadata(conn?.metadata, optimisticPolicy);
    const previousOverride = policyOverrides[sessionId];

    // Update UI immediately without waiting for a refresh round-trip
    setPolicyOverrides((prev) => ({
      ...prev,
      [sessionId]: { policy: optimisticPolicy, metadata: optimisticMetadata },
    }));

    try {
      const res = await fetch('/api/mcp/tool-policy', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-mcp-user-id': userId,
        },
        body: JSON.stringify({
          sessionId,
          toolPolicy: {
            mode: policy.mode,
            toolIds: canonicalToolIds,
          },
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: 'Failed to update tool policy' }));
        throw new Error(err.error || 'Failed to update tool policy');
      }

      const result = await res.json() as {
        success: boolean;
        toolPolicy: ToolPolicy;
        metadata: Record<string, string>;
      };

      // Hydrate local state directly from the API response (no extra mcp.refresh() DB call)
      setPolicyOverrides((prev) => ({
        ...prev,
        [sessionId]: {
          policy: result.toolPolicy,
          metadata: result.metadata,
        },
      }));

      const rawTools = (conn as any)?.allTools || conn?.tools || [];
      return {
        ...result,
        tools: filterToolsByPolicy(rawTools, result.toolPolicy, serverId),
      };
    } catch (error) {
      // Roll back optimistic override on failure
      setPolicyOverrides((prev) => {
        const next = { ...prev };
        if (previousOverride) {
          next[sessionId] = previousOverride;
        } else {
          delete next[sessionId];
        }
        return next;
      });
      throw error;
    }
  }, [connectionMap, policyOverrides, userId]);

  const callTool = useCallback(async (
    sessionId: string,
    toolName: string,
    args?: Record<string, unknown>,
    options?: InputRequiredCallOptions,
  ): Promise<unknown> => {
    return mcp.callTool(sessionId, toolName, args ?? {}, options);
  }, [mcp]);

  const contextValue = useMemo<McpContextValue>(() => ({
    connections,
    connectionMap,
    activeConnections,
    activeConnectionCount,
    status: mcp.status,
    isInitializing: mcp.isInitializing,
    connect: mcp.connect,
    disconnect: mcp.disconnect,
    reconnect: mcp.reconnect,
    callTool,
    finishAuth: mcp.finishAuth,
    updateToolPolicy,
    getToolAccess,
    updateSession: mcp.updateSession,
    listPrompts: mcp.listPrompts,
    getPrompt: mcp.getPrompt,
    listResources: mcp.listResources,
    listResourceTemplates: mcp.listResourceTemplates,
    readResource: mcp.readResource,
    sseClient: mcp.sseClient,
    refresh: mcp.refresh,
  }), [
    connections,
    connectionMap,
    activeConnections,
    activeConnectionCount,
    mcp.status,
    mcp.isInitializing,
    mcp.connect,
    mcp.disconnect,
    mcp.reconnect,
    callTool,
    mcp.finishAuth,
    updateToolPolicy,
    getToolAccess,
    mcp.updateSession,
    mcp.listPrompts,
    mcp.getPrompt,
    mcp.listResources,
    mcp.listResourceTemplates,
    mcp.readResource,
    mcp.sseClient,
    mcp.refresh,
  ]);

  return <McpContext.Provider value={contextValue}>{children}</McpContext.Provider>;
}
