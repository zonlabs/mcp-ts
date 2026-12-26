---
title: "Types & Errors"
sidebarTitle: "Types"
description: "Reference for core mcp-ts TypeScript types and error classes, including McpConnectionState, McpConnectionEvent, ToolInfo, and shared error subclasses."
icon: "code"
---

### Connection Types

```typescript
import type {
  McpConnectionState,
  McpConnectionEvent,
} from '@mcp-ts/client/shared';

type McpConnectionState =
  | 'DISCONNECTED'
  | 'CONNECTING'
  | 'AUTHENTICATING'
  | 'AUTHENTICATED'
  | 'DISCOVERING'
  | 'CONNECTED'
  | 'VALIDATING'
  | 'RECONNECTING'
  | 'FAILED';

type McpConnectionEvent =
  | { type: 'state_changed'; sessionId: string; state: McpConnectionState; /* ... */ }
  | { type: 'capabilities_discovered'; sessionId: string; serverId: string; tools: ToolInfo[]; allTools: ToolInfo[]; prompts: Prompt[]; resources: Resource[]; resourceTemplates: ResourceTemplate[]; timestamp: number; }
  | { type: 'auth_required'; sessionId: string; authUrl: string; /* ... */ }
  | { type: 'error'; sessionId: string; error: string; /* ... */ }
  | { type: 'disconnected'; sessionId: string; reason?: string; /* ... */ }
  | { type: 'progress'; sessionId: string; message: string; /* ... */ };
```

### Tool Types

```typescript
import type { ToolInfo } from '@mcp-ts/client/shared';

interface ToolInfo {
  name: string;
  description?: string;
  inputSchema: {
    type: 'object';
    properties?: Record<string, any>;
    required?: string[];
  };
}
```

### Session Types

```typescript
interface Session {
  sessionId: string;
  userId: string;
  serverId?: string;
  serverName?: string;
  serverUrl: string;
  callbackUrl: string;
  serverOptions?: {
    clientMetadataUrl?: string;
    skipOfflineAccessConsentPrompt?: boolean;
    client?: StoredMcpSdkClientOptions;
    transport?: { type?: 'sse' | 'streamable-http'; sessionId?: string; protocolVersion?: string; redirectPolicy?: 'same-origin' | 'follow' };
    discoverResult?: DiscoverResult;
    priorDiscovery?: PriorDiscovery;
    authorizationRounds?: AuthorizationRounds;
  } | null;
  status: 'pending' | 'active';
  createdAt: number;
  updatedAt?: number;
  expiresAt?: number | null;
  headers?: Record<string, string>;
  authUrl?: string | null;
  metadata?: Record<string, string>;
  clientInformation?: OAuthClientInformationMixed | null;
  tokens?: OAuthTokens | null;
  codeVerifier?: string | null;
  clientId?: string | null;
  oauthState?: OAuthState | null;
}
```

Durable session storage keeps v2 metadata under `serverOptions`. `SessionInfo`, `GetSessionResult`, and `FinishAuthResult` can still expose live protocol metadata when a client has connected.
### Tool Policy Types

```typescript
import { createToolId, isToolAllowed, filterToolsByPolicy } from '@mcp-ts/client';

interface ToolPolicy {
  mode: 'all' | 'allowlist' | 'denylist';
  toolIds: string[];
  updatedAt: number;
}
```

**Utility functions:**

| Function | Description |
|----------|-------------|
| `createToolId(serverId, toolName)` | Creates composite `{serverId}::{toolName}` ID |
| `normalizeToolPolicy(input, now?)` | Normalizes raw input into `ToolPolicy \| undefined` |
| `normalizeToolPolicyForUpdate(input, now?)` | Like above but falls back to `{ mode: 'all', toolIds: [], updatedAt }` |
| `isToolAllowed(policy, toolName, serverId?)` | Checks if a tool is permitted under the policy |
| `assertToolAllowed(policy, toolName, serverId?)` | Throws if tool is not allowed |
| `filterToolsByPolicy(tools, policy, serverId?)` | Filters tool array to only allowed tools |
| `validateToolPolicyAgainstTools(policy, tools, serverId?)` | Validates all tool IDs correspond to actual tools |
```

## Error Handling & Stateless Elicitation

### `InputRequiredCallOptions` & `isInputRequiredResult`

Used for stateless `2026-07-28` `input_required` elicitation round-trips across `callTool`, `getPrompt`, `readResource`, `useMcp`, `SSEClient`, and `ToolRouter`:

```typescript
import { isInputRequiredResult, type InputRequiredCallOptions, type InputRequiredResult } from '@mcp-ts/client';

const options: InputRequiredCallOptions = {
  allowInputRequired: true,
  requestState: previousResult.requestState,
  inputResponses: {
    confirm: { action: 'accept', content: { approved: true } },
  },
};

if (isInputRequiredResult(result)) {
  // Handle result.inputRequests and echo result.requestState
}
```

### `UrlElicitationRequiredError`

Re-exported from `@modelcontextprotocol/client` on `@mcp-ts/client` for callers handling URL-mode elicitation errors (`-32042`) when `allowInputRequired` is not enabled.

### UnauthorizedError

Thrown when OAuth authorization is required.

```typescript
import { UnauthorizedError } from '@mcp-ts/client';

try {
  await client.connect();
} catch (error) {
  if (error instanceof UnauthorizedError) {
    console.log('Redirect to:', error.authUrl);
  }
}
```
