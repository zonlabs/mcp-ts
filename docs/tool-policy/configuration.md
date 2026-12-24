---
title: 'Middleware & Tool Policy'
description: 'Implement tool policies and cross-cutting hooks using McpMiddleware'
---

`@mcp-ts/client` follows a FastMCP-style middleware pattern rather than baking an opinionated tool-policy schema into the core library. Applications implement allowlists, denylists, auditing, argument rewriting, or response redaction using `McpMiddleware` hooks (`onCallTool` and `onListTools`).

## Example: App-Level Tool Policy Middleware

Store your policy in the opaque `Session.metadata` field (or any external store) and enforce it via `McpMiddleware`:

```typescript
import type { McpMiddleware } from '@mcp-ts/client';

const policyMiddleware: McpMiddleware = {
  async onListTools(ctx, next) {
    const result = await next(ctx);
    const allowlist = JSON.parse(ctx.session?.metadata?.allowlist ?? '[]') as string[];
    if (allowlist.length === 0) return result;
    return {
      ...result,
      tools: result.tools.filter((t) => allowlist.includes(t.name)),
    };
  },

  async onCallTool(ctx, next) {
    const allowlist = JSON.parse(ctx.session?.metadata?.allowlist ?? '[]') as string[];
    if (allowlist.length > 0 && !allowlist.includes(ctx.toolName)) {
      throw new Error(`Tool "${ctx.toolName}" is not allowed`);
    }
    return await next(ctx);
  },
};
```

Pass `middlewares: [policyMiddleware]` to `Client`, `McpClient`, `McpManager`, `createSSEHandler`, `createNextMcpHandler`, or `McpServersResource`.
