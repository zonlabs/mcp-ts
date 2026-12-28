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
    sessionId: 'mcp_session_123',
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

### Redirect Policy & SSRF Protection (`urlPolicy`)

SDK v2.3+ defaults `transport.redirectPolicy` to `'same-origin'` (blocking cross-origin 3xx redirects). Pass `transport: { type: 'streamable-http', redirectPolicy: 'follow' }` server-side when connecting to an endpoint behind a cross-origin redirect. Browser RPC handlers (`createNextMcpHandler`, `createSSEHandler`) reject `redirectPolicy: 'follow'` unless `allowCrossOriginRedirects: true` is explicitly set.

Server-side connections (`McpClient`, `McpManager`, `McpServersResource` / `createClient`, `createSSEHandler`, `createNextMcpHandler`) also enforce an outbound `urlPolicy` on server URLs, OAuth metadata discovery, and redirect hops:

- Defaults to `DEFAULT_MCP_URL_POLICY`, which blocks private, link-local, and cloud-metadata hosts while allowing loopback hosts (`allowLoopback: true`).
- Pass a custom `UrlPolicy` (for example `{ allowPrivateHosts: true }`) or `urlPolicy: false` to opt out for internal deployments.
- Helpers exported from `@mcp-ts/client`: `DEFAULT_MCP_URL_POLICY`, `validateUrl`, `validateRedirect`, `validateUrlPolicy`, `assertAllowedUrl`, `fetchWithinUrlPolicy`, and `isPrivateOrLocalHost`.

### Streamable HTTP Session Resumption & Disconnect

Streamable HTTP sessions persist `transport.sessionId` (`mcp-session-id`) under `serverOptions.transport.sessionId` so cold-start serverless invocations can resume an existing session instead of re-initializing from scratch.

- `await client.disconnect()` defaults to `{ terminateSession: true }` and issues a best-effort HTTP `DELETE` before closing.
- Pass `await client.disconnect({ terminateSession: false })` in stateless request handlers when you want to close the local transport without terminating the remote server session.

## Stateless `input_required` Elicitation (`2026-07-28`)

`mcp-ts` supports the MCP `2026-07-28` stateless `input_required` flow across `McpClient`, `McpServersResource`, `SSEConnectionManager`, `SSEClient`, React/Vue `useMcp`, `ToolRouter`, and `AIAdapter`:

```typescript
import { isInputRequiredResult } from '@mcp-ts/client';

const initial = await client.callTool('deploy_service', { service: 'billing' }, {
  allowInputRequired: true,
});

if (isInputRequiredResult(initial)) {
  // Render form or URL prompt from initial.inputRequests, then resume:
  const resumed = await client.callTool('deploy_service', { service: 'billing' }, {
    allowInputRequired: true,
    requestState: initial.requestState,
    inputResponses: {
      environment: { action: 'accept', content: { region: 'us-east-1' } },
    },
  });
}
```

- `InputRequiredCallOptions` (`allowInputRequired`, `inputResponses`, `requestState`) is accepted by `callTool`, `getPrompt`, and `readResource` on `McpClient`, `McpServersResource`, `SSEClient`, and `useMcp` (`@mcp-ts/client/react` and `@mcp-ts/client/vue`), and by `ToolRouter.callTool` (`@mcp-ts/client/shared` or `options` in `@mcp-ts/tool-router`).
- With `new AIAdapter(client, { allowInputRequired: true })`, `InputRequiredResult` responses are returned to the model/UI intact instead of throwing, and annotated with `_meta: { sessionId, serverId, toolName }` so the UI can submit the follow-up turn to the originating server session.
- SDK v2.5 elicitation utilities are re-exported from `@mcp-ts/client`: `isInputRequiredResult`, `withInputRequired`, `getSupportedElicitationModes`, and `UrlElicitationRequiredError`.

## OAuth 2.1 Enterprise, Loop Protection & DPoP Hooks

`McpClient`, `McpManager`, `McpServersResource`, `ClientMetadata`, and `StorageOAuthClientProvider` support opt-in OAuth hooks from SDK v2.1–v2.5:

- **`skipOfflineAccessConsentPrompt: true`** (persisted): Omits `prompt=consent` when requesting `offline_access` (unblocks Microsoft Entra ID `AADSTS90095`).
- **`scopeForRefresh(tokens)`** (runtime-only): Sends an explicit `scope` on token refresh requests (unblocks Microsoft Entra ID `AADSTS90009`).
- **`dpop`** (runtime or durable): Accepts a `DpopSession`, factory function, or `true` (auto-generates and persists an encrypted JWK keypair in `credentials.dpop`) for RFC 9449 / SEP-1932 sender-constrained tokens.
- **`maxAuthorizationRounds` / `resetAuthorizationRounds`**: Bounds repeated OAuth/step-up authorization rounds per scope set (default `3` within the sliding window `AUTHORIZATION_ROUNDS_WINDOW_MS`) via `AuthorizationTurns` and persisted `session.runtimeState.authorizationRounds`, failing fast instead of looping indefinitely.

## Skills over MCP (SEP-2640)

`McpClient`, `McpServersResource`, `SSEConnectionManager` RPC, and browser `SSEClient` expose SEP-2640 Skills support backed by `@modelcontextprotocol/client/ext/skills` (`SkillsClient`):

```typescript
const { skills } = await client.listSkills();
const file = await client.readSkill(skills[0]); // verifies size, SHA-256 digest & frontmatter
const dir = await client.readSkillDirectory('skill://demo/');
```

## Remaining Caller-Owned Areas

- Custom `responseCacheStore`, `logger`, `extensions`, `scopeForRefresh`, and `dpop` instances are runtime-only and caller-owned.
- `mcp-ts` handles `inputRequired` / stateless `input_required` protocol transport and result routing; host applications own rendering interactive form or URL prompts for `InputRequiredResult`.
- Existing SQL installs must apply the v2 server options migration before `serverOptions` can be stored.
