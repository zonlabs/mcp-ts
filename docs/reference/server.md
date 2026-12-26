---
title: "Server-Side API"
sidebarTitle: "Server-Side"
description: "API reference for mcp-ts server-side primitives, including McpClient, McpManager, framework handlers, and session storage."
icon: "server"
---

### `createNextMcpHandler(options)`

Creates handlers for Next.js App Router API routes.

```typescript
import { createNextMcpHandler } from '@mcp-ts/client';

const { GET, POST } = createNextMcpHandler({
  authenticate?: (request) => AuthenticatedUser | null | Promise<AuthenticatedUser | null>,
  heartbeatInterval?: number,
  clientDefaults?: ClientMetadata,
  getClientMetadata?: (request) => ClientMetadata | Promise<ClientMetadata>,
  allowCrossOriginRedirects?: boolean, // default: false
  urlPolicy?: UrlPolicy | false,
  logger?: SdkLogger,
});
```

Where `AuthenticatedUser` is `{ userId: string }`.

`authenticate` resolves the user from the request and returns `null` to reject with 401. By default it trusts the client's `x-mcp-user-id` header; override it to resolve identity server-side from your own session/cookie/JWT and ignore client-supplied identifiers. Read credentials (e.g. `Authorization` header) directly from the request inside the callback.

**Returns:** `{ GET, POST }`

---

### `createSSEHandler(options)`

Creates a Node.js-compatible handler for standard HTTP frameworks.

```typescript
import { createSSEHandler } from '@mcp-ts/client';

const handler = createSSEHandler({
  userId: string,
  onAuth?: (userId) => Promise<boolean>,
  heartbeatInterval?: number,
  clientDefaults?: ClientMetadata,
  getClientMetadata?: (request) => ClientMetadata | Promise<ClientMetadata>,
  allowCrossOriginRedirects?: boolean, // default: false
  urlPolicy?: UrlPolicy | false,
  logger?: SdkLogger,
});
```

Mount the same handler for both the streamed `GET` endpoint and `POST` RPC calls.


#### `ClientMetadata`

`clientDefaults` and `getClientMetadata` can provide OAuth display metadata, a custom OAuth provider, and MCP SDK v2 client options:

```typescript
import type { McpSdkClientOptions, SdkLogger, DpopProviderOption } from '@mcp-ts/client';

interface ClientMetadata {
  clientName?: string;
  clientUri?: string;
  logoUri?: string;
  policyUri?: string;
  clientMetadataUrl?: string;
  logger?: SdkLogger;
  skipOfflineAccessConsentPrompt?: boolean;
  scopeForRefresh?: (tokens: StoredOAuthTokens) => string | undefined | Promise<string | undefined>;
  dpop?: DpopProviderOption;
  oauthProvider?: OAuthClientProvider;
  client?: McpSdkClientOptions;
}
```

Static `clientDefaults` and dynamic `getClientMetadata()` results are merged. Nested `client.capabilities`, `client.versionNegotiation`, and extension capability objects are merged instead of replaced wholesale; no capabilities are injected automatically.

#### MCP SDK v2 Options

`McpSdkClientOptions` is an allowlisted subset of the official SDK `ClientOptions`. `mcp-ts` defaults `versionNegotiation` to `{ mode: 'auto' }` and persists the serializable client option subset (including `openTelemetry`) under `serverOptions.client` on sessions. Runtime-only values (`responseCacheStore`, `logger`, `extensions`, `listChanged`) are not persisted. Pass MCP Apps UI extension capabilities explicitly when needed.

```typescript
const client: McpSdkClientOptions = {
  versionNegotiation: { mode: 'auto' },
  capabilities: { sampling: {} },
  inputRequired: { autoFulfill: true },
  listMaxPages: 128,
  cachePartition: 'user-id',
  defaultCacheTtlMs: 30000,
  openTelemetry: true,
  logger: mySdkLogger,
  extensions: [myExtension],
};
```

