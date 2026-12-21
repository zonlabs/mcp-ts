import type { CallToolResult, InputRequiredResult } from '@modelcontextprotocol/client';
import type { InputRequiredCallOptions } from '../../shared/types.js';
import type { Session } from '../storage/types.js';
import { assertToolAllowed } from '../storage/tool-policy.js';

/**
 * Union of legitimate return values from a `tools/call` invocation.
 *
 * Multi-round `input_required` responses are returned as normal values (not
 * thrown as errors) so retry and error-handling middleware treat them as
 * completed turns rather than failures.
 */
export type ToolCallResult = CallToolResult | InputRequiredResult;

/**
 * Context passed through the `ToolCallMiddleware` onion pipeline for a single
 * `tools/call` invocation.
 */
export interface ToolCallContext {
    readonly userId: string;
    readonly sessionId: string;
    readonly serverId?: string;
    readonly session?: Session;
    readonly toolName: string;
    readonly args: Record<string, unknown>;
    readonly options?: InputRequiredCallOptions;
    readonly bypassPolicy?: boolean;
}

/**
 * Invokes the next middleware in the chain (or the underlying MCP client at
 * the core of the onion).
 */
export type ToolCallNext = (ctx: ToolCallContext) => Promise<ToolCallResult>;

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
 * Built-in outermost middleware that enforces the session's `toolPolicy`
 * (`all` | `allowlist` | `denylist`) before any downstream middleware or
 * upstream MCP tool execution runs.
 *
 * Throws `ToolPolicyError` when the tool is blocked.
 */
export const toolPolicyMiddleware: ToolCallMiddleware = async (ctx, next) => {
    if (!ctx.bypassPolicy) {
        assertToolAllowed(ctx.session?.toolPolicy, ctx.toolName, ctx.serverId ?? ctx.session?.serverId);
    }
    return await next(ctx);
};

/**
 * Composes an ordered list of middlewares around a terminal handler using the
 * onion pattern (first middleware runs first on the way in, last on the way out).
 */
export function composeToolCallMiddleware(
    middlewares: readonly ToolCallMiddleware[],
    terminal: ToolCallNext,
): ToolCallNext {
    return middlewares.reduceRight<ToolCallNext>(
        (next, mw) => (ctx) => mw(ctx, next),
        terminal,
    );
}
