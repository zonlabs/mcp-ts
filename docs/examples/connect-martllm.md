---
title: "Connect MartLLM"
sidebarTitle: "Connect MartLLM"
description: "Connect an mcp-ts app to MartLLM's remote MCP servers so your agent can look up and price image, video, music and speech models, then make them with one API key."
icon: "clapperboard"
---

[MartLLM](https://martllm.com/docs/mcp?ref=agent:mcp-ts) makes pictures, videos, music and speech with models from many makers on one API key. It runs two remote MCP servers over Streamable HTTP:

| Server | URL | Auth | Tools |
|---|---|---|---|
| Prices | `https://api.martllm.com/mcp/public` | none | `list_models`, `get_model`, `quote` (read-only, nothing is made or spent) |
| Full | `https://api.martllm.com/mcp` | API key as a bearer token | the three above plus `generate_image`, `edit_image`, `start_video`, `wait_job`, `make_speech`, `start_music`, `balance` and more |

## 1. Register the prices server (no key)

The prices server needs no key or account, so it is the quickest way to try MartLLM in an `mcp-ts` app:

```typescript title="app/api/mcp/add-martllm-prices/route.ts"
import { NextResponse } from 'next/server';
import { client } from '@/lib/mcp';

export async function POST(req: Request) {
  const { userId } = await req.json();

  const server = await client.mcpServers.create({
    userId,
    name: 'MartLLM prices',
    url: 'https://api.martllm.com/mcp/public',
    description: 'Look up image, video, music and speech models and price a request',
    auth: { type: 'none' },
  });

  return NextResponse.json({ success: true, serverId: server.id });
}
```

`quote` checks a request against the model and prices it without making anything. It answers `cost_usd`, `max_cost_usd` and a `corrected_request` with the option names the model takes (for example `seconds` becomes `duration_seconds`).

## 2. Register the full server (API key)

To make media, create a key on [API Keys](https://martllm.com/signup?ref=agent:mcp-ts&next=/dashboard/keys) and set it on your server:

```bash
MARTLLM_API_KEY=<your-martllm-api-key>
```

Keep the key server-side. Never expose it to the browser.

<Warning>
Tools that make something (`generate_image`, `edit_image`, `start_video`, `start_music`, `make_speech` and the others marked as spending in the [tool list](https://martllm.com/docs/mcp?ref=agent:mcp-ts#tools)) are paid from the prepaid MartLLM balance behind the key. Prompts and any files your agent supplies are sent to MartLLM and to the model provider that serves the request.
</Warning>

```typescript title="app/api/mcp/add-martllm/route.ts"
import { NextResponse } from 'next/server';
import { client } from '@/lib/mcp';

export async function POST(req: Request) {
  const { userId } = await req.json();

  const server = await client.mcpServers.create({
    userId,
    name: 'MartLLM',
    url: 'https://api.martllm.com/mcp',
    description: 'Make pictures, videos, music and speech with one API key',
    auth: { type: 'bearer', token: process.env.MARTLLM_API_KEY },
  });

  return NextResponse.json({ success: true, serverId: server.id });
}
```

`tools/list` answers without a key, so you can see every tool before you add one. Every `tools/call` needs the key: without it the server answers `401` before any tool runs.

## 3. Expose MartLLM tools to your agent

Once registered, MartLLM's tools are available through the same adapters as every other connected server:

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

The usual flow for a video is `get_model`, `quote`, `start_video`, then `wait_job` until the job has ended. Pass the `max_cost_usd` from `quote` as `max_cost` on the spending tool, and the call is refused rather than billed above it. Send an `idempotency_key` with `start_video` so a retry never starts a second video, and ask the user to confirm before your agent calls a tool that spends.

A video can take from about 30 seconds to several minutes. When `start_video` returns a `job_id`, call `wait_job` with it (again if `done` is `false`) instead of starting the video again.

## Next Steps

- [MartLLM MCP docs](https://martllm.com/docs/mcp?ref=agent:mcp-ts) — both servers, every tool, and the setup for other clients
- [Build an MCP Agent](/examples/build-mcp-agent) — full Next.js walkthrough with tool routing
- [MCP Servers](/reference/mcp-servers) — the `client.mcpServers` API reference
