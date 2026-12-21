import type { Tool, ListToolsResult, CallToolResult, InputRequiredResult } from "@modelcontextprotocol/client";
import type { ToolClient, SessionInfo, InputRequiredCallOptions } from '../../shared/types.js';
import { sessions } from '../storage/index.js';
import type { Session } from '../storage/types.js';
import { assertToolAllowed, filterToolsByPolicy } from '../storage/tool-policy.js';
import {
    composeToolCallMiddleware,
    toolPolicyMiddleware,
    type ToolCallContext,
    type ToolCallMiddleware,
} from './tool-call-middleware.js';

/**
 * Internal shape expected from the underlying MCP client.
 * Extends `ToolClient` with the raw `fetchTools` / `listTools` / `callTool`
 * methods so the gateway can fetch unfiltered results and apply policy on top.
 */
type RawToolClient = ToolClient & {
    fetchTools(): Promise<Tool[]>;
    listTools(): Promise<{ tools: Tool[] }>;
    callTool(name: string, args: Record<string, unknown>, options?: InputRequiredCallOptions): Promise<CallToolResult | InputRequiredResult>;
};

export interface ToolPolicyGatewayOptions {
    /**
     * Additional middlewares executed inside `toolPolicyMiddleware` on every
     * `tools/call` invocation (first middleware is outermost among user middlewares).
     */
    middlewares?: readonly ToolCallMiddleware[];
}

/**
 * Policy-enforcement and middleware gateway that wraps a raw `McpClient`.
 *
 * Every `callTool` invocation runs through a unified onion middleware pipeline
 * with `toolPolicyMiddleware` fixed as the outermost layer so downstream
 * middleware can never bypass session `toolPolicy` or swallow policy denials.
 */
export class ToolPolicyGateway implements ToolClient {
    private readonly middlewares: readonly ToolCallMiddleware[];

    constructor(
        private readonly userId: string,
        private readonly sessionId: string,
        private readonly client: RawToolClient,
        options?: ToolPolicyGatewayOptions,
    ) {
        this.middlewares = [
            toolPolicyMiddleware,
            ...(options?.middlewares ?? []),
        ];
    }

    /**
     * Returns whether the underlying MCP client transport is currently connected.
     */
    isConnected(): boolean {
        return this.client.isConnected();
    }

    /**
     * Returns the safe session info from the underlying client.
     */
    get session(): SessionInfo | undefined {
        return this.client.session;
    }

    /**
     * Returns the list of tools for the current session.
     *
     * By default, this returns the **complete, unfiltered** list of tools from
     * the remote server, bypassing any tool-access policy. Pass
     * `{ filtered: true }` to apply the session's `toolPolicy` and **exclude**
     * tools that the policy denies.
     *
     * Internally calls `client.fetchTools()` (which is cache-backed) so no
     * extra network round-trip is incurred when called after `fetchTools()`.
     *
     * @param options.filtered - When `true`, apply the policy filter.
     *                           Defaults to `false`.
     * @returns A `ListToolsResult` containing the matching tools.
     */
    async listTools(options?: { filtered?: boolean }): Promise<ListToolsResult> {
        if (options?.filtered) {
            const session = await this.getSession();
            const allTools = await this.client.fetchTools();
            return { tools: this.filterTools(session, allTools) } as ListToolsResult;
        }
        const tools = await this.client.fetchTools();
        return { tools } as ListToolsResult;
    }

    /**
     * Executes a tool call on the remote server through the unified middleware
     * pipeline (`toolPolicyMiddleware` outermost, followed by any configured
     * user middlewares).
     *
     * @param name - The exact tool name to invoke.
     * @param args - Key/value arguments to pass to the tool.
     * @returns The tool's `CallToolResult` (or `InputRequiredResult` when enabled).
     * @throws {ToolPolicyError} When the tool is blocked by policy or middleware.
     * @throws {Error} When the session does not exist in the store.
     */
    async callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
    async callTool(
        name: string,
        args: Record<string, unknown>,
        options: InputRequiredCallOptions & { allowInputRequired?: false },
    ): Promise<CallToolResult>;
    async callTool(
        name: string,
        args: Record<string, unknown>,
        options: InputRequiredCallOptions,
    ): Promise<CallToolResult | InputRequiredResult>;
    async callTool(
        name: string,
        args: Record<string, unknown>,
        options?: InputRequiredCallOptions,
    ): Promise<CallToolResult | InputRequiredResult> {
        const session = await this.getSession();
        const ctx: ToolCallContext = {
            userId: this.userId,
            sessionId: this.sessionId,
            serverId: this.getPolicyServerId(session),
            session,
            toolName: name,
            args,
            options,
        };

        const execute = composeToolCallMiddleware(
            this.middlewares,
            (finalCtx) => this.client.callTool(finalCtx.toolName, finalCtx.args, finalCtx.options),
        );

        return await execute(ctx);
    }

    /**
     * Filters a raw tools array down to only those permitted by the session's
     * `toolPolicy`.
     *
     * @param session - The session whose policy should be applied.
     * @param tools   - The unfiltered list of tools from the remote server.
     * @returns A subset of `tools` that the policy allows.
     */
    filterTools(session: Session, tools: Tool[]): Tool[] {
        return filterToolsByPolicy(tools, session.toolPolicy, this.getPolicyServerId(session));
    }

    /**
     * Throws if `toolName` is blocked by the session's policy.
     *
     * @param session  - The session whose policy should be enforced.
     * @param toolName - The tool being invoked.
     * @throws {ToolPolicyError} When the tool is not permitted.
     */
    assertAllowed(session: Session, toolName: string): void {
        assertToolAllowed(session.toolPolicy, toolName, this.getPolicyServerId(session));
    }

    /**
     * Loads the session from the store and throws if it does not exist.
     *
     * @returns The fully-hydrated `Session` record.
     * @throws {Error} When the session cannot be found.
     */
    private async getSession(): Promise<Session> {
        const session = await sessions.get(this.userId, this.sessionId);
        if (!session) {
            throw new Error('Session not found');
        }
        return session;
    }

    /**
     * Resolves the server ID to use when evaluating tool policy.
     * Prefers the value from the live client (most accurate) and falls back
     * to the server ID stored on the session record.
     */
    private getPolicyServerId(session: Session): string | undefined {
        return this.client.session?.serverId ?? session.serverId;
    }
}

/**
 * Factory function that creates a `ToolPolicyGateway` for a specific session.
 *
 * Prefer this over constructing `ToolPolicyGateway` directly — it keeps call
 * sites concise and makes it easier to swap the implementation in tests.
 *
 * @param userId    - The owner of the session (used for storage lookups).
 * @param sessionId - The session to enforce policy for.
 * @param client    - The raw MCP client that the gateway wraps.
 * @param options   - Optional gateway options (e.g. `middlewares`).
 * @returns A fully configured `ToolPolicyGateway` instance.
 */
export function createToolPolicyGateway(
    userId: string,
    sessionId: string,
    client: RawToolClient,
    options?: ToolPolicyGatewayOptions,
): ToolPolicyGateway {
    return new ToolPolicyGateway(userId, sessionId, client, options);
}
