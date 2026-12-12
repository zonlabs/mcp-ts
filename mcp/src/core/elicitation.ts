const serverEraMap = new WeakMap<object, "modern" | "legacy">();

/** Records the negotiated protocol era (`modern` 2026-07-28 or `legacy` 2025) for a server instance. */
export function setMcpServerEra(server: object, era: "modern" | "legacy"): void {
  serverEraMap.set(server, era);
}

/** Returns the recorded protocol era for a server instance, if known. */
export function getMcpServerEra(server: object): "modern" | "legacy" | undefined {
  return serverEraMap.get(server);
}

export type InputRequiredContextOptions = {
  allowInputRequired: true;
  requestState?: string;
  inputResponses?: Record<string, unknown>;
};

type McpRequestExtra = {
  mcpReq?: {
    inputResponses?: Record<string, unknown>;
    requestState?: (() => unknown) | string;
    envelope?: Record<string, unknown>;
  };
};

export function extractRawRequestState(extra: unknown): string | undefined {
  const mcpReq = (extra as McpRequestExtra | undefined)?.mcpReq;
  const raw = typeof mcpReq?.requestState === "function" ? mcpReq.requestState() : mcpReq?.requestState;
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

export function extractInputResponses(extra: unknown): Record<string, unknown> | undefined {
  const inputResponses = (extra as McpRequestExtra | undefined)?.mcpReq?.inputResponses;
  return inputResponses && typeof inputResponses === "object" && !Array.isArray(inputResponses)
    ? inputResponses
    : undefined;
}

/**
 * Returns true when the caller's negotiated era is `modern` (`2026-07-28`) and
 * `io.modelcontextprotocol/clientCapabilities` did not explicitly omit `elicitation`.
 */
export function supportsStatelessElicitation(server: object, extra: unknown): boolean {
  if (getMcpServerEra(server) !== "modern") {
    return false;
  }
  const mcpReq = (extra as McpRequestExtra | undefined)?.mcpReq;
  const declaredCaps = mcpReq?.envelope?.["io.modelcontextprotocol/clientCapabilities"] as
    | { elicitation?: unknown }
    | undefined;
  if (declaredCaps !== undefined && !declaredCaps?.elicitation) {
    return false;
  }
  return true;
}

/**
 * Resolves downstream stateless `2026-07-28` `input_required` forwarding options
 * from the active MCP request context.
 */
export function readInputRequiredOptions(
  server: object,
  extra: unknown,
): InputRequiredContextOptions | undefined {
  const requestState = extractRawRequestState(extra);
  const inputResponses = extractInputResponses(extra);

  if (!supportsStatelessElicitation(server, extra) && requestState === undefined && inputResponses === undefined) {
    return undefined;
  }

  return {
    allowInputRequired: true,
    ...(requestState !== undefined ? { requestState } : {}),
    ...(inputResponses !== undefined ? { inputResponses } : {}),
  };
}
