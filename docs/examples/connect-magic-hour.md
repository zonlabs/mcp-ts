---
title: "Connect Magic Hour"
sidebarTitle: "Connect Magic Hour"
description: "Connect an mcp-ts app to Magic Hour's remote MCP server so your agent can create and edit video, images, and audio."
icon: "film"
---

[Magic Hour](https://magichour.ai/mcp) creates and edits video, images, and audio: text to video, image to video, face swap, lip sync, video translation, image generation and editing, and voice generation. Its MCP server is remote (Streamable HTTP), so an mcp-ts app connects to it like any other remote server, with your Magic Hour API key as a bearer token.

<Warning>
Generations spend credits from the Magic Hour account behind the key. Prompts and any files your agent supplies are sent to Magic Hour.
</Warning>

## 1. Set your Magic Hour API key

Create a key in the [Magic Hour developer settings](https://magichour.ai/developer?tab=api-keys), then set it on your server:

```bash
MAGIC_HOUR_API_KEY=<your-magic-hour-api-key>
```

Keep the key server-side. Never expose it to the browser.

## 2. Register the Magic Hour server

Register Magic Hour once per user with `client.mcpServers.create`, passing the key as bearer auth:

```typescript title="app/api/mcp/add-magic-hour/route.ts"
import { NextResponse } from 'next/server';
import { client } from '@/lib/mcp';

export async function POST(req: Request) {
  const { userId } = await req.json();

  const server = await client.mcpServers.create({
    userId,
    name: 'Magic Hour',
    url: 'https://mcp.magichour.ai/?profile=core',
    description: 'Create and edit video, images, and audio',
    auth: { type: 'bearer', token: process.env.MAGIC_HOUR_API_KEY },
  });

  return NextResponse.json({ success: true, serverId: server.id });
}
```

<Note>
`?profile=core` lists the main creation, upload, account, and wait tools. Use `https://mcp.magichour.ai/` for the [full tool list](https://docs.magichour.ai/integration/mcp-tools), which is several times larger and pairs well with [Tool Router](/core-concepts/tool-router). The profile only shortens the list. It does not limit what the key can do.
</Note>

## 3. Expose Magic Hour tools to your agent

Once registered, Magic Hour's tools are available through the same adapters as every other connected server:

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

Start with `get_account_info`, which reads the credit balance without creating anything. Ask the user to confirm before your agent calls a tool that creates media.

Video can take several minutes. When a creation tool returns a project ID, pass it to the matching `wait_for_video_project`, `wait_for_image_project`, or `wait_for_audio_project` tool instead of creating the media again.

## Next Steps

- [Magic Hour MCP guide](https://magichour.ai/mcp) — setup, tools, and pricing
- [Build an MCP Agent](/examples/build-mcp-agent) — full Next.js walkthrough with tool routing
- [MCP Servers](/reference/mcp-servers) — the `client.mcpServers` API reference