When `transport` is omitted, Streamable HTTP is tried. Automatic SSE fallback is disabled; pass `transport: { type: 'sse' }` only when explicitly connecting to an SSE endpoint.

---

### `McpClient`

Unified MCP client class for server-side single-server and multi-server operations.

```typescript
import { McpClient } from '@mcp-ts/client';

// 1. Multi-server from stored sessions (userId-only)
const client = new McpClient({
  userId: string,
  timeout?: number,
  maxRetries?: number,
  retryDelay?: number,
  middlewares?: readonly McpMiddleware[],
  onSessionConnected?: (sessionId: string, client: McpClient) => void,
  onSessionEvicted?: (sessionId: string) => void,
  onSessionFailed?: (sessionId: string, error: unknown) => void,
  onListChanged?: (sessionId: string, event: McpListChangedEvent) => void,
  onObservabilityEvent?: (event: McpObservabilityEvent) => void,
  client?: McpSdkClientOptions,
  logger?: SdkLogger,
  scopeForRefresh?: (tokens: StoredOAuthTokens) => string | undefined | Promise<string | undefined>,
  dpop?: DpopProviderOption,
  urlPolicy?: UrlPolicy | false,
});

// 2. Multi-server from explicit config (same shape as Claude Desktop / Cursor)
const multiServerClient = new McpClient({
  userId: string,
  mcpServers: {
    github: { url: 'https://api.githubcopilot.com/mcp', headers: { Authorization: `Bearer ${token}` } },
    docs: { url: 'https://docs.mcp.cloudflare.com/mcp' },
  },
  middlewares?: readonly McpMiddleware[],
});

// 3. Single-server mode (provide sessionId, serverUrl, or session)
const singleServerClient = new McpClient({
  userId: string,
  sessionId: string,
  serverId?: string,
  serverName?: string,
  serverUrl?: string,
  callbackUrl?: string,
  transport?: { type?: 'sse' | 'streamable-http'; redirectPolicy?: 'same-origin' | 'follow' },
  serverOptions?: {
    client?: StoredMcpSdkClientOptions,
    transport?: { type?: 'sse' | 'streamable-http'; protocolVersion?: string; redirectPolicy?: 'same-origin' | 'follow' },
    discoverResult?: DiscoverResult,
    priorDiscovery?: PriorDiscovery,
    clientMetadataUrl?: string,
    skipOfflineAccessConsentPrompt?: boolean,
  } | null,
  priorDiscovery?: PriorDiscovery | null,
  onRedirect?: (authUrl: string) => void,
  clientName?: string,
  clientUri?: string,
  logoUri?: string,
  policyUri?: string,
  clientMetadataUrl?: string,
  logger?: SdkLogger,
  skipOfflineAccessConsentPrompt?: boolean,
  scopeForRefresh?: (tokens: StoredOAuthTokens) => string | undefined | Promise<string | undefined>,
  dpop?: DpopProviderOption,
  urlPolicy?: UrlPolicy | false,
  maxAuthorizationRounds?: number,
  resetAuthorizationRounds?: boolean,
  middlewares?: readonly McpMiddleware[],
});
```

#### `connections` vs. `session` vs. `sessions`

```typescript
client.connections['github']           // live McpClient (the connection)
client.connections['github'].session   // SessionInfo (its session metadata)
sessions.get(userId, sessionId)        // persisted DB row
```

`connections` is keyed strictly by `serverId` (auto-generated `serverId`s use `nanoid(8)`).

In multi-server mode (`userId`-only or `mcpServers`), `McpClient` delegates orchestration internally to a single `McpManager` instance.

#### OAuth client registration and CIMD

For OAuth-protected MCP servers, registration is attempted in this order:

1. Supplied client information, when available.
2. Client ID Metadata Documents (CIMD), when `clientMetadataUrl` is configured and the authorization server advertises `client_id_metadata_document_supported: true`.
3. Dynamic Client Registration (DCR) as a fallback when CIMD is unavailable or unsupported.

