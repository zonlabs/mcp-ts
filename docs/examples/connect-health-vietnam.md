---
title: "Connect Health Vietnam"
sidebarTitle: "Connect Health Vietnam"
description: "Connect an mcp-ts app to Health Vietnam's public, zero-auth Streamable HTTP MCP server for evidence-based medical guides and 41 clinical/WHO Asia-Pacific calculators."
icon: "stethoscope"
---

[Health Vietnam](https://healthvietnam.com/ai-agent) ([GitHub](https://github.com/healthvietnam/healthvietnam.com)) exposes a public, zero-auth remote MCP server over Streamable HTTP. No API key or OAuth setup is required, making it straightforward to test and run alongside other remote MCP servers in an `mcp-ts` app.

The server exposes 12 read-only tools covering evidence-based medical guides across 8 active web languages, 41 deterministic clinical and WHO Asia-Pacific calculators (`calculate_health_metric`, `recommend_clinical_tools`, `get_clinical_methodology`, `get_health_quiz_methodology`), standardized ICD-10/ATC medical hubs (`search_medical_hubs`, `get_medical_knowledge_graph`), 134,700+ Vietnam healthcare directory records, and healthcare job/career benchmarks.

<Warning>
All outputs are informational clinical references only and must not be used for medical diagnosis or treatment. Never send personal health information (PHI) or PII to the endpoint.
</Warning>

## 1. Register the Health Vietnam server

Because the endpoint requires no credentials, register it with `auth: { type: 'none' }`:

```typescript title="app/api/mcp/add-health-vietnam/route.ts"
import { NextResponse } from 'next/server';
import { client } from '@/lib/mcp';

export async function POST(req: Request) {
  const { userId } = await req.json();

  const server = await client.mcpServers.create({
    userId,
    name: 'Health Vietnam',
    url: 'https://healthvietnam.com/mcp',
    description:
      'Public read-only MCP for evidence-based medical guides and 41 clinical/WHO Asia-Pacific calculators',
    auth: { type: 'none' },
  });

  return NextResponse.json({ success: true, serverId: server.id });
}
```

<Note>
Node.js `fetch` sends a standard `User-Agent` header by default. If your runtime overrides or strips `User-Agent`, pass `auth: { type: 'custom-headers', headers: { 'User-Agent': 'mcp-ts-health-vietnam-example/1.0' } }` so edge bot filters allow the request.
</Note>

## 2. Expose Health Vietnam tools to your agent

Once registered, Health Vietnam's tools are available through the same adapters as every other connected server:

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

Your agent can now search evidence-based medical guides (`search_medical_guides`), discover appropriate formulas (`recommend_clinical_tools`), and run deterministic clinical calculations (`calculate_health_metric`) while citing the returned canonical URLs.

## Next Steps

- [Health Vietnam MCP & AI Agent docs](https://healthvietnam.com/ai-agent) — endpoint details, tool catalog, and `SKILL.md` clinical/nutrition skills
- [Build an MCP Agent](/examples/build-mcp-agent) — full Next.js walkthrough with tool routing
- [MCP Servers](/reference/mcp-servers) — the `client.mcpServers` API reference
