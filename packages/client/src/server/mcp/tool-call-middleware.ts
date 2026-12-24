import type { CallToolResult, InputRequiredResult, ListToolsResult } from '@modelcontextprotocol/client';
import type { InputRequiredCallOptions } from '../../shared/types.js';
import type { Session } from '../storage/types.js';
import { assertToolAllowed, filterToolsByPolicy } from '../storage/tool-policy.js';

/**
 * Union of legitimate return values from a `tools/call` invocation.
 *
 * Multi-round `input_required` responses are returned as normal values (not
 * thrown as errors) so retry and error-handling middleware treat them as
 * completed turns rather than failures.
 */
export type ToolCallResult = CallToolResult | InputRequiredResult;

/**
 * Shared fields passed through every `McpMiddleware` hook context.
 */
export interface McpMiddlewareContextBase {
    readonly userId: string;
    readonly sessionId: string;
    readonly serverId?: string;
    readonly session?: Session;
}

/**
 * Context passed through `McpMiddleware.onCallTool` for a single `tools/call` invocation.
 */
export interface ToolCallContext extends McpMiddlewareContextBase {
    readonly toolName: string;
    readonly args: Record<string, unknown>;
    readonly options?: InputRequiredCallOptions;
    readonly bypassPolicy?: boolean;
}

/**
 * Context passed through `McpMiddleware.onListTools` for a `tools/list` invocation.
 */
export interface ListToolsContext extends McpMiddlewareContextBase {
    readonly filtered?: boolean;
}

/**
 * Invokes the next middleware in the `onCallTool` chain (or the underlying MCP client).
 */
export type ToolCallNext = (ctx: ToolCallContext) => Promise<ToolCallResult>;

/**
 * Invokes the next middleware in the `onListTools` chain (or the underlying MCP client).
 */
export type ListToolsNext = (ctx: ListToolsContext) => Promise<ListToolsResult>;

/**
 * Onion-style middleware wrapping a `tools/call` execution.
 *
 * Call `await next(ctx)` to continue down the chain (optionally with modified
 * `ctx` or transforming the returned `ToolCallResult`). Deny execution by
 * throwing a `ToolPolicyError` (or another error) before calling `next()`.
 */
export type ToolCallMiddleware = (
    ctx: ToolCallContext,
    next: ToolCallNext,
) => Promise<ToolCallResult>;

/**
 * Onion-style middleware wrapping a `tools/list` execution.
 *
 * Call `await next(ctx)` to retrieve the tool list from downstream handlers,
 * then optionally inspect, filter, or augment the returned `ListToolsResult`.
 */
export type ListToolsMiddleware = (
    ctx: ListToolsContext,
    next: ListToolsNext,
) => Promise<ListToolsResult>;

/**
 * FastMCP-style hook-based middleware for `McpClient` operations.
 *
 * Implement only the hooks you need — each hook runs in onion order
 * (first middleware runs first on the way in, last on the way out).
 */
export interface McpMiddleware {
    onCallTool?: ToolCallMiddleware;
    onListTools?: ListToolsMiddleware;
}

/**
 * Built-in outermost middleware that enforces the session's `toolPolicy`
 * (`all` | `allowlist` | `denylist`) on both `tools/call` and `tools/list`
 * before any downstream user middleware or upstream execution runs.
 *
 * - `onCallTool`: throws `ToolPolicyError` when the tool is blocked.
 * - `onListTools`: filters the returned list when `ctx.filtered` is `true`.
 */
export const toolPolicyMiddleware: McpMiddleware = {
    async onCallTool(ctx, next) {
        if (!ctx.bypassPolicy) {
            assertToolAllowed(ctx.session?.toolPolicy, ctx.toolName, ctx.serverId ?? ctx.session?.serverId);
        }
        return await next(ctx);
    },
    async onListTools(ctx, next) {
        const result = await next(ctx);
        if (ctx.filtered && ctx.session?.toolPolicy) {
            return {
                ...result,
                tools: filterToolsByPolicy(result.tools, ctx.session.toolPolicy, ctx.serverId ?? ctx.session.serverId),
            };
        }
        return result;
    },
};

/**
 * Composes an ordered list of onion middlewares around a terminal handler
 * (first middleware runs first on the way in, last on the way out).
 */
export function composeMiddleware<TCtx, TResult>(
    middlewares: readonly ((ctx: TCtx, next: (ctx: TCtx) => Promise<TResult>) => Promise<TResult>)[],
    terminal: (ctx: TCtx) => Promise<TResult>,
): (ctx: TCtx) => Promise<TResult> {
    return middlewares.reduceRight<(ctx: TCtx) => Promise<TResult>>(
        (next, mw) => (ctx) => mw(ctx, next),
        terminal,
    );
}

/**
 * Extracts all middlewares implementing a given `McpMiddleware` hook,
 * preserving registration order.
 */
export function getHookMiddlewares<K extends keyof McpMiddleware>(
    middlewares: readonly McpMiddleware[],
    hook: K,
): NonNullable<McpMiddleware[K]>[] {
    return middlewares
        .map((mw) => mw[hook])
        .filter((fn): fn is NonNullable<McpMiddleware[K]> => typeof fn === 'function');
}

/**
 * Composes an ordered list of `ToolCallMiddleware` functions around a terminal
 * handler using the onion pattern (first middleware runs first on the way in,
 * last on the way out).
 */
export function composeToolCallMiddleware(
    middlewares: readonly ToolCallMiddleware[],
    terminal: ToolCallNext,
): ToolCallNext {
    return composeMiddleware(middlewares, terminal);
}