Example:

```typescript
const client = new MCPClient({
  userId: 'user_123',
  sessionId: 'session_123',
  serverUrl: 'https://mcp.example.com/mcp',
  serverId: 'example',
  callbackUrl: 'https://app.example.com/oauth/callback',
  clientMetadataUrl: 'https://app.example.com/oauth/client-metadata.json',
});
```

The host application must serve `clientMetadataUrl` as a valid JSON document over HTTPS. At minimum, it must contain `client_id`, `client_name`, and `redirect_uris`; `client_id` must exactly match the document URL. The configured `callbackUrl` must appear in `redirect_uris` and stay consistent for the entire authorization and callback flow.

Framework-neutral route example:

```text
GET /oauth/client-metadata.json
Content-Type: application/json

{
  "client_id": "https://app.example.com/oauth/client-metadata.json",
  "client_name": "Example MCP Client",
  "redirect_uris": ["https://app.example.com/oauth/callback"],
  "token_endpoint_auth_method": "none"
}
```

The authorization server advertises CIMD support in its OAuth metadata. If it does not set `client_id_metadata_document_supported: true`, the client uses DCR when a registration endpoint is available.

#### Common properties & methods

- `connections: Record<string, BaseClient>` (keyed strictly by `serverId`)
- `connect(): Promise<void>`
- `disconnect(options?: { terminateSession?: boolean }): Promise<void>`
- `listTools(): Promise<ListToolsResult>`
- `callTool(name, args, options?: InputRequiredCallOptions): Promise<CallToolResult | InputRequiredResult>`
- `listPrompts(): Promise<ListPromptsResult>`
- `getPrompt(name, args?, options?: InputRequiredCallOptions): Promise<GetPromptResult | InputRequiredResult>`
- `listResources(): Promise<ListResourcesResult>`
- `readResource(uri, options?: InputRequiredCallOptions): Promise<ReadResourceResult | InputRequiredResult>`
- `finishAuth(code, state?): Promise<void>`
- `getNegotiatedProtocolVersion(): string | undefined`
- `getProtocolEra(): 'legacy' | 'modern' | undefined`
- `getDiscoverResult(): DiscoverResult | undefined`
- `getSdkClient(): Client`
- `getSkillsClient(options?): SkillsClient`
- `listSkills(params?, options?): Promise<SkillListing>`
- `getSkill(uri, options?): Promise<{ skill: Skill; ttlMs?: number; cacheScope?: SkillCacheScope }>`
- `readSkill(skillOrUri, path?, options?): Promise<SkillFile>`
- `readSkillDirectory(uri, options?): Promise<{ resources: DirectoryResource[]; ttlMs?: number; cacheScope?: SkillCacheScope }>`

---

### `McpManager`

Manages multiple MCP connections for a single user. Most apps can use `new McpClient({ userId, ... })` directly instead of instantiating `McpManager`.

```typescript
import { McpManager } from '@mcp-ts/client';

const mcp = new McpManager(userId, {
  timeout: 15000,
  maxRetries: 2,
  retryDelay: 1000,
  middlewares?: readonly McpMiddleware[],
  client?: McpSdkClientOptions,
  logger?: SdkLogger,
  scopeForRefresh?: (tokens) => string | undefined | Promise<string | undefined>,
  dpop?: DpopProviderOption,
  urlPolicy?: UrlPolicy | false,
});
```

#### Common properties & methods

- `connections: Record<string, BaseClient>` (keyed strictly by `serverId`)
- `connect(): Promise<void>`
- `disconnect(options?: { terminateSession?: boolean }): Promise<void>`

---

### Session storage exports

```typescript
import {
  sessions,
  onSessionMutation,
  RedisStorageBackend,
  MemoryStorageBackend,
  FileStorageBackend,
  SqliteStorage,
  SupabaseStorageBackend,
  NeonStorageBackend,
} from '@mcp-ts/client';
```
