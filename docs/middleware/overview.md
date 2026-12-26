---
title: "Middleware Overview"
sidebarTitle: "Overview"
description: "Intercept tool listing and execution with hook-based McpMiddleware for tool policies, auditing, argument rewriting, and response redaction."
---

`@mcp-ts/client` uses a hook-based `McpMiddleware` pipeline (`onListTools` and `onCallTool`) rather than baking an opinionated tool-policy schema into the core library. Applications can use middleware for allowlists/denylists, auditing, logging, argument rewriting, or response redaction.

## Common Use Cases

- **Tool access policies** — restrict which tools a session can list or call (allowlist / denylist) using `Session.metadata` or an external store
- **Auditing & logging** — record downstream tool calls, latency, and errors
- **Argument rewriting & redaction** — inject tenant IDs before execution or scrub sensitive fields from results

## Example: Tool Policy via `Session.metadata`

Each session can carry a serialized policy in `session.metadata.toolPolicy` with one of three modes:

| Mode | Behavior |
|------|----------|
| `all` | All tools are allowed (default when no policy is set) |
| `allowlist` | Only the listed tool IDs are allowed |
| `denylist` | All tools are allowed **except** the listed tool IDs |

A tool ID can be a plain tool name (`get_weather`) or composite string (`{serverId}::{toolName}`, e.g. `my-server::get_weather`).

## When to Use

- **Multi-tenant deployments** — restrict each session to a subset of tools
- **Security boundaries** — prevent a session from calling privileged tools
- **Gradual rollouts** — allowlist tools as they are vetted per session

## Middleware Enforcement

Pass your policy middleware to `McpClient`, `McpManager`, or `createNextMcpHandler`:

```typescript
import { McpClient, type McpMiddleware } from '@mcp-ts/client';

const toolPolicyMiddleware: McpMiddleware = {
  async onListTools(ctx, next) {
    const result = await next(ctx);
    const policy = parsePolicy(ctx.session?.metadata?.toolPolicy);
    return { ...result, tools: filterTools(result.tools, policy, ctx.serverId) };
  },
  async onCallTool(ctx, next) {
    const policy = parsePolicy(ctx.session?.metadata?.toolPolicy);
    assertToolAllowed(policy, ctx.toolName, ctx.serverId);
    return await next(ctx);
  },
};

const client = new McpClient({
  userId: 'user_123',
  middlewares: [toolPolicyMiddleware],
});
```

## Metadata Update Semantics

Storage backends follow standard patch semantics for `Session.metadata`:
- **`undefined` (or omitted)** — leaves existing `metadata` unchanged
- **`null`** — explicitly clears `metadata`
- **object** — merges keys into existing `metadata`

When no policy is provided (`undefined`), treat it as `all` — all tools are permitted.
