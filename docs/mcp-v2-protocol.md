---
title: "MCP SDK v2 Protocol Support"
sidebarTitle: "MCP SDK v2"
description: "How mcp-ts configures MCP SDK v2 protocol negotiation, server options, response cache options, and SSE behavior."
icon: "plug"
---

## What mcp-ts Does

`@mcp-ts/client` uses the MCP SDK v2.5+ split packages, `@modelcontextprotocol/client` (`>=2.5.0`) and `@modelcontextprotocol/core`, requiring Node.js 20+.
Server-side clients normalize SDK options before constructing the official SDK `Client`:

```typescript
serverOptions: {
  client: {
    versionNegotiation: { mode: 'auto' },
  },
}
```

That default lets the SDK try the modern `server/discover` path and fall back inside the SDK to the legacy initialize handshake when the server is not modern-capable.

`mcp-ts` does not inject SDK capabilities on behalf of callers. If an application wants to advertise MCP Apps UI support, pass the official extension capability explicitly:

```typescript
serverOptions: {
  client: {
    capabilities: {
      extensions: {
        'io.modelcontextprotocol/ui': {
          mimeTypes: ['text/html+mcp'],
        },
      },
    },
  },
}
```

## Configuring SDK v2 Options

```typescript
import { createNextMcpHandler } from '@mcp-ts/client';

export const { POST } = createNextMcpHandler({
  clientDefaults: {
    clientName: 'My App',
    client: {
      capabilities: {
        sampling: {},
        roots: { listChanged: true },
      },
      inputRequired: { autoFulfill: true },
      listMaxPages: 128,
      cachePartition: 'tenant-or-user-id',
      defaultCacheTtlMs: 30000,
      openTelemetry: true,
      logger: mySdkLogger,
      extensions: [myClientExtension],
    },
  },
});
```

- **`openTelemetry`** (boolean, opt-in): Enables SDK OpenTelemetry spans, `mcp.client.operation.duration` metrics, and W3C trace context propagation in `params._meta` (SEP-414) when an OpenTelemetry SDK is registered. Persisted under `serverOptions.client`.
- **`logger`** (`SdkLogger`, runtime-only): Routes internal MCP SDK `Client` and OAuth diagnostics away from `console`. Use `createObservabilityLogger(emit)` to bridge SDK logs into your observability stream.
- **`extensions`** (`ClientExtension[]`, runtime-only, experimental): Registers SDK v2.5 client extensions; `mcp-ts` deduplicates by `id` and strips colliding keys from `capabilities.extensions`.
- **Auto-pagination:** Catalog calls (`fetchTools`, `fetchPrompts`, `fetchResources`, `fetchResourceTemplates`) delegate cursor pagination to the SDK so `listMaxPages` is enforced automatically.

You only need to pass `versionNegotiation` when overriding the default:

```typescript
client: {
  versionNegotiation: { mode: 'legacy' },
}
```

or:

```typescript
client: {
  versionNegotiation: { mode: { pin: '2026-07-28' } },
}
```

## Stored Server Options

After a successful connection, `mcp-ts` records Cloudflare-style server options on the session:

```typescript
serverOptions: {
  client: {
    cachePartition: 'user-id',
    defaultCacheTtlMs: 30000,
    openTelemetry: true,
  },
  transport: {
    type: 'streamable-http',
    protocolVersion: '2026-07-28',
    redirectPolicy: 'same-origin',
  },
  discoverResult,
  priorDiscovery,
  skipOfflineAccessConsentPrompt: true,
}
```

`discoverResult` (or an explicit `priorDiscovery` verdict such as `{ kind: 'legacy' }`) is stored inside `serverOptions` so restored connections can pass `prior` back to the official SDK:

```typescript
await client.connect(transport, {
  prior: { kind: 'modern', discover: session.serverOptions.discoverResult },
});
```

The live `McpClient` exposes runtime protocol metadata and an escape hatch to the underlying SDK `Client`:

```typescript
client.getProtocolEra();
client.getNegotiatedProtocolVersion();
client.getDiscoverResult();
client.getSdkClient();
```

## Response Cache Store

The official MCP SDK has a response cache used for cacheable MCP responses and derived views such as list results. If no cache store is provided, the SDK creates a fresh in-memory store per `Client` instance.

`mcp-ts` exposes the SDK knobs:

```typescript
client: {
  responseCacheStore: myStore,
  cachePartition: userId,
  defaultCacheTtlMs: 30000,
}
```

`responseCacheStore` itself is not persisted because it is a live object with methods. This matches the Cloudflare Agents pattern: persist serializable options such as `cachePartition` and `defaultCacheTtlMs`, but let the caller provide any custom cache store at runtime.

Use `cachePartition` when one cache store is shared across users or tenants. Public cache entries are keyed by server identity; private entries include the partition value.

## Transport Behavior

Automatic SSE fallback has been removed. When no transport is configured, `mcp-ts` tries Streamable HTTP only.

New code should use the Cloudflare-style nested transport object:

```typescript
await mcp.connect({
  serverUrl: 'https://example.com/mcp',
  transport: { type: 'streamable-http' },
});
```

Explicit SSE remains available only when the caller opts into it:

```typescript
await mcp.connect({
  serverUrl: 'https://legacy.example.com/sse',
  transport: { type: 'sse' },
});
```

`transportType` is no longer part of the server connection API.

### Redirect Policy

SDK v2.3+ defaults `transport.redirectPolicy` to `'same-origin'` (blocking cross-origin 3xx redirects). Pass `transport: { type: 'streamable-http', redirectPolicy: 'follow' }` server-side when connecting to an endpoint behind a cross-origin redirect. Browser RPC handlers (`createNextMcpHandler`, `createSSEHandler`) reject `redirectPolicy: 'follow'` unless `allowCrossOriginRedirects: true` is explicitly set.

## OAuth 2.1 Enterprise & DPoP Hooks

`McpClient`, `McpManager`, `McpServersResource`, `ClientMetadata`, and `StorageOAuthClientProvider` support opt-in OAuth hooks from SDK v2.1–v2.5:

- **`skipOfflineAccessConsentPrompt: true`** (persisted): Omits `prompt=consent` when requesting `offline_access` (unblocks Microsoft Entra ID `AADSTS90095`).
- **`scopeForRefresh(tokens)`** (runtime-only): Sends an explicit `scope` on token refresh requests (unblocks Microsoft Entra ID `AADSTS90009`).
- **`dpop`** (runtime-only): Accepts a `DpopSession` or factory function for RFC 9449 / SEP-1932 sender-constrained tokens.

## Skills over MCP (SEP-2640)

`McpClient`, `McpServersResource`, `SSEConnectionManager` RPC, and browser `SSEClient` expose SEP-2640 Skills support backed by `@modelcontextprotocol/client/ext/skills` (`SkillsClient`):

```typescript
const { skills } = await client.listSkills();
const file = await client.readSkill(skills[0]); // verifies size, SHA-256 digest & frontmatter
const dir = await client.readSkillDirectory('skill://demo/');
```

## Remaining Caller-Owned Areas

- Custom `responseCacheStore`, `logger`, `extensions`, `scopeForRefresh`, and `dpop` instances are runtime-only and caller-owned.
- `inputRequired` can be passed to the SDK, but `mcp-ts` does not yet provide a first-class browser UX for multi-round input prompts.
- Existing SQL installs must apply the v2 server options migration before `serverOptions` can be stored.
