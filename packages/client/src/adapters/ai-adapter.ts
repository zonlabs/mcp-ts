import type { JSONSchema7 } from 'json-schema';
import type { ToolSet } from 'ai';
import { ToolRouter } from '../shared/tool-router.js';
import {
    isInputRequiredResult,
    type BaseClient,
    type BaseClientProvider,
    type SessionInfo,
    type ToolClient,
} from '../shared/types.js';
import { executeMetaTool, isMetaTool } from '../shared/meta-tools.js';

export interface AIAdapterOptions {
    /** 
     * Prefix for tool names to avoid collision with other tools.
     * Defaults to the client's serverId in prefixed mode.
     */
    prefix?: string;

    /**
     * Optional ToolRouter for discovery, BM25 indexing, meta-tools, and pinned tools.
     * When provided, exposes meta-tools (and pinned tools) for multi-turn search/execution,
     * or indexes tools for search while routing calls through the router.
     */
    toolRouter?: ToolRouter;

    /**
     * When true, tools are marked with `deferLoading: true` for AI SDK's
     * dynamic tool search mechanism (zero initial context tokens).
     * Uses clean, collision-safe tool names.
     * @default false
     */
    deferLoading?: boolean;

    /**
     * Optional custom callback to determine if a tool requires user approval.
     * Can return a boolean or a Promise<boolean>.
     * If not provided, defaults to checking the tool's `destructiveHint` annotation.
     */
    needsApproval?: (tool: any, args: any) => boolean | Promise<boolean>;

    /**
     * When true, forwards `{ allowInputRequired: true }` to `client.callTool(...)`
     * so stateless 2026-07-28 `input_required` elicitation results are returned
     * intact (with session/tool routing context in `_meta`) instead of throwing.
     * @default false
     */
    allowInputRequired?: boolean;
}

/**
 * Adapter to use MCP tools with the Vercel AI SDK.
 */
export class AIAdapter {
    private jsonSchema: typeof import('ai').jsonSchema | undefined;

    constructor(
        private client: BaseClient | BaseClientProvider,
        private options: AIAdapterOptions = {}
    ) { }

    /**
     * Lazy-loads the jsonSchema function from the AI SDK.
     */
    private async ensureJsonSchema() {
        if (!this.jsonSchema) {
            const { jsonSchema } = await import('ai');
            this.jsonSchema = jsonSchema;
        }
    }

    /**
     * Attaches session/server/tool routing metadata to an `InputRequiredResult`
     * so chat UIs can deterministically resume the originating session and tool.
     */
    private withInputRequiredMeta(
        result: unknown,
        context: { sessionId?: string; serverId?: string; toolName: string }
    ): unknown {
        if (!this.options.allowInputRequired || !isInputRequiredResult(result)) {
            return result;
        }
        const existingMeta = (result as { _meta?: Record<string, unknown> })._meta;
        return {
            ...result,
            _meta: {
                ...(existingMeta ?? {}),
                ...(context.sessionId ? { sessionId: context.sessionId } : {}),
                ...(context.serverId ? { serverId: context.serverId } : {}),
                toolName: context.toolName,
            },
        };
    }

    /**
     * Executes an MCP tool call on a client, forwarding stateless `input_required`
     * opt-in when enabled and tagging any returned elicitation with session/tool context.
     */
    private async executeClientTool(
        client: BaseClient,
        toolName: string,
        args: any,
        session?: SessionInfo
    ): Promise<any> {
        const result = this.options.allowInputRequired
            ? await client.callTool(toolName, args, { allowInputRequired: true })
            : await client.callTool(toolName, args);

        return this.withInputRequiredMeta(result, {
            sessionId: session?.sessionId,
            serverId: session?.serverId,
            toolName,
        });
    }

    /**
     * Executes a routed MCP tool call via ToolRouter, forwarding `allowInputRequired`
     * when enabled and annotating any `InputRequiredResult` with session/tool context.
     */
    private async executeRoutedTool(
        router: ToolRouter,
        toolName: string,
        args: Record<string, unknown>,
        namespace?: string
    ): Promise<any> {
        const result = this.options.allowInputRequired
            ? await router.callTool(toolName, args, namespace, { allowInputRequired: true })
            : await router.callTool(toolName, args, namespace);

        const indexedTool = this.options.allowInputRequired && isInputRequiredResult(result)
            ? router.getToolSchema(toolName, namespace)
            : undefined;

        return this.withInputRequiredMeta(result, {
            sessionId: indexedTool?.sessionId,
            serverId: indexedTool?.serverId,
            toolName,
        });
    }

