import type { McpServer } from "@modelcontextprotocol/server";
import { LINKOS_SERVER_ID, createInstrumentedMcpServer } from "./instrumentation";
import { registerMcpCoreTools, setMcpServerEra } from "./mcp-core-tools";

const version = "1.0.4";

export function createMcpServer(options?: {
  scopes?: string[];
  era?: "modern" | "legacy";
}): McpServer {
  const server = options?.scopes
    ? createInstrumentedMcpServer({ name: LINKOS_SERVER_ID, version }, options.scopes)
    : createInstrumentedMcpServer({ name: LINKOS_SERVER_ID, version });
  if (options?.era) {
    setMcpServerEra(server, options.era);
  }
  registerMcpCoreTools(server);
  return server;
}
