import { Hono, type Context } from "hono";
import { randomUUID } from "node:crypto";
import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";
import { getRequestContext, runWithRequestContext } from "../core/request-context";
import { authMiddleware } from "../middleware/auth";

type McpRouteBindings = Record<string, unknown>;

type McpRouteVariables = {
  userId: string;
  scopes: string[];
};

type McpRouteEnv = {
  Bindings: McpRouteBindings;
  Variables: McpRouteVariables;
};

type WorkerExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
};

export function createMcpRoutes(
  createServer: (options?: {
    scopes?: string[];
    era?: "modern" | "legacy";
  }) => McpServer | Promise<McpServer>
): Hono<McpRouteEnv> {
  const app = new Hono<McpRouteEnv>();
  const handler = createMcpHandler(
    (ctx) =>
      createServer({
        scopes: getRequestContext().scopes,
        era: ctx.era,
      }),
    {
      responseMode: "auto",
      logger: console,
    }
  );

  app.use(authMiddleware);

  app.all("/", async (c: Context<McpRouteEnv>) => {
    const requestId = randomUUID();
    const userId = c.get("userId");
    const scopes = c.get("scopes") ?? [];
    const mcpSessionId = c.req.header("mcp-session-id") ?? undefined;
    const origin = new URL(c.req.url).origin;
    const executionCtx = c.executionCtx as WorkerExecutionContext;

    return runWithRequestContext(
      {
        userId,
        requestId,
        scopes,
        mcpSessionId,
        origin,
        env: c.env,
        executionCtx,
      },
      () => handler.fetch(c.req.raw)
    );
  });

  return app;
}