    /**
     * Lists and maps tools from a single connected client into adapter descriptors.
     */
    private async collectClientTools(client: BaseClient): Promise<Array<{
        tool: any;
        session?: SessionInfo;
        serverId?: string;
        execute: (args: any) => Promise<any>;
    }>> {
        const res = await client.listTools();
        const session = client.session;
        const serverId = session?.serverId;

        return (res.tools ?? []).map((tool) => ({
            tool,
            session,
            serverId,
            execute: (args: any) => this.executeClientTool(client, tool.name, args, session),
        }));
    }

    /**
     * Fetches all MCP tools across client(s) with an execution handler.
     */
    private async fetchTools(): Promise<Array<{
        tool: any;
        session?: SessionInfo;
        serverId?: string;
        execute: (args: any) => Promise<any>;
    }>> {
        const connections = (this.client as BaseClientProvider).connections;
        const isProvider = connections !== null && typeof connections === 'object';
        if (isProvider) {
            const clients = Object.values(connections);

            const results = await Promise.all(
                clients.map(async (client) => {
                    const isConnected = typeof client.isConnected === 'function' ? client.isConnected() : false;
                    if (!isConnected) return [];

                    try {
                        return await this.collectClientTools(client);
                    } catch (error) {
                        const serverId = client.session?.serverId ?? 'unknown';
                        console.error(`[AIAdapter] Failed to fetch tools from ${serverId}:`, error);
                        return [];
                    }
                })
            );

            return results.flat();
        }

        const client = this.client as BaseClient;
        const isConnected = typeof client.isConnected === 'function' ? client.isConnected() : false;
        if (!isConnected) {
            return [];
        }

        try {
            return await this.collectClientTools(client);
        } catch (error) {
            console.error('[AIAdapter] Failed to list tools from client:', error);
            return [];
        }
    }

    /**
     * Transforms raw client tools into an AI SDK ToolSet.
     */
    private transformTools(
        tools: Array<{
            tool: any;
            session?: SessionInfo;
            serverId?: string;
            execute: (args: any) => Promise<any>;
        }>
    ): ToolSet {
        const isDefer = Boolean(this.options.deferLoading ?? false);

        const entries = tools.map(({ tool, session, serverId, execute }) => {
            let toolKey: string;
            if (isDefer) {
                const safeName = tool.name.replace(/[^a-zA-Z0-9_-]/g, '_');
                toolKey = this.options.prefix ? `tool_${this.options.prefix}_${safeName}` : safeName;
            } else {
                const prefix = this.options.prefix ?? serverId?.replace(/-/g, '').substring(0, 8) ?? 'mcp';
                toolKey = `tool_${prefix}_${tool.name}`;
            }

            return [
                toolKey,
                {
                    description: tool.description || (isDefer ? `MCP Tool: ${tool.name}` : undefined),
                    inputSchema: this.jsonSchema!((tool.inputSchema as JSONSchema7) ?? { type: 'object' }),
                    ...(isDefer ? { deferLoading: true } : {}),
                    ...(session ? { mcp: session } : {}),
                    execute: async (args: any) => {
                        try {
                            return await execute(args ?? {});
                        } catch (error) {
                            const errorMessage = error instanceof Error ? error.message : String(error);
                            throw new Error(`Tool execution failed: ${errorMessage}`);
                        }
                    },
                    needsApproval: this.options.needsApproval
                        ? (args: any) => this.options.needsApproval!(tool, args)
                        : (tool.annotations as any)?.destructiveHint === true,
                },
            ];
        });

        // @ts-ignore: ToolSet type inference can be tricky with dynamic imports
        return Object.fromEntries(entries);
    }

    /**
     * Fetches tools from the client(s) and converts them to AI SDK tools.
     */
    async getTools(): Promise<ToolSet> {
        await this.ensureJsonSchema();

        // 1. Resolve base tools through ToolRouter if configured
        if (this.options.toolRouter) {
            return await this.getToolsViaRouter(this.options.toolRouter);
        }

        // 2. Fetch and transform tools directly from client(s)
        const tools = await this.fetchTools();
        return this.transformTools(tools);
    }

