import type { McpMiddleware } from '@mcp-ts/client';
import type { ToolPolicy, ToolPolicyMode } from '../types/mcp';

/** Key used to store serialized `ToolPolicy` inside `@mcp-ts/client`'s opaque `Session.metadata`. */
export const TOOL_POLICY_METADATA_KEY = 'toolPolicy';

export const DEFAULT_TOOL_POLICY: ToolPolicy = {
  mode: 'all',
  toolIds: [],
};

export type ToolPolicyInput =
  | {
      mode?: string;
      toolIds?: unknown;
      updatedAt?: unknown;
    }
  | null
  | undefined;

export class AppToolPolicyError extends Error {
  public readonly code = 'TOOL_POLICY_DENIED';
  public readonly toolName?: string;
  public readonly serverId?: string;
  public readonly mode?: string;

  constructor(message: string, options?: { toolName?: string; serverId?: string; mode?: string }) {
    super(message);
    this.name = 'AppToolPolicyError';
    this.toolName = options?.toolName;
    this.serverId = options?.serverId;
    this.mode = options?.mode;
  }
}

export function createToolId(serverId: string, toolName: string): string {
  return `${serverId}::${toolName}`;
}

export function resolveCanonicalToolId(serverId: string | undefined, toolName: string): string {
  return serverId && !toolName.includes('::') ? createToolId(serverId, toolName) : toolName;
}

export function normalizeToolPolicy(input?: ToolPolicyInput, now = Date.now()): ToolPolicy | undefined {
  if (!input || typeof input !== 'object') return undefined;

  const rawMode = input.mode;
  const mode: ToolPolicyMode =
    rawMode === 'allowlist' || rawMode === 'denylist' || rawMode === 'all'
      ? rawMode
      : 'all';

  const rawIds = Array.isArray(input.toolIds) ? input.toolIds : [];
  const toolIds = Array.from(
    new Set(
      rawIds
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  );

  const effectiveMode: ToolPolicyMode =
    (mode === 'allowlist' || mode === 'denylist') && toolIds.length === 0
      ? 'all'
      : mode;

  const updatedAt =
    typeof input.updatedAt === 'number' && Number.isFinite(input.updatedAt)
      ? input.updatedAt
      : now;

  return {
    mode: effectiveMode,
    toolIds: effectiveMode === 'all' ? [] : toolIds,
    updatedAt,
  };
}

export function normalizeToolPolicyForUpdate(input: ToolPolicyInput, now = Date.now()): ToolPolicy {
  return normalizeToolPolicy(input, now) ?? { mode: 'all', toolIds: [], updatedAt: now };
}

export function parseToolPolicyMetadata(metadata?: Record<string, string>): ToolPolicy | undefined {
  const raw = metadata?.[TOOL_POLICY_METADATA_KEY];
  if (!raw || typeof raw !== 'string') return undefined;
  try {
    return normalizeToolPolicy(JSON.parse(raw) as ToolPolicyInput);
  } catch {
    return undefined;
  }
}

export function withToolPolicyMetadata(
  metadata: Record<string, string> | undefined,
  policy: ToolPolicy,
): Record<string, string> {
  return {
    ...(metadata ?? {}),
    [TOOL_POLICY_METADATA_KEY]: JSON.stringify(policy),
  };
}

export function isToolAllowed(policy: ToolPolicy | undefined, toolName: string, serverId?: string): boolean {
  if (!policy || policy.mode === 'all') return true;
  const namespacedId = serverId ? createToolId(serverId, toolName) : undefined;
  const matched = policy.toolIds.includes(toolName) || (namespacedId ? policy.toolIds.includes(namespacedId) : false);
  return policy.mode === 'allowlist' ? matched : !matched;
}

export function assertToolAllowed(policy: ToolPolicy | undefined, toolName: string, serverId?: string): void {
  if (isToolAllowed(policy, toolName, serverId)) return;
  const mode = policy?.mode === 'denylist' ? 'denylist' : policy?.mode === 'allowlist' ? 'allowlist' : 'policy';
  throw new AppToolPolicyError(
    `Tool "${toolName}" was blocked by your MCP tool access policy (${mode}).`,
    { toolName, serverId, mode },
  );
}

export function filterToolsByPolicy<T extends { name: string }>(
  tools: T[],
  policy: ToolPolicy | undefined,
  serverId?: string,
): T[] {
  if (!policy || policy.mode === 'all') return tools;
  return tools.filter((tool) => isToolAllowed(policy, tool.name, serverId));
}

export function buildToolAccessResult<T extends { name: string; toolId?: string }>(
  rawTools: T[],
  policy: ToolPolicy | undefined,
  serverId?: string,
) {
  const effectivePolicy: ToolPolicy = policy ?? DEFAULT_TOOL_POLICY;
  const tools = rawTools.map((tool) => ({
    ...tool,
    toolId: serverId && !tool.name.includes('::')
      ? createToolId(serverId, tool.name)
      : tool.toolId ?? tool.name,
    allowed: isToolAllowed(effectivePolicy, tool.name, serverId),
  }));

  return {
    toolPolicy: effectivePolicy,
    tools,
    toolCount: tools.length,
    allowedToolCount: tools.filter((tool) => tool.allowed).length,
  };
}

/**
 * Hook-based `McpMiddleware` enforcing `app/`'s per-session tool policy
 * stored in `session.metadata.toolPolicy`.
 */
export function createAppToolPolicyMiddleware(): McpMiddleware {
  return {
    async onCallTool(ctx, next) {
      const policy = parseToolPolicyMetadata(ctx.session?.metadata);
      assertToolAllowed(policy, ctx.toolName, ctx.serverId ?? ctx.session?.serverId);
      return await next(ctx);
    },
    async onListTools(ctx, next) {
      const result = await next(ctx);
      const policy = parseToolPolicyMetadata(ctx.session?.metadata);
      if (!policy || policy.mode === 'all') return result;
      return {
        ...result,
        tools: filterToolsByPolicy(result.tools, policy, ctx.serverId ?? ctx.session?.serverId),
      };
    },
  };
}
