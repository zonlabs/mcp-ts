---
title: "Connect Floo"
sidebarTitle: "Connect Floo"
description: "Connect an mcp-ts app to Floo's remote MCP server so your agent can build and run production web apps: hosting, Postgres, auth, scheduled jobs, and storage."
icon: "rocket"
---

[Floo](https://getfloo.com/docs/guides/mcp) lets agents build and run production web apps: hosting, Postgres, sign-in for people and agents, scheduled jobs, file storage, secrets, and logs. Its MCP server is remote (Streamable HTTP), so an mcp-ts app connects to it like any other remote server, with your Floo API key as a bearer token.

The server exposes 40 tools, including `list_orgs`, `list_apps`, `create_app`, `plan_deploy`, `list_deploys`, `get_logs`, and `set_env_var`.

## 1. Set your Floo API key

```bash
FLOO_KEY=<your-floo-api-key>
```

Keep the key server-side. Never expose it to the browser.

## 2. Register the Floo server

Register Floo once per user with `client.mcpServers.create`, passing the key as bearer auth:

```typescript title="app/api/mcp/add-floo/route.ts"
import { NextResponse } from 'next/server';
import { client } from '@/lib/mcp';

export async function POST(req: Request) {
  const { userId } = await req.json();

  const server = await client.mcpServers.create({
    userId,
    name: 'Floo',
    url: 'https://api.getfloo.com/mcp',
    description:
      'Build and run production web apps with your agent: hosting, Postgres, auth, scheduled jobs and storage',
    auth: { type: 'bearer', token: process.env.FLOO_KEY },
  });

  return NextResponse.json({ success: true, serverId: server.id });
}
```

<Note>
Floo also supports OAuth. To use the interactive flow instead of an API key, register the server with `auth: { type: 'oauth' }` and a `callbackUrl`, then finish authorization with `client.mcpServers.finishAuth` as shown in [Build an MCP Agent](/examples/build-mcp-agent).
</Note>

## 3. Expose Floo tools to your agent

Once registered, Floo's tools are available through the same adapters as every other connected server:

```typescript title="app/api/chat/route.ts"
import { McpManager } from '@mcp-ts/client';
import { AIAdapter } from '@mcp-ts/client/adapters/ai';
import { streamText } from 'ai';
import { openai } from '@ai-sdk/openai';

export async function POST(req: Request) {
  const { messages, userId } = await req.json();

  const manager = new McpManager(userId);
  await manager.connect();

  const adapter = new AIAdapter(manager);
  const tools = await adapter.getTools();

  const result = streamText({
    model: openai('gpt-4o'),
    messages,
    tools,
  });

  return result.toDataStreamResponse();
}
```

Your agent can now ask Floo to create an app, deploy it, set environment variables, and read its logs.

## Next Steps

- [Floo MCP guide](https://getfloo.com/docs/guides/mcp) — Floo's own MCP documentation
- [Build an MCP Agent](/examples/build-mcp-agent) — full Next.js walkthrough with OAuth onboarding
- [MCP Servers](/reference/mcp-servers) — the `client.mcpServers` API reference