    /**
     * Build a ToolSet from a ToolRouter's filtered output.
     *
     *  • When deferLoading is true: all tools have `deferLoading: true` (unless pinned) and clean direct execution via router.
     *  • When deferLoading is false: direct tools are exposed directly.
     */
    private async getToolsViaRouter(router: ToolRouter): Promise<ToolSet> {
        const filteredTools = await router.getFilteredTools();
        const isDefer = Boolean(this.options.deferLoading ?? false);


        const nameCounts = new Map<string, number>();
        for (const tool of filteredTools) {
            nameCounts.set(tool.name, (nameCounts.get(tool.name) ?? 0) + 1);
        }

        const entries = filteredTools.map((tool) => {
            const routedTool = tool as typeof tool & {
                sessionId?: string;
                serverId?: string;
                serverName?: string;
                serverUrl?: string;
                metadata?: Record<string, string>;
                deferLoading?: boolean;
            };
            const namespace = routedTool.serverId ?? routedTool.sessionId;
            const isDuplicate = (nameCounts.get(tool.name) ?? 0) > 1;

            let toolKey: string;
            if (isMetaTool(tool.name)) {
                toolKey = tool.name;
            } else if (isDefer && !this.options.prefix && !isDuplicate) {
                toolKey = tool.name.replace(/[^a-zA-Z0-9_-]/g, '_');
            } else {
                toolKey = this.getRouterToolKey(tool.name, routedTool.sessionId, routedTool.serverId);
            }

            const isPinned = typeof (router as any).isPinned === 'function' ? (router as any).isPinned(tool.name) : false;
            const deferValue = isPinned ? false : (isDefer && !isMetaTool(tool.name));

            const mcp = (routedTool.sessionId || routedTool.serverId) ? {
                sessionId: routedTool.sessionId ?? '',
                serverId: routedTool.serverId,
                serverName: routedTool.serverName ?? routedTool.serverId,
                serverUrl: routedTool.serverUrl,
                metadata: routedTool.metadata,
            } : undefined;

            return [
                toolKey,
                {
                    description: tool.description,
                    inputSchema: this.jsonSchema!(tool.inputSchema as JSONSchema7),
                    ...(isDefer ? { deferLoading: deferValue } : {}),
                    ...(mcp ? { mcp } : {}),
                    execute: async (args: any) => {
                        if (isMetaTool(tool.name)) {
                            const result = await executeMetaTool(
                                tool.name,
                                args,
                                router,
                                (name, toolArgs, targetNamespace) =>
                                    this.executeRoutedTool(router, name, toolArgs, targetNamespace)
                            );
                            if (result) {
                                return result;
                            }
                        }

                        return await this.executeRoutedTool(router, tool.name, args ?? {}, namespace);
                    },
                    needsApproval: this.options.needsApproval
                        ? (args: any) => this.options.needsApproval!(tool, args)
                        : (args: any) => {
                            if (tool.name === 'mcp_execute_tool') {
                                const targetToolName = String(args?.toolName ?? "");
                                const targetNamespace = String(args?.serverId ?? "") || undefined;
                                if (!targetToolName) return false;
                                try {
                                    const targetTool = router.getToolSchema(targetToolName, targetNamespace);
                                    return (targetTool as any)?.annotations?.destructiveHint === true;
                                } catch {
                                    return false;
                                }
                            }
                            return (tool.annotations as any)?.destructiveHint === true;
                        }
                },
            ];
        });

        // @ts-ignore: ToolSet type inference can be tricky with dynamic imports
        return Object.fromEntries(entries);
    }

    private getRouterToolKey(toolName: string, sessionId?: string, serverId?: string): string {
        const namespace = sessionId ?? serverId ?? 'mcp';
        const normalized = namespace
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '') || 'mcp';
        return `tool_${normalized}_${toolName}`;
    }

    /**
     * Convenience static method to fetch tools in a single line.
     */
    static async getTools(client: BaseClient | BaseClientProvider, options: AIAdapterOptions = {}): Promise<ToolSet> {
        return new AIAdapter(client, options).getTools();
    }
}
