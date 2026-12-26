---
title: "Vercel AI SDK"
sidebarTitle: "AI SDK"
description: "Convert MCP tools into Vercel AI SDK tool definitions with the AIAdapter so you can call MCP servers directly from generateText, streamText, and agents."
---

The `AIAdapter` converts MCP tools into the format expected by the [Vercel AI SDK](https://sdk.vercel.ai/docs). This allows you to use MCP tools with functions like `streamText`, `generateText`, and `useChat`.

## Installation

```bash
npm install @mcp-ts/client ai
```

## Usage

```typescript
import { McpClient } from '@mcp-ts/client';
import { AIAdapter } from '@mcp-ts/client/adapters/ai';
import { streamText } from 'ai';
import { openai } from '@ai-sdk/openai';

const client = new McpClient({ userId: 'user_123' });
await client.connect();

const adapter = new AIAdapter(client);
const tools = await adapter.getTools();

const result = await streamText({
  model: openai('gpt-4'),
  tools,
  prompt: 'Search for TypeScript tutorials'
});
```

## API Reference

The `AIAdapter` constructor accepts the following options:

- `prefix`: (Optional) String prefix for all tool names.
- `toolRouter`: (Optional) A `ToolRouter` instance for dynamic tool discovery.
- `deferLoading`: (Optional) Boolean marking tools with `deferLoading: true` for dynamic AI SDK tool search.
- `needsApproval`: (Optional) `(tool, args) => boolean | Promise<boolean>` callback overriding default `destructiveHint` approval checks.
- `allowInputRequired`: (Optional) Boolean forwarding `{ allowInputRequired: true }` to `callTool` and `ToolRouter.callTool` so stateless `2026-07-28` `input_required` results are returned intact (with `_meta: { sessionId, serverId, toolName }`) instead of throwing. Default: `false`.

See the [Server-Side API Reference](/reference/server) for more details.
